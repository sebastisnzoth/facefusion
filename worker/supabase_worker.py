#!/usr/bin/env python3
"""Pull-based external FaceFusion worker for Supabase Free + Colab/Kaggle T4 (USD 0).

Security & ToS advantages:
- Requires NO inbound public tunnel (no ngrok/bore daemon exposed).
- Pulls only validated `en_cola` jobs via atomic RPC `claim_next_studio_job`.
- Downloads source media privately using SUPABASE_SERVICE_ROLE_KEY (server-side only).
- Emits real stage transitions & tqdm frame counts to `studio_jobs` + `studio_job_events`.
- Immediately deletes source photo/video/audio from BOTH local disk AND Supabase Storage
  once rendering finishes (or fails).
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from worker.facefusion_runner import detect_execution_provider, is_facefusion_runtime_ready, run_studio_pipeline


def iso_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')


def detect_gpu_name() -> Optional[str]:
    smi = shutil.which('nvidia-smi')
    if not smi:
        return None
    try:
        out = subprocess.check_output(
            [smi, '--query-gpu=name', '--format=csv,noheader'],
            text=True,
            timeout=5,
        ).strip()
        return out.splitlines()[0].strip() if out else None
    except Exception:
        return None


class SupabaseClient:
    def __init__(self, url: str, service_key: str, bucket: str) -> None:
        self.url = url.rstrip('/')
        self.service_key = service_key
        self.bucket = bucket

    def _headers(self, extra: Optional[Dict[str, str]] = None) -> Dict[str, str]:
        h = {
            'apikey': self.service_key,
            'Authorization': f'Bearer {self.service_key}',
            'Content-Type': 'application/json',
        }
        if extra:
            h.update(extra)
        return h

    def request_json(
        self,
        method: str,
        path: str,
        body: Optional[Any] = None,
        extra_headers: Optional[Dict[str, str]] = None,
    ) -> Any:
        data = json.dumps(body).encode('utf-8') if body is not None else None
        req = urllib.request.Request(
            f'{self.url}{path}',
            data=data,
            headers=self._headers(extra_headers),
            method=method,
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read().decode('utf-8')
            return json.loads(raw) if raw else None

    def heartbeat(self, worker_id: str, device: str, gpu_name: Optional[str], status: str) -> None:
        self.request_json(
            'POST',
            '/rest/v1/studio_workers',
            body={
                'id': worker_id,
                'device': device,
                'gpu_name': gpu_name,
                'status': status,
                'last_heartbeat_at': iso_now(),
            },
            extra_headers={'Prefer': 'resolution=merge-duplicates,return=minimal'},
        )

    def claim_next_job(self, worker_id: str) -> Optional[Dict[str, Any]]:
        rows = self.request_json(
            'POST',
            '/rest/v1/rpc/claim_next_studio_job',
            body={'p_worker_id': worker_id},
        )
        if isinstance(rows, list) and rows:
            return rows[0]
        if isinstance(rows, dict) and rows.get('id'):
            return rows
        return None

    def update_job(self, job_id: str, patch: Dict[str, Any]) -> None:
        patch['updated_at'] = iso_now()
        self.request_json(
            'PATCH',
            f'/rest/v1/studio_jobs?id=eq.{urllib.parse.quote(job_id)}',
            body=patch,
            extra_headers={'Prefer': 'return=minimal'},
        )

    def add_event(
        self,
        job_id: str,
        *,
        level: str,
        status: str,
        progress: int,
        message: str,
        source: str,
    ) -> None:
        self.request_json(
            'POST',
            '/rest/v1/studio_job_events',
            body={
                'job_id': job_id,
                'level': level,
                'status': status,
                'progress': max(0, min(100, int(progress))),
                'message': message,
                'source': source,
            },
            extra_headers={'Prefer': 'return=minimal'},
        )

    def download_object(self, object_path: str, dest: Path) -> None:
        encoded_bucket = urllib.parse.quote(self.bucket, safe='')
        encoded_path = urllib.parse.quote(object_path, safe='/')
        req = urllib.request.Request(
            f'{self.url}/storage/v1/object/{encoded_bucket}/{encoded_path}',
            headers={
                'apikey': self.service_key,
                'Authorization': f'Bearer {self.service_key}',
            },
            method='GET',
        )
        with urllib.request.urlopen(req, timeout=180) as resp, dest.open('wb') as out:
            shutil.copyfileobj(resp, out, length=256 * 1024)
        os.chmod(dest, 0o600)

    def upload_object(self, object_path: str, src: Path, content_type: str = 'video/mp4') -> None:
        encoded_bucket = urllib.parse.quote(self.bucket, safe='')
        encoded_path = urllib.parse.quote(object_path, safe='/')
        size = src.stat().st_size
        with src.open('rb') as handle:
            req = urllib.request.Request(
                f'{self.url}/storage/v1/object/{encoded_bucket}/{encoded_path}',
                data=handle.read(),
                headers={
                    'apikey': self.service_key,
                    'Authorization': f'Bearer {self.service_key}',
                    'Content-Type': content_type,
                    'Content-Length': str(size),
                    'x-upsert': 'true',
                },
                method='POST',
            )
            with urllib.request.urlopen(req, timeout=300):
                pass

    def delete_objects(self, paths: List[str]) -> None:
        valid = [p for p in paths if p]
        if not valid:
            return
        encoded_bucket = urllib.parse.quote(self.bucket, safe='')
        self.request_json(
            'DELETE',
            f'/storage/v1/object/{encoded_bucket}',
            body={'prefixes': valid},
        )


def process_claimed_job(client: SupabaseClient, worker_id: str, job: Dict[str, Any]) -> None:
    job_id = str(job['id'])
    config = job.get('config') or {}
    photo_obj = job.get('photo_path')
    video_obj = job.get('video_path')
    audio_obj = job.get('audio_path')
    output_obj = f'jobs/{job_id}/output_master.mp4'

    sandbox = Path(tempfile.mkdtemp(prefix=f'dillingher_job_{job_id[:8]}_'))
    os.chmod(sandbox, 0o700)
    try:
        video_local = sandbox / 'target_video.mp4'
        client.download_object(video_obj, video_local)

        photo_local: Optional[Path] = None
        if photo_obj:
            ext = photo_obj.rsplit('.', 1)[-1] if '.' in photo_obj else 'jpg'
            photo_local = sandbox / f'source_photo.{ext}'
            client.download_object(photo_obj, photo_local)

        audio_local: Optional[Path] = None
        if audio_obj:
            ext = audio_obj.rsplit('.', 1)[-1] if '.' in audio_obj else 'mp3'
            audio_local = sandbox / f'source_audio.{ext}'
            client.download_object(audio_obj, audio_local)

        output_local = sandbox / 'output_master.mp4'
        last_sent = 0.0

        def on_progress(
            stage: str,
            pct: int,
            detail: str,
            cur: Optional[int],
            total: Optional[int],
            level: str,
        ) -> None:
            nonlocal last_sent
            now_t = time.monotonic()
            force = pct in (18, 25, 28, 58, 85, 100) or level == 'error'
            if not force and now_t - last_sent < 1.5:
                return
            last_sent = now_t
            patch: Dict[str, Any] = {
                'status': stage,
                'progress': pct,
                'current_step_detail': detail,
                'worker_id': worker_id,
            }
            if cur is not None:
                patch['frame_current'] = cur
            if total is not None:
                patch['frame_total'] = total
            client.update_job(job_id, patch)
            client.add_event(
                job_id,
                level=level,
                status=stage,
                progress=pct,
                message=detail,
                source=worker_id,
            )

        result = run_studio_pipeline(
            video_path=video_local,
            photo_path=photo_local,
            audio_path=audio_local,
            output_mp4_path=output_local,
            config=config,
            on_progress=on_progress,
        )

        client.upload_object(output_obj, output_local, 'video/mp4')
        # Delete artist source files from private bucket immediately after output upload
        client.delete_objects([p for p in (photo_obj, video_obj, audio_obj) if p])

        client.update_job(
            job_id,
            {
                'status': 'completado',
                'progress': 100,
                'current_step_detail': (
                    f'Completado ({result.width}×{result.height}, {result.duration_sec:.2f}s, '
                    f'{result.size_bytes / (1024 * 1024):.2f} MB). Archivos de entrada eliminados.'
                ),
                'output_path': output_obj,
                'output_size_bytes': result.size_bytes,
                'output_duration_sec': result.duration_sec,
                'photo_path': None,
                'audio_path': None,
                'worker_id': worker_id,
            },
        )
    except Exception as exc:
        msg = str(exc) or 'Error inesperado en worker de FaceFusion.'
        try:
            client.delete_objects([p for p in (photo_obj, video_obj, audio_obj) if p])
        except Exception:
            pass
        client.update_job(
            job_id,
            {
                'status': 'error',
                'error_code': 'PIPELINE_ERROR',
                'error_message': msg,
                'current_step_detail': msg,
                'worker_id': worker_id,
            },
        )
        client.add_event(
            job_id,
            level='error',
            status='error',
            progress=0,
            message=msg,
            source=worker_id,
        )
    finally:
        shutil.rmtree(sandbox, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(description='DILLINGHER AI Video Studio — Supabase Pull Worker')
    parser.add_argument('--poll-seconds', type=float, default=4.0)
    parser.add_argument('--once', action='store_true', help='Process at most one job and exit.')
    parser.add_argument('--worker-id', default=f'ff-{socket.gethostname()[:18]}')
    args = parser.parse_args()

    url = os.environ.get('SUPABASE_URL', '').strip()
    key = os.environ.get('SUPABASE_SERVICE_ROLE_KEY', '').strip()
    bucket = os.environ.get('SUPABASE_STORAGE_BUCKET', 'studio-temp').strip() or 'studio-temp'
    if not url or not key:
        sys.stderr.write('Error: definí SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY en el entorno.\n')
        return 2

    runtime = is_facefusion_runtime_ready()
    if not runtime['contentAnalyserIntact']:
        sys.stderr.write('Error crítico: content_analyser fue modificado. Abortando.\n')
        return 3

    device = detect_execution_provider()
    gpu_name = detect_gpu_name()
    client = SupabaseClient(url, key, bucket)

    sys.stderr.write(
        f'[{args.worker_id}] Worker iniciado (device={device}, gpu={gpu_name or "none"}, bucket={bucket})\n'
    )
    last_hb = 0.0
    while True:
        now_t = time.monotonic()
        if now_t - last_hb >= 25.0:
            try:
                client.heartbeat(args.worker_id, device, gpu_name, 'ready')
                last_hb = now_t
            except Exception as exc:
                sys.stderr.write(f'[{args.worker_id}] Heartbeat falló: {exc}\n')

        try:
            job = client.claim_next_job(args.worker_id)
        except Exception as exc:
            sys.stderr.write(f'[{args.worker_id}] Error consultando cola: {exc}\n')
            if args.once:
                return 1
            time.sleep(args.poll_seconds)
            continue

        if job:
            sys.stderr.write(f'[{args.worker_id}] Procesando trabajo {job["id"]}...\n')
            client.heartbeat(args.worker_id, device, gpu_name, 'busy')
            process_claimed_job(client, args.worker_id, job)
            client.heartbeat(args.worker_id, device, gpu_name, 'ready')
            last_hb = time.monotonic()
            if args.once:
                return 0
        elif args.once:
            sys.stderr.write(f'[{args.worker_id}] Cola vacía.\n')
            return 0
        else:
            time.sleep(args.poll_seconds)


if __name__ == '__main__':
    raise SystemExit(main())
