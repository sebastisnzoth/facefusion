export type BackendMode = 'worker_http' | 'supabase' | 'unconfigured';

export type JobStatus =
  | 'archivo_recibido'
  | 'validando_archivos'
  | 'en_cola'
  | 'detectando_rostro'
  | 'reemplazando_rostro'
  | 'sincronizando_labios'
  | 'exportando_video'
  | 'completado'
  | 'error';

export type Resolution = '480p' | '720p' | '1080p';
export type AspectRatio = '16:9' | '9:16';
export type FramingMode = 'cover' | 'contain';
export type MediaKind = 'photo' | 'video' | 'audio';

export const ALLOWED_FACE_SWAPPER_MODELS = [
  'ghost_2_256',
  'ghost_1_256',
  'ghost_3_256',
  'hyperswap_1a_256',
  'inswapper_128',
  'inswapper_128_fp16',
] as const;

export const ALLOWED_LIP_SYNCER_MODELS = [
  'edtalk_256',
  'wav2lip_gan_96',
  'wav2lip_96',
] as const;

export const ALLOWED_RESOLUTIONS: readonly Resolution[] = ['480p', '720p', '1080p'];
export const ALLOWED_ASPECT_RATIOS: readonly AspectRatio[] = ['16:9', '9:16'];
export const ALLOWED_FRAMING_MODES: readonly FramingMode[] = ['cover', 'contain'];

export const RESOLUTION_DIMENSIONS: Record<AspectRatio, Record<Resolution, { width: number; height: number }>> = {
  '16:9': {
    '480p': { width: 854, height: 480 },
    '720p': { width: 1280, height: 720 },
    '1080p': { width: 1920, height: 1080 },
  },
  '9:16': {
    '480p': { width: 480, height: 854 },
    '720p': { width: 720, height: 1280 },
    '1080p': { width: 1080, height: 1920 },
  },
};

export const MAX_BYTES = {
  photo: 15 * 1024 * 1024,
  video: 50 * 1024 * 1024,
  audio: 50 * 1024 * 1024,
  vercelProxyLimit: 4.2 * 1024 * 1024,
} as const;

export interface ServerConfig {
  mode: BackendMode;
  workerUrl: string | null;
  workerToken: string | null;
  supabaseUrl: string | null;
  supabaseServiceKey: string | null;
  supabaseBucket: string;
  ttlMinutes: number;
  cronSecret: string | null;
  accessPin: string | null;
  vercelEnv: string;
}

export function getServerConfig(): ServerConfig {
  const workerUrl = normalizeUrl(process.env.STUDIO_WORKER_URL);
  const workerToken = trimOrNull(process.env.STUDIO_WORKER_TOKEN);
  const supabaseUrl = normalizeUrl(process.env.SUPABASE_URL);
  const supabaseServiceKey = trimOrNull(process.env.SUPABASE_SERVICE_ROLE_KEY);
  const supabaseBucket = trimOrNull(process.env.SUPABASE_STORAGE_BUCKET) || 'studio-temp';

  const rawTtl = Number.parseInt(process.env.STUDIO_FILE_TTL_MINUTES || '30', 10);
  const ttlMinutes = Number.isFinite(rawTtl) ? Math.min(Math.max(rawTtl, 5), 180) : 30;

  let mode: BackendMode = 'unconfigured';
  if (supabaseUrl && supabaseServiceKey) {
    mode = 'supabase';
  } else if (workerUrl) {
    mode = 'worker_http';
  }

  return {
    mode,
    workerUrl,
    workerToken,
    supabaseUrl,
    supabaseServiceKey,
    supabaseBucket,
    ttlMinutes,
    cronSecret: trimOrNull(process.env.CRON_SECRET),
    accessPin: trimOrNull(process.env.STUDIO_ACCESS_PIN),
    vercelEnv: process.env.VERCEL_ENV || process.env.NODE_ENV || 'development',
  };
}

function trimOrNull(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeUrl(value: string | undefined): string | null {
  const trimmed = trimOrNull(value);
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}
