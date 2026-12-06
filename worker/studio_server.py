#!/usr/bin/env python3
"""Lightweight private HTTP worker server for DILLINGHER AI Video Studio.

Uses Python standard library only (zero extra packages beyond FaceFusion itself).
Ideal for:
- Local artist workstation (127.0.0.1:8787 proxied by Vite /api)
- Hugging Face Spaces free CPU Basic (Docker)
- Remote free/self-hosted GPU backend behind Vercel's STUDIO_WORKER_URL proxy
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import os
import queue
import re
import secrets
import shutil
import signal
import socket
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib.parse import parse_qs, unquote, urlparse

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from worker.config import (
    ALLOWED_EXTENSIONS,
    DEFAULT_DATA_DIR,
    DEFAULT_TTL_MINUTES,
    MAX_BYTES,
)
from worker.facefusion_runner import is_facefusion_runtime_ready, run_studio_pipeline
from worker.job_store import PrivateJobStore, iso_utc, utc_now
from worker.validation import (
    is_valid_job_id,
    parse_job_payload,
    safe_equal,
    sanitize_filename,
    validate_file_on_disk,
    validate_magic_bytes,
)

CHUNK_SIZE = 256 * 1024
MAX_CHUNKS_PER_UPLOAD = 128
UPLOAD_ID_RE = re.compile(r'^[a-zA-Z0-9_-]{8,64}$')
SHA256_HEX_RE = re.compile(r'^[0-9a-fA-F]{64}$')
RANGE_RE = re.compile(r'^bytes=(\d*)-(\d*)$')


def verify_direct_signature(
    server_token: Optional[str],
    action: str,
    job_id: str,
    kind: str,
    exp_str: str,
    sig: str,
) -> bool:
    if not server_token or not exp_str or not sig:
        return False
    try:
        exp = int(exp_str)
    except ValueError:
        return False
    if exp < int(time.time()):
        return False
    msg = f'{action}:{job_id}:{kind}:{exp}'.encode('utf-8')
    digest = hmac.new(server_token.encode('utf-8'), msg, hashlib.sha256).digest()
    expected = base64.urlsafe_b64encode(digest).decode('ascii').rstrip('=')
    return safe_equal(sig.strip(), expected)


class StudioWorkerApp:
    def __init__(
        self,
        data_dir: Path,
        ttl_minutes: int,
        server_token: Optional[str] = None,
        access_pin: Optional[str] = None,
        worker_id: Optional[str] = None,
        cors_origins: Optional[List[str]] = None,
    ) -> None:
        self.store = PrivateJobStore(data_dir, ttl_minutes=ttl_minutes)
        self.server_token = server_token.strip() if server_token and server_token.strip() else None
        self.access_pin = access_pin.strip() if access_pin and access_pin.strip() else None
        self.worker_id = worker_id or f'local-{socket.gethostname()[:24]}'
        self.cors_origins = [o.strip().rstrip('/') for o in (cors_origins or []) if o.strip()]
        self.ttl_minutes = ttl_minutes
        self.runtime = is_facefusion_runtime_ready()
        self.job_queue: 'queue.Queue[str]' = queue.Queue()
        self._stop_event = threading.Event()
        self._worker_thread = threading.Thread(target=self._worker_loop, name='ff-worker', daemon=True)
        self._sweeper_thread = threading.Thread(target=self._sweeper_loop, name='ttl-sweeper', daemon=True)

    def start(self) -> None:
        self._worker_thread.start()
        self._sweeper_thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        try:
            self.job_queue.put_nowait('__STOP__')
        except Exception:
            pass

    def _sweeper_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                self.store.cleanup_expired()
            except Exception:
                pass
            self._stop_event.wait(60.0)

    def _worker_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                job_id = self.job_queue.get(timeout=1.0)
            except queue.Empty:
                continue
            if job_id == '__STOP__':
                break
            try:
                self._process_job(job_id)
            finally:
                self.job_queue.task_done()

    def _process_job(self, job_id: str) -> None:
        row = self.store.get_job_row(job_id)
        if not row or row['status'] != 'en_cola':
            return

        config = json.loads(row['config_json'])
        photo_path = Path(row['photo_path']) if row['photo_path'] else None
        video_path = Path(row['video_path']) if row['video_path'] else None
        audio_path = Path(row['audio_path']) if row['audio_path'] else None
        output_path = self.store.save_file_path(job_id, 'output', 'mp4')

        if not video_path or not video_path.is_file():
            self.store.update_state(
                job_id,
                status='error',
                progress=0,
                detail='Video MP4 objetivo no encontrado en almacenamiento privado.',
                level='error',
                worker_id=self.worker_id,
                error_code='MISSING_VIDEO',
                error_message='Video MP4 objetivo no encontrado en almacenamiento privado.',
            )
            return

        def on_progress(
            stage: str,
            pct: int,
            detail: str,
            cur: Optional[int],
            total: Optional[int],
            level: str,
        ) -> None:
            self.store.update_state(
                job_id,
                status=stage,
                progress=pct,
                detail=detail,
                level=level,
                frame_current=cur,
                frame_total=total,
                worker_id=self.worker_id,
            )

        try:
            result = run_studio_pipeline(
                video_path=video_path,
                photo_path=photo_path,
                audio_path=audio_path,
                output_mp4_path=output_path,
                config=config,
                on_progress=on_progress,
            )
            os.chmod(output_path, 0o600)
            purged = self.store.purge_source_inputs(job_id)
            self.store.update_state(
                job_id,
                status='completado',
                progress=100,
                detail=(
                    f'Completado ({result.width}×{result.height}, {result.duration_sec:.2f}s, '
                    f'{result.size_bytes / (1024 * 1024):.2f} MB). '
                    f'{purged} archivo(s) de entrada eliminados automáticamente.'
                ),
                level='info',
                worker_id=self.worker_id,
                output_path=output_path,
                output_size_bytes=result.size_bytes,
                output_duration_sec=result.duration_sec,
            )
        except Exception as exc:
            message = str(exc) or 'Error inesperado durante la ejecución de FaceFusion.'
            self.store.update_state(
                job_id,
                status='error',
                progress=0,
                detail=message,
                level='error',
                worker_id=self.worker_id,
                error_code='PIPELINE_ERROR',
                error_message=message,
            )
            # Also remove source inputs on error to minimize retention of personal files
            self.store.purge_source_inputs(job_id)

    def health_payload(self) -> Dict[str, Any]:
        self.store.cleanup_expired()
        self.runtime = is_facefusion_runtime_ready()
        ready = bool(
            self.runtime['facefusionEntryExists']
            and self.runtime['contentAnalyserIntact']
            and self.runtime['ffmpegAvailable']
            and self.runtime['ffprobeAvailable']
            and self.runtime['pythonDepsReady']
        )
        blockers = []
        if not self.runtime['contentAnalyserIntact']:
            blockers.append('Integridad de facefusion/content_analyser.py alterada.')
        if not self.runtime['ffmpegAvailable'] or not self.runtime['ffprobeAvailable']:
            blockers.append('FFmpeg/FFprobe no disponibles en PATH de este worker.')
        if not self.runtime['pythonDepsReady']:
            missing = ', '.join(self.runtime['missingPythonPackages'])
            blockers.append(
                f'Faltan dependencias Python de FaceFusion ({missing}). Ejecutá: python install.py default --skip-conda'
            )

        return {
            'service': 'dillingher-ai-video-studio',
            'timestamp': iso_utc(utc_now()),
            'environment': 'worker-http',
            'mode': 'worker_http',
            'configured': True,
            'storageReady': True,
            'workersOnline': 1 if ready else 0,
            'workers': [
                {
                    'id': self.worker_id,
                    'device': self.runtime['executionProvider'],
                    'status': 'ready' if ready else 'missing_dependencies',
                    'last_heartbeat_at': iso_utc(utc_now()),
                    'facefusionAvailable': self.runtime['pythonDepsReady'],
                    'ffmpegAvailable': self.runtime['ffmpegAvailable'],
                }
            ],
            'engineStatus': 'online' if ready else 'error',
            'pinRequired': bool(self.access_pin),
            'ttlMinutes': self.ttl_minutes,
            'costTier': 'USD 0 (Worker propio / gratuito)',
            'limits': {
                'photoMaxMb': MAX_BYTES['photo'] // (1024 * 1024),
                'videoMaxMb': MAX_BYTES['video'] // (1024 * 1024),
                'audioMaxMb': MAX_BYTES['audio'] // (1024 * 1024),
                'vercelProxyMaxMb': 4.2,
            },
            'safetyControls': {
                'facefusionContentAnalyserIntact': self.runtime['contentAnalyserIntact'],
                'privateTemporaryStorage': True,
                'automaticCleanupEnabled': True,
                'simulatedStatesDisabled': True,
            },
            'queueDepth': self.job_queue.qsize(),
            'blockers': blockers,
        }


def make_handler(app: StudioWorkerApp):
    class StudioRequestHandler(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def log_message(self, format: str, *args: Any) -> None:
            ts = time.strftime('%H:%M:%S')
            sys.stderr.write(f'[{ts}] [studio-worker] {format % args}\n')

        def _send_cors_headers(self) -> None:
            origin = self.headers.get('Origin', '').strip().rstrip('/')
            if origin and origin in app.cors_origins:
                self.send_header('Access-Control-Allow-Origin', origin)
                self.send_header('Vary', 'Origin')
                self.send_header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
                self.send_header(
                    'Access-Control-Allow-Headers',
                    'Authorization, Content-Type, X-Job-Token, X-Studio-Pin, X-File-Name, '
                    'X-Upload-Id, X-Chunk-Index, X-Total-Chunks, X-Chunk-Sha256, Range',
                )
                self.send_header(
                    'Access-Control-Expose-Headers',
                    'Content-Disposition, Content-Length, Content-Range, Accept-Ranges',
                )
                self.send_header('Access-Control-Max-Age', '600')

        def do_OPTIONS(self) -> None:
            self.send_response(HTTPStatus.NO_CONTENT)
            self._send_cors_headers()
            self.send_header('Content-Length', '0')
            self.end_headers()

        def _send_json(self, status: int, data: Dict[str, Any]) -> None:
            raw = json.dumps(data, ensure_ascii=False).encode('utf-8')
            self.send_response(status)
            self._send_cors_headers()
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(raw)))
            self.send_header('Cache-Control', 'no-store, no-cache, must-revalidate, private')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.end_headers()
            self.wfile.write(raw)

        def _check_server_auth(self, allow_direct_action: Optional[str] = None, job_id: str = '', kind: str = '', qs: Optional[Dict[str, List[str]]] = None) -> bool:
            if not app.server_token:
                return True
            auth = self.headers.get('Authorization', '')
            if auth.startswith('Bearer ') and safe_equal(auth[7:].strip(), app.server_token):
                return True
            if allow_direct_action and qs:
                exp = (qs.get('exp') or [''])[0]
                sig = (qs.get('sig') or [''])[0]
                if verify_direct_signature(app.server_token, allow_direct_action, job_id, kind, exp, sig):
                    return True
            self._send_json(HTTPStatus.UNAUTHORIZED, {'error': 'Token o firma de servidor inválida o ausente.'})
            return False

        def _job_token(self) -> Optional[str]:
            tok = self.headers.get('X-Job-Token', '').strip()
            if tok:
                return tok
            if not app.server_token:
                auth = self.headers.get('Authorization', '')
                if auth.startswith('Bearer '):
                    return auth[7:].strip()
            return None

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path.rstrip('/') or '/'

            if path == '/api/health':
                if not self._check_server_auth():
                    return
                self._send_json(HTTPStatus.OK, app.health_payload())
                return

            parts = [p for p in path.split('/') if p]
            # GET /api/jobs/:id
            if len(parts) == 3 and parts[0] == 'api' and parts[1] == 'jobs':
                if not self._check_server_auth():
                    return
                job_id = parts[2]
                _, code, err = app.store.authorize(job_id, self._job_token())
                if err:
                    self._send_json(code, {'error': err})
                    return
                view = app.store.get_public_job_view(job_id)
                if not view:
                    self._send_json(HTTPStatus.NOT_FOUND, {'error': 'Trabajo no encontrado.'})
                    return
                self._send_json(HTTPStatus.OK, view)
                return

            # GET /api/jobs/:id/download (supports HTTP Range + optional HMAC-signed direct transfer)
            if len(parts) == 4 and parts[0] == 'api' and parts[1] == 'jobs' and parts[3] == 'download':
                job_id = parts[2]
                qs = parse_qs(parsed.query)
                if not self._check_server_auth(allow_direct_action='download', job_id=job_id, kind='output', qs=qs):
                    return
                row, code, err = app.store.authorize(job_id, self._job_token())
                if err or not row:
                    self._send_json(code, {'error': err or 'No autorizado.'})
                    return
                out_str = row.get('output_path')
                out_path = Path(out_str) if out_str else None
                if row['status'] != 'completado' or not out_path or not out_path.is_file():
                    self._send_json(
                        HTTPStatus.CONFLICT,
                        {'error': 'El video MP4 aún no está listo o ya fue eliminado.'},
                    )
                    return
                size = out_path.stat().st_size
                filename = f'dillingher-studio-{job_id[:8]}.mp4'
                range_header = self.headers.get('Range', '').strip()
                start = 0
                end = size - 1
                partial = False
                if range_header and size > 0:
                    m = RANGE_RE.match(range_header)
                    if m:
                        s_raw, e_raw = m.group(1), m.group(2)
                        if s_raw and e_raw:
                            start, end = int(s_raw), min(size - 1, int(e_raw))
                        elif s_raw:
                            start, end = int(s_raw), size - 1
                        elif e_raw:
                            suffix = int(e_raw)
                            start, end = max(0, size - suffix), size - 1
                        if start > end or start >= size:
                            self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                            self._send_cors_headers()
                            self.send_header('Content-Range', f'bytes */{size}')
                            self.send_header('Content-Length', '0')
                            self.end_headers()
                            return
                        partial = True

                to_send = (end - start + 1) if size > 0 else 0
                self.send_response(HTTPStatus.PARTIAL_CONTENT if partial else HTTPStatus.OK)
                self._send_cors_headers()
                self.send_header('Content-Type', 'video/mp4')
                self.send_header('Accept-Ranges', 'bytes')
                self.send_header('Content-Length', str(to_send))
                if partial:
                    self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
                self.send_header('Content-Disposition', f'attachment; filename="{filename}"')
                self.send_header('Cache-Control', 'no-store, private')
                self.send_header('X-Content-Type-Options', 'nosniff')
                self.end_headers()
                with out_path.open('rb') as handle:
                    handle.seek(start)
                    remaining = to_send
                    while remaining > 0:
                        chunk = handle.read(min(CHUNK_SIZE, remaining))
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        remaining -= len(chunk)
                return

            self._send_json(HTTPStatus.NOT_FOUND, {'error': 'Ruta no encontrada.'})

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path.rstrip('/') or '/'

            if path == '/api/cleanup':
                if not self._check_server_auth():
                    return
                stats = app.store.cleanup_expired()
                self._send_json(
                    HTTPStatus.OK,
                    {'ok': True, 'mode': 'worker_http', 'timestamp': iso_utc(utc_now()), **stats},
                )
                return

            if path == '/api/jobs':
                if not self._check_server_auth():
                    return
                if app.access_pin:
                    provided = self.headers.get('X-Studio-Pin', '').strip()
                    if not safe_equal(provided, app.access_pin):
                        self._send_json(HTTPStatus.UNAUTHORIZED, {'code': 'INVALID_PIN', 'error': 'PIN inválido.'})
                        return
                length = int(self.headers.get('Content-Length') or '0')
                if length <= 0 or length > 128 * 1024:
                    self._send_json(HTTPStatus.BAD_REQUEST, {'error': 'Cuerpo JSON inválido o excesivo.'})
                    return
                try:
                    payload = json.loads(self.rfile.read(length).decode('utf-8'))
                except Exception:
                    self._send_json(HTTPStatus.BAD_REQUEST, {'error': 'JSON malformado.'})
                    return

                parsed_cfg, err = parse_job_payload(payload)
                if err or not parsed_cfg:
                    self._send_json(HTTPStatus.BAD_REQUEST, {'code': 'VALIDATION_ERROR', 'status': 'error', 'error': err})
                    return

                created = app.store.create_job(parsed_cfg)
                job_id = created['id']
                files_meta = parsed_cfg.get('files') or {}
                uploads: Dict[str, Any] = {
                    'video': {
                        'url': f'/api/jobs/{job_id}/upload?kind=video',
                        'method': 'PUT',
                        'strategy': 'api_proxy',
                        'contentType': 'video/mp4',
                    }
                }
                if parsed_cfg['enableFaceSwap'] or files_meta.get('photo'):
                    uploads['photo'] = {
                        'url': f'/api/jobs/{job_id}/upload?kind=photo',
                        'method': 'PUT',
                        'strategy': 'api_proxy',
                        'contentType': 'image/jpeg',
                    }
                if parsed_cfg['enableLipSync'] or files_meta.get('audio'):
                    uploads['audio'] = {
                        'url': f'/api/jobs/{job_id}/upload?kind=audio',
                        'method': 'PUT',
                        'strategy': 'api_proxy',
                        'contentType': 'audio/mpeg',
                    }
                created['uploads'] = uploads
                self._send_json(HTTPStatus.CREATED, created)
                return

            parts = [p for p in path.split('/') if p]
            # POST /api/jobs/:id/start
            if len(parts) == 4 and parts[0] == 'api' and parts[1] == 'jobs' and parts[3] == 'start':
                if not self._check_server_auth():
                    return
                job_id = parts[2]
                row, code, err = app.store.authorize(job_id, self._job_token())
                if err or not row:
                    self._send_json(code, {'error': err or 'No autorizado.'})
                    return
                if row['status'] != 'archivo_recibido':
                    self._send_json(
                        HTTPStatus.CONFLICT,
                        {'error': f"El trabajo ya está en estado '{row['status']}'."},
                    )
                    return

                app.store.update_state(
                    job_id,
                    status='validando_archivos',
                    progress=8,
                    detail='Validando firmas binarias (magic bytes) e integridad de archivos subidos...',
                )
                cfg = json.loads(row['config_json'])
                checks = [('video', row.get('video_path'), True)]
                checks.append(('photo', row.get('photo_path'), bool(cfg.get('enableFaceSwap'))))
                checks.append(('audio', row.get('audio_path'), bool(cfg.get('enableLipSync'))))

                summaries = []
                for kind, path_str, required in checks:
                    if not path_str:
                        if required:
                            msg = f'Falta cargar el archivo requerido: {kind}.'
                            app.store.update_state(
                                job_id,
                                status='error',
                                progress=8,
                                detail=msg,
                                level='error',
                                error_code='MISSING_FILE',
                                error_message=msg,
                            )
                            self._send_json(HTTPStatus.UNPROCESSABLE_ENTITY, {'status': 'error', 'error': msg})
                            return
                        continue
                    p = Path(path_str)
                    magic = validate_file_on_disk(kind, p)
                    if not magic.valid:
                        msg = magic.reason or f'Archivo {kind} inválido.'
                        app.store.update_state(
                            job_id,
                            status='error',
                            progress=8,
                            detail=msg,
                            level='error',
                            error_code='INVALID_MAGIC_BYTES',
                            error_message=msg,
                        )
                        self._send_json(HTTPStatus.UNPROCESSABLE_ENTITY, {'status': 'error', 'error': msg})
                        return
                    summaries.append(f'{kind}: {magic.detected_format} ({p.stat().st_size / (1024 * 1024):.2f} MB)')

                app.store.update_state(
                    job_id,
                    status='en_cola',
                    progress=12,
                    detail=f"Validación superada ({' · '.join(summaries)}). En cola para FaceFusion.",
                )
                app.job_queue.put(job_id)
                view = app.store.get_public_job_view(job_id)
                self._send_json(HTTPStatus.OK, view or {'id': job_id, 'status': 'en_cola'})
                return

            self._send_json(HTTPStatus.NOT_FOUND, {'error': 'Ruta no encontrada.'})

        def do_PUT(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path.rstrip('/')
            parts = [p for p in path.split('/') if p]

            # PUT /api/jobs/:id/upload?kind=photo|video|audio
            # Supports both single atomic upload and authenticated 3.5 MB chunked upload
            # (X-Upload-Id / X-Chunk-Index / X-Total-Chunks / X-Chunk-Sha256), plus optional HMAC direct URL.
            if len(parts) == 4 and parts[0] == 'api' and parts[1] == 'jobs' and parts[3] == 'upload':
                job_id = parts[2]
                qs = parse_qs(parsed.query)
                kind = (qs.get('kind') or [''])[0]
                if not self._check_server_auth(allow_direct_action='upload', job_id=job_id, kind=kind, qs=qs):
                    return
                if not is_valid_job_id(job_id):
                    self._send_json(HTTPStatus.BAD_REQUEST, {'error': 'ID de trabajo inválido.'})
                    return
                row, code, err = app.store.authorize(job_id, self._job_token())
                if err or not row:
                    self._send_json(code, {'error': err or 'No autorizado.'})
                    return
                if row['status'] != 'archivo_recibido':
                    self._send_json(HTTPStatus.CONFLICT, {'error': 'El trabajo ya no acepta cargas.'})
                    return

                if kind not in ALLOWED_EXTENSIONS:
                    self._send_json(HTTPStatus.BAD_REQUEST, {'error': 'Parámetro kind inválido (photo, video, audio).'})
                    return

                raw_name = unquote(self.headers.get('X-File-Name') or f'{kind}.bin')
                clean_name = sanitize_filename(raw_name, f'{kind}.bin')
                ext = clean_name.rsplit('.', 1)[-1].lower() if '.' in clean_name else ''
                if ext not in ALLOWED_EXTENSIONS[kind]:
                    ext = sorted(ALLOWED_EXTENSIONS[kind])[0]

                content_len = int(self.headers.get('Content-Length') or '0')
                max_b = MAX_BYTES[kind]
                if content_len <= 0:
                    self._send_json(HTTPStatus.BAD_REQUEST, {'error': 'El archivo está vacío (0 bytes).'})
                    return
                if content_len > max_b:
                    self._send_json(
                        HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                        {'error': f'Archivo demasiado grande (máx. {max_b // (1024 * 1024)} MB).'},
                    )
                    return

                raw_upload_id = self.headers.get('X-Upload-Id')
                raw_chunk_idx = self.headers.get('X-Chunk-Index')
                raw_chunk_tot = self.headers.get('X-Total-Chunks')
                raw_chunk_sha = self.headers.get('X-Chunk-Sha256')
                expected_sha: Optional[str] = None
                if raw_chunk_sha is not None:
                    if not SHA256_HEX_RE.match(raw_chunk_sha.strip()):
                        self._send_json(HTTPStatus.BAD_REQUEST, {'error': 'Encabezado X-Chunk-Sha256 inválido.'})
                        return
                    expected_sha = raw_chunk_sha.strip().lower()

                is_chunked = any(v is not None for v in (raw_upload_id, raw_chunk_idx, raw_chunk_tot))
                dest = app.store.save_file_path(job_id, kind, ext)

                if is_chunked:
                    upload_id = (raw_upload_id or '').strip()
                    if not UPLOAD_ID_RE.match(upload_id):
                        self._send_json(HTTPStatus.BAD_REQUEST, {'error': 'X-Upload-Id inválido.'})
                        return
                    try:
                        chunk_idx = int((raw_chunk_idx or '').strip())
                        total_chunks = int((raw_chunk_tot or '').strip())
                    except ValueError:
                        self._send_json(HTTPStatus.BAD_REQUEST, {'error': 'X-Chunk-Index / X-Total-Chunks inválidos.'})
                        return
                    if total_chunks < 1 or total_chunks > MAX_CHUNKS_PER_UPLOAD or not (0 <= chunk_idx < total_chunks):
                        self._send_json(HTTPStatus.BAD_REQUEST, {'error': 'Índices de fragmento fuera de rango.'})
                        return

                    chunk_dir = dest.parent / f'.chunks_{kind}_{upload_id}'
                    chunk_dir.mkdir(parents=True, exist_ok=True)
                    os.chmod(chunk_dir, 0o700)
                    part_path = chunk_dir / f'{chunk_idx:05d}.part'
                    tmp_part = chunk_dir / f'.{chunk_idx:05d}.{secrets.token_hex(4)}.tmp'

                    hasher = hashlib.sha256()
                    header_buf = bytearray()
                    written = 0
                    remaining = content_len
                    try:
                        with tmp_part.open('wb') as handle:
                            while remaining > 0:
                                chunk = self.rfile.read(min(CHUNK_SIZE, remaining))
                                if not chunk:
                                    break
                                hasher.update(chunk)
                                if len(header_buf) < 32:
                                    header_buf.extend(chunk[: 32 - len(header_buf)])
                                handle.write(chunk)
                                written += len(chunk)
                                remaining -= len(chunk)
                        os.chmod(tmp_part, 0o600)
                    except Exception as exc:
                        tmp_part.unlink(missing_ok=True)
                        self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {'error': f'Error guardando fragmento: {exc}'})
                        return

                    if expected_sha and hasher.hexdigest() != expected_sha:
                        tmp_part.unlink(missing_ok=True)
                        self._send_json(
                            HTTPStatus.UNPROCESSABLE_ENTITY,
                            {
                                'code': 'CHUNK_HASH_MISMATCH',
                                'error': f'Integridad SHA-256 fallida en fragmento {chunk_idx + 1}/{total_chunks}.',
                            },
                        )
                        return

                    if chunk_idx == 0:
                        magic0 = validate_magic_bytes(kind, bytes(header_buf))
                        if not magic0.valid:
                            tmp_part.unlink(missing_ok=True)
                            shutil.rmtree(chunk_dir, ignore_errors=True)
                            self._send_json(
                                HTTPStatus.UNPROCESSABLE_ENTITY,
                                {'code': 'INVALID_MAGIC_BYTES', 'error': magic0.reason or 'Firma binaria inválida.'},
                            )
                            return

                    os.replace(tmp_part, part_path)

                    # Reassemble atomically once all chunks have arrived
                    expected_parts = [chunk_dir / f'{i:05d}.part' for i in range(total_chunks)]
                    if not all(p.is_file() for p in expected_parts):
                        self._send_json(
                            HTTPStatus.OK,
                            {
                                'uploaded': False,
                                'partial': True,
                                'kind': kind,
                                'chunkIndex': chunk_idx,
                                'totalChunks': total_chunks,
                                'chunkBytes': written,
                            },
                        )
                        return

                    total_size = sum(p.stat().st_size for p in expected_parts)
                    if total_size > max_b:
                        shutil.rmtree(chunk_dir, ignore_errors=True)
                        self._send_json(
                            HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                            {'error': f'Archivo ensamblado excede el límite ({max_b // (1024 * 1024)} MB).'},
                        )
                        return

                    tmp_dest = dest.parent / f'.{dest.name}.{secrets.token_hex(6)}.part'
                    try:
                        with tmp_dest.open('wb') as out_handle:
                            for p in expected_parts:
                                with p.open('rb') as in_handle:
                                    shutil.copyfileobj(in_handle, out_handle, CHUNK_SIZE)
                        os.chmod(tmp_dest, 0o600)
                    except Exception as exc:
                        tmp_dest.unlink(missing_ok=True)
                        shutil.rmtree(chunk_dir, ignore_errors=True)
                        self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {'error': f'Error ensamblando archivo: {exc}'})
                        return
                    finally:
                        shutil.rmtree(chunk_dir, ignore_errors=True)

                    magic_full = validate_file_on_disk(kind, tmp_dest)
                    if not magic_full.valid:
                        tmp_dest.unlink(missing_ok=True)
                        self._send_json(
                            HTTPStatus.UNPROCESSABLE_ENTITY,
                            {'code': 'INVALID_MAGIC_BYTES', 'error': magic_full.reason or 'Firma binaria inválida.'},
                        )
                        return

                    os.replace(tmp_dest, dest)
                    os.chmod(dest, 0o600)
                    app.store.record_uploaded_file(
                        job_id,
                        kind,
                        dest,
                        f'Archivo recibido en {total_chunks} fragmentos ({kind}): {clean_name} '
                        f'[{magic_full.detected_format}, {total_size / (1024 * 1024):.2f} MB].',
                    )
                    self._send_json(
                        HTTPStatus.OK,
                        {
                            'uploaded': True,
                            'partial': False,
                            'kind': kind,
                            'bytes': total_size,
                            'chunks': total_chunks,
                            'detectedFormat': magic_full.detected_format,
                        },
                    )
                    return

                # Single-request atomic upload
                tmp_dest = dest.parent / f'.{dest.name}.{secrets.token_hex(6)}.part'
                remaining = content_len
                hasher = hashlib.sha256()
                header_buf = bytearray()
                written = 0
                try:
                    with tmp_dest.open('wb') as handle:
                        while remaining > 0:
                            chunk = self.rfile.read(min(CHUNK_SIZE, remaining))
                            if not chunk:
                                break
                            hasher.update(chunk)
                            if len(header_buf) < 32:
                                need = 32 - len(header_buf)
                                header_buf.extend(chunk[:need])
                            handle.write(chunk)
                            written += len(chunk)
                            remaining -= len(chunk)
                    os.chmod(tmp_dest, 0o600)
                except Exception as exc:
                    tmp_dest.unlink(missing_ok=True)
                    self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {'error': f'Error guardando archivo: {exc}'})
                    return

                if expected_sha and hasher.hexdigest() != expected_sha:
                    tmp_dest.unlink(missing_ok=True)
                    self._send_json(
                        HTTPStatus.UNPROCESSABLE_ENTITY,
                        {'code': 'CHUNK_HASH_MISMATCH', 'error': 'Integridad SHA-256 fallida.'},
                    )
                    return

                magic = validate_magic_bytes(kind, bytes(header_buf))
                if not magic.valid:
                    tmp_dest.unlink(missing_ok=True)
                    self._send_json(
                        HTTPStatus.UNPROCESSABLE_ENTITY,
                        {'code': 'INVALID_MAGIC_BYTES', 'error': magic.reason or 'Firma binaria inválida.'},
                    )
                    return

                os.replace(tmp_dest, dest)
                os.chmod(dest, 0o600)

                app.store.record_uploaded_file(
                    job_id,
                    kind,
                    dest,
                    f'Archivo recibido ({kind}): {clean_name} [{magic.detected_format}, {written / (1024 * 1024):.2f} MB].',
                )
                self._send_json(
                    HTTPStatus.OK,
                    {
                        'uploaded': True,
                        'kind': kind,
                        'bytes': written,
                        'detectedFormat': magic.detected_format,
                    },
                )
                return

            self._send_json(HTTPStatus.NOT_FOUND, {'error': 'Ruta no encontrada.'})

        def do_DELETE(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path.rstrip('/')
            parts = [p for p in path.split('/') if p]

            if len(parts) == 3 and parts[0] == 'api' and parts[1] == 'jobs':
                if not self._check_server_auth():
                    return
                job_id = parts[2]
                _, code, err = app.store.authorize(job_id, self._job_token())
                if err:
                    self._send_json(code, {'error': err})
                    return
                removed = app.store.delete_job(job_id)
                self._send_json(
                    HTTPStatus.OK,
                    {
                        'deleted': True,
                        'jobId': job_id,
                        'deletedObjects': removed,
                        'message': f'Trabajo y {removed} archivo(s) temporal(es) eliminados permanentemente.',
                    },
                )
                return

            self._send_json(HTTPStatus.NOT_FOUND, {'error': 'Ruta no encontrada.'})

    return StudioRequestHandler


def main() -> int:
    parser = argparse.ArgumentParser(description='DILLINGHER AI Video Studio — Private FaceFusion Worker Server')
    parser.add_argument('--host', default=os.environ.get('STUDIO_WORKER_HOST', '127.0.0.1'))
    parser.add_argument('--port', type=int, default=int(os.environ.get('STUDIO_WORKER_PORT', '8787')))
    parser.add_argument('--data-dir', default=str(DEFAULT_DATA_DIR))
    parser.add_argument('--ttl-minutes', type=int, default=DEFAULT_TTL_MINUTES)
    parser.add_argument(
        '--cors-origin',
        default=os.environ.get('STUDIO_CORS_ORIGIN', ''),
        help='Orígenes HTTPS permitidos (separados por coma) para transferencias directas firmadas.',
    )
    args = parser.parse_args()

    cors_list = [o.strip() for o in args.cors_origin.split(',') if o.strip()]
    app = StudioWorkerApp(
        data_dir=Path(args.data_dir),
        ttl_minutes=args.ttl_minutes,
        server_token=os.environ.get('STUDIO_WORKER_TOKEN'),
        access_pin=os.environ.get('STUDIO_ACCESS_PIN'),
        cors_origins=cors_list,
    )
    app.start()

    server = ThreadingHTTPServer((args.host, args.port), make_handler(app))

    def shutdown_handler(_signum: int, _frame: Any) -> None:
        app.stop()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, shutdown_handler)
    signal.signal(signal.SIGTERM, shutdown_handler)

    sys.stderr.write(
        f'[studio-worker] Escuchando en http://{args.host}:{args.port} '
        f'(tmp={app.store.base_dir}, ttl={args.ttl_minutes}m, provider={app.runtime["executionProvider"]})\n'
    )
    server.serve_forever()
    server.server_close()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
