export type BackendMode =
  | 'upstash_s3'
  | 'upstash_blob'
  | 'vercel_blob'
  | 'supabase'
  | 'worker_http'
  | 'unconfigured';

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

export const CHUNK_SIZE_BYTES = 3_500_000; // 3.5 MB — safely under Vercel Hobby 4.5 MB body cap

export const MAX_BYTES = {
  photo: 15 * 1024 * 1024,
  video: 50 * 1024 * 1024,
  audio: 50 * 1024 * 1024,
  vercelProxyLimit: 4.2 * 1024 * 1024,
  chunkMaxBytes: 3.8 * 1024 * 1024,
} as const;

export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

export interface QuotaPolicy {
  maxQueueDepth: number;
  dailyJobLimit: number;
  maxActiveMediaMb: number;
}

export interface ServerConfig {
  mode: BackendMode;
  workerUrl: string | null;
  workerPublicUrl: string | null;
  workerToken: string | null;
  supabaseUrl: string | null;
  supabaseServiceKey: string | null;
  supabaseBucket: string;
  upstashUrl: string | null;
  upstashToken: string | null;
  blobToken: string | null;
  s3: S3Config | null;
  ttlMinutes: number;
  cronSecret: string | null;
  accessPin: string | null;
  vercelEnv: string;
  quotas: QuotaPolicy;
}

export function getServerConfig(): ServerConfig {
  const workerUrl = normalizeUrl(process.env.STUDIO_WORKER_URL);
  const workerPublicUrl = normalizeUrl(process.env.STUDIO_WORKER_PUBLIC_URL);
  const workerToken = trimOrNull(process.env.STUDIO_WORKER_TOKEN);

  const supabaseUrl = normalizeUrl(process.env.SUPABASE_URL);
  const supabaseServiceKey = trimOrNull(process.env.SUPABASE_SERVICE_ROLE_KEY);
  const supabaseBucket = trimOrNull(process.env.SUPABASE_STORAGE_BUCKET) || 'studio-temp';

  const upstashUrl = normalizeUrl(
    process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL,
  );
  const upstashToken = trimOrNull(
    process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN,
  );

  const blobToken = trimOrNull(process.env.BLOB_READ_WRITE_TOKEN);

  const s3Endpoint = normalizeUrl(process.env.S3_ENDPOINT);
  const s3Bucket = trimOrNull(process.env.S3_BUCKET);
  const s3AccessKeyId = trimOrNull(process.env.S3_ACCESS_KEY_ID);
  const s3SecretAccessKey = trimOrNull(process.env.S3_SECRET_ACCESS_KEY);
  const s3Region = trimOrNull(process.env.S3_REGION) || 'us-west-004';
  const s3ForcePathStyle = (process.env.S3_FORCE_PATH_STYLE ?? 'true').toLowerCase() !== 'false';

  const s3: S3Config | null =
    s3Endpoint && s3Bucket && s3AccessKeyId && s3SecretAccessKey
      ? {
          endpoint: s3Endpoint,
          region: s3Region,
          bucket: s3Bucket,
          accessKeyId: s3AccessKeyId,
          secretAccessKey: s3SecretAccessKey,
          forcePathStyle: s3ForcePathStyle,
        }
      : null;

  const hasUpstash = Boolean(upstashUrl && upstashToken);

  const rawTtl = Number.parseInt(process.env.STUDIO_FILE_TTL_MINUTES || '30', 10);
  const ttlMinutes = Number.isFinite(rawTtl) ? Math.min(Math.max(rawTtl, 5), 180) : 30;

  let mode: BackendMode = 'unconfigured';
  if (hasUpstash && s3) {
    mode = 'upstash_s3';
  } else if (hasUpstash && blobToken) {
    mode = 'upstash_blob';
  } else if (blobToken) {
    mode = 'vercel_blob';
  } else if (supabaseUrl && supabaseServiceKey) {
    mode = 'supabase';
  } else if (workerUrl) {
    mode = 'worker_http';
  }

  // Hard consumption limits: the free tiers (Upstash Redis commands, Backblaze B2
  // storage/egress) are small, so the API refuses work before a quota is exceeded
  // instead of discovering it through a provider error.
  const quotas: QuotaPolicy = {
    maxQueueDepth: clampInt(process.env.STUDIO_MAX_QUEUE_DEPTH, 8, 1, 50),
    dailyJobLimit: clampInt(process.env.STUDIO_DAILY_JOB_LIMIT, 20, 1, 500),
    maxActiveMediaMb: clampInt(process.env.STUDIO_MAX_ACTIVE_MEDIA_MB, 2048, 64, 8000),
  };

  return {
    mode,
    workerUrl,
    workerPublicUrl,
    workerToken,
    supabaseUrl,
    supabaseServiceKey,
    supabaseBucket,
    upstashUrl,
    upstashToken,
    blobToken,
    s3,
    ttlMinutes,
    cronSecret: trimOrNull(process.env.CRON_SECRET),
    accessPin: trimOrNull(process.env.STUDIO_ACCESS_PIN),
    vercelEnv: process.env.VERCEL_ENV || process.env.NODE_ENV || 'development',
    quotas,
  };
}

export function isPullQueueMode(mode: BackendMode): mode is 'upstash_s3' | 'upstash_blob' | 'vercel_blob' {
  return mode === 'upstash_s3' || mode === 'upstash_blob' || mode === 'vercel_blob';
}

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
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
