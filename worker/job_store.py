"""Thread-safe SQLite + isolated 0700 private temporary storage for local/HTTP worker."""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import threading
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from worker.validation import generate_token, hash_token, is_valid_job_id, safe_equal


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def iso_utc(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat().replace('+00:00', 'Z')


class PrivateJobStore:
    """Stores job metadata in SQLite and temporary media in 0700 isolated directories."""

    def __init__(self, base_dir: Path, ttl_minutes: int = 30) -> None:
        self.base_dir = base_dir.resolve()
        self.jobs_dir = self.base_dir / 'jobs'
        self.db_path = self.base_dir / 'studio_jobs.db'
        self.ttl_minutes = max(1, ttl_minutes)
        self._lock = threading.RLock()

        self.base_dir.mkdir(parents=True, exist_ok=True)
        os.chmod(self.base_dir, 0o700)
        self.jobs_dir.mkdir(parents=True, exist_ok=True)
        os.chmod(self.jobs_dir, 0o700)

        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=15.0)
        conn.row_factory = sqlite3.Row
        conn.execute('PRAGMA foreign_keys = ON;')
        conn.execute('PRAGMA journal_mode = WAL;')
        return conn

    def _init_db(self) -> None:
        with self._lock, self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS jobs (
                    id TEXT PRIMARY KEY,
                    token_hash TEXT NOT NULL,
                    status TEXT NOT NULL,
                    progress INTEGER NOT NULL DEFAULT 0,
                    current_step_detail TEXT,
                    frame_current INTEGER,
                    frame_total INTEGER,
                    worker_id TEXT,
                    config_json TEXT NOT NULL,
                    photo_path TEXT,
                    video_path TEXT,
                    audio_path TEXT,
                    output_path TEXT,
                    output_size_bytes INTEGER,
                    output_duration_sec REAL,
                    error_code TEXT,
                    error_message TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    expires_at TEXT NOT NULL,
                    files_deleted_at TEXT
                );

                CREATE TABLE IF NOT EXISTS job_events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
                    level TEXT NOT NULL,
                    status TEXT NOT NULL,
                    progress INTEGER NOT NULL DEFAULT 0,
                    message TEXT NOT NULL,
                    source TEXT NOT NULL DEFAULT 'facefusion-worker',
                    created_at TEXT NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_jobs_expires ON jobs(expires_at);
                CREATE INDEX IF NOT EXISTS idx_events_job ON job_events(job_id, id);
                """
            )

    def _job_dir(self, job_id: str) -> Path:
        if not is_valid_job_id(job_id):
            raise ValueError('Invalid job_id')
        resolved = (self.jobs_dir / job_id).resolve()
        if resolved.parent != self.jobs_dir:
            raise ValueError('Path traversal detected')
        return resolved

    def create_job(self, config: Dict[str, Any]) -> Dict[str, Any]:
        job_id = str(uuid.uuid4())
        token = generate_token()
        token_h = hash_token(token)
        now = utc_now()
        expires = now + timedelta(minutes=self.ttl_minutes)

        job_dir = self._job_dir(job_id)
        job_dir.mkdir(parents=True, exist_ok=False)
        os.chmod(job_dir, 0o700)

        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO jobs (
                    id, token_hash, status, progress, current_step_detail,
                    config_json, created_at, updated_at, expires_at
                ) VALUES (?, ?, 'archivo_recibido', 0, ?, ?, ?, ?, ?)
                """,
                (
                    job_id,
                    token_h,
                    'Esperando carga privada de archivos.',
                    json.dumps(config, ensure_ascii=False),
                    iso_utc(now),
                    iso_utc(now),
                    iso_utc(expires),
                ),
            )
            conn.execute(
                """
                INSERT INTO job_events (job_id, level, status, progress, message, source, created_at)
                VALUES (?, 'info', 'archivo_recibido', 0, ?, 'facefusion-worker', ?)
                """,
                (
                    job_id,
                    f"Sesión privada creada (directorio 0700, expiración automática en {self.ttl_minutes} min).",
                    iso_utc(now),
                ),
            )

        return {
            'id': job_id,
            'accessToken': token,
            'status': 'archivo_recibido',
            'progress': 0,
            'expiresAt': iso_utc(expires),
        }

    def authorize(self, job_id: str, token: Optional[str]) -> Tuple[Optional[Dict[str, Any]], int, Optional[str]]:
        if not is_valid_job_id(job_id):
            return None, 400, 'Identificador de trabajo inválido.'
        if not token or len(token) < 16:
            return None, 401, 'Token privado X-Job-Token ausente o inválido.'

        with self._lock, self._connect() as conn:
            row = conn.execute('SELECT * FROM jobs WHERE id = ?', (job_id,)).fetchone()
        if not row:
            return None, 404, 'Trabajo no encontrado o ya eliminado automáticamente.'
        if not safe_equal(row['token_hash'], hash_token(token)):
            return None, 401, 'Token privado X-Job-Token inválido.'
        return dict(row), 200, None

    def save_file_path(self, job_id: str, kind: str, extension: str) -> Path:
        job_dir = self._job_dir(job_id)
        job_dir.mkdir(parents=True, exist_ok=True)
        os.chmod(job_dir, 0o700)
        file_map = {
            'photo': f'source_photo.{extension}',
            'video': 'target_video.mp4',
            'audio': f'source_audio.{extension}',
            'output': 'output_master.mp4',
        }
        dest = (job_dir / file_map[kind]).resolve()
        if dest.parent != job_dir:
            raise ValueError('Unsafe file path')
        return dest

    def record_uploaded_file(self, job_id: str, kind: str, path: Path, detail: str) -> None:
        col = {'photo': 'photo_path', 'video': 'video_path', 'audio': 'audio_path'}[kind]
        now_s = iso_utc(utc_now())
        with self._lock, self._connect() as conn:
            conn.execute(
                f'UPDATE jobs SET {col} = ?, updated_at = ? WHERE id = ?',
                (str(path), now_s, job_id),
            )
            conn.execute(
                """
                INSERT INTO job_events (job_id, level, status, progress, message, source, created_at)
                VALUES (?, 'info', 'archivo_recibido', 5, ?, 'facefusion-worker', ?)
                """,
                (job_id, detail, now_s),
            )

    def update_state(
        self,
        job_id: str,
        *,
        status: str,
        progress: int,
        detail: str,
        level: str = 'info',
        frame_current: Optional[int] = None,
        frame_total: Optional[int] = None,
        worker_id: Optional[str] = None,
        error_code: Optional[str] = None,
        error_message: Optional[str] = None,
        output_path: Optional[Path] = None,
        output_size_bytes: Optional[int] = None,
        output_duration_sec: Optional[float] = None,
        record_event: bool = True,
    ) -> None:
        now_s = iso_utc(utc_now())
        with self._lock, self._connect() as conn:
            row = conn.execute('SELECT id FROM jobs WHERE id = ?', (job_id,)).fetchone()
            if not row:
                return
            conn.execute(
                """
                UPDATE jobs
                SET status = ?,
                    progress = ?,
                    current_step_detail = ?,
                    frame_current = COALESCE(?, frame_current),
                    frame_total = COALESCE(?, frame_total),
                    worker_id = COALESCE(?, worker_id),
                    error_code = COALESCE(?, error_code),
                    error_message = COALESCE(?, error_message),
                    output_path = COALESCE(?, output_path),
                    output_size_bytes = COALESCE(?, output_size_bytes),
                    output_duration_sec = COALESCE(?, output_duration_sec),
                    updated_at = ?
                WHERE id = ?
                """,
                (
                    status,
                    max(0, min(100, int(progress))),
                    detail,
                    frame_current,
                    frame_total,
                    worker_id,
                    error_code,
                    error_message,
                    str(output_path) if output_path else None,
                    output_size_bytes,
                    output_duration_sec,
                    now_s,
                    job_id,
                ),
            )
            if record_event:
                conn.execute(
                    """
                    INSERT INTO job_events (job_id, level, status, progress, message, source, created_at)
                    VALUES (?, ?, ?, ?, ?, 'facefusion-worker', ?)
                    """,
                    (job_id, level, status, max(0, min(100, int(progress))), detail, now_s),
                )

    def purge_source_inputs(self, job_id: str) -> int:
        """Delete artist photo, source video, and music track immediately after processing."""
        removed = 0
        with self._lock, self._connect() as conn:
            row = conn.execute(
                'SELECT photo_path, video_path, audio_path FROM jobs WHERE id = ?', (job_id,)
            ).fetchone()
            if not row:
                return 0
            for key in ('photo_path', 'video_path', 'audio_path'):
                p_str = row[key]
                if p_str:
                    p = Path(p_str)
                    if p.is_file():
                        try:
                            p.unlink()
                            removed += 1
                        except OSError:
                            pass
            conn.execute(
                'UPDATE jobs SET photo_path = NULL, video_path = NULL, audio_path = NULL WHERE id = ?',
                (job_id,),
            )
        return removed

    def get_public_job_view(self, job_id: str) -> Optional[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            row = conn.execute('SELECT * FROM jobs WHERE id = ?', (job_id,)).fetchone()
            if not row:
                return None
            events = conn.execute(
                'SELECT * FROM job_events WHERE job_id = ? ORDER BY id ASC LIMIT 200',
                (job_id,),
            ).fetchall()

        out_path = Path(row['output_path']) if row['output_path'] else None
        output_ready = bool(
            row['status'] == 'completado'
            and out_path
            and out_path.is_file()
            and not row['files_deleted_at']
        )

        return {
            'id': row['id'],
            'status': row['status'],
            'progress': row['progress'],
            'currentStepDetail': row['current_step_detail'],
            'frameCurrent': row['frame_current'],
            'frameTotal': row['frame_total'],
            'workerId': row['worker_id'],
            'config': json.loads(row['config_json']),
            'outputReady': output_ready,
            'outputSizeBytes': row['output_size_bytes'],
            'outputDurationSec': row['output_duration_sec'],
            'errorCode': row['error_code'],
            'errorMessage': row['error_message'],
            'createdAt': row['created_at'],
            'updatedAt': row['updated_at'],
            'expiresAt': row['expires_at'],
            'filesDeletedAt': row['files_deleted_at'],
            'events': [
                {
                    'id': str(ev['id']),
                    'level': ev['level'],
                    'status': ev['status'],
                    'progress': ev['progress'],
                    'message': ev['message'],
                    'source': ev['source'],
                    'timestamp': ev['created_at'],
                }
                for ev in events
            ],
        }

    def get_job_row(self, job_id: str) -> Optional[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            row = conn.execute('SELECT * FROM jobs WHERE id = ?', (job_id,)).fetchone()
            return dict(row) if row else None

    def delete_job(self, job_id: str) -> int:
        """Permanently delete a job's private directory and database record."""
        deleted_files = 0
        job_dir = self._job_dir(job_id)
        if job_dir.exists():
            for p in job_dir.rglob('*'):
                if p.is_file():
                    deleted_files += 1
            shutil.rmtree(job_dir, ignore_errors=True)
        with self._lock, self._connect() as conn:
            conn.execute('DELETE FROM jobs WHERE id = ?', (job_id,))
        return deleted_files

    def cleanup_expired(self, now: Optional[datetime] = None) -> Dict[str, int]:
        cutoff = iso_utc(now or utc_now())
        deleted_jobs = 0
        deleted_files = 0
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                'SELECT id FROM jobs WHERE expires_at < ?',
                (cutoff,),
            ).fetchall()
        for r in rows:
            deleted_files += self.delete_job(r['id'])
            deleted_jobs += 1
        return {'deletedJobs': deleted_jobs, 'deletedObjects': deleted_files}

    def list_job_dir(self, job_id: str) -> Path:
        return self._job_dir(job_id)
