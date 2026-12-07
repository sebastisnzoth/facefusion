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

export type S3KeyIdFormat =
  | 'empty'
  | 'b2_app_key_id_25hex'
  | 'b2_app_key_id_25hex_nonstandard_prefix'
  | 'b2_master_key_id_12hex_invalid_for_s3'
  | 'b2_secret_swapped_k00'
  | 'aws_akia_20'
  | 'contains_label_or_kv'
  | 'contains_internal_whitespace'
  | 'contains_control_or_invisible'
  | 'contains_non_ascii'
  | 'contains_slash'
  | 'non_hex_identifier'
  | 'hex_wrong_length'
  | 'malformed_other';

export interface S3KeyIdShape {
  present: boolean;
  rawLength: number;
  sanitizedLength: number;
  format: S3KeyIdFormat;
  isHexOnly: boolean;
  isLowerHexOnly: boolean;
  startsWith00Digit: boolean;
  startsWithK00: boolean;
  startsWithAkia: boolean;
  hasEdgeWhitespace: boolean;
  hasInternalWhitespace: boolean;
  hasControlOrNewline: boolean;
  hasInvisibleUnicode: boolean;
  hasQuotes: boolean;
  hasColonOrEquals: boolean;
  hasSlash: boolean;
  hasUppercase: boolean;
  hasUnderscoreOrDash: boolean;
  hasNonAscii: boolean;
  likelyCause: string | null;
}

export interface S3SecretShape {
  present: boolean;
  rawLength: number;
  sanitizedLength: number;
  startsWithK00: boolean;
  matchesB2AppKeyId25Hex: boolean;
  matchesB2MasterKeyId12Hex: boolean;
  hasEdgeWhitespace: boolean;
  hasInternalWhitespace: boolean;
  hasControlOrNewline: boolean;
  hasInvisibleUnicode: boolean;
  hasQuotes: boolean;
  hasColonOrEquals: boolean;
  hasNonAscii: boolean;
}

export interface S3CredentialDiagnostics {
  keyId: S3KeyIdShape;
  secret: S3SecretShape;
  pairSwapped: boolean;
  legacyDillingherApiKeyBuket: {
    present: boolean;
    rawLength: number;
    sanitizedLength: number;
    startsWithK00: boolean;
    matchesB2AppKeyId25Hex: boolean;
    matchesB2MasterKeyId12Hex: boolean;
    format: S3KeyIdFormat;
  };
}

export interface ConfigIssue {
  code: string;
  severity: 'error' | 'warn';
  message: string;
  missing?: string[];
}

export interface EnvVarShape {
  present: boolean;
  emptyAfterTrim: boolean;
  hasEdgeWhitespace: boolean;
  length: number;
  lengthBucket: '0' | '1-15' | '16-63' | '64+';
  scheme: 'https' | 'http' | 'other' | null;
}

export interface ConfigDiagnostics {
  override: string | null;
  issues: ConfigIssue[];
  notices: string[];
  sanitized: Record<string, string[]>;
  vars: Record<string, EnvVarShape>;
  s3: {
    endpointHostKind: 'backblaze_b2' | 'other' | 'unknown';
    endpointSchemeOk: boolean;
    endpointLooksValid: boolean;
    bucketNameValid: boolean;
    regionMatchesEndpoint: boolean | null;
    forcePathStyle: boolean;
    complete: boolean;
    partial: boolean;
    credentials: S3CredentialDiagnostics;
  };
  upstash: {
    urlLooksValid: boolean;
    tokenPresent: boolean;
  };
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
  diagToken: string | null;
  vercelEnv: string;
  diagnostics: ConfigDiagnostics;
}

// Invisible Unicode formatting chars frequently captured when copying from web consoles
const INVISIBLE_UNICODE_RE = /[\uFEFF\u200B-\u200F\u202A-\u202E\u2060\u00AD]/g;
const NBSP_RE = /\u00A0/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const NON_ASCII_RE = /[^\u0020-\u007E]/;

function sanitizeSecret(rawValue: string | undefined): { value: string | null; actions: string[] } {
  if (!rawValue) return { value: null, actions: [] };
  const actions: string[] = [];
  let v = rawValue;

  if (INVISIBLE_UNICODE_RE.test(v)) {
    v = v.replace(INVISIBLE_UNICODE_RE, '');
    actions.push('stripped_invisible_unicode');
  }
  INVISIBLE_UNICODE_RE.lastIndex = 0;

  if (NBSP_RE.test(v)) {
    v = v.replace(NBSP_RE, ' ');
    actions.push('normalized_nbsp');
  }
  NBSP_RE.lastIndex = 0;

  const trimmed = v.trim();
  if (trimmed !== v) {
    v = trimmed;
    actions.push('trimmed_edge_whitespace');
  }

  if (
    v.length >= 2 &&
    ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))
  ) {
    v = v.slice(1, -1).trim();
    actions.push('stripped_outer_quotes');
  }

  return { value: v.length > 0 ? v : null, actions };
}

function sanitizeEndpoint(rawValue: string | undefined): { value: string | null; actions: string[] } {
  const base = sanitizeSecret(rawValue);
  if (!base.value) return base;
  const actions = [...base.actions];
  let v = base.value;

  const noSpaces = v.replace(/\s+/g, '');
  if (noSpaces !== v) {
    v = noSpaces;
    actions.push('removed_internal_whitespace');
  }

  if (!/^https?:\/\//i.test(v) && /^[a-z0-9.-]+\.[a-z]{2,}(?:\/.*)?$/i.test(v)) {
    v = `https://${v}`;
    actions.push('prepended_https');
  }

  try {
    const parsed = new URL(v);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      const origin = parsed.origin;
      if (origin !== v.replace(/\/+$/, '')) {
        actions.push('kept_origin_only');
      }
      return { value: origin, actions };
    }
  } catch {
    // Keep raw sanitized string so validator emits a precise diagnostic code
  }

  return { value: v.replace(/\/+$/, ''), actions };
}

function sanitizeBucket(rawValue: string | undefined): { value: string | null; actions: string[] } {
  const base = sanitizeSecret(rawValue);
  if (!base.value) return base;
  const actions = [...base.actions];
  let v = base.value;

  if (/^https?:\/\//i.test(v)) {
    try {
      const parsed = new URL(v);
      const segments = parsed.pathname.split('/').filter(Boolean);
      if (segments.length > 0) {
        v = segments[segments.length - 1];
        actions.push('extracted_bucket_from_url');
      }
    } catch {
      // Leave for validator
    }
  }

  const lower = v.toLowerCase();
  if (lower !== v) {
    v = lower;
    actions.push('lowercased');
  }

  return { value: v.length > 0 ? v : null, actions };
}

function classifyKeyId(rawValue: string | undefined): S3KeyIdShape {
  const raw = rawValue ?? '';
  const san = sanitizeSecret(rawValue);
  const v = san.value ?? '';

  const hasInvisibleUnicode =
    /[\uFEFF\u200B-\u200F\u202A-\u202E\u2060\u00AD\u00A0]/.test(raw);
  const hasControlOrNewline = CONTROL_CHAR_RE.test(raw);
  const hasEdgeWhitespace = raw.length > 0 && raw !== raw.trim();
  const hasInternalWhitespace = /\s/.test(v);
  const hasQuotes = raw.includes('"') || raw.includes("'");
  const hasColonOrEquals = v.includes(':') || v.includes('=');
  const hasSlash = v.includes('/');
  const hasUppercase = /[A-Z]/.test(v);
  const hasUnderscoreOrDash = /[_-]/.test(v);
  const hasNonAscii = NON_ASCII_RE.test(v);
  const isHexOnly = v.length > 0 && /^[0-9a-fA-F]+$/.test(v);
  const isLowerHexOnly = v.length > 0 && /^[0-9a-f]+$/.test(v);
  const startsWith00Digit = /^00[0-9]/.test(v);
  const startsWithK00 = /^K00[0-9]/.test(v);
  const startsWithAkia = /^(AKIA|ASIA)[0-9A-Z]{16}$/.test(v);

  let format: S3KeyIdFormat = 'malformed_other';
  let likelyCause: string | null = null;

  if (!v) {
    format = 'empty';
    likelyCause = 'Variable ausente o vacía.';
  } else if (CONTROL_CHAR_RE.test(v) || /[\uFEFF\u200B-\u200F\u202A-\u202E\u2060\u00AD]/.test(v)) {
    format = 'contains_control_or_invisible';
    likelyCause = 'Contiene caracteres de control o saltos de línea internos.';
  } else if (hasNonAscii) {
    format = 'contains_non_ascii';
    likelyCause = 'Contiene caracteres no ASCII.';
  } else if (hasColonOrEquals) {
    format = 'contains_label_or_kv';
    likelyCause = 'Se pegó con etiqueta o prefijo (p. ej. "keyID: 005..." o "S3_ACCESS_KEY_ID=..."). Pegá solo el ID hexadecimal de 25 caracteres.';
  } else if (hasInternalWhitespace) {
    format = 'contains_internal_whitespace';
    likelyCause = 'Contiene espacios, tabs o saltos de línea internos.';
  } else if (hasSlash) {
    format = 'contains_slash';
    likelyCause = 'Contiene "/" (posible URL o credencial SigV4 pegada por error).';
  } else if (startsWithK00) {
    format = 'b2_secret_swapped_k00';
    likelyCause = 'Tiene formato de applicationKey de Backblaze B2 (empieza con "K00..."). Está invertido con S3_SECRET_ACCESS_KEY.';
  } else if (/^00[0-9][0-9a-f]{22}$/.test(v)) {
    format = 'b2_app_key_id_25hex';
    likelyCause = null;
  } else if (/^[0-9a-f]{25}$/.test(v)) {
    format = 'b2_app_key_id_25hex_nonstandard_prefix';
    likelyCause = '25 hex en minúsculas pero no comienza con "00<cluster>". Confirmá el keyID en Backblaze B2.';
  } else if (/^[0-9a-fA-F]{12}$/.test(v)) {
    format = 'b2_master_key_id_12hex_invalid_for_s3';
    likelyCause = 'Tiene 12 caracteres hex (Account ID / Master Application Key ID). La API S3-Compatible de Backblaze B2 rechaza la Master Key con HTTP 403 InvalidAccessKeyId: Malformed Access Key Id; requiere una Application Key dedicada (25 hex: 00X...).';
  } else if (startsWithAkia) {
    format = 'aws_akia_20';
    likelyCause = 'Tiene formato AWS IAM (AKIA/ASIA, 20 chars), no Backblaze B2 (25 hex).';
  } else if (isHexOnly) {
    format = 'hex_wrong_length';
    likelyCause = `Cadena hexadecimal de longitud ${v.length} (Backblaze B2 Application Key ID requiere exactamente 25 hex en minúsculas; posible copia truncada o caracteres extra).`;
  } else if (/^[A-Za-z0-9._-]+$/.test(v)) {
    format = 'non_hex_identifier';
    likelyCause = `Contiene letras no hexadecimales o separadores (longitud ${v.length}). Posiblemente se pegó el keyName (nombre descriptivo de la clave) en lugar del keyID hexadecimal de 25 caracteres.`;
  } else {
    format = 'malformed_other';
    likelyCause = `Formato no reconocido (longitud ${v.length}). Backblaze B2 S3 exige un Application Key ID de 25 caracteres hexadecimales (00X...).`;
  }

  return {
    present: raw.length > 0,
    rawLength: raw.length,
    sanitizedLength: v.length,
    format,
    isHexOnly,
    isLowerHexOnly,
    startsWith00Digit,
    startsWithK00,
    startsWithAkia,
    hasEdgeWhitespace,
    hasInternalWhitespace,
    hasControlOrNewline,
    hasInvisibleUnicode,
    hasQuotes,
    hasColonOrEquals,
    hasSlash,
    hasUppercase,
    hasUnderscoreOrDash,
    hasNonAscii,
    likelyCause,
  };
}

function classifySecret(rawValue: string | undefined): S3SecretShape {
  const raw = rawValue ?? '';
  const san = sanitizeSecret(rawValue);
  const v = san.value ?? '';
  return {
    present: raw.length > 0,
    rawLength: raw.length,
    sanitizedLength: v.length,
    startsWithK00: /^K00[0-9]/.test(v),
    matchesB2AppKeyId25Hex: /^00[0-9][0-9a-f]{22}$/.test(v),
    matchesB2MasterKeyId12Hex: /^[0-9a-fA-F]{12}$/.test(v),
    hasEdgeWhitespace: raw.length > 0 && raw !== raw.trim(),
    hasInternalWhitespace: /\s/.test(v),
    hasControlOrNewline: CONTROL_CHAR_RE.test(raw),
    hasInvisibleUnicode: /[\uFEFF\u200B-\u200F\u202A-\u202E\u2060\u00AD\u00A0]/.test(raw),
    hasQuotes: raw.includes('"') || raw.includes("'"),
    hasColonOrEquals: v.includes(':') || v.includes('='),
    hasNonAscii: NON_ASCII_RE.test(v),
  };
}

/**
 * Pure structural analyzer for S3/Backblaze B2 credentials.
 * Never returns any characters, slices, prefixes, or hashes of secret values.
 */
export function diagnoseS3CredentialShape(
  rawKeyId: string | undefined,
  rawSecret: string | undefined,
  rawLegacyBuketKey?: string | undefined,
): S3CredentialDiagnostics {
  const keyId = classifyKeyId(rawKeyId);
  const secret = classifySecret(rawSecret);
  const legacyKeyShape = classifyKeyId(rawLegacyBuketKey);
  const legacySecShape = classifySecret(rawLegacyBuketKey);
  return {
    keyId,
    secret,
    pairSwapped: keyId.startsWithK00 && secret.matchesB2AppKeyId25Hex,
    legacyDillingherApiKeyBuket: {
      present: legacyKeyShape.present,
      rawLength: legacyKeyShape.rawLength,
      sanitizedLength: legacyKeyShape.sanitizedLength,
      startsWithK00: legacySecShape.startsWithK00,
      matchesB2AppKeyId25Hex: legacySecShape.matchesB2AppKeyId25Hex,
      matchesB2MasterKeyId12Hex: legacySecShape.matchesB2MasterKeyId12Hex,
      format: legacyKeyShape.format,
    },
  };
}

function shapeVar(value: string | undefined, urlLike = false): EnvVarShape {
  const raw = value ?? '';
  const trimmed = raw.trim();
  let scheme: EnvVarShape['scheme'] = null;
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
    length: len,
    lengthBucket: len === 0 ? '0' : len < 16 ? '1-15' : len < 64 ? '16-63' : '64+',
    scheme,
  };
}

export function getServerConfig(): ServerConfig {
  const workerUrl = normalizeUrl(process.env.STUDIO_WORKER_URL);
  const workerPublicUrl = normalizeUrl(process.env.STUDIO_WORKER_PUBLIC_URL);
  const workerToken = sanitizeSecret(process.env.STUDIO_WORKER_TOKEN).value;

  const supabaseUrl = normalizeUrl(process.env.SUPABASE_URL);
  const supabaseServiceKey = sanitizeSecret(process.env.SUPABASE_SERVICE_ROLE_KEY).value;
  const supabaseBucket = trimOrNull(process.env.SUPABASE_STORAGE_BUCKET) || 'studio-temp';

  const upstashUrl = normalizeUrl(
    process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL,
  );
  const upstashToken = sanitizeSecret(
    process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN,
  ).value;

  const blobToken = sanitizeSecret(process.env.BLOB_READ_WRITE_TOKEN).value;

  const endpointSan = sanitizeEndpoint(process.env.S3_ENDPOINT);
  const bucketSan = sanitizeBucket(process.env.S3_BUCKET);
  const keyIdSan = sanitizeSecret(process.env.S3_ACCESS_KEY_ID);
  const secretSan = sanitizeSecret(process.env.S3_SECRET_ACCESS_KEY);
  const regionSan = sanitizeSecret(process.env.S3_REGION);

  const s3Endpoint = endpointSan.value;
  const s3Bucket = bucketSan.value;
  const s3AccessKeyId = keyIdSan.value;
  const s3SecretAccessKey = secretSan.value;
  const s3Region = regionSan.value || 'us-west-004';
  const s3ForcePathStyle = (process.env.S3_FORCE_PATH_STYLE ?? 'true').toLowerCase() !== 'false';

  const credentials = diagnoseS3CredentialShape(
    process.env.S3_ACCESS_KEY_ID,
    process.env.S3_SECRET_ACCESS_KEY,
    process.env.Dillingher_api_key_Buket,
  );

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
  const b2HostMatch = /^s3\.([a-z0-9-]+)\.backblazeb2\.com$/i.exec(endpointHost);
  const endpointHostKind: ConfigDiagnostics['s3']['endpointHostKind'] = b2HostMatch
    ? 'backblaze_b2'
    : endpointHost
      ? 'other'
      : 'unknown';
  const regionMatchesEndpoint = b2HostMatch
    ? b2HostMatch[1].toLowerCase() === s3Region.toLowerCase()
    : null;
  const bucketNameValid = Boolean(s3Bucket && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(s3Bucket));

  const s3Entries = [
    ['S3_ENDPOINT', Boolean(s3Endpoint)],
    ['S3_BUCKET', Boolean(s3Bucket)],
    ['S3_ACCESS_KEY_ID', Boolean(s3AccessKeyId)],
    ['S3_SECRET_ACCESS_KEY', Boolean(s3SecretAccessKey)],
  ] as const;
  const s3Missing = s3Entries.filter(([, present]) => !present).map(([name]) => name);
  const s3Complete = s3Missing.length === 0;
  const s3Partial = !s3Complete && s3Missing.length < s3Entries.length;
  const s3Usable =
    s3Complete &&
    endpointSchemeOk &&
    endpointLooksValid &&
    bucketNameValid &&
    regionMatchesEndpoint !== false;

  const s3: S3Config | null =
    s3Complete
      ? {
          endpoint: s3Endpoint as string,
          region: s3Region,
          bucket: s3Bucket as string,
          accessKeyId: s3AccessKeyId as string,
          secretAccessKey: s3SecretAccessKey as string,
          forcePathStyle: s3ForcePathStyle,
        }
      : null;

  const hasUpstash = Boolean(upstashUrl && upstashToken);

  const rawTtl = Number.parseInt(process.env.STUDIO_FILE_TTL_MINUTES || '30', 10);
  const ttlMinutes = Number.isFinite(rawTtl) ? Math.min(Math.max(rawTtl, 5), 180) : 30;

  const overrideRaw = trimOrNull(process.env.STUDIO_BACKEND_MODE);
  const override = overrideRaw ? overrideRaw.toLowerCase() : null;
  const issues: ConfigIssue[] = [];

  if (
    override &&
    !['upstash_s3', 'upstash_blob', 'vercel_blob', 'supabase', 'worker_http'].includes(override)
  ) {
    issues.push({
      code: 'BACKEND_OVERRIDE_UNKNOWN',
      severity: 'warn',
      message: `STUDIO_BACKEND_MODE='${override}' no es un modo válido; se ignora.`,
    });
  }

  const wantS3 = override === 'upstash_s3' || (!override && (s3Complete || s3Partial));
  if (wantS3 && !s3Complete) {
    issues.push({
      code: 'S3_INCOMPLETE',
      severity: 'error',
      message:
        'Backblaze B2/S3 está incompleto. No se hace fallback silencioso a Vercel Blob.',
      missing: s3Missing,
    });
  }
  if (s3Complete && !hasUpstash && override !== 'vercel_blob') {
    issues.push({
      code: 'UPSTASH_MISSING',
      severity: 'error',
      message: 'S3/B2 está configurado pero falta Upstash Redis (UPSTASH_REDIS_REST_URL / TOKEN).',
      missing: ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
    });
  }
  if (s3Complete) {
    if (!endpointSchemeOk) {
      issues.push({ code: 'S3_ENDPOINT_NOT_HTTPS', severity: 'error', message: 'S3_ENDPOINT debe empezar con https://.' });
    }
    if (!endpointLooksValid) {
      issues.push({ code: 'S3_ENDPOINT_INVALID', severity: 'error', message: 'S3_ENDPOINT no es un host válido.' });
    }
    if (!bucketNameValid) {
      issues.push({
        code: 'S3_BUCKET_INVALID',
        severity: 'error',
        message: 'S3_BUCKET debe contener solo minúsculas, dígitos y guiones (3–63 chars).',
      });
    }
    if (regionMatchesEndpoint === false) {
      issues.push({
        code: 'S3_REGION_MISMATCH',
        severity: 'error',
        message: `S3_REGION no coincide con la región del endpoint Backblaze B2 (${b2HostMatch?.[1]}).`,
      });
    }

    // Backblaze B2 keyID format checks (non-secret; warnings so existing non-B2 tests stay compatible)
    if (endpointHostKind === 'backblaze_b2') {
      const kf = credentials.keyId.format;
      if (credentials.pairSwapped) {
        issues.push({
          code: 'S3_KEY_PAIR_SWAPPED',
          severity: 'error',
          message:
            'S3_ACCESS_KEY_ID y S3_SECRET_ACCESS_KEY están invertidos (keyID tiene prefijo K00... y secret tiene 25 hex).',
        });
      } else if (kf === 'b2_secret_swapped_k00') {
        issues.push({
          code: 'S3_KEY_ID_IS_SECRET_K00',
          severity: 'error',
          message:
            'S3_ACCESS_KEY_ID tiene formato de applicationKey (K00...). Colocá el keyID de 25 hex (00X...).',
        });
      } else if (kf === 'b2_master_key_id_12hex_invalid_for_s3') {
        issues.push({
          code: 'S3_KEY_ID_IS_MASTER_KEY',
          severity: 'error',
          message:
            'S3_ACCESS_KEY_ID tiene 12 caracteres hex (Account ID / Master Key). La API S3 de Backblaze B2 requiere una Application Key dedicada (25 hex: 00X...).',
        });
      } else if (kf === 'contains_label_or_kv') {
        issues.push({
          code: 'S3_KEY_ID_HAS_LABEL_PREFIX',
          severity: 'error',
          message:
            'S3_ACCESS_KEY_ID contiene ":" o "=" (etiqueta pegada junto al valor). Guardá únicamente el keyID de 25 hex.',
        });
      } else if (kf === 'contains_internal_whitespace' || kf === 'contains_control_or_invisible') {
        issues.push({
          code: 'S3_KEY_ID_INTERNAL_WHITESPACE',
          severity: 'error',
          message:
            'S3_ACCESS_KEY_ID contiene espacios, saltos de línea o caracteres de control internos.',
        });
      } else if (kf !== 'b2_app_key_id_25hex' && kf !== 'b2_app_key_id_25hex_nonstandard_prefix') {
        issues.push({
          code: 'S3_KEY_ID_MALFORMED_B2',
          severity: 'warn',
          message:
            credentials.keyId.likelyCause ||
            `S3_ACCESS_KEY_ID no coincide con el formato de Backblaze B2 Application Key ID (25 hex).`,
        });
      }
    }
  }

  let mode: BackendMode = 'unconfigured';
  let blobFallbackInUse = false;

  if (hasUpstash && s3 && s3Usable) {
    mode = 'upstash_s3';
  } else if (override === 'upstash_s3' || (hasUpstash && (s3Complete || s3Partial) && !s3Usable)) {
    // Never fall back silently to a suspended Vercel Blob store when S3 is requested/partial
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
  } else if (!hasUpstash && blobToken && !override) {
    mode = 'vercel_blob';
    blobFallbackInUse = true;
  } else if (supabaseUrl && supabaseServiceKey && (!override || override === 'supabase')) {
    mode = 'supabase';
  } else if (workerUrl && (!override || override === 'worker_http')) {
    mode = 'worker_http';
  }

  const sanitized: Record<string, string[]> = {};
  const notices: string[] = [];
  for (const [name, actions] of [
    ['S3_ENDPOINT', endpointSan.actions],
    ['S3_BUCKET', bucketSan.actions],
    ['S3_ACCESS_KEY_ID', keyIdSan.actions],
    ['S3_SECRET_ACCESS_KEY', secretSan.actions],
    ['S3_REGION', regionSan.actions],
  ] as const) {
    if (actions.length > 0) {
      sanitized[name] = actions;
      notices.push(`${name}: saneado en runtime (${actions.join(', ')}).`);
    }
  }

  const vars: Record<string, EnvVarShape> = {
    UPSTASH_REDIS_REST_URL: shapeVar(process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL, true),
    UPSTASH_REDIS_REST_TOKEN: shapeVar(process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN),
    S3_ENDPOINT: shapeVar(process.env.S3_ENDPOINT, true),
    S3_REGION: shapeVar(process.env.S3_REGION),
    S3_BUCKET: shapeVar(process.env.S3_BUCKET),
    S3_ACCESS_KEY_ID: shapeVar(process.env.S3_ACCESS_KEY_ID),
    S3_SECRET_ACCESS_KEY: shapeVar(process.env.S3_SECRET_ACCESS_KEY),
    BLOB_READ_WRITE_TOKEN: shapeVar(process.env.BLOB_READ_WRITE_TOKEN),
    STUDIO_WORKER_TOKEN: shapeVar(process.env.STUDIO_WORKER_TOKEN),
    Dillingher_api_key_Buket: shapeVar(process.env.Dillingher_api_key_Buket),
  };

  const diagnostics: ConfigDiagnostics = {
    override,
    issues,
    notices,
    sanitized,
    vars,
    s3: {
      endpointHostKind,
      endpointSchemeOk,
      endpointLooksValid,
      bucketNameValid,
      regionMatchesEndpoint,
      forcePathStyle: s3ForcePathStyle,
      complete: s3Complete,
      partial: s3Partial,
      credentials,
    },
    upstash: {
      urlLooksValid: Boolean(upstashUrl && upstashUrl.startsWith('https://')),
      tokenPresent: Boolean(upstashToken),
    },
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
    cronSecret: sanitizeSecret(process.env.CRON_SECRET).value,
    accessPin: sanitizeSecret(process.env.STUDIO_ACCESS_PIN).value,
    diagToken: sanitizeSecret(process.env.STUDIO_DIAG_TOKEN).value,
    vercelEnv: process.env.VERCEL_ENV || process.env.NODE_ENV || 'development',
    diagnostics,
  };
}

export function isPullQueueMode(mode: BackendMode): mode is 'upstash_s3' | 'upstash_blob' | 'vercel_blob' {
  return mode === 'upstash_s3' || mode === 'upstash_blob' || mode === 'vercel_blob';
}

function trimOrNull(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeUrl(value: string | undefined): string | null {
  const san = sanitizeSecret(value);
  if (!san.value) return null;
  try {
    const parsed = new URL(san.value);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}
