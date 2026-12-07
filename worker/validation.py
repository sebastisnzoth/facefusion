"""Real binary header (magic bytes), filename, config, and ffprobe validation."""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import secrets
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

from worker.config import (
    ALLOWED_ASPECT_RATIOS,
    ALLOWED_EXTENSIONS,
    ALLOWED_FACE_SWAPPER_MODELS,
    ALLOWED_FRAMING_MODES,
    ALLOWED_LIP_SYNCER_MODELS,
    ALLOWED_RESOLUTIONS,
    MAX_BYTES,
    RESOLUTION_DIMENSIONS,
)

UUID_V4_RE = re.compile(
    r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
    re.IGNORECASE,
)


@dataclass(frozen=True)
class MagicCheckResult:
    valid: bool
    detected_format: Optional[str]
    reason: Optional[str] = None


@dataclass(frozen=True)
class MediaProbeResult:
    valid: bool
    width: Optional[int] = None
    height: Optional[int] = None
    duration_sec: Optional[float] = None
    fps: Optional[float] = None
    video_codec: Optional[str] = None
    audio_codec: Optional[str] = None
    sample_rate: Optional[int] = None
    size_bytes: int = 0
    error: Optional[str] = None


def generate_token() -> str:
    return secrets.token_urlsafe(32)


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode('utf-8')).hexdigest()


def safe_equal(a: str, b: str) -> bool:
    return hmac.compare_digest(a.encode('utf-8'), b.encode('utf-8'))


def is_valid_job_id(job_id: str) -> bool:
    return bool(job_id and UUID_V4_RE.match(job_id))


def sanitize_filename(name: str, fallback: str) -> str:
    base = name.replace('\\', '/').split('/')[-1]
    cleaned = re.sub(r'[^a-zA-Z0-9._-]', '_', base)
    cleaned = re.sub(r'_{2,}', '_', cleaned).strip('._')[:96]
    return cleaned or fallback


def validate_magic_bytes(kind: str, header: bytes) -> MagicCheckResult:
    if kind not in ALLOWED_EXTENSIONS:
        return MagicCheckResult(False, None, f'Tipo de archivo no soportado: {kind}.')
    if len(header) < 12:
        return MagicCheckResult(False, None, 'Encabezado binario demasiado corto o archivo corrupto.')

    if kind == 'photo':
        if header[:3] == b'\xff\xd8\xff':
            return MagicCheckResult(True, 'image/jpeg')
        if header[:8] == b'\x89PNG\r\n\x1a\n':
            return MagicCheckResult(True, 'image/png')
        if header[:4] == b'RIFF' and header[8:12] == b'WEBP':
            return MagicCheckResult(True, 'image/webp')
        return MagicCheckResult(False, None, 'La fotografía no tiene firma JPEG, PNG ni WEBP válida.')

    if kind == 'video':
        if header[4:8] == b'ftyp':
            brand = header[8:12].decode('ascii', errors='replace').strip()
            return MagicCheckResult(True, f'video/mp4 ({brand})')
        return MagicCheckResult(False, None, 'El video no contiene firma MP4 válida (box ftyp ausente).')

    # audio
    if header[:4] == b'RIFF' and header[8:12] == b'WAVE':
        return MagicCheckResult(True, 'audio/wav')
    if header[:3] == b'ID3':
        return MagicCheckResult(True, 'audio/mpeg (ID3)')
    if header[0] == 0xFF and (header[1] & 0xE0) == 0xE0 and (header[1] & 0x06) != 0:
        return MagicCheckResult(True, 'audio/mpeg (MPEG sync)')
    return MagicCheckResult(False, None, 'El audio no coincide con firma WAV (RIFF/WAVE) ni MP3.')


def validate_file_on_disk(kind: str, path: Path) -> MagicCheckResult:
    if not path.is_file():
        return MagicCheckResult(False, None, f'Archivo {kind} no encontrado en almacenamiento privado.')
    size = path.stat().st_size
    if size <= 0:
        return MagicCheckResult(False, None, f'El archivo {kind} está vacío (0 bytes).')
    if size > MAX_BYTES[kind]:
        mb = MAX_BYTES[kind] // (1024 * 1024)
        return MagicCheckResult(False, None, f'El archivo {kind} supera el límite de {mb} MB.')
    with path.open('rb') as handle:
        header = handle.read(32)
    return validate_magic_bytes(kind, header)


def parse_job_payload(payload: Dict[str, Any]) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    if not isinstance(payload, dict):
        return None, 'Cuerpo JSON inválido.'

    if payload.get('authorizedConsent') is not True:
        return None, 'Se requiere confirmación expresa de autorización de imagen y voz.'

    enable_face_swap = payload.get('enableFaceSwap') is True
    enable_lip_sync = payload.get('enableLipSync') is True
    if not enable_face_swap and not enable_lip_sync:
        return None, 'Activá al menos un módulo: reemplazo facial o sincronización labial.'

    face_model = str(payload.get('faceSwapperModel') or 'ghost_2_256')
    if face_model not in ALLOWED_FACE_SWAPPER_MODELS:
        return None, f'Modelo Face Swapper no permitido: {face_model}.'

    lip_model = str(payload.get('lipSyncerModel') or 'edtalk_256')
    if lip_model not in ALLOWED_LIP_SYNCER_MODELS:
        return None, f'Modelo Lip Syncer no permitido: {lip_model}.'

    resolution = str(payload.get('resolution') or '720p')
    if resolution not in ALLOWED_RESOLUTIONS:
        return None, 'Resolución inválida. Permitidas: 480p, 720p, 1080p.'

    aspect_ratio = str(payload.get('aspectRatio') or '16:9')
    if aspect_ratio not in ALLOWED_ASPECT_RATIOS:
        return None, 'Formato inválido. Permitidos: 9:16 y 16:9.'

    framing_mode = str(payload.get('framingMode') or 'cover')
    if framing_mode not in ALLOWED_FRAMING_MODES:
        framing_mode = 'cover'

    test_clip_raw = payload.get('testClipSeconds')
    test_clip_seconds: Optional[int] = None
    if test_clip_raw is not None and test_clip_raw != '':
        try:
            secs = int(round(float(test_clip_raw)))
        except (TypeError, ValueError):
            return None, 'Duración de clip de prueba inválida.'
        if secs < 1 or secs > 30:
            return None, 'El clip de prueba debe durar entre 1 y 30 segundos.'
        test_clip_seconds = secs

    width, height = RESOLUTION_DIMENSIONS[aspect_ratio][resolution]

    return {
        'enableFaceSwap': enable_face_swap,
        'faceSwapperModel': face_model,
        'faceSwapperWeight': _clamp_weight(payload.get('faceSwapperWeight'), 0.75),
        'enableLipSync': enable_lip_sync,
        'lipSyncerModel': lip_model,
        'lipSyncerWeight': _clamp_weight(payload.get('lipSyncerWeight'), 0.70),
        'resolution': resolution,
        'aspectRatio': aspect_ratio,
        'width': width,
        'height': height,
        'framingMode': framing_mode,
        'testClipSeconds': test_clip_seconds,
        'authorizedConsent': True,
        'files': payload.get('files') if isinstance(payload.get('files'), dict) else {},
    }, None


def _clamp_weight(raw: Any, fallback: float) -> float:
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return fallback
    clamped = max(0.0, min(1.0, val))
    return round(round(clamped * 20.0) / 20.0, 2)


def probe_media_with_ffprobe(path: Path) -> MediaProbeResult:
    if not path.is_file():
        return MediaProbeResult(False, error=f'Archivo inexistente: {path.name}')
    size = path.stat().st_size
    ffprobe_bin = shutil.which('ffprobe')
    if not ffprobe_bin:
        return MediaProbeResult(False, size_bytes=size, error='ffprobe no está instalado en este worker.')

    cmd = [
        ffprobe_bin,
        '-v', 'error',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        str(path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    if proc.returncode != 0:
        detail = (proc.stderr or 'Error desconocido en ffprobe').strip()[:200]
        return MediaProbeResult(False, size_bytes=size, error=f'ffprobe rechazó {path.name}: {detail}')

    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError:
        return MediaProbeResult(False, size_bytes=size, error='Salida JSON inválida de ffprobe.')

    streams = data.get('streams') or []
    fmt = data.get('format') or {}

    v_stream = next((s for s in streams if s.get('codec_type') == 'video'), None)
    a_stream = next((s for s in streams if s.get('codec_type') == 'audio'), None)

    duration = _safe_float(fmt.get('duration'))
    if duration is None and v_stream:
        duration = _safe_float(v_stream.get('duration'))
    if duration is None and a_stream:
        duration = _safe_float(a_stream.get('duration'))

    fps = None
    if v_stream:
        fps = _parse_rate(v_stream.get('avg_frame_rate')) or _parse_rate(v_stream.get('r_frame_rate'))

    return MediaProbeResult(
        valid=True,
        width=int(v_stream['width']) if v_stream and v_stream.get('width') else None,
        height=int(v_stream['height']) if v_stream and v_stream.get('height') else None,
        duration_sec=duration,
        fps=fps,
        video_codec=v_stream.get('codec_name') if v_stream else None,
        audio_codec=a_stream.get('codec_name') if a_stream else None,
        sample_rate=int(a_stream['sample_rate']) if a_stream and a_stream.get('sample_rate') else None,
        size_bytes=size,
    )


def _safe_float(val: Any) -> Optional[float]:
    try:
        num = float(val)
        return num if num > 0 else None
    except (TypeError, ValueError):
        return None


def _parse_rate(raw: Any) -> Optional[float]:
    if not isinstance(raw, str) or '/' not in raw:
        return None
    num_s, den_s = raw.split('/', 1)
    try:
        num = float(num_s)
        den = float(den_s)
        return round(num / den, 4) if den > 0 and num > 0 else None
    except ValueError:
        return None
