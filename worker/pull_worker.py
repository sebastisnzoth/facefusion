#!/usr/bin/env python3
"""Universal Pull Worker for DILLINGHER AI Video Studio (FaceFusion 3.9.2).

Works with ZERO inbound tunnels and ZERO cloud storage credentials on the worker:
the worker only needs:
  - STUDIO_API_URL       (e.g. https://dillingher-video-studio.vercel.app)
  - STUDIO_WORKER_TOKEN  (matches Vercel server-side STUDIO_WORKER_TOKEN)

Compatible with ALL zero-Supabase persistent queue modes on Vercel:
  - `vercel_blob`  (1-variable Vercel Blob Private on Hobby USD 0)
  - `upstash_blob` (Upstash Redis FIFO queue + Vercel Blob Private)
  - `upstash_s3`   (Upstash Redis FIFO queue + Backblaze B2 / R2 / S3 presigned URLs)

Supports:
  - Local workstation (CPU / NVIDIA CUDA / Apple Silicon) — recommended
  - Kaggle Notebooks free GPU T4 x2 (30h/wk, personal non-commercial ML use)
  - Lightning AI Studios / self-hosted servers

Preserves all FaceFusion safety checks (`content_analyser` CRC verified before every job)
and immediately purges local & remote private temporary inputs upon completion or failure.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Dict, Optional
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from worker.config import DEFAULT_TTL_MINUTES
from worker.facefusion_runner import is_facefusion_runtime_ready, run_studio_pipeline
from worker.validation import validate_file_on_disk

UPLOAD_CHUNK_BYTES = 3_500_000  # 3.5 MB — fits cleanly under Vercel Hobby 4.5 MB limit


def detect_gpu_name() -> Optional[str]:
    try:
        proc = subprocess.run(
            ['nvidia-smi', '--query-gpu=name', '--format=csv,noheader'],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            lines = [line.strip() for line in proc.stdout.strip().splitlines() if line.strip()]
            return f'{lines[0]} (x{len(lines)})' if len(lines) > 1 else lines[0]
    except Exception:
        pass
    return None


def detect_provider_label() -> str:
    if os.environ.get('KAGGLE_KERNEL_RUN_TYPE'):
        return 'kaggle'
    if os.environ.get('COLAB_RELEASE_TAG'):
        return 'colab'
    if os.environ.get('LIGHTNING_CLOUD_SPACE_ID'):
        return 'lightning'
    if os.environ.get('SPACE_ID'):
        return 'hf-space'
    return os.environ.get('STUDIO_WORKER_PROVIDER', 'local')


EVIDENCE_DIR = Path(os.environ.get('STUDIO_EVIDENCE_DIR', str(REPO_ROOT / 'worker' / '.evidence')))


def write_evidence(payload: Dict[str, Any]) -> None:
    """Append a real execution record (used to collect Kaggle output evidence)."""
    try:
        EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())
        path = EVIDENCE_DIR / f'{payload.get("jobId", "job")}-{stamp}.json'
        path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding='utf-8')
        summary = EVIDENCE_DIR / 'worker-evidence.json'
        records = []
        if summary.is_file():
            try:
                records = json.loads(summary.read_text(encoding='utf-8'))
            except Exception:
                records = []
        records.append({**payload, 'evidenceFile': path.name})
        summary.write_text(json.dumps(records, indent=2, ensure_ascii=False), encoding='utf-8')
        sys.stderr.write(f'[pull-worker] Evidencia registrada: {path}\n')
    except Exception as exc:
        sys.stderr.write(f'[pull-worker] Aviso guardando evidencia: {exc}\n')

class StudioPullClient:
    def __init__(self, api_url: str, worker_token: str, worker_id: str, timeout: int = 30) -> None:
        self.api_url = api_url.rstrip('/')
        self.worker_token = worker_token.strip()
        self.worker_id = worker_id
        self.timeout = timeout

    def _headers(self, extra: Optional[Dict[str, str]] = None) -> Dict[str, str]:
        hdrs = {
            'Authorization': f'Bearer {self.worker_token}',
            'User-Agent': 'dillingher-pull-worker/2.0',
        }
        if extra:
            hdrs.update(extra)
        return hdrs

    def post_json(self, path: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        req = Request(
            f'{self.api_url}{path}',
            data=body,
            headers=self._headers({'Content-Type': 'application/json'}),
            method='POST',
        )
        with urlopen(req, timeout=self.timeout) as resp:
            raw = resp.read().decode('utf-8')
            return json.loads(raw) if raw else {}

    def heartbeat(self, runtime: Dict[str, Any], gpu_name: Optional[str], status: str = 'ready') -> None:
        self.post_json(
            '/api/worker/heartbeat',
            {
                'workerId': self.worker_id,
                'device': runtime.get('executionProvider', 'cpu'),
                'gpuName': gpu_name,
                'provider': detect_provider_label(),
                'status': status,
                'facefusionAvailable': bool(runtime.get('facefusionEntryExists') and runtime.get('pythonDepsReady') and runtime.get('contentAnalyserIntact')),
                'ffmpegAvailable': bool(runtime.get('ffmpegAvailable')),
            },
        )

    def claim(self) -> Optional[Dict[str, Any]]:
        data = self.post_json('/api/worker/claim', {'workerId': self.worker_id})
        job = data.get('job')
        return job if isinstance(job, dict) else None

    def update(
        self,
        job_id: str,
        status: str,
        progress: int,
        detail: str,
        *,
        level: str = 'info',
        frame_current: Optional[int] = None,
        frame_total: Optional[int] = None,
        output_ready: Optional[bool] = None,
        output_size_bytes: Optional[int] = None,
        output_duration_sec: Optional[float] = None,
        error_code: Optional[str] = None,
        error_message: Optional[str] = None,
        purge_inputs: bool = False,
    ) -> None:
        payload: Dict[str, Any] = {
            'jobId': job_id,
            'workerId': self.worker_id,
            'status': status,
            'progress': int(max(0, min(100, progress))),
            'detail': detail,
            'level': level,
            'purgeInputs': purge_inputs,
        }
        if frame_current is not None:
            payload['frameCurrent'] = frame_current
        if frame_total is not None:
            payload['frameTotal'] = frame_total
        if output_ready is not None:
            payload['outputReady'] = output_ready
        if output_size_bytes is not None:
            payload['outputSizeBytes'] = output_size_bytes
        if output_duration_sec is not None:
            payload['outputDurationSec'] = output_duration_sec
        if error_code is not None:
            payload['errorCode'] = error_code
        if error_message is not None:
            payload['errorMessage'] = error_message

        try:
            self.post_json('/api/worker/update', payload)
        except Exception as exc:
            sys.stderr.write(f'[pull-worker] Aviso actualizando {job_id}: {exc}\n')

    def download_input(self, descriptor: Dict[str, Any], dest: Path) -> int:
        url = str(descriptor['url'])
        if url.startswith('/'):
            url = f'{self.api_url}{url}'
        # Blob downloads use viaApi descriptors; send credentials only to our own artifact endpoint.
        artifact_url = f'{self.api_url}/api/worker/artifact?'
        headers = self._headers() if url.startswith(artifact_url) and (descriptor.get('viaApi') is True or descriptor.get('auth') == 'worker_bearer') else {}
        req = Request(url, headers=headers, method='GET')
        tmp = dest.parent / f'.{dest.name}.part'
        written = 0
        try:
            with urlopen(req, timeout=120) as resp, tmp.open('wb') as out:
                while True:
                    chunk = resp.read(256 * 1024)
                    if not chunk:
                        break
                    out.write(chunk)
                    written += len(chunk)
            os.chmod(tmp, 0o600)
            os.replace(tmp, dest)
            return written
        except Exception:
            tmp.unlink(missing_ok=True)
            raise

    def upload_output(self, job_id: str, output_spec: Dict[str, Any], mp4_path: Path) -> None:
        strategy = output_spec.get('strategy')
        size = mp4_path.stat().st_size

        # 1. Direct presigned S3 / Backblaze B2 PUT (single request, no Vercel proxy limit)
        if strategy == 'signed_put':
            url = str(output_spec['url'])
            data = mp4_path.read_bytes()
            req = Request(
                url,
                data=data,
                headers={
                    'Content-Type': 'video/mp4',
                    'Content-Length': str(len(data)),
                },
                method='PUT',
            )
            with urlopen(req, timeout=180) as resp:
                if resp.status not in (200, 201, 204):
                    raise RuntimeError(f'Error subiendo MP4 a S3/B2: HTTP {resp.status}')
            return

        # 2. Authenticated chunked PUT via /api/worker/artifact (3.5 MB chunks + SHA-256)
        chunk_size = int(output_spec.get('chunkSizeBytes') or UPLOAD_CHUNK_BYTES)
        chunk_size = max(512 * 1024, min(chunk_size, 3_600_000))
        total_chunks = max(1, math.ceil(size / chunk_size))
        upload_id = secrets.token_hex(12)
        base_url = str(output_spec.get('url') or f'/api/worker/artifact?{urlencode({"jobId": job_id, "kind": "output"})}')
        if base_url.startswith('/'):
            base_url = f'{self.api_url}{base_url}'

        with mp4_path.open('rb') as handle:
            for idx in range(total_chunks):
                chunk = handle.read(chunk_size)
                sha_hex = hashlib.sha256(chunk).hexdigest()
                headers = self._headers(
                    {
                        'Content-Type': 'video/mp4',
                        'Content-Length': str(len(chunk)),
                        'X-Upload-Id': upload_id,
                        'X-Chunk-Index': str(idx),
                        'X-Total-Chunks': str(total_chunks),
                        'X-Chunk-Sha256': sha_hex,
                    }
                )
                last_err: Optional[Exception] = None
                for attempt in range(3):
                    try:
                        req = Request(base_url, data=chunk, headers=headers, method='PUT')
                        with urlopen(req, timeout=90) as resp:
                            if 200 <= resp.status < 300:
                                last_err = None
                                break
                            last_err = RuntimeError(f'HTTP {resp.status}')
                    except Exception as exc:
                        last_err = exc
                        time.sleep(0.8 * (attempt + 1))
                if last_err is not None:
                    raise RuntimeError(
                        f'Falló la subida del fragmento {idx + 1}/{total_chunks} de output.mp4: {last_err}'
                    )


def process_claimed_job(
    client: StudioPullClient,
    job: Dict[str, Any],
    runtime: Dict[str, Any],
    gpu_name: Optional[str],
) -> bool:
    job_id = str(job['id'])
    cfg = job.get('config') or {}
    inputs = job.get('inputs') or {}
    output_spec = job.get('outputUpload') or {}
    work_dir = Path(tempfile.mkdtemp(prefix=f'dillingher-{job_id[:8]}-'))
    os.chmod(work_dir, 0o700)

    stop_hb = threading.Event()

    def keep_alive() -> None:
        while not stop_hb.wait(25.0):
            try:
                client.heartbeat(runtime, gpu_name, status='busy')
            except Exception:
                pass

    hb_thread = threading.Thread(target=keep_alive, daemon=True)
    hb_thread.start()

    try:
        client.heartbeat(runtime, gpu_name, status='busy')
        client.update(
            job_id,
            'validando_archivos',
            10,
            f'Descargando archivos privados en worker {client.worker_id}...',
        )

        local_paths: Dict[str, Optional[Path]] = {'photo': None, 'video': None, 'audio': None}
        for kind in ('video', 'photo', 'audio'):
            spec = inputs.get(kind)
            if not spec:
                continue
            filename = str(spec.get('filename') or spec.get('pathname') or '')
            ext = Path(filename).suffix.lower()
            if ext not in {'photo': {'.jpg', '.jpeg', '.png', '.webp'}, 'video': {'.mp4'}, 'audio': {'.mp3', '.wav'}}[kind]:
                ext = {'photo': '.jpg', 'video': '.mp4', 'audio': '.mp3'}[kind]
            target = work_dir / f'input_{kind}{ext}'
            nbytes = client.download_input(spec, target)
            check = validate_file_on_disk(kind, target)
            if not check.valid:
                raise ValueError(check.reason or f'Archivo {kind} inválido.')
            local_paths[kind] = target
            sys.stderr.write(
                f'[pull-worker] [{job_id[:8]}] Descargado {kind}: {nbytes / (1024 * 1024):.2f} MB '
                f'[{check.detected_format}]\n'
            )

        if not local_paths['video']:
            raise ValueError('Falta el video base en el trabajo reclamado.')

        output_path = work_dir / 'output.mp4'
        last_sent = {'ts': 0.0, 'status': '', 'progress': -1}

        def progress_cb(
            status: str,
            progress: int,
            detail: str,
            frame_cur: Optional[int] = None,
            frame_tot: Optional[int] = None,
            level: str = 'info',
        ) -> None:
            if status == 'completado':
                status, progress = 'exportando_video', 95
            now = time.monotonic()
            # Emit immediately on stage transition, warn/error, or >= 1.5s interval to stay polite on free quotas
            if (
                status != last_sent['status']
                or level in ('warn', 'error')
                or progress >= 98
                or (now - float(last_sent['ts'])) >= 1.5
            ):
                last_sent['ts'] = now
                last_sent['status'] = status
                last_sent['progress'] = progress
                client.update(
                    job_id,
                    status,
                    progress,
                    detail,
                    level=level,
                    frame_current=frame_cur,
                    frame_total=frame_tot,
                )

        result = run_studio_pipeline(
            photo_path=local_paths['photo'],
            video_path=local_paths['video'],
            audio_path=local_paths['audio'],
            output_mp4_path=output_path,
            config=cfg,
            on_progress=progress_cb,
        )

        # Immediately remove local source media before uploading final MP4
        for kind in ('photo', 'video', 'audio'):
            p = local_paths.get(kind)
            if p and p.exists():
                p.unlink(missing_ok=True)

        import hashlib as _hashlib

        output_sha256 = ''
        try:
            digest = _hashlib.sha256()
            with output_path.open('rb') as handle:
                for block in iter(lambda: handle.read(1024 * 1024), b''):
                    digest.update(block)
            output_sha256 = digest.hexdigest()
        except Exception as exc:  # evidence only, never blocks the upload
            sys.stderr.write(f'[pull-worker] Aviso calculando sha256: {exc}\n')
        client.update(
            job_id,
            'exportando_video',
            96,
            f'Subiendo video MP4 final ({result.size_bytes / (1024 * 1024):.2f} MB) a almacenamiento privado...',
        )
        client.upload_output(job_id, output_spec, output_path)

        client.update(
            job_id,
            'completado',
            100,
            f'Video MP4 listo ({result.size_bytes / (1024 * 1024):.2f} MB, {result.duration_sec:.2f}s). '
            'Archivos de entrada privados eliminados.',
            output_ready=True,
            output_size_bytes=int(result.size_bytes),
            output_duration_sec=float(result.duration_sec),
            purge_inputs=True,
        )
        sys.stderr.write(
            f'[pull-worker] [{job_id[:8]}] COMPLETADO: {result.size_bytes} B, {result.duration_sec:.2f}s\n'
        )
        write_evidence(
            {
                'jobId': job_id,
                'outcome': 'completado',
                'workerId': client.worker_id,
                'executionProvider': result.execution_provider,
                'width': result.width,
                'height': result.height,
                'durationSec': result.duration_sec,
                'fps': result.fps,
                'videoCodec': result.video_codec,
                'audioCodec': result.audio_codec,
                'sizeBytes': result.size_bytes,
                'sha256': output_sha256,
                'detection': result.detection_summary,
                'gpu': gpu_name,
                'at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
            }
        )
        return True
    except Exception as exc:
        err_msg = str(exc).strip() or 'Error inesperado durante el procesamiento.'
        sys.stderr.write(f'[pull-worker] [{job_id[:8]}] ERROR: {err_msg}\n')
        client.update(
            job_id,
            'error',
            0,
            err_msg,
            level='error',
            error_code='PIPELINE_ERROR',
            error_message=err_msg,
            purge_inputs=True,
        )
        write_evidence(
            {
                'jobId': job_id,
                'outcome': 'error',
                'workerId': client.worker_id,
                'error': err_msg[:2000],
                'executionProvider': runtime.get('executionProvider'),
                'gpu': gpu_name,
                'at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
            }
        )
        return False
    finally:
        stop_hb.set()
        hb_thread.join(timeout=2.0)
        shutil.rmtree(work_dir, ignore_errors=True)
        try:
            client.heartbeat(runtime, gpu_name, status='ready')
        except Exception:
            pass


def main() -> int:
    parser = argparse.ArgumentParser(description='DILLINGHER AI Video Studio — Universal FaceFusion Pull Worker')
    parser.add_argument(
        '--api-url',
        default=os.environ.get('STUDIO_API_URL', ''),
        help='URL base del despliegue Vercel (ej: https://dillingher-video-studio.vercel.app)',
    )
    parser.add_argument(
        '--token',
        default=os.environ.get('STUDIO_WORKER_TOKEN', ''),
        help='Token secreto compartido STUDIO_WORKER_TOKEN',
    )
    parser.add_argument(
        '--worker-id',
        default=os.environ.get('STUDIO_WORKER_ID', f'{detect_provider_label()}-{socket.gethostname()[:18]}'),
    )
    parser.add_argument('--poll-seconds', type=float, default=float(os.environ.get('STUDIO_POLL_SECONDS', '4')))
    parser.add_argument(
        '--heartbeat-seconds',
        type=float,
        default=float(os.environ.get('STUDIO_HEARTBEAT_SECONDS', '25')),
    )
    parser.add_argument('--max-jobs', type=int, default=0, help='Detener luego de N trabajos (0 = ilimitado)')
    parser.add_argument('--once', action='store_true', help='Procesar como máximo 1 trabajo y salir')
    parser.add_argument(
        '--wait-for-job-seconds',
        type=float,
        default=float(os.environ.get('STUDIO_WAIT_FOR_JOB_SECONDS', '900')),
        help='Con --once, esperar hasta N segundos a que exista un trabajo real antes de salir',
    )
    parser.add_argument(
        '--ttl-minutes',
        type=int,
        default=DEFAULT_TTL_MINUTES,
        help='Informativo: retención configurada en el servidor',
    )
    args = parser.parse_args()

    if not args.api_url or not args.token:
        sys.stderr.write(
            '[pull-worker] ERROR: Definí STUDIO_API_URL y STUDIO_WORKER_TOKEN '
            '(o pasá --api-url y --token).\n'
        )
        return 2

    runtime = is_facefusion_runtime_ready()
    gpu_name = detect_gpu_name()
    sys.stderr.write(
        f'[pull-worker] Iniciando worker_id={args.worker_id} api={args.api_url} '
        f'provider={runtime.get("executionProvider")} gpu={gpu_name or "none"} '
        f'ff_ready={runtime.get("facefusionEntryExists") and runtime.get("pythonDepsReady") and runtime.get("contentAnalyserIntact")} ffmpeg={runtime.get("ffmpegAvailable")} '
        f'content_analyser_crc={runtime.get("contentAnalyserHash")}\n'
    )
    if not runtime.get('contentAnalyserIntact', True):
        sys.stderr.write('[pull-worker] ABORTADO: content_analyser.py no coincide con el CRC oficial.\n')
        return 3

    client = StudioPullClient(args.api_url, args.token, args.worker_id)
    stopping = threading.Event()

    def handle_sig(_sig: int, _frame: Any) -> None:
        sys.stderr.write('[pull-worker] Recibida señal de cierre; finalizando con seguridad...\n')
        stopping.set()

    signal.signal(signal.SIGINT, handle_sig)
    signal.signal(signal.SIGTERM, handle_sig)

    last_hb = 0.0
    processed = 0
    limit = 1 if args.once else args.max_jobs
    wait_deadline = time.monotonic() + max(0.0, args.wait_for_job_seconds)

    while not stopping.is_set():
        now = time.monotonic()
        if now - last_hb >= args.heartbeat_seconds:
            try:
                client.heartbeat(runtime, gpu_name, status='ready')
                last_hb = now
            except (HTTPError, URLError, Exception) as exc:
                sys.stderr.write(f'[pull-worker] Error heartbeat: {exc}\n')
                stopping.wait(min(15.0, args.poll_seconds * 2))
                continue

        try:
            job = client.claim()
        except HTTPError as exc:
            body = exc.read().decode('utf-8', errors='replace')[:240]
            sys.stderr.write(f'[pull-worker] Error claim HTTP {exc.code}: {body}\n')
            stopping.wait(min(20.0, args.poll_seconds * 2))
            continue
        except Exception as exc:
            sys.stderr.write(f'[pull-worker] Error claim: {exc}\n')
            stopping.wait(args.poll_seconds)
            continue

        if job:
            sys.stderr.write(f'[pull-worker] Trabajo reclamado: {job.get("id")}\n')
            process_claimed_job(client, job, runtime, gpu_name)
            last_hb = time.monotonic()
            processed += 1
            if limit > 0 and processed >= limit:
                break
        else:
            if args.once:
                if time.monotonic() >= wait_deadline:
                    sys.stderr.write(
                        '[pull-worker] Sin trabajos pendientes dentro de la ventana de espera (--once).\n'
                    )
                    break
                stopping.wait(args.poll_seconds)
                continue
            stopping.wait(args.poll_seconds)

    sys.stderr.write(f'[pull-worker] Finalizado. Trabajos procesados: {processed}\n')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
