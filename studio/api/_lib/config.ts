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

export interface EnvVarReport {
  present: boolean;
  emptyAfterTrim: boolean;
  hasEdgeWhitespace: boolean;
  scheme: 'https' | 'http' | 'other' | null;
  lengthBucket: '0' | '1-15' | '16-63' | '64+' | null;
}

export interface ConfigIssue {
  code: string;
  message: string;
  missing?: string[];
}

export interface ConfigDiagnostics {
  override: string | null;
  issues: ConfigIssue[];
  notices: string[];
  vars: Record<string, EnvVarReport>;
  s3: {
    endpointHost: string;
    endpointHostKind: 'backblaze_b2' | 'other' | 'unknown';
    bucket: string | null;
    sanitized: Record<string, string[]>;
    endpointSchemeOk: boolean;
    endpointLooksValid: boolean;
    regionMatchesEndpoint: boolean | null;
    bucketNameValid: boolean;
    forcePathStyle: boolean;
    complete: boolean;
    partial: boolean;
  };
  upstash: { urlLooksValid: boolean; tokenPresent: boolean };
  blobFallbackInUse: boolean;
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
  diagnostics: ConfigDiagnostics;
}

export interface SanitizeReport {
  actions: string[];
  originalHadWhitespace: boolean;
  originalHadQuotes: boolean;
}

/**
 * Copy-paste artifacts in Vercel env vars are common: a trailing newline from a terminal,
 * a value surrounded by quotes, or an endpoint pasted without `https://`. This repairs the
 * shape deterministically (never guessing a secret) and records exactly what it changed, so
 * the repair is visible in diagnostics instead of being silent.
 */
function sanitizeEndpoint(raw: string | undefined): { value: string | null; report: SanitizeReport } {
  const report: SanitizeReport = { actions: [], originalHadWhitespace: false, originalHadQuotes: false };
  let text = raw ?? '';
  if (!text.trim()) return { value: null, report };
  report.originalHadWhitespace = text !== text.trim();
  text = text.trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1).trim();
    report.originalHadQuotes = true;
    report.actions.push('stripped_quotes');
  }
  text = text.replace(/\s+/g, '');
  if (report.originalHadWhitespace) report.actions.push('trimmed_whitespace');
  if (!/^https?:\/\//i.test(text)) {
    text = `https://${text.replace(/^\/+/, '')}`;
    report.actions.push('added_https_scheme');
  }
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return { value: null, report };
    if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
      report.actions.push('dropped_path_or_query');
    }
    return { value: `${parsed.protocol}//${parsed.host}`.replace(/\/+$/, ''), report };
  } catch {
    return { value: null, report };
  }
}

function sanitizeBucket(raw: string | undefined): { value: string | null; report: SanitizeReport } {
  const report: SanitizeReport = { actions: [], originalHadWhitespace: false, originalHadQuotes: false };
  let text = raw ?? '';
  if (!text.trim()) return { value: null, report };
  report.originalHadWhitespace = text !== text.trim();
  text = text.trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1).trim();
    report.originalHadQuotes = true;
    report.actions.push('stripped_quotes');
  }
  if (report.originalHadWhitespace) report.actions.push('trimmed_whitespace');
  if (text.includes('/')) {
    text = text.split('/').filter(Boolean).pop() as string;
    report.actions.push('took_last_path_segment');
  }
  if (text !== text.toLowerCase()) {
    text = text.toLowerCase();
    report.actions.push('lowercased');
  }
  return { value: text || null, report };
}

function sanitizeSecret(raw: string | undefined): { value: string | null; report: SanitizeReport } {
  const report: SanitizeReport = { actions: [], originalHadWhitespace: false, originalHadQuotes: false };
  let text = raw ?? '';
  if (!text.trim()) return { value: null, report };
  report.originalHadWhitespace = text !== text.trim();
  text = text.trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1).trim();
    report.originalHadQuotes = true;
    report.actions.push('stripped_quotes');
  }
  if (report.originalHadWhitespace) report.actions.push('trimmed_whitespace');
  return { value: text || null, report };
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

  const endpointSan = sanitizeEndpoint(process.env.S3_ENDPOINT);
  const bucketSan = sanitizeBucket(process.env.S3_BUCKET);
  const keyIdSan = sanitizeSecret(process.env.S3_ACCESS_KEY_ID);
  const secretSan = sanitizeSecret(process.env.S3_SECRET_ACCESS_KEY);
  const regionSan = sanitizeSecret(process.env.S3_REGION);
  const s3Endpoint = endpointSan.value as string | null;
  const s3Bucket = bucketSan.value as string | null;
  const s3AccessKeyId = keyIdSan.value as string | null;
  const s3SecretAccessKey = secretSan.value as string | null;
  const s3Region = (regionSan.value as string | null) || 'us-west-004';
  const s3ForcePathStyle = (process.env.S3_FORCE_PATH_STYLE ?? 'true').toLowerCase() !== 'false';

  const hasUpstash = Boolean(upstashUrl && upstashToken);

  // --- Var-level diagnostics (never expose values, only shape/presence) -------
  const report = (value: string | undefined, urlLike = false): EnvVarReport => {
    const raw = value ?? '';
    const trimmed = raw.trim();
    let scheme: EnvVarReport['scheme'] = null;
    if (urlLike && trimmed) {
      try {
        const parsed = new URL(trimmed);
        scheme = parsed.protocol === 'https:' ? 'https' : parsed.protocol === 'http:' ? 'http' : 'other';
      } catch {
        scheme = 'other';
      }
    }
    const len = trimmed.length;
    return {
      present: raw.length > 0,
      emptyAfterTrim: raw.length > 0 && len === 0,
      hasEdgeWhitespace: raw.length > 0 && raw !== trimmed,
      scheme,
      lengthBucket: len === 0 ? '0' : len < 16 ? '1-15' : len < 64 ? '16-63' : '64+',
    };
  };

  const vars: Record<string, EnvVarReport> = {
    UPSTASH_REDIS_REST_URL: report(process.env.UPSTASH_REDIS_REST_URL, true),
    UPSTASH_REDIS_REST_TOKEN: report(process.env.UPSTASH_REDIS_REST_TOKEN),
    S3_ENDPOINT: report(process.env.S3_ENDPOINT, true),
    S3_REGION: report(process.env.S3_REGION),
    S3_BUCKET: report(process.env.S3_BUCKET),
    S3_ACCESS_KEY_ID: report(process.env.S3_ACCESS_KEY_ID),
    S3_SECRET_ACCESS_KEY: report(process.env.S3_SECRET_ACCESS_KEY),
    BLOB_READ_WRITE_TOKEN: report(process.env.BLOB_READ_WRITE_TOKEN),
    STUDIO_WORKER_TOKEN: report(process.env.STUDIO_WORKER_TOKEN),
  };

  const s3BucketNameValid = Boolean(s3Bucket && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(s3Bucket));
  let endpointHost = '';
  let endpointSchemeOk = false;
  let endpointLooksValid = false;
  if (s3Endpoint) {
    try {
      const parsed = new URL(s3Endpoint);
      endpointHost = parsed.hostname;
      endpointSchemeOk = parsed.protocol === 'https:';
      endpointLooksValid = endpointHost.includes('.') && !endpointHost.endsWith('.') && !parsed.search;
    } catch {
      endpointLooksValid = false;
    }
  }
  const b2HostMatch = /^s3\.([a-z0-9-]+)\.backblazeb2\.com$/.exec(endpointHost);
  const regionMatchesEndpoint = b2HostMatch ? b2HostMatch[1] === s3Region.toLowerCase() : null;

  const s3Vars = [
    ['S3_ENDPOINT', Boolean(s3Endpoint)],
    ['S3_BUCKET', Boolean(s3Bucket)],
    ['S3_ACCESS_KEY_ID', Boolean(s3AccessKeyId)],
    ['S3_SECRET_ACCESS_KEY', Boolean(s3SecretAccessKey)],
  ] as const;
  const s3Missing = s3Vars.filter(([, present]) => !present).map(([name]) => name);
  const s3Complete = s3Missing.length === 0;
  const s3Partial = !s3Complete && s3Missing.length < s3Vars.length;

  // A structurally complete but invalid B2 (wrong region, bad bucket, http://, stray
  // spaces) must not be advertised as ready.
  const s3Usable =
    s3Complete &&
    endpointSchemeOk &&
    endpointLooksValid &&
    s3BucketNameValid &&
    regionMatchesEndpoint !== false;
  // Whitespace/quotes are repaired by the sanitizers above and reported in
  // diagnostics.s3.sanitized, so they do not disqualify an otherwise valid config.

  const s3: S3Config | null = s3Complete
    ? {
        endpoint: s3Endpoint as string,
        region: s3Region,
        bucket: s3Bucket as string,
        accessKeyId: s3AccessKeyId as string,
        secretAccessKey: s3SecretAccessKey as string,
        forcePathStyle: s3ForcePathStyle,
      }
    : null;

  const rawTtl = Number.parseInt(process.env.STUDIO_FILE_TTL_MINUTES || '30', 10);
  const ttlMinutes = Number.isFinite(rawTtl) ? Math.min(Math.max(rawTtl, 5), 180) : 30;

  // --- Mode resolution: never fall back to a suspended store by accident ------
  const overrideRaw = trimOrNull(process.env.STUDIO_BACKEND_MODE);
  const override = overrideRaw ? overrideRaw.toLowerCase() : null;
  const issues: ConfigIssue[] = [];
  let mode: BackendMode = 'unconfigured';
  let blobFallbackInUse = false;

  if (override) {
    if (!['upstash_s3', 'upstash_blob', 'vercel_blob', 'supabase', 'worker_http'].includes(override)) {
      issues.push({
        code: 'BACKEND_OVERRIDE_UNKNOWN',
        message: `STUDIO_BACKEND_MODE='${override}' no es un modo válido; se ignora.`,
      });
    }
  }

  const wantS3 = override === 'upstash_s3' || (!override && s3Partial) || (!override && s3Complete);
  if (wantS3 && !s3Complete) {
    issues.push({
      code: 'S3_INCOMPLETE',
      message:
        'Backblaze B2/S3 está configurado solo en parte: faltan variables. No se hace fallback a Vercel Blob (store suspendido).',
      missing: s3Missing,
    });
  }
  if (s3Complete && !hasUpstash) {
    issues.push({
      code: 'UPSTASH_MISSING',
      message: 'B2/S3 está completo pero falta Upstash Redis: no hay cola persistente para los workers.',
      missing: ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
    });
  }
  if (s3Complete) {
    if (!endpointSchemeOk) {
      issues.push({ code: 'S3_ENDPOINT_NOT_HTTPS', message: 'S3_ENDPOINT debe empezar por https://.' });
    }
    if (!endpointLooksValid) {
      issues.push({
        code: 'S3_ENDPOINT_INVALID',
        message: 'S3_ENDPOINT no es una URL de host válida (revisá espacios, rutas o comillas).',
      });
    }
    if (!s3BucketNameValid) {
      issues.push({
        code: 'S3_BUCKET_INVALID',
        message: 'S3_BUCKET debe ser un nombre de bucket válido (minúsculas, dígitos y guiones).',
      });
    }
    if (regionMatchesEndpoint === false) {
      issues.push({
        code: 'S3_REGION_MISMATCH',
        message: `S3_REGION='${s3Region}' no coincide con la región del endpoint (${b2HostMatch?.[1]}).`,
      });
    }
  }

  if (hasUpstash && s3 && s3Usable) {
    mode = 'upstash_s3';
  } else if (hasUpstash && s3Complete && !s3Usable) {
    mode = 'unconfigured';
  } else if (hasUpstash && wantS3 && !s3Complete) {
    // Deliberate: a half-configured B2 (or an explicit upstash_s3 request) must fail
    // loudly, never silently fall back to the suspended Vercel Blob store.
    mode = 'unconfigured';
  } else if (override === 'upstash_blob' && hasUpstash && blobToken) {
    mode = 'upstash_blob';
    blobFallbackInUse = true;
  } else if (override === 'vercel_blob' && blobToken) {
    mode = 'vercel_blob';
    blobFallbackInUse = true;
  } else if (hasUpstash && blobToken && !wantS3) {
    mode = 'upstash_blob';
    blobFallbackInUse = true;
    issues.push({
      code: 'BLOB_FALLBACK_ACTIVE',
      message:
        'No hay S3/B2 completo y BLOB_READ_WRITE_TOKEN está presente: se usa Vercel Blob. Si el store está suspendido, definí STUDIO_BACKEND_MODE o completá S3_*.',
    });
  } else if (!hasUpstash && blobToken) {
    mode = 'vercel_blob';
    blobFallbackInUse = true;
  } else if (supabaseUrl && supabaseServiceKey) {
    mode = 'supabase';
  } else if (workerUrl) {
    mode = 'worker_http';
  }

  if (mode === 'unconfigured' && issues.length === 0) {
    issues.push({
      code: 'NO_STORAGE_BACKEND',
      message: 'No hay backend de almacenamiento + cola configurado en este entorno.',
    });
  }

  // Hard consumption limits: the free tiers (Upstash Redis commands, Backblaze B2
  // storage/egress) are small, so the API refuses work before a quota is exceeded
  // instead of discovering it through a provider error.
  const quotas: QuotaPolicy = {
    maxQueueDepth: clampInt(process.env.STUDIO_MAX_QUEUE_DEPTH, 8, 1, 50),
    dailyJobLimit: clampInt(process.env.STUDIO_DAILY_JOB_LIMIT, 20, 1, 500),
    maxActiveMediaMb: clampInt(process.env.STUDIO_MAX_ACTIVE_MEDIA_MB, 2048, 64, 8000),
  };

  const notices: string[] = [];
  const sanitized: Record<string, string[]> = {};
  for (const [name, report] of [
    ['S3_ENDPOINT', endpointSan.report],
    ['S3_BUCKET', bucketSan.report],
    ['S3_ACCESS_KEY_ID', keyIdSan.report],
    ['S3_SECRET_ACCESS_KEY', secretSan.report],
    ['S3_REGION', regionSan.report],
  ] as const) {
    if (report.actions.length > 0) {
      sanitized[name] = report.actions;
      notices.push(`${name}: corregido automáticamente (${report.actions.join(', ')}).`);
    }
  }

  const diagnostics: ConfigDiagnostics = {
    override,
    issues,
    notices,
    vars,
    s3: {
      endpointHost,
      endpointHostKind: b2HostMatch ? 'backblaze_b2' : endpointHost ? 'other' : 'unknown',
      bucket: s3Bucket,
      sanitized,
      endpointSchemeOk,
      endpointLooksValid,
      regionMatchesEndpoint,
      bucketNameValid: s3BucketNameValid,
      forcePathStyle: s3ForcePathStyle,
      complete: s3Complete,
      partial: s3Partial,
    },
    upstash: { urlLooksValid: Boolean(upstashUrl && upstashUrl.startsWith('https://')), tokenPresent: Boolean(upstashToken) },
    blobFallbackInUse,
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
    diagnostics,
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
