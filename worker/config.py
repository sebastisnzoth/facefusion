"""Configuration constants and verified limits for DILLINGHER AI Video Studio worker."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Dict, FrozenSet, Tuple

REPO_ROOT = Path(__file__).resolve().parent.parent
FACEFUSION_ENTRY = REPO_ROOT / 'facefusion.py'
EXPECTED_CONTENT_ANALYSER_HASH = '068a6158'

JOB_STATUSES: Tuple[str, ...] = (
    'archivo_recibido',
    'validando_archivos',
    'en_cola',
    'detectando_rostro',
    'reemplazando_rostro',
    'sincronizando_labios',
    'exportando_video',
    'completado',
    'error',
)

ALLOWED_FACE_SWAPPER_MODELS: FrozenSet[str] = frozenset({
    'ghost_2_256',
    'ghost_1_256',
    'ghost_3_256',
    'hyperswap_1a_256',
    'inswapper_128',
    'inswapper_128_fp16',
})

ALLOWED_LIP_SYNCER_MODELS: FrozenSet[str] = frozenset({
    'edtalk_256',
    'wav2lip_gan_96',
    'wav2lip_96',
})

ALLOWED_RESOLUTIONS: FrozenSet[str] = frozenset({'480p', '720p', '1080p'})
ALLOWED_ASPECT_RATIOS: FrozenSet[str] = frozenset({'16:9', '9:16'})
ALLOWED_FRAMING_MODES: FrozenSet[str] = frozenset({'cover', 'contain'})

RESOLUTION_DIMENSIONS: Dict[str, Dict[str, Tuple[int, int]]] = {
    '16:9': {
        '480p': (854, 480),
        '720p': (1280, 720),
        '1080p': (1920, 1080),
    },
    '9:16': {
        '480p': (480, 854),
        '720p': (720, 1280),
        '1080p': (1080, 1920),
    },
}

MAX_BYTES: Dict[str, int] = {
    'photo': 15 * 1024 * 1024,
    'video': 250 * 1024 * 1024,
    'audio': 100 * 1024 * 1024,
}

ALLOWED_EXTENSIONS: Dict[str, FrozenSet[str]] = {
    'photo': frozenset({'jpg', 'jpeg', 'png', 'webp'}),
    'video': frozenset({'mp4'}),
    'audio': frozenset({'wav', 'mp3'}),
}

DEFAULT_TTL_MINUTES = max(5, min(180, int(os.environ.get('STUDIO_FILE_TTL_MINUTES', '30'))))
DEFAULT_DATA_DIR = Path(os.environ.get('STUDIO_TMP_DIR', str(REPO_ROOT / 'worker' / '.tmp')))
DEFAULT_EXECUTION_PROVIDER = os.environ.get('STUDIO_EXECUTION_PROVIDER', 'auto').strip().lower()
DEFAULT_DOWNLOAD_PROVIDERS = tuple(
    p.strip() for p in os.environ.get('STUDIO_DOWNLOAD_PROVIDERS', 'github huggingface').split() if p.strip()
)
