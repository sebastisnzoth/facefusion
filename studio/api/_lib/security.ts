import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  ALLOWED_ASPECT_RATIOS,
  ALLOWED_FACE_SWAPPER_MODELS,
  ALLOWED_FRAMING_MODES,
  ALLOWED_LIP_SYNCER_MODELS,
  ALLOWED_RESOLUTIONS,
  MAX_BYTES,
  type AspectRatio,
  type FramingMode,
  type Resolution,
  type ServerConfig,
} from './config';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface ParsedFileDescriptor {
  name: string;
  size: number;
  mimeType: string;
  extension: string;
}

export interface ParsedJobInput {
  enableFaceSwap: boolean;
  faceSwapperModel: string;
  faceSwapperWeight: number;
  enableLipSync: boolean;
  lipSyncerModel: string;
  lipSyncerWeight: number;
  resolution: Resolution;
  aspectRatio: AspectRatio;
  framingMode: FramingMode;
  testClipSeconds: number | null;
  authorizedConsent: boolean;
  files: {
    photo?: ParsedFileDescriptor;
    video: ParsedFileDescriptor;
    audio?: ParsedFileDescriptor;
  };
}

export function generateJobId(): string {
  return crypto.randomUUID();
}

export function generateJobToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function isValidJobId(value: string | string[] | undefined): value is string {
  return typeof value === 'string' && UUID_V4_RE.test(value);
}

export function extractJobToken(req: VercelRequest): string | null {
  const header = req.headers['x-job-token'];
  if (typeof header === 'string' && header.trim().length >= 16) {
    return header.trim();
  }
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const candidate = auth.slice(7).trim();
    if (candidate.length >= 16) return candidate;
  }
  return null;
}

export function verifyAccessPin(req: VercelRequest, config: ServerConfig): boolean {
  if (!config.accessPin) return true;
  const provided = req.headers['x-studio-pin'];
  if (typeof provided !== 'string') return false;
  return safeEqual(provided.trim(), config.accessPin);
}

export function setNoStoreHeaders(res: VercelResponse): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

export function sanitizeFileName(raw: string, fallback: string): string {
  const base = raw.split(/[\\/]/).pop() || fallback;
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/_{2,}/g, '_').slice(0, 96);
  return cleaned.length > 0 ? cleaned : fallback;
}

function validateFileDescriptor(
  raw: unknown,
  allowedExtensions: readonly string[],
  maxBytes: number,
  label: string,
): { ok: true; value: ParsedFileDescriptor } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: `Falta descriptor de archivo para ${label}.` };
  }
  const record = raw as Record<string, unknown>;
  const name = typeof record.name === 'string' ? sanitizeFileName(record.name, `${label}.${allowedExtensions[0]}`) : '';
  const size = typeof record.size === 'number' ? record.size : Number.NaN;
  const mimeType = typeof record.mimeType === 'string' ? record.mimeType.slice(0, 120) : 'application/octet-stream';

  if (!name) {
    return { ok: false, error: `Nombre inválido para ${label}.` };
  }
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
  if (!allowedExtensions.includes(ext)) {
    return {
      ok: false,
      error: `Extensión no permitida en ${label} (.${ext || '?'}). Permitidas: ${allowedExtensions.join(', ')}.`,
    };
  }
  if (!Number.isFinite(size) || size <= 0) {
    return { ok: false, error: `El archivo de ${label} está vacío o tiene tamaño inválido.` };
  }
  if (size > maxBytes) {
    const mb = Math.round(maxBytes / (1024 * 1024));
    return { ok: false, error: `El archivo de ${label} supera el límite gratuito de ${mb} MB.` };
  }

  return { ok: true, value: { name, size, mimeType, extension: ext } };
}

export function parseJobInput(
  body: unknown,
): { ok: true; value: ParsedJobInput } | { ok: false; error: string } {
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'Cuerpo JSON inválido.' };
  }
  const raw = body as Record<string, unknown>;

  if (raw.authorizedConsent !== true) {
    return {
      ok: false,
      error: 'Debés confirmar la autorización expresa de imagen y voz de los titulares antes de procesar.',
    };
  }

  const enableFaceSwap = raw.enableFaceSwap === true;
  const enableLipSync = raw.enableLipSync === true;
  if (!enableFaceSwap && !enableLipSync) {
    return {
      ok: false,
      error: 'Activá al menos un módulo: reemplazo facial o sincronización labial.',
    };
  }

  const faceSwapperModel =
    typeof raw.faceSwapperModel === 'string' &&
    (ALLOWED_FACE_SWAPPER_MODELS as readonly string[]).includes(raw.faceSwapperModel)
      ? raw.faceSwapperModel
      : 'ghost_2_256';

  const lipSyncerModel =
    typeof raw.lipSyncerModel === 'string' &&
    (ALLOWED_LIP_SYNCER_MODELS as readonly string[]).includes(raw.lipSyncerModel)
      ? raw.lipSyncerModel
      : 'edtalk_256';

  const faceSwapperWeight = clampWeight(raw.faceSwapperWeight, 0.75);
  const lipSyncerWeight = clampWeight(raw.lipSyncerWeight, 0.7);

  if (typeof raw.resolution !== 'string' || !(ALLOWED_RESOLUTIONS as readonly string[]).includes(raw.resolution)) {
    return { ok: false, error: 'Resolución inválida. Valores permitidos: 480p, 720p, 1080p.' };
  }
  if (typeof raw.aspectRatio !== 'string' || !(ALLOWED_ASPECT_RATIOS as readonly string[]).includes(raw.aspectRatio)) {
    return { ok: false, error: 'Formato inválido. Valores permitidos: 9:16 y 16:9.' };
  }
  const framingMode: FramingMode =
    typeof raw.framingMode === 'string' && (ALLOWED_FRAMING_MODES as readonly string[]).includes(raw.framingMode)
      ? (raw.framingMode as FramingMode)
      : 'cover';

  let testClipSeconds: number | null = null;
  if (raw.testClipSeconds !== null && raw.testClipSeconds !== undefined && raw.testClipSeconds !== '') {
    const secs = Number(raw.testClipSeconds);
    if (!Number.isFinite(secs) || secs < 1 || secs > 30) {
      return { ok: false, error: 'La duración del clip de prueba debe estar entre 1 y 30 segundos.' };
    }
    testClipSeconds = Math.round(secs);
  }

  const filesObj = raw.files as Record<string, unknown> | undefined;
  if (!filesObj || typeof filesObj !== 'object') {
    return { ok: false, error: 'Faltan los metadatos de archivos fuente.' };
  }

  const videoCheck = validateFileDescriptor(filesObj.video, ['mp4'], MAX_BYTES.video, 'video MP4');
  if (!videoCheck.ok) return videoCheck;

  let photo: ParsedFileDescriptor | undefined;
  if (enableFaceSwap || filesObj.photo) {
    const photoCheck = validateFileDescriptor(
      filesObj.photo,
      ['jpg', 'jpeg', 'png', 'webp'],
      MAX_BYTES.photo,
      'fotografía del artista',
    );
    if (!photoCheck.ok) return photoCheck;
    photo = photoCheck.value;
  }

  let audio: ParsedFileDescriptor | undefined;
  if (enableLipSync || filesObj.audio) {
    const audioCheck = validateFileDescriptor(
      filesObj.audio,
      ['wav', 'mp3'],
      MAX_BYTES.audio,
      'audio musical',
    );
    if (!audioCheck.ok) return audioCheck;
    audio = audioCheck.value;
  }

  return {
    ok: true,
    value: {
      enableFaceSwap,
      faceSwapperModel,
      faceSwapperWeight,
      enableLipSync,
      lipSyncerModel,
      lipSyncerWeight,
      resolution: raw.resolution as Resolution,
      aspectRatio: raw.aspectRatio as AspectRatio,
      framingMode,
      testClipSeconds,
      authorizedConsent: true,
      files: {
        photo,
        video: videoCheck.value,
        audio,
      },
    },
  };
}

function clampWeight(raw: unknown, fallback: number): number {
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num)) return fallback;
  const clamped = Math.min(Math.max(num, 0), 1);
  return Math.round(clamped * 20) / 20;
}

export async function readRawBody(req: VercelRequest, maxBytes: number): Promise<Buffer> {
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > maxBytes) {
      throw new Error('PAYLOAD_TOO_LARGE');
    }
    return req.body;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('PAYLOAD_TOO_LARGE');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export function sha256HexBuffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function verifyWorkerBearer(req: VercelRequest, config: ServerConfig): boolean {
  if (!config.workerToken) return false;
  const auth = req.headers.authorization;
  if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return false;
  const candidate = auth.slice(7).trim();
  if (candidate.length < 16) return false;
  return safeEqual(candidate, config.workerToken);
}

export function createWorkerDirectSignature(
  workerToken: string,
  action: 'upload' | 'download',
  jobId: string,
  kind: string,
  expiresEpochSec: number,
): string {
  const msg = `${action}:${jobId}:${kind}:${expiresEpochSec}`;
  return crypto.createHmac('sha256', workerToken).update(msg, 'utf8').digest('base64url');
}

export interface ChunkMeta {
  isChunked: boolean;
  uploadId: string;
  chunkIndex: number;
  totalChunks: number;
  chunkSha256: string | null;
}

const UPLOAD_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export function parseChunkHeaders(
  req: VercelRequest,
): { ok: true; value: ChunkMeta } | { ok: false; error: string } {
  const rawIndex = req.headers['x-chunk-index'];
  const rawTotal = req.headers['x-total-chunks'];
  const rawUploadId = req.headers['x-upload-id'];
  const rawSha = req.headers['x-chunk-sha256'];

  if (rawIndex === undefined && rawTotal === undefined && rawUploadId === undefined) {
    const sha = typeof rawSha === 'string' && SHA256_HEX_RE.test(rawSha.trim()) ? rawSha.trim().toLowerCase() : null;
    return {
      ok: true,
      value: { isChunked: false, uploadId: '', chunkIndex: 0, totalChunks: 1, chunkSha256: sha },
    };
  }

  const chunkIndex = Number.parseInt(String(rawIndex ?? ''), 10);
  const totalChunks = Number.parseInt(String(rawTotal ?? ''), 10);
  const uploadId = typeof rawUploadId === 'string' ? rawUploadId.trim() : '';

  if (!UPLOAD_ID_RE.test(uploadId)) {
    return { ok: false, error: 'Encabezado X-Upload-Id inválido.' };
  }
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > 128) {
    return { ok: false, error: 'Encabezado X-Total-Chunks inválido (1..128).' };
  }
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) {
    return { ok: false, error: 'Encabezado X-Chunk-Index fuera de rango.' };
  }
  let chunkSha256: string | null = null;
  if (rawSha !== undefined) {
    if (typeof rawSha !== 'string' || !SHA256_HEX_RE.test(rawSha.trim())) {
      return { ok: false, error: 'Encabezado X-Chunk-Sha256 inválido.' };
    }
    chunkSha256 = rawSha.trim().toLowerCase();
  }

  return {
    ok: true,
    value: { isChunked: true, uploadId, chunkIndex, totalChunks, chunkSha256 },
  };
}

