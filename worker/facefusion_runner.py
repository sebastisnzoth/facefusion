"""Real FaceFusion 3.9.2 + FFmpeg execution pipeline for DILLINGHER AI Video Studio.

Guarantees:
- Never modifies FaceFusion source code or safety controls (content_analyser CRC verified).
- Never fakes progress or timers; parses real tqdm frame counts and FFmpeg out_time_us.
- Always preserves original motion, lighting, background, perspective, and duration.
- Always deletes temporary working directories inside finally blocks.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zlib
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from worker.config import (
    DEFAULT_DOWNLOAD_PROVIDERS,
    DEFAULT_EXECUTION_PROVIDER,
    EXPECTED_CONTENT_ANALYSER_HASH,
    FACEFUSION_ENTRY,
    REPO_ROOT,
    RESOLUTION_DIMENSIONS,
)
from worker.validation import probe_media_with_ffprobe

ProgressCallback = Callable[
    [str, int, str, Optional[int], Optional[int], str],
    None,
]

TQDM_FRAME_RE = re.compile(r'processing:\s*(\d+)%.*?(\d+)/(\d+)')
TQDM_GENERIC_RE = re.compile(r'(downloading|analysing|extracting|merging):\s*(\d+)%')


@dataclass(frozen=True)
class PipelineResult:
    output_path: Path
    size_bytes: int
    width: int
    height: int
    duration_sec: float
    fps: float
    video_codec: str
    audio_codec: Optional[str]
    detection_summary: Dict[str, Any]
    execution_provider: str


def verify_content_analyser_integrity() -> Tuple[bool, str]:
    """Verify facefusion/content_analyser.py matches FaceFusion 3.9.2's stock CRC hash."""
    target = REPO_ROOT / 'facefusion' / 'content_analyser.py'
    if not target.is_file():
        return False, 'missing'
    crc = format(zlib.crc32(target.read_bytes()), '08x')
    return crc == EXPECTED_CONTENT_ANALYSER_HASH, crc


def detect_execution_provider(preferred: str = DEFAULT_EXECUTION_PROVIDER) -> str:
    if preferred and preferred != 'auto':
        return preferred
    try:
        import onnxruntime as ort  # type: ignore[import-not-found]
        providers = set(ort.get_available_providers())
        if 'CUDAExecutionProvider' in providers:
            return 'cuda'
        if 'CoreMLExecutionProvider' in providers:
            return 'coreml'
        if 'ROCMExecutionProvider' in providers:
            return 'rocm'
    except Exception:
        pass
    return 'cpu'


def is_facefusion_runtime_ready() -> Dict[str, Any]:
    ffmpeg_bin = shutil.which('ffmpeg')
    ffprobe_bin = shutil.which('ffprobe')
    curl_bin = shutil.which('curl')
    safety_ok, safety_hash = verify_content_analyser_integrity()
    deps_ok = True
    missing_pkgs: List[str] = []
    for pkg in ('cv2', 'numpy', 'onnxruntime', 'scipy', 'tqdm'):
        try:
            __import__(pkg)
        except Exception:
            deps_ok = False
            missing_pkgs.append(pkg)
    return {
        'facefusionEntryExists': FACEFUSION_ENTRY.is_file(),
        'contentAnalyserIntact': safety_ok,
        'contentAnalyserHash': safety_hash,
        'ffmpegAvailable': bool(ffmpeg_bin),
        'ffprobeAvailable': bool(ffprobe_bin),
        'curlAvailable': bool(curl_bin),
        'pythonDepsReady': deps_ok,
        'missingPythonPackages': missing_pkgs,
        'executionProvider': detect_execution_provider(),
    }


def build_ffmpeg_scale_filter(width: int, height: int, framing_mode: str) -> str:
    if framing_mode == 'contain':
        return (
            f'scale={width}:{height}:force_original_aspect_ratio=decrease:flags=lanczos,'
            f'pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1'
        )
    return (
        f'scale={width}:{height}:force_original_aspect_ratio=increase:flags=lanczos,'
        f'crop={width}:{height},setsar=1'
    )


def build_face_swapper_command(
    photo_path: Path,
    target_video: Path,
    output_video: Path,
    temp_dir: Path,
    jobs_dir: Path,
    model: str,
    weight: float,
    execution_provider: str,
    download_providers: Tuple[str, ...] = DEFAULT_DOWNLOAD_PROVIDERS,
) -> List[str]:
    return [
        sys.executable,
        str(FACEFUSION_ENTRY),
        'headless-run',
        '--jobs-path', str(jobs_dir),
        '--temp-path', str(temp_dir),
        '--workflow-strategy', 'memory',
        '--processors', 'face_swapper',
        '--face-swapper-model', model,
        '--face-swapper-weight', f'{weight:.2f}',
        '--face-detector-model', 'yunet',
        '--face-landmarker-model', '2dfan4',
        '--face-parser-model', 'bisenet_resnet_34',
        '--face-mask-types', 'box', 'region',
        '--face-mask-blur', '0.3',
        '--execution-providers', execution_provider,
        '--execution-device-ids', '0',
        '--execution-thread-count', '1',
        '--video-memory-strategy', 'strict',
        '--download-providers', *download_providers,
        '--output-video-encoder', 'libx264',
        '--output-video-preset', 'veryfast',
        '--output-video-quality', '85',
        '--log-level', 'info',
        '-s', str(photo_path),
        '-t', str(target_video),
        '-o', str(output_video),
    ]


def build_lip_syncer_command(
    audio_path: Path,
    target_video: Path,
    output_video: Path,
    temp_dir: Path,
    jobs_dir: Path,
    model: str,
    weight: float,
    execution_provider: str,
    download_providers: Tuple[str, ...] = DEFAULT_DOWNLOAD_PROVIDERS,
) -> List[str]:
    return [
        sys.executable,
        str(FACEFUSION_ENTRY),
        'headless-run',
        '--jobs-path', str(jobs_dir),
        '--temp-path', str(temp_dir),
        '--workflow-strategy', 'memory',
        '--processors', 'lip_syncer',
        '--lip-syncer-model', model,
        '--lip-syncer-weight', f'{weight:.2f}',
        '--voice-extractor-model', 'uvr_mdxnet',
        '--face-detector-model', 'yunet',
        '--face-landmarker-model', '2dfan4',
        '--face-mask-types', 'box',
        '--face-mask-blur', '0.3',
        '--execution-providers', execution_provider,
        '--execution-device-ids', '0',
        '--execution-thread-count', '1',
        '--video-memory-strategy', 'strict',
        '--download-providers', *download_providers,
        '--output-video-encoder', 'libx264',
        '--output-video-preset', 'veryfast',
        '--output-video-quality', '85',
        '--log-level', 'info',
        '-s', str(audio_path),
        '-t', str(target_video),
        '-o', str(output_video),
    ]


def parse_tqdm_line(line: str) -> Optional[Tuple[int, Optional[int], Optional[int], str]]:
    match = TQDM_FRAME_RE.search(line)
    if match:
        pct = int(match.group(1))
        cur = int(match.group(2))
        total = int(match.group(3))
        return max(0, min(100, pct)), cur, total, 'processing'
    generic = TQDM_GENERIC_RE.search(line)
    if generic:
        phase = generic.group(1)
        pct = int(generic.group(2))
        return max(0, min(100, pct)), None, None, phase
    return None


def _iter_terminal_lines(stream: Any):
    """Yield lines split on either \\r or \\n so tqdm progress streams immediately."""
    buf = bytearray()
    while True:
        chunk = stream.read(1)
        if not chunk:
            if buf:
                yield buf.decode('utf-8', errors='replace').strip()
            break
        if chunk in (b'\r', b'\n'):
            if buf:
                yield buf.decode('utf-8', errors='replace').strip()
                buf.clear()
        else:
            buf.extend(chunk)


def _run_facefusion_step(
    cmd: List[str],
    stage: str,
    pct_start: int,
    pct_end: int,
    label: str,
    on_progress: ProgressCallback,
) -> None:
    env = os.environ.copy()
    env['PYTHONUNBUFFERED'] = '1'
    env['SYSTEM_VERSION_COMPAT'] = '0'

    proc = subprocess.Popen(
        cmd,
        cwd=str(REPO_ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        env=env,
    )

    tail_lines: List[str] = []
    last_reported = -1
    assert proc.stdout is not None
    for line in _iter_terminal_lines(proc.stdout):
        if not line:
            continue
        print(f'[FaceFusion:{label}] {line}', file=sys.stderr, flush=True)
        tail_lines.append(line)
        if len(tail_lines) > 40:
            tail_lines.pop(0)

        parsed = parse_tqdm_line(line)
        if parsed:
            pct, cur, total, phase = parsed
            if phase == 'processing':
                mapped = pct_start + int((pct_end - pct_start) * (pct / 100.0))
                if mapped != last_reported or (cur is not None and total is not None and cur == total):
                    last_reported = mapped
                    detail = (
                        f'{label}: cuadro {cur}/{total} ({pct}%).'
                        if cur is not None and total is not None
                        else f'{label}: {pct}%.'
                    )
                    on_progress(stage, mapped, detail, cur, total, 'info')
            elif phase == 'downloading' and pct in (0, 25, 50, 75, 100) and pct != last_reported:
                last_reported = pct
                on_progress(stage, pct_start, f'{label}: descargando/verificando modelo ONNX ({pct}%).', None, None, 'info')
            elif phase == 'analysing' and pct == 0:
                on_progress(stage, pct_start, f'{label}: ejecutando filtro de seguridad FaceFusion (content_analyser).', None, None, 'info')

    returncode = proc.wait()
    print(f'[FaceFusion:{label}] exit={returncode}', file=sys.stderr, flush=True)
    if returncode == 3:
        raise RuntimeError(
            'El control de seguridad de FaceFusion (content_analyser) bloqueó el archivo. No se desactivan controles de seguridad.'
        )
    if returncode != 0:
        snippet = ' | '.join(tail_lines[-5:])[:450]
        raise RuntimeError(
            f'FaceFusion ({label}) finalizó con código {returncode}. Detalle: {snippet}'
        )


def _export_with_ffmpeg(
    input_video: Path,
    audio_path: Optional[Path],
    output_mp4: Path,
    width: int,
    height: int,
    framing_mode: str,
    target_duration_sec: float,
    on_progress: ProgressCallback,
) -> None:
    ffmpeg_bin = shutil.which('ffmpeg')
    if not ffmpeg_bin:
        raise RuntimeError('ffmpeg no está instalado en este worker.')

    vf = build_ffmpeg_scale_filter(width, height, framing_mode)
    cmd = [
        ffmpeg_bin,
        '-y',
        '-hide_banner',
        '-loglevel', 'error',
        '-i', str(input_video),
    ]
    if audio_path and audio_path.is_file():
        cmd.extend(['-i', str(audio_path), '-map', '0:v:0', '-map', '1:a:0'])
    else:
        cmd.extend(['-map', '0:v:0', '-map', '0:a:0?'])

    cmd.extend([
        '-vf', vf,
        '-c:v', 'libx264',
        '-preset', 'medium',
        '-crf', '19',
        '-pix_fmt', 'yuv420p',
        '-color_primaries', 'bt709',
        '-color_trc', 'bt709',
        '-colorspace', 'bt709',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-ar', '48000',
        '-movflags', '+faststart',
    ])
    if target_duration_sec > 0:
        cmd.extend(['-t', f'{target_duration_sec:.3f}'])

    cmd.extend(['-progress', 'pipe:1', '-nostats', str(output_mp4)])

    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    last_pct = 84
    assert proc.stdout is not None
    for line in proc.stdout:
        line = line.strip()
        if line.startswith('out_time_us=') and target_duration_sec > 0:
            try:
                us = int(line.split('=', 1)[1])
                ratio = max(0.0, min(1.0, (us / 1_000_000.0) / target_duration_sec))
                pct = 85 + int(ratio * 13)
                if pct > last_pct:
                    last_pct = pct
                    on_progress(
                        'exportando_video',
                        pct,
                        f'Codificando MP4 final {width}×{height} H.264/AAC ({int(ratio * 100)}%).',
                        None,
                        None,
                        'info',
                    )
            except ValueError:
                pass

    stderr_text = proc.stderr.read().strip() if proc.stderr else ''
    rc = proc.wait()
    if rc != 0 or not output_mp4.is_file() or output_mp4.stat().st_size == 0:
        raise RuntimeError(f'FFmpeg falló al exportar MP4 (código {rc}): {stderr_text[:300]}')


def run_studio_pipeline(
    *,
    video_path: Path,
    photo_path: Optional[Path],
    audio_path: Optional[Path],
    output_mp4_path: Path,
    config: Dict[str, Any],
    on_progress: ProgressCallback,
) -> PipelineResult:
    """Execute the complete real FaceFusion + FFmpeg pipeline and emit real stage events."""
    safety_ok, safety_hash = verify_content_analyser_integrity()
    if not safety_ok:
        raise RuntimeError(
            f'Integridad de content_analyser comprometida (hash actual {safety_hash}, esperado {EXPECTED_CONTENT_ANALYSER_HASH}). Ejecución abortada.'
        )

    runtime = is_facefusion_runtime_ready()
    if not runtime['ffmpegAvailable'] or not runtime['ffprobeAvailable']:
        raise RuntimeError('FFmpeg/FFprobe no están instalados en este worker.')
    if not runtime['pythonDepsReady']:
        missing = ', '.join(runtime['missingPythonPackages'])
        raise RuntimeError(
            f'Faltan dependencias Python de FaceFusion en este worker: {missing}. Ejecutá python install.py default --skip-conda.'
        )

    provider = str(runtime['executionProvider'])
    enable_face_swap = bool(config.get('enableFaceSwap'))
    enable_lip_sync = bool(config.get('enableLipSync'))
    face_model = str(config.get('faceSwapperModel') or 'ghost_2_256')
    face_weight = float(config.get('faceSwapperWeight', 0.75))
    lip_model = str(config.get('lipSyncerModel') or 'edtalk_256')
    lip_weight = float(config.get('lipSyncerWeight', 0.70))
    resolution = str(config.get('resolution') or '720p')
    aspect_ratio = str(config.get('aspectRatio') or '16:9')
    framing_mode = str(config.get('framingMode') or 'cover')
    test_clip_seconds = config.get('testClipSeconds')
    target_w, target_h = RESOLUTION_DIMENSIONS[aspect_ratio][resolution]

    if enable_face_swap and (not photo_path or not photo_path.is_file()):
        raise RuntimeError('Reemplazo facial activado pero falta la fotografía del artista.')
    if enable_lip_sync and (not audio_path or not audio_path.is_file()):
        raise RuntimeError('Sincronización labial activada pero falta el audio musical WAV/MP3.')

    work_dir = Path(tempfile.mkdtemp(prefix='dillingher_work_'))
    os.chmod(work_dir, 0o700)
    ff_temp_dir = work_dir / 'ff_temp'
    ff_jobs_dir = work_dir / 'ff_jobs'
    ff_temp_dir.mkdir(mode=0o700)
    ff_jobs_dir.mkdir(mode=0o700)

    try:
        # Probe input video with ffprobe
        video_meta = probe_media_with_ffprobe(video_path)
        if not video_meta.valid or not video_meta.width or not video_meta.height:
            raise RuntimeError(video_meta.error or 'Video MP4 inválido según ffprobe.')
        if audio_path and audio_path.is_file():
            audio_meta = probe_media_with_ffprobe(audio_path)
            if not audio_meta.valid or not audio_meta.audio_codec:
                raise RuntimeError(audio_meta.error or 'Archivo de audio inválido según ffprobe.')

        working_video = video_path
        working_audio = audio_path
        effective_duration = video_meta.duration_sec or 0.0

        # Optional short test clip trim (exact frame-accurate clip before inference)
        if test_clip_seconds and effective_duration > float(test_clip_seconds) + 0.05:
            trimmed_video = work_dir / 'trimmed_input.mp4'
            trim_sec = float(test_clip_seconds)
            ffmpeg_bin = shutil.which('ffmpeg') or 'ffmpeg'
            proc = subprocess.run(
                [
                    ffmpeg_bin, '-y', '-hide_banner', '-loglevel', 'error',
                    '-i', str(video_path),
                    '-t', f'{trim_sec:.3f}',
                    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
                    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k',
                    str(trimmed_video),
                ],
                capture_output=True,
                text=True,
            )
            if proc.returncode != 0:
                raise RuntimeError(f'Error recortando clip de prueba: {proc.stderr[:220]}')
            working_video = trimmed_video
            trimmed_meta = probe_media_with_ffprobe(trimmed_video)
            effective_duration = trimmed_meta.duration_sec or trim_sec

            if audio_path and audio_path.is_file():
                trimmed_audio = work_dir / 'trimmed_audio.wav'
                aproc = subprocess.run(
                    [
                        ffmpeg_bin, '-y', '-hide_banner', '-loglevel', 'error',
                        '-i', str(audio_path),
                        '-t', f'{effective_duration:.3f}',
                        '-c:a', 'pcm_s16le', '-ar', '48000',
                        str(trimmed_audio),
                    ],
                    capture_output=True,
                    text=True,
                )
                if aproc.returncode == 0 and trimmed_audio.is_file():
                    working_audio = trimmed_audio

        # Step 1: Real face detection (YuNet MIT)
        on_progress(
            'detectando_rostro',
            18,
            f'Detectando rostro real con YuNet (MIT) en {provider.upper()}...',
            None,
            None,
            'info',
        )
        probe_cmd = [
            sys.executable,
            str(REPO_ROOT / 'worker' / 'face_probe.py'),
            '--video', str(working_video),
            '--provider', provider,
            '--download-providers', *DEFAULT_DOWNLOAD_PROVIDERS,
        ]
        if enable_face_swap and photo_path:
            probe_cmd.extend(['--photo', str(photo_path)])

        probe_proc = subprocess.run(
            probe_cmd,
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            timeout=300,
        )
        detection_summary: Dict[str, Any] = {}
        for line in reversed(probe_proc.stdout.splitlines()):
            line = line.strip()
            if line.startswith('{') and line.endswith('}'):
                try:
                    detection_summary = json.loads(line)
                    break
                except json.JSONDecodeError:
                    pass

        if probe_proc.returncode != 0 or not detection_summary.get('ok'):
            err = detection_summary.get('error') or probe_proc.stderr.strip()[:280] or 'Fallo en detección facial.'
            raise RuntimeError(str(err))

        on_progress(
            'detectando_rostro',
            25,
            (
                f"Detección facial real OK (YuNet): "
                f"foto={detection_summary.get('photo_faces', 'N/A')} rostro(s) "
                f"(score {detection_summary.get('photo_max_score', 'N/A')}), "
                f"video={detection_summary.get('video_frames_with_faces')}/{detection_summary.get('video_sampled_frames')} cuadros "
                f"(score máx. {detection_summary.get('video_max_score')})."
            ),
            None,
            None,
            'info',
        )

        current_video = working_video

        # Step 2: Real Face Swapper (FaceFusion)
        if enable_face_swap and photo_path:
            swap_end = 56 if enable_lip_sync else 84
            swapped_video = work_dir / 'step_face_swapped.mp4'
            on_progress(
                'reemplazando_rostro',
                28,
                f'Iniciando reemplazo facial real con {face_model} (peso {face_weight:.2f}, {provider.upper()})...',
                None,
                None,
                'info',
            )
            swap_cmd = build_face_swapper_command(
                photo_path=photo_path,
                target_video=current_video,
                output_video=swapped_video,
                temp_dir=ff_temp_dir,
                jobs_dir=ff_jobs_dir,
                model=face_model,
                weight=face_weight,
                execution_provider=provider,
            )
            _run_facefusion_step(
                cmd=swap_cmd,
                stage='reemplazando_rostro',
                pct_start=28,
                pct_end=swap_end,
                label=f'Face Swapper ({face_model})',
                on_progress=on_progress,
            )
            if not swapped_video.is_file() or swapped_video.stat().st_size == 0:
                raise RuntimeError('Face Swapper finalizó sin generar archivo intermedio.')
            current_video = swapped_video

        # Step 3: Real Lip Syncer (FaceFusion EDTalk + UVR MDXNet)
        if enable_lip_sync and working_audio:
            lip_start = 58 if enable_face_swap else 28
            synced_video = work_dir / 'step_lip_synced.mp4'
            on_progress(
                'sincronizando_labios',
                lip_start,
                f'Iniciando sincronización labial real con {lip_model} + uvr_mdxnet ({provider.upper()})...',
                None,
                None,
                'info',
            )
            lip_cmd = build_lip_syncer_command(
                audio_path=working_audio,
                target_video=current_video,
                output_video=synced_video,
                temp_dir=ff_temp_dir,
                jobs_dir=ff_jobs_dir,
                model=lip_model,
                weight=lip_weight,
                execution_provider=provider,
            )
            _run_facefusion_step(
                cmd=lip_cmd,
                stage='sincronizando_labios',
                pct_start=lip_start,
                pct_end=84,
                label=f'Lip Syncer ({lip_model})',
                on_progress=on_progress,
            )
            if not synced_video.is_file() or synced_video.stat().st_size == 0:
                raise RuntimeError('Lip Syncer finalizó sin generar archivo intermedio.')
            current_video = synced_video

        # Step 4: Real FFmpeg master export with aspect ratio + resolution + exact duration
        on_progress(
            'exportando_video',
            85,
            f'Exportando MP4 final {target_w}×{target_h} ({aspect_ratio}, {resolution}, {framing_mode}) con FFmpeg...',
            None,
            None,
            'info',
        )
        output_mp4_path.parent.mkdir(parents=True, exist_ok=True)
        _export_with_ffmpeg(
            input_video=current_video,
            audio_path=working_audio,
            output_mp4=output_mp4_path,
            width=target_w,
            height=target_h,
            framing_mode=framing_mode,
            target_duration_sec=effective_duration,
            on_progress=on_progress,
        )

        out_meta = probe_media_with_ffprobe(output_mp4_path)
        if not out_meta.valid or not out_meta.width or not out_meta.height:
            raise RuntimeError(out_meta.error or 'El MP4 exportado no superó la verificación ffprobe.')

        on_progress(
            'completado',
            100,
            (
                f'MP4 exportado y verificado ({out_meta.width}×{out_meta.height}, '
                f'{(out_meta.duration_sec or 0):.2f}s, '
                f'{out_meta.size_bytes / (1024 * 1024):.2f} MB, {out_meta.video_codec}/{out_meta.audio_codec or "sin audio"}).'
            ),
            None,
            None,
            'info',
        )

        return PipelineResult(
            output_path=output_mp4_path,
            size_bytes=out_meta.size_bytes,
            width=out_meta.width,
            height=out_meta.height,
            duration_sec=out_meta.duration_sec or effective_duration,
            fps=out_meta.fps or video_meta.fps or 24.0,
            video_codec=out_meta.video_codec or 'h264',
            audio_codec=out_meta.audio_codec,
            detection_summary=detection_summary,
            execution_provider=provider,
        )
    finally:
        # Guaranteed immediate deletion of all temporary working frames and intermediate videos
        shutil.rmtree(work_dir, ignore_errors=True)
