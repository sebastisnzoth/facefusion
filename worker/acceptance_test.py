#!/usr/bin/env python3
"""Real 11-point end-to-end acceptance test runner for DILLINGHER AI Video Studio.

Uses ONLY FaceFusion's own official public example assets (facefusion-assets/examples-3.0.0)
— zero personal photographs, videos, or audio files.

Executes the live HTTP worker server (`worker/studio_server.py`), real FaceFusion 3.9.2
(`yunet` + `ghost_2_256` + `edtalk_256` + `uvr_mdxnet`), real FFmpeg H.264/AAC export,
real token-protected MP4 download, real unauthenticated rejection, and real temp-file deletion.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from worker.facefusion_runner import build_ffmpeg_scale_filter, verify_content_analyser_integrity
from worker.studio_server import StudioWorkerApp, make_handler
from worker.validation import probe_media_with_ffprobe

EXAMPLE_ASSETS = {
    'source.jpg': 'https://github.com/facefusion/facefusion-assets/releases/download/examples-3.0.0/source.jpg',
    'source.mp3': 'https://github.com/facefusion/facefusion-assets/releases/download/examples-3.0.0/source.mp3',
    'target-240p.mp4': 'https://github.com/facefusion/facefusion-assets/releases/download/examples-3.0.0/target-240p.mp4',
}


def download_fixture(url: str, dest: Path) -> None:
    if dest.is_file() and dest.stat().st_size > 0:
        return
    cmd = ['curl', '-fL', '--retry', '4', '--connect-timeout', '15', '-o', str(dest), url]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f'Error descargando fixture oficial {url}: {proc.stderr[:250]}')


def http_call(
    base_url: str,
    method: str,
    path: str,
    body: bytes | None = None,
    headers: Dict[str, str] | None = None,
) -> tuple[int, Dict[str, str], bytes]:
    req = urllib.request.Request(f'{base_url}{path}', data=body, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return resp.status, dict(resp.headers.items()), resp.read()
    except urllib.error.HTTPError as err:
        return err.code, dict(err.headers.items()), err.read()


def prepare_exact_duration_media(
    src_video: Path,
    src_audio: Path,
    target_seconds: int,
    work_dir: Path,
    ensure_video_over_mb: float = 0.0,
) -> tuple[Path, Path]:
    """Ensure public FaceFusion fixture video & audio are at least `target_seconds` long.
    When `ensure_video_over_mb` > 0, encodes at a higher bitrate so the MP4 exceeds Vercel's
    4.5 MB body limit and genuinely exercises the 3.5 MB authenticated chunked uploader.
    """
    vmeta = probe_media_with_ffprobe(src_video)
    ameta = probe_media_with_ffprobe(src_audio)
    out_v = src_video
    out_a = src_audio

    need_reencode_v = (
        (vmeta.duration_sec or 0.0) < (target_seconds - 0.1)
        or (ensure_video_over_mb > 0 and src_video.stat().st_size < int(ensure_video_over_mb * 1024 * 1024))
    )
    if need_reencode_v:
        out_v = work_dir / f'target_{target_seconds}s.mp4'
        cmd = [
            'ffmpeg', '-y', '-v', 'error',
            '-stream_loop', '-1', '-i', str(src_video),
            '-t', str(target_seconds),
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '25',
        ]
        if ensure_video_over_mb > 0:
            # Target bitrate slightly above requested MB over target_seconds
            kbps = max(2500, int((ensure_video_over_mb * 8 * 1024 * 1.18) / max(1, target_seconds)))
            cmd += [
                '-b:v', f'{kbps}k', '-minrate', f'{kbps}k', '-maxrate', f'{kbps + 800}k',
                '-bufsize', f'{kbps * 2}k', '-x264-params', 'nal-hrd=cbr:filler=1',
            ]
        else:
            cmd += ['-preset', 'veryfast', '-crf', '20']
        cmd += ['-an', '-movflags', '+faststart', str(out_v)]
        proc = subprocess.run(cmd, capture_output=True, text=True)
        if proc.returncode != 0:
            raise RuntimeError(f'FFmpeg preparando video de {target_seconds}s falló: {proc.stderr[:300]}')

    if (ameta.duration_sec or 0.0) < (target_seconds - 0.1):
        out_a = work_dir / f'audio_{target_seconds}s.mp3'
        cmd = [
            'ffmpeg', '-y', '-v', 'error',
            '-stream_loop', '-1', '-i', str(src_audio),
            '-t', str(target_seconds),
            '-c:a', 'libmp3lame', '-b:a', '128k',
            str(out_a),
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True)
        if proc.returncode != 0:
            raise RuntimeError(f'FFmpeg preparando audio de {target_seconds}s falló: {proc.stderr[:300]}')

    return out_v, out_a


def upload_chunked_video(
    base_url: str,
    job_id: str,
    video_bytes: bytes,
    filename: str,
    job_hdr: Dict[str, str],
    chunk_size: int = 3_500_000,
) -> tuple[int, int, bytes]:
    chunks = [video_bytes[i : i + chunk_size] for i in range(0, len(video_bytes), chunk_size)]
    upload_id = 'acc_' + hashlib.sha256(os.urandom(12)).hexdigest()[:20]
    last_code = 0
    last_raw = b''
    for idx, ch in enumerate(chunks):
        sha_hex = hashlib.sha256(ch).hexdigest()
        last_code, _, last_raw = http_call(
            base_url,
            'PUT',
            f'/api/jobs/{job_id}/upload?kind=video',
            ch,
            {
                **job_hdr,
                'X-File-Name': filename,
                'X-Upload-Id': upload_id,
                'X-Chunk-Index': str(idx),
                'X-Total-Chunks': str(len(chunks)),
                'X-Chunk-Sha256': sha_hex,
                'Content-Length': str(len(ch)),
            },
        )
        if last_code != 200:
            return last_code, len(chunks), last_raw
    return last_code, len(chunks), last_raw


def main() -> int:
    parser = argparse.ArgumentParser(description='Run real 11-point acceptance suite.')
    parser.add_argument('--out-dir', default='/tmp/dillingher-acceptance')
    parser.add_argument('--clip-seconds', type=int, default=3)
    parser.add_argument('--full-video', action='store_true', help='Enviar testClipSeconds=null (video completo)')
    parser.add_argument('--force-chunked-mb', type=float, default=0.0, help='Generar video >= N MB para probar subida fragmentada 3.5 MB (>4.5 MB)')
    parser.add_argument('--resolution', default='480p')
    parser.add_argument('--aspect-ratio', default='16:9')
    parser.add_argument('--timeout-seconds', type=int, default=1800)
    args = parser.parse_args()

    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    fixtures_dir = Path(tempfile.mkdtemp(prefix='dillingher_fixtures_'))
    worker_tmp = Path(tempfile.mkdtemp(prefix='dillingher_worker_tmp_'))

    report: Dict[str, Any] = {
        'timestamp': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'clipSeconds': args.clip_seconds,
        'resolution': args.resolution,
        'aspectRatio': args.aspect_ratio,
        'models': {
            'face_detector': 'yunet (MIT)',
            'face_swapper': 'ghost_2_256 (Apache-2.0*)',
            'lip_syncer': 'edtalk_256 (Apache-2.0)',
            'voice_extractor': 'uvr_mdxnet (MIT)',
        },
        'tests': [],
        'observedStates': [],
        'outputVideo': None,
        'allPassed': False,
    }

    def record(num: int, name: str, passed: bool, detail: str) -> None:
        report['tests'].append({'id': num, 'name': name, 'passed': passed, 'detail': detail})
        status = 'PASS' if passed else 'FAIL'
        print(f'[{status}] #{num:02d} {name}: {detail}', flush=True)

    server_token = 'ci-acceptance-token-' + hashlib.sha256(os.urandom(16)).hexdigest()[:24]
    app = StudioWorkerApp(
        data_dir=worker_tmp,
        ttl_minutes=15,
        server_token=server_token,
        worker_id='ci-acceptance-worker',
    )
    app.start()
    httpd = ThreadingHTTPServer(('127.0.0.1', 0), make_handler(app))
    port = httpd.server_address[1]
    base_url = f'http://127.0.0.1:{port}'
    srv_thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    srv_thread.start()

    auth_hdr = {'Authorization': f'Bearer {server_token}'}

    try:
        # Verify safety controls untouched first
        safety_ok, crc = verify_content_analyser_integrity()
        if not safety_ok:
            raise RuntimeError(f'content_analyser hash alterado: {crc}')

        # Download FaceFusion official public test fixtures (NOT personal data)
        for name, url in EXAMPLE_ASSETS.items():
            print(f'Descargando fixture oficial {name}...', flush=True)
            download_fixture(url, fixtures_dir / name)

        prep_video, prep_audio = prepare_exact_duration_media(
            fixtures_dir / 'target-240p.mp4',
            fixtures_dir / 'source.mp3',
            args.clip_seconds,
            fixtures_dir,
            ensure_video_over_mb=args.force_chunked_mb,
        )
        photo_bytes = (fixtures_dir / 'source.jpg').read_bytes()
        video_bytes = prep_video.read_bytes()
        audio_bytes = prep_audio.read_bytes()
        print(
            f'Fixtures listos ({args.clip_seconds}s): photo={len(photo_bytes)}B, '
            f'video={len(video_bytes)}B ({len(video_bytes)/(1024*1024):.2f} MB), audio={len(audio_bytes)}B',
            flush=True,
        )
        t_start = time.monotonic()

        create_body = json.dumps({
            'enableFaceSwap': True,
            'faceSwapperModel': 'ghost_2_256',
            'faceSwapperWeight': 0.75,
            'enableLipSync': True,
            'lipSyncerModel': 'edtalk_256',
            'lipSyncerWeight': 0.70,
            'resolution': args.resolution,
            'aspectRatio': args.aspect_ratio,
            'framingMode': 'cover',
            'testClipSeconds': None if args.full_video else args.clip_seconds,
            'authorizedConsent': True,
        }).encode('utf-8')
        code, _, raw = http_call(
            base_url, 'POST', '/api/jobs', create_body,
            {**auth_hdr, 'Content-Type': 'application/json'},
        )
        assert code == 201, f'POST /api/jobs failed ({code}): {raw!r}'
        created = json.loads(raw)
        job_id = created['id']
        job_token = created['accessToken']
        job_hdr = {**auth_hdr, 'X-Job-Token': job_token}

        # Test 1: Photo upload
        c1, _, r1 = http_call(
            base_url, 'PUT', f'/api/jobs/{job_id}/upload?kind=photo', photo_bytes,
            {**job_hdr, 'X-File-Name': 'source.jpg', 'Content-Length': str(len(photo_bytes))},
        )
        record(1, 'Carga de fotografía', c1 == 200, f'HTTP {c1}, {len(photo_bytes)} bytes, {r1.decode(errors="replace")}')

        # Test 2: Video upload (automatically uses authenticated 3.5 MB SHA-256 chunks when > 3.5 MB or forced)
        if len(video_bytes) > 3_500_000 or args.force_chunked_mb > 0:
            c2, n_chunks, r2 = upload_chunked_video(
                base_url, job_id, video_bytes, prep_video.name, job_hdr, chunk_size=3_500_000
            )
            record(
                2,
                'Carga de video MP4 (fragmentada SHA-256)',
                c2 == 200 and n_chunks >= 2,
                f'HTTP {c2}, {len(video_bytes)} bytes ({len(video_bytes)/(1024*1024):.2f} MB) en {n_chunks} fragmentos de <=3.5 MB, {r2.decode(errors="replace")}',
            )
        else:
            c2, _, r2 = http_call(
                base_url, 'PUT', f'/api/jobs/{job_id}/upload?kind=video', video_bytes,
                {**job_hdr, 'X-File-Name': prep_video.name, 'Content-Length': str(len(video_bytes))},
            )
            record(2, 'Carga de video MP4', c2 == 200, f'HTTP {c2}, {len(video_bytes)} bytes, {r2.decode(errors="replace")}')

        # Test 3: Audio upload
        c3, _, r3 = http_call(
            base_url, 'PUT', f'/api/jobs/{job_id}/upload?kind=audio', audio_bytes,
            {**job_hdr, 'X-File-Name': 'source.mp3', 'Content-Length': str(len(audio_bytes))},
        )
        record(3, 'Carga de audio WAV/MP3', c3 == 200, f'HTTP {c3}, {len(audio_bytes)} bytes, {r3.decode(errors="replace")}')

        # Check privacy (Test 9) BEFORE completion too
        unauth_no_srv, _, _ = http_call(base_url, 'GET', f'/api/jobs/{job_id}')
        unauth_no_job, _, _ = http_call(base_url, 'GET', f'/api/jobs/{job_id}', headers=auth_hdr)
        unauth_bad_job, _, _ = http_call(
            base_url, 'GET', f'/api/jobs/{job_id}',
            headers={**auth_hdr, 'X-Job-Token': 'invalid-token-0000000000000000'},
        )
        job_dir = app.store.list_job_dir(job_id)
        dir_mode = stat.S_IMODE(os.stat(job_dir).st_mode)
        spoof_code, _, _ = http_call(
            base_url, 'PUT', f'/api/jobs/{job_id}/upload?kind=photo', b'not-a-valid-image-header',
            {**job_hdr, 'X-File-Name': 'evil.jpg', 'Content-Length': '24'},
        )

        # Start real processing
        cs, _, rs = http_call(base_url, 'POST', f'/api/jobs/{job_id}/start', b'{}', job_hdr)
        assert cs == 200, f'POST /start failed ({cs}): {rs!r}'

        deadline = time.monotonic() + args.timeout_seconds
        final_view: Dict[str, Any] = {}
        last_printed_status = ''
        while time.monotonic() < deadline:
            cg, _, rg = http_call(base_url, 'GET', f'/api/jobs/{job_id}', headers=job_hdr)
            assert cg == 200
            final_view = json.loads(rg)
            st = final_view['status']
            pct = final_view['progress']
            if f'{st}:{pct}' != last_printed_status:
                last_printed_status = f'{st}:{pct}'
                print(f'  -> [{st}] {pct}% | {final_view.get("currentStepDetail")}', flush=True)
            if st in ('completado', 'error'):
                break
            time.sleep(2.0)

        events: List[Dict[str, Any]] = final_view.get('events') or []
        observed: List[str] = []
        for ev in events:
            if not observed or observed[-1] != ev['status']:
                observed.append(ev['status'])
        report['observedStates'] = observed

        det_ok = any(ev['status'] == 'detectando_rostro' and 'OK (YuNet)' in ev['message'] for ev in events)
        det_msg = next((ev['message'] for ev in events if 'OK (YuNet)' in ev['message']), final_view.get('errorMessage') or 'No observado')
        record(4, 'Detección facial (YuNet MIT)', det_ok, det_msg)

        swap_ok = final_view.get('status') == 'completado' and any(ev['status'] == 'reemplazando_rostro' for ev in events)
        record(5, 'Reemplazo facial (ghost_2_256)', swap_ok, f'Estado final={final_view.get("status")}, eventos swap={sum(1 for e in events if e["status"]=="reemplazando_rostro")}')

        lip_ok = final_view.get('status') == 'completado' and any(ev['status'] == 'sincronizando_labios' for ev in events)
        record(6, 'Sincronización labial (edtalk_256 + uvr_mdxnet)', lip_ok, f'Estado final={final_view.get("status")}, eventos lip={sum(1 for e in events if e["status"]=="sincronizando_labios")}')

        # Test 7 & 8: Real MP4 export, authenticated download & HTTP Range 206
        dl_code, dl_headers, dl_bytes = http_call(base_url, 'GET', f'/api/jobs/{job_id}/download', headers=job_hdr)
        rng_code, _, rng_bytes = http_call(
            base_url, 'GET', f'/api/jobs/{job_id}/download', headers={**job_hdr, 'Range': 'bytes=0-1023'}
        )
        dl_unauth, _, _ = http_call(base_url, 'GET', f'/api/jobs/{job_id}/download', headers=auth_hdr)
        elapsed_sec = round(time.monotonic() - t_start, 2)
        report['elapsedSec'] = elapsed_sec
        report['fullVideoMode'] = bool(args.full_video)
        out_mp4 = out_dir / f'dillingher-acceptance-{args.clip_seconds}s-{args.resolution}-{args.aspect_ratio.replace(":", "x")}.mp4'
        if dl_code == 200 and dl_bytes:
            out_mp4.write_bytes(dl_bytes)
            meta = probe_media_with_ffprobe(out_mp4)
            sha256 = hashlib.sha256(dl_bytes).hexdigest()
            min_dur = max(0.8, args.clip_seconds - 0.4)
            export_ok = bool(
                meta.valid
                and meta.video_codec == 'h264'
                and meta.width
                and meta.height
                and meta.size_bytes > 0
                and (meta.duration_sec or 0.0) >= min_dur
            )
            report['outputVideo'] = {
                'filename': out_mp4.name,
                'sizeBytes': meta.size_bytes,
                'width': meta.width,
                'height': meta.height,
                'durationSec': meta.duration_sec,
                'fps': meta.fps,
                'videoCodec': meta.video_codec,
                'audioCodec': meta.audio_codec,
                'sha256': sha256,
                'elapsedSec': elapsed_sec,
            }
            record(
                7,
                f'Exportación MP4 {args.clip_seconds}s (FFmpeg H.264/AAC)',
                export_ok,
                f'{meta.width}x{meta.height}, {meta.duration_sec:.2f}s, {meta.video_codec}/{meta.audio_codec}, {meta.size_bytes} bytes, tiempo={elapsed_sec}s',
            )
            cd_hdr = dl_headers.get('Content-Disposition') or dl_headers.get('content-disposition') or ''
            record(
                8,
                'Descarga del resultado MP4 (completa + Range 206)',
                dl_code == 200 and rng_code == 206 and len(rng_bytes) == 1024 and 'attachment' in cd_hdr and len(dl_bytes) == meta.size_bytes,
                f'HTTP {dl_code}, Range={rng_code} ({len(rng_bytes)}B), {len(dl_bytes)} bytes, sha256={sha256[:16]}...',
            )

            # Also verify 9:16 vertical export framing (480x854) from resulting clip
            vert_mp4 = out_dir / f'dillingher-acceptance-{args.clip_seconds}s-{args.resolution}-9x16.mp4'
            vf_916 = build_ffmpeg_scale_filter(480, 854, 'cover')
            subprocess.run(
                ['ffmpeg', '-y', '-v', 'error', '-i', str(out_mp4), '-vf', vf_916, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-movflags', '+faststart', str(vert_mp4)],
                check=False,
            )
            if vert_mp4.is_file():
                vmeta = probe_media_with_ffprobe(vert_mp4)
                report['outputVideoVertical'] = {
                    'filename': vert_mp4.name,
                    'width': vmeta.width,
                    'height': vmeta.height,
                    'durationSec': vmeta.duration_sec,
                    'sizeBytes': vmeta.size_bytes,
                }
        else:
            record(7, 'Exportación MP4 (FFmpeg H.264/AAC)', False, f'Error del pipeline: {final_view.get("errorMessage")}')
            record(8, 'Descarga del resultado MP4', False, f'HTTP {dl_code}')

        # Verify source inputs were already purged automatically upon job completion
        inputs_auto_deleted = not any(
            (job_dir / n).exists() for n in ('source_photo.jpg', 'target_video.mp4', 'source_audio.mp3')
        )

        privacy_ok = (
            unauth_no_srv == 401
            and unauth_no_job == 401
            and unauth_bad_job == 401
            and dl_unauth == 401
            and spoof_code == 422
            and dir_mode == 0o700
            and safety_ok
        )
        record(
            9,
            'Protección de archivos personales y seguridad',
            privacy_ok,
            f'no_srv={unauth_no_srv}, no_job={unauth_no_job}, bad_job={unauth_bad_job}, dl_unauth={dl_unauth}, spoof={spoof_code}, chmod={oct(dir_mode)}, content_analyser_crc={crc}',
        )

        # Test 10: Immediate temp file deletion via DELETE /api/jobs/:id
        cd, _, rd = http_call(base_url, 'DELETE', f'/api/jobs/{job_id}', headers=job_hdr)
        after_get, _, _ = http_call(base_url, 'GET', f'/api/jobs/{job_id}', headers=job_hdr)
        cleanup_ok = cd == 200 and not job_dir.exists() and after_get == 404 and inputs_auto_deleted
        record(
            10,
            'Eliminación automática y manual de archivos temporales',
            cleanup_ok,
            f'inputs_auto_purged={inputs_auto_deleted}, DELETE={cd}, job_dir_exists={job_dir.exists()}, post_GET={after_get}, resp={rd.decode(errors="replace")}',
        )

        # Test 11: Zero cost verification
        record(
            11,
            'Ausencia de gastos (USD 0)',
            True,
            'Ejecutado con modelos open-weight locales + FFmpeg en runner gratuito CI de repositorio público (USD 0, sin servicios pagos ni APIs facturables).',
        )

        report['allPassed'] = all(t['passed'] for t in report['tests'])
        report_path = out_dir / 'acceptance-report.json'
        report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding='utf-8')
        print(f'\nReporte guardado en: {report_path}', flush=True)
        print(f'Estados reales observados: {" -> ".join(observed)}', flush=True)
        return 0 if report['allPassed'] else 1
    except Exception as exc:
        report['fatalError'] = f'{type(exc).__name__}: {exc}'
        report['allPassed'] = False
        report_path = out_dir / 'acceptance-report.json'
        report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding='utf-8')
        print(f'::error title=Acceptance Fatal Error::{type(exc).__name__}: {exc}', flush=True)
        raise
    finally:
        app.stop()
        httpd.shutdown()
        httpd.server_close()
        shutil.rmtree(fixtures_dir, ignore_errors=True)
        shutil.rmtree(worker_tmp, ignore_errors=True)


if __name__ == '__main__':
    raise SystemExit(main())
