/**
 * Zero-Supabase, USD 0 persistent private storage + job queue backend.
 *
 * Supports three real modes without touching any existing Supabase projects:
 *  1. `upstash_s3`   — Upstash Redis REST atomic FIFO queue + Backblaze B2 / R2 / S3 private bucket (SigV4 direct URLs).
 *  2. `upstash_blob` — Upstash Redis REST atomic FIFO queue + Vercel Blob Private (direct multipart client tokens).
 *  3. `vercel_blob`  — Standalone Vercel Blob Private (1 env var: BLOB_READ_WRITE_TOKEN; direct multipart client tokens).
 *
 * External FaceFusion workers (Kaggle T4 x2, local PC, HF Spaces, etc.) never receive
 * cloud/storage master secrets — they authenticate strictly with `STUDIO_WORKER_TOKEN`
 * against `/api/worker/{heartbeat,claim,update,artifact}`.
 */
import { del, get as blobGet, list as blobList, put as blobPut } from '@vercel/blob';
import { generateClientTokenFromReadWriteToken } from '@vercel/blob/client';
import {
  CHUNK_SIZE_BYTES,
  MAX_BYTES,
  RESOLUTION_DIMENSIONS,
  type JobStatus,
  type MediaKind,
  type ServerConfig,
} from './config';
import { validateMagicBytes } from './magicBytes';
import { createS3PresignedUrl, deleteS3Objects, probeS3RoundTrip, readS3ObjectRange } from './s3SigV4';
import {
  generateJobId,
  generateJobToken,
  hashToken,
  safeEqual,
  type ParsedJobInput,
} from './security';

const WORKER_ONLINE_WINDOW_MS = 90_000;
const BLOB_JOB_PREFIX = '_studio/jobs/';
const BLOB_WORKER_PREFIX = '_studio/workers/';
const BLOB_MEDIA_PREFIX = 'studio-temp/';
const REDIS_QUEUE_KEY = 'dillingher:queue:pending';
const REDIS_INDEX_KEY = 'dillingher:jobs:index';
const REDIS_WORKERS_SET = 'dillingher:workers:ids';

export interface StoredEvent {
  id: string;
  level: 'info' | 'warn' | 'error';
  status: JobStatus;
  progress: number;
  message: string;
  source: string;
  timestamp: string;
}

export interface StoredJobRecord {
  id: string;
  accessTokenHash: string;
  status: JobStatus;
  progress: number;
  currentStepDetail: string | null;
  frameCurrent: number | null;
  frameTotal: number | null;
  workerId: string | null;
  config: ParsedJobInput & { width: number; height: number };
  paths: {
    photo?: string;
    video: string;
    audio?: string;
    output?: string;
  };
  outputReady: boolean;
  outputSizeBytes: number | null;
  outputDurationSec: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  filesDeletedAt: string | null;
  events: StoredEvent[];
}

export interface StoredWorkerRecord {
  id: string;
  device: string;
  gpu_name: string | null;
  provider?: string;
  status: string;
  facefusionAvailable: boolean;
  ffmpegAvailable: boolean;
  last_heartbeat_at: string;
}

export interface UploadDescriptor {
  url: string;
  method: 'PUT' | 'POST';
  strategy: 'direct_signed' | 'vercel_blob_client' | 'api_proxy' | 'chunked_proxy';
  contentType: string;
  pathname?: string;
  clientToken?: string;
  chunkSizeBytes?: number;
}

/* -------------------------------------------------------------------------- */
/*  Upstash Redis REST helper (zero npm deps)                                 */
/* -------------------------------------------------------------------------- */

async function redisCmd<T = unknown>(config: ServerConfig, command: Array<string | number>): Promise<T> {
  if (!config.upstashUrl || !config.upstashToken) {
    throw new Error('Upstash Redis no configurado.');
  }
  const res = await fetch(config.upstashUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.upstashToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(command),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Upstash Redis HTTP ${res.status}: ${txt.slice(0, 160)}`);
  }
  const body = (await res.json()) as { result?: T; error?: string };
  if (body.error) {
    throw new Error(`Upstash Redis error: ${body.error}`);
  }
  return body.result as T;
}

function usesRedis(config: ServerConfig): boolean {
  return Boolean(config.upstashUrl && config.upstashToken && (config.mode === 'upstash_s3' || config.mode === 'upstash_blob'));
}

function usesBlob(config: ServerConfig): boolean {
  return Boolean(config.blobToken && (config.mode === 'vercel_blob' || config.mode === 'upstash_blob'));
}

/* -------------------------------------------------------------------------- */
/*  Job & Worker state persistence (Upstash Redis OR Private Vercel Blob)     */
/* -------------------------------------------------------------------------- */

function jobRedisKey(jobId: string): string {
  return `dillingher:job:${jobId}`;
}

function jobBlobPath(jobId: string): string {
  return `${BLOB_JOB_PREFIX}${jobId}.json`;
}

function workerRedisKey(workerId: string): string {
  return `dillingher:worker:${workerId}`;
}

function workerBlobPath(workerId: string): string {
  const safe = workerId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'worker';
  return `${BLOB_WORKER_PREFIX}${safe}.json`;
}

async function readBlobJson<T>(token: string, pathname: string): Promise<T | null> {
  try {
    const res = await blobGet(pathname, { access: 'private', useCache: false, token });
    if (!res || res.statusCode !== 200 || !res.stream) return null;
    const text = await new Response(res.stream).text();
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

async function writeBlobJson(token: string, pathname: string, payload: unknown): Promise<void> {
  await blobPut(pathname, JSON.stringify(payload), {
    access: 'private',
    allowOverwrite: true,
    addRandomSuffix: false,
    contentType: 'application/json; charset=utf-8',
    token,
  });
}

async function loadJobRecord(config: ServerConfig, jobId: string): Promise<StoredJobRecord | null> {
  if (usesRedis(config)) {
    const raw = await redisCmd<string | null>(config, ['GET', jobRedisKey(jobId)]);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as StoredJobRecord;
    } catch {
      return null;
    }
  }
  if (config.blobToken) {
    return readBlobJson<StoredJobRecord>(config.blobToken, jobBlobPath(jobId));
  }
  return null;
}

async function saveJobRecord(config: ServerConfig, job: StoredJobRecord): Promise<void> {
  const ttlSec = Math.max(
    300,
    Math.ceil((Date.parse(job.expiresAt) - Date.now()) / 1000) + 600,
  );
  if (usesRedis(config)) {
    await redisCmd(config, ['SET', jobRedisKey(job.id), JSON.stringify(job), 'EX', ttlSec]);
    await redisCmd(config, ['SADD', REDIS_INDEX_KEY, job.id]);
    return;
  }
  if (config.blobToken) {
    await writeBlobJson(config.blobToken, jobBlobPath(job.id), job);
  }
}

async function removeJobRecord(config: ServerConfig, jobId: string): Promise<void> {
  if (usesRedis(config)) {
    await redisCmd(config, ['DEL', jobRedisKey(jobId)]);
    await redisCmd(config, ['SREM', REDIS_INDEX_KEY, jobId]);
    await redisCmd(config, ['LREM', REDIS_QUEUE_KEY, 0, jobId]);
    return;
  }
  if (config.blobToken) {
    try {
      await del(jobBlobPath(jobId), { token: config.blobToken });
    } catch {
      // Ignore already-deleted manifests
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  Binary media storage operations (S3/Backblaze B2 OR Private Vercel Blob)  */
/* -------------------------------------------------------------------------- */

function mediaObjectKey(jobId: string, kind: MediaKind | 'output', ext: string): string {
  const base =
    kind === 'photo'
      ? `source_photo.${ext}`
      : kind === 'video'
        ? 'target_video.mp4'
        : kind === 'audio'
          ? `source_audio.${ext}`
          : 'output.mp4';
  return `${BLOB_MEDIA_PREFIX}${jobId}/${base}`;
}

async function deleteMediaKeys(config: ServerConfig, keys: string[]): Promise<number> {
  const unique = Array.from(new Set(keys.filter(Boolean)));
  if (unique.length === 0) return 0;

  if (config.mode === 'upstash_s3' && config.s3) {
    return deleteS3Objects(config.s3, unique);
  }
  if (usesBlob(config) && config.blobToken) {
    let deleted = 0;
    try {
      await del(unique, { token: config.blobToken });
      deleted = unique.length;
    } catch {
      for (const k of unique) {
        try {
          await del(k, { token: config.blobToken });
          deleted += 1;
        } catch {
          // Best-effort
        }
      }
    }
    return deleted;
  }
  return 0;
}

async function deleteBlobPrefix(token: string, prefix: string): Promise<number> {
  try {
    const listed = await blobList({ prefix, limit: 200, token });
    if (listed.blobs.length === 0) return 0;
    await del(
      listed.blobs.map((b) => b.url),
      { token },
    );
    return listed.blobs.length;
  } catch {
    return 0;
  }
}

async function readMediaHeader(
  config: ServerConfig,
  key: string,
): Promise<{ ok: true; header: Buffer; size: number | null } | { ok: false; reason: string }> {
  if (config.mode === 'upstash_s3' && config.s3) {
    const res = await readS3ObjectRange(config.s3, key, 0, 31);
    if (!res.ok) {
      return { ok: false, reason: `Objeto no encontrado en almacenamiento privado (HTTP ${res.status}).` };
    }
    return { ok: true, header: res.data, size: res.totalSize };
  }
  if (usesBlob(config) && config.blobToken) {
    const res = await blobGet(key, { access: 'private', useCache: false, token: config.blobToken });
    if (!res || res.statusCode !== 200 || !res.stream) {
      return { ok: false, reason: 'Objeto no encontrado en Vercel Blob privado.' };
    }
    const reader = res.stream.getReader();
    const chunks: Uint8Array[] = [];
    let collected = 0;
    try {
      while (collected < 32) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        chunks.push(value);
        collected += value.byteLength;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const header = Buffer.concat(chunks.map((c) => Buffer.from(c))).subarray(0, 32);
    return { ok: true, header, size: res.blob.size };
  }
  return { ok: false, reason: 'Almacenamiento privado no configurado.' };
}

async function buildUploadDescriptor(
  config: ServerConfig,
  jobId: string,
  kind: MediaKind,
  key: string,
  contentType: string,
): Promise<UploadDescriptor> {
  const maxBytes = MAX_BYTES[kind];
  const ct = contentType || 'application/octet-stream';

  if (config.mode === 'upstash_s3' && config.s3) {
    const signedUrl = createS3PresignedUrl(config.s3, {
      method: 'PUT',
      key,
      expiresInSec: 600,
      contentType: ct,
    });
    return {
      url: signedUrl,
      method: 'PUT',
      strategy: 'direct_signed',
      contentType: ct,
    };
  }

  if (usesBlob(config) && config.blobToken) {
    const allowedContentTypes =
      kind === 'photo'
        ? ['image/jpeg', 'image/png', 'image/webp']
        : kind === 'video'
          ? ['video/mp4', 'application/octet-stream']
          : ['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/mpeg', 'audio/mp3', 'application/octet-stream'];
    const clientToken = await generateClientTokenFromReadWriteToken({
      token: config.blobToken,
      pathname: key,
      maximumSizeInBytes: maxBytes,
      allowedContentTypes,
      addRandomSuffix: false,
      allowOverwrite: true,
      validUntil: Date.now() + 10 * 60_000,
    });
    return {
      url: `/api/jobs/${jobId}/upload?kind=${kind}`,
      method: 'PUT',
      strategy: 'vercel_blob_client',
      contentType: ct,
      pathname: key,
      clientToken,
      chunkSizeBytes: CHUNK_SIZE_BYTES,
    };
  }

  return {
    url: `/api/jobs/${jobId}/upload?kind=${kind}`,
    method: 'PUT',
    strategy: 'chunked_proxy',
    contentType: ct,
    chunkSizeBytes: CHUNK_SIZE_BYTES,
  };
}

function appendEvent(
  job: StoredJobRecord,
  status: JobStatus,
  progress: number,
  message: string,
  source: string,
  level: 'info' | 'warn' | 'error' = 'info',
): void {
  job.events.push({
    id: `${Date.now()}-${job.events.length + 1}`,
    level,
    status,
    progress,
    message,
    source,
    timestamp: new Date().toISOString(),
  });
  if (job.events.length > 180) {
    job.events = job.events.slice(-180);
  }
}

export function formatPublicJob(job: StoredJobRecord) {
  return {
    id: job.id,
    status: job.status,
    progress: job.progress,
    currentStepDetail: job.currentStepDetail,
    frameCurrent: job.frameCurrent,
    frameTotal: job.frameTotal,
    workerId: job.workerId,
    outputReady: job.outputReady,
    outputSizeBytes: job.outputSizeBytes,
    outputDurationSec: job.outputDurationSec,
    errorCode: job.errorCode,
    errorMessage: job.errorMessage,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    expiresAt: job.expiresAt,
    filesDeletedAt: job.filesDeletedAt,
    events: job.events,
  };
}

async function authorizeJob(
  config: ServerConfig,
  jobId: string,
  token: string,
): Promise<{ ok: true; job: StoredJobRecord } | { ok: false; status: number; error: string }> {
  const job = await loadJobRecord(config, jobId);
  if (!job) {
    return { ok: false, status: 404, error: 'Trabajo no encontrado o ya eliminado por TTL.' };
  }
  if (!safeEqual(job.accessTokenHash, hashToken(token))) {
    return { ok: false, status: 401, error: 'Token privado de trabajo inválido.' };
  }
  return { ok: true, job };
}

/* -------------------------------------------------------------------------- */
/*  Public Studio API operations                                              */
/* -------------------------------------------------------------------------- */

/**
 * Probe that private storage is actually WRITABLE.
 *
 * `blobList` keeps working on a suspended Vercel Blob store while every write is
 * rejected ("This store has been suspended."), so a read-only check reported
 * storageReady=true on a deployment that could not accept a single job.
 * `/api/health` now uses this real write probe.
 */
const DAY_MS = 24 * 60 * 60 * 1000;

/** List the stored job records currently known to the backend (bounded). */
async function listJobRecords(config: ServerConfig, limit = 50): Promise<StoredJobRecord[]> {
  const records: StoredJobRecord[] = [];
  if (usesRedis(config)) {
    const ids = (await redisCmd<string[]>(config, ['SMEMBERS', REDIS_INDEX_KEY])) || [];
    for (const id of ids.slice(0, limit)) {
      const job = await loadJobRecord(config, id);
      if (job) records.push(job);
    }
    return records;
  }
  if (usesBlob(config) && config.blobToken) {
    const listing = await blobList({ prefix: BLOB_JOB_PREFIX, limit, token: config.blobToken });
    for (const item of listing.blobs) {
      const job = await readBlobJson<StoredJobRecord>(config.blobToken, item.pathname);
      if (job) records.push(job);
    }
  }
  return records;
}

function declaredJobBytes(job: StoredJobRecord): number {
  const files = job.config?.files ?? {};
  const sum = ['photo', 'video', 'audio'].reduce((total, kind) => {
    const entry = (files as Record<string, { size?: number } | undefined>)[kind];
    return total + (typeof entry?.size === 'number' ? entry.size : 0);
  }, 0);
  return sum;
}

export interface QuotaCheck {
  ok: boolean;
  status?: number;
  code?: string;
  error?: string;
  usage: { queueDepth: number; activeMediaMb: number; jobsLast24h: number };
  limits: { maxQueueDepth: number; dailyJobLimit: number; maxActiveMediaMb: number };
}

/**
 * Refuse work BEFORE it exceeds a free-tier quota.
 *
 * Upstash Redis free tier counts every command and Backblaze B2 free tier caps stored
 * bytes and daily egress, so the API enforces its own budget: queue depth, jobs per
 * rolling 24h and total declared bytes of active jobs.
 */
export async function checkQuota(config: ServerConfig, incomingBytes: number): Promise<QuotaCheck> {
  const limits = config.quotas;
  const usage = { queueDepth: 0, activeMediaMb: 0, jobsLast24h: 0 };
  let records: StoredJobRecord[] = [];
  try {
    records = await listJobRecords(config);
  } catch {
    // If the backend cannot be read we do not invent usage; the caller will fail anyway.
    return { ok: true, usage, limits };
  }

  const now = Date.now();
  let activeBytes = 0;
  for (const job of records) {
    if (job.status === 'en_cola') usage.queueDepth += 1;
    if (job.status !== 'error') {
      const created = Date.parse(job.createdAt);
      if (Number.isFinite(created) && now - created <= DAY_MS) usage.jobsLast24h += 1;
      if (job.status !== 'completado') activeBytes += declaredJobBytes(job);
    }
  }
  usage.activeMediaMb = Math.round((activeBytes / (1024 * 1024)) * 10) / 10;

  if (usage.queueDepth >= limits.maxQueueDepth) {
    return {
      ok: false,
      status: 429,
      code: 'QUEUE_QUOTA_REACHED',
      error: `La cola ya tiene ${usage.queueDepth} trabajos pendientes (límite ${limits.maxQueueDepth}). Esperá a que el worker los procese antes de enviar más.`,
      usage,
      limits,
    };
  }
  if (usage.jobsLast24h >= limits.dailyJobLimit) {
    return {
      ok: false,
      status: 429,
      code: 'DAILY_QUOTA_REACHED',
      error: `Se alcanzó el límite de ${limits.dailyJobLimit} trabajos en 24 h (plan gratuito). Se renueva automáticamente.`,
      usage,
      limits,
    };
  }
  const projectedMb = (activeBytes + incomingBytes) / (1024 * 1024);
  if (projectedMb > limits.maxActiveMediaMb) {
    return {
      ok: false,
      status: 507,
      code: 'STORAGE_QUOTA_REACHED',
      error: `El almacenamiento privado llegaría a ${projectedMb.toFixed(1)} MB y el límite configurado es ${limits.maxActiveMediaMb} MB. Borrá trabajos anteriores o esperá la limpieza automática.`,
      usage,
      limits,
    };
  }
  return { ok: true, usage, limits };
}

export async function probeBlobWritable(
  config: ServerConfig,
): Promise<{ ok: boolean; error?: string }> {
  if (config.mode === 'upstash_s3' && config.s3) {
    const probe = await probeS3RoundTrip(config.s3, '_studio/health');
    return probe.ok
      ? { ok: true }
      : { ok: false, error: probe.error ?? `Falló un paso del round-trip: ${JSON.stringify(probe.steps)}` };
  }
  if (!config.blobToken) {
    return { ok: false, error: 'BLOB_READ_WRITE_TOKEN no está configurado.' };
  }
  const key = `_studio/health/${Date.now()}-${Math.random().toString(36).slice(2, 10)}.json`;
  try {
    await blobPut(key, JSON.stringify({ at: new Date().toISOString() }), {
      access: 'private',
      allowOverwrite: true,
      addRandomSuffix: false,
      contentType: 'application/json; charset=utf-8',
      token: config.blobToken,
    });
    await del(key, { token: config.blobToken }).catch(() => undefined);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'El almacenamiento privado rechazó la escritura.',
    };
  }
}

export async function getQueueHealth(config: ServerConfig): Promise<{
  storageReady: boolean;
  queueReady: boolean;
  workersOnline: number;
  workers: StoredWorkerRecord[];
  queueDepth: number;
  error?: string;
}> {
  const nowMs = Date.now();
  const activeWorkers: StoredWorkerRecord[] = [];
  let queueDepth = 0;

  try {
    if (usesRedis(config)) {
      const pong = await redisCmd<string>(config, ['PING']);
      if (pong !== 'PONG') {
        throw new Error(`Respuesta inesperada de Upstash Redis: ${String(pong)}`);
      }
      queueDepth = (await redisCmd<number>(config, ['LLEN', REDIS_QUEUE_KEY])) || 0;
      const workerIds = (await redisCmd<string[]>(config, ['SMEMBERS', REDIS_WORKERS_SET])) || [];
      for (const wid of workerIds) {
        const raw = await redisCmd<string | null>(config, ['GET', workerRedisKey(wid)]);
        if (!raw) {
          await redisCmd(config, ['SREM', REDIS_WORKERS_SET, wid]).catch(() => {});
          continue;
        }
        try {
          const rec = JSON.parse(raw) as StoredWorkerRecord;
          if (nowMs - Date.parse(rec.last_heartbeat_at) <= WORKER_ONLINE_WINDOW_MS) {
            activeWorkers.push(rec);
          }
        } catch {
          // Ignore malformed entry
        }
      }

      // Check Blob connectivity if upstash_blob
      if (config.mode === 'upstash_blob' && config.blobToken) {
        await blobList({ prefix: BLOB_MEDIA_PREFIX, limit: 1, token: config.blobToken });
      }
      return {
        storageReady: true,
        queueReady: true,
        workersOnline: activeWorkers.length,
        workers: activeWorkers,
        queueDepth,
      };
    }

    if (config.mode === 'vercel_blob' && config.blobToken) {
      const wList = await blobList({ prefix: BLOB_WORKER_PREFIX, limit: 25, token: config.blobToken });
      for (const item of wList.blobs) {
        const rec = await readBlobJson<StoredWorkerRecord>(config.blobToken, item.pathname);
        if (rec && nowMs - Date.parse(rec.last_heartbeat_at) <= WORKER_ONLINE_WINDOW_MS) {
          activeWorkers.push(rec);
        }
      }
      const jList = await blobList({ prefix: BLOB_JOB_PREFIX, limit: 50, token: config.blobToken });
      for (const item of jList.blobs) {
        const job = await readBlobJson<StoredJobRecord>(config.blobToken, item.pathname);
        if (job && job.status === 'en_cola') queueDepth += 1;
      }
      return {
        storageReady: true,
        queueReady: true,
        workersOnline: activeWorkers.length,
        workers: activeWorkers,
        queueDepth,
      };
    }

    return {
      storageReady: false,
      queueReady: false,
      workersOnline: 0,
      workers: [],
      queueDepth: 0,
      error: 'Modo de cola no configurado.',
    };
  } catch (err) {
    return {
      storageReady: false,
      queueReady: false,
      workersOnline: 0,
      workers: [],
      queueDepth: 0,
      error: err instanceof Error ? err.message : 'Error consultando almacenamiento/cola privada.',
    };
  }
}

export async function createQueueJob(config: ServerConfig, input: ParsedJobInput) {
  const id = generateJobId();
  const accessToken = generateJobToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + config.ttlMinutes * 60_000).toISOString();
  const dims = RESOLUTION_DIMENSIONS[input.aspectRatio][input.resolution];

  const videoPath = mediaObjectKey(id, 'video', 'mp4');
  const photoPath = input.files.photo
    ? mediaObjectKey(id, 'photo', input.files.photo.extension)
    : undefined;
  const audioPath = input.files.audio
    ? mediaObjectKey(id, 'audio', input.files.audio.extension)
    : undefined;

  const job: StoredJobRecord = {
    id,
    accessTokenHash: hashToken(accessToken),
    status: 'archivo_recibido',
    progress: 2,
    currentStepDetail: `Sesión privada creada (${config.mode}). Esperando carga autenticada de archivos.`,
    frameCurrent: null,
    frameTotal: null,
    workerId: null,
    config: { ...input, width: dims.width, height: dims.height },
    paths: {
      photo: photoPath,
      video: videoPath,
      audio: audioPath,
    },
    outputReady: false,
    outputSizeBytes: null,
    outputDurationSec: null,
    errorCode: null,
    errorMessage: null,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    expiresAt,
    filesDeletedAt: null,
    events: [],
  };

  appendEvent(
    job,
    'archivo_recibido',
    2,
    `Trabajo privado creado en modo ${config.mode}. Retención temporal TTL: ${config.ttlMinutes} min.`,
    'vercel-api',
  );

  await saveJobRecord(config, job);

  const uploads: {
    photo?: UploadDescriptor;
    video: UploadDescriptor;
    audio?: UploadDescriptor;
  } = {
    video: await buildUploadDescriptor(
      config,
      id,
      'video',
      videoPath,
      input.files.video.mimeType || 'video/mp4',
    ),
  };

  if (photoPath && input.files.photo) {
    uploads.photo = await buildUploadDescriptor(
      config,
      id,
      'photo',
      photoPath,
      input.files.photo.mimeType || 'image/jpeg',
    );
  }
  if (audioPath && input.files.audio) {
    uploads.audio = await buildUploadDescriptor(
      config,
      id,
      'audio',
      audioPath,
      input.files.audio.mimeType || 'audio/wav',
    );
  }

  return {
    id,
    accessToken,
    status: job.status,
    progress: job.progress,
    expiresAt,
    uploads,
  };
}

export async function getQueueJob(config: ServerConfig, jobId: string, token: string) {
  const auth = await authorizeJob(config, jobId, token);
  if (!auth.ok) return auth;
  return { ok: true as const, job: formatPublicJob(auth.job) };
}

export async function startQueueJob(config: ServerConfig, jobId: string, token: string) {
  const auth = await authorizeJob(config, jobId, token);
  if (!auth.ok) return auth;
  const { job } = auth;

  if (job.status !== 'archivo_recibido') {
    return {
      ok: false as const,
      status: 409,
      error: `El trabajo ya está en estado '${job.status}'.`,
    };
  }

  job.status = 'validando_archivos';
  job.progress = 8;
  job.currentStepDetail = 'Validando firmas binarias (magic bytes) en almacenamiento privado...';
  job.updatedAt = new Date().toISOString();
  appendEvent(job, 'validando_archivos', 8, job.currentStepDetail, 'vercel-api');
  await saveJobRecord(config, job);

  const targets: Array<{ kind: MediaKind; key: string }> = [{ kind: 'video', key: job.paths.video }];
  if (job.config.enableFaceSwap && job.paths.photo) {
    targets.push({ kind: 'photo', key: job.paths.photo });
  }
  if (job.config.enableLipSync && job.paths.audio) {
    targets.push({ kind: 'audio', key: job.paths.audio });
  }

  const summaries: string[] = [];
  for (const t of targets) {
    const read = await readMediaHeader(config, t.key);
    if (!read.ok) {
      job.status = 'error';
      job.errorCode = 'MISSING_UPLOAD';
      job.errorMessage = `Falta archivo ${t.kind}: ${read.reason}`;
      job.currentStepDetail = job.errorMessage;
      job.updatedAt = new Date().toISOString();
      appendEvent(job, 'error', 8, job.errorMessage, 'vercel-api', 'error');
      await saveJobRecord(config, job);
      return { ok: false as const, status: 422, error: job.errorMessage };
    }
    const magic = validateMagicBytes(t.kind, read.header);
    if (!magic.valid) {
      await deleteMediaKeys(config, [t.key]);
      job.status = 'error';
      job.errorCode = 'INVALID_MAGIC_BYTES';
      job.errorMessage = magic.reason || `Firma binaria inválida en ${t.kind}.`;
      job.currentStepDetail = job.errorMessage;
      job.updatedAt = new Date().toISOString();
      appendEvent(job, 'error', 8, job.errorMessage, 'vercel-api', 'error');
      await saveJobRecord(config, job);
      return { ok: false as const, status: 422, error: job.errorMessage };
    }
    const mb = read.size ? ` (${(read.size / (1024 * 1024)).toFixed(2)} MB)` : '';
    summaries.push(`${t.kind}: ${magic.detectedFormat}${mb}`);
  }

  job.status = 'en_cola';
  job.progress = 12;
  job.currentStepDetail = `Validación superada (${summaries.join(' · ')}). En cola para worker externo FaceFusion.`;
  job.updatedAt = new Date().toISOString();
  appendEvent(job, 'en_cola', 12, job.currentStepDetail, 'vercel-api');
  await saveJobRecord(config, job);

  if (usesRedis(config)) {
    await redisCmd(config, ['LPUSH', REDIS_QUEUE_KEY, job.id]);
  }

  return { ok: true as const, job: formatPublicJob(job) };
}

export async function getQueueDownload(config: ServerConfig, jobId: string, token: string) {
  const auth = await authorizeJob(config, jobId, token);
  if (!auth.ok) return auth;
  const { job } = auth;

  if (!job.outputReady || !job.paths.output) {
    return {
      ok: false as const,
      status: 409,
      error: 'El video MP4 aún no está completado o ya fue eliminado.',
    };
  }

  const filename = `dillingher-studio-${job.id.slice(0, 8)}.mp4`;

  if (config.mode === 'upstash_s3' && config.s3) {
    const signedUrl = createS3PresignedUrl(config.s3, {
      method: 'GET',
      key: job.paths.output,
      expiresInSec: 120,
      responseContentDisposition: `attachment; filename="${filename}"`,
    });
    return {
      ok: true as const,
      kind: 'signed_url' as const,
      signedUrl,
      filename,
      expiresInSec: 120,
    };
  }

  if (usesBlob(config) && config.blobToken) {
    const res = await blobGet(job.paths.output, {
      access: 'private',
      useCache: false,
      token: config.blobToken,
    });
    if (!res || res.statusCode !== 200 || !res.stream) {
      return { ok: false as const, status: 404, error: 'MP4 no encontrado en Vercel Blob privado.' };
    }
    return {
      ok: true as const,
      kind: 'stream' as const,
      stream: res.stream,
      size: res.blob.size,
      contentType: res.blob.contentType || 'video/mp4',
      filename,
    };
  }

  return { ok: false as const, status: 500, error: 'Almacenamiento privado no disponible.' };
}

export async function deleteQueueJob(config: ServerConfig, jobId: string, token: string) {
  const auth = await authorizeJob(config, jobId, token);
  if (!auth.ok) return auth;
  const { job } = auth;

  const keys = [job.paths.photo, job.paths.video, job.paths.audio, job.paths.output].filter(
    (k): k is string => Boolean(k),
  );
  let deletedObjects = await deleteMediaKeys(config, keys);
  if (usesBlob(config) && config.blobToken) {
    deletedObjects += await deleteBlobPrefix(config.blobToken, `${BLOB_MEDIA_PREFIX}${job.id}/`);
  }
  await removeJobRecord(config, job.id);
  return { ok: true as const, jobId: job.id, deletedObjects };
}

export async function cleanupExpiredQueueJobs(config: ServerConfig) {
  const nowMs = Date.now();
  let deletedJobs = 0;
  let deletedObjects = 0;

  if (usesRedis(config)) {
    const ids = (await redisCmd<string[]>(config, ['SMEMBERS', REDIS_INDEX_KEY])) || [];
    for (const id of ids) {
      const job = await loadJobRecord(config, id);
      if (!job) {
        await redisCmd(config, ['SREM', REDIS_INDEX_KEY, id]).catch(() => {});
        continue;
      }
      if (Date.parse(job.expiresAt) <= nowMs) {
        const keys = [job.paths.photo, job.paths.video, job.paths.audio, job.paths.output].filter(
          (k): k is string => Boolean(k),
        );
        deletedObjects += await deleteMediaKeys(config, keys);
        if (usesBlob(config) && config.blobToken) {
          deletedObjects += await deleteBlobPrefix(config.blobToken, `${BLOB_MEDIA_PREFIX}${id}/`);
        }
        await removeJobRecord(config, id);
        deletedJobs += 1;
      }
    }
    return { deletedJobs, deletedObjects };
  }

  if (config.mode === 'vercel_blob' && config.blobToken) {
    const listed = await blobList({ prefix: BLOB_JOB_PREFIX, limit: 200, token: config.blobToken });
    for (const item of listed.blobs) {
      const job = await readBlobJson<StoredJobRecord>(config.blobToken, item.pathname);
      if (!job || Date.parse(job.expiresAt) <= nowMs) {
        const jobId = job?.id || item.pathname.slice(BLOB_JOB_PREFIX.length, -5);
        deletedObjects += await deleteBlobPrefix(config.blobToken, `${BLOB_MEDIA_PREFIX}${jobId}/`);
        await del(item.url, { token: config.blobToken }).catch(() => {});
        deletedJobs += 1;
      }
    }
    // Remove stale worker heartbeats older than 1 hour
    const workers = await blobList({ prefix: BLOB_WORKER_PREFIX, limit: 50, token: config.blobToken });
    for (const w of workers.blobs) {
      const rec = await readBlobJson<StoredWorkerRecord>(config.blobToken, w.pathname);
      if (!rec || nowMs - Date.parse(rec.last_heartbeat_at) > 3_600_000) {
        await del(w.url, { token: config.blobToken }).catch(() => {});
      }
    }
  }

  return { deletedJobs, deletedObjects };
}

/* -------------------------------------------------------------------------- */
/*  Universal Pull-Worker API operations (authenticated by STUDIO_WORKER_TOKEN)*/
/* -------------------------------------------------------------------------- */

export async function recordWorkerHeartbeat(
  config: ServerConfig,
  payload: {
    workerId: string;
    device?: string;
    gpuName?: string | null;
    provider?: string;
    status?: string;
    facefusionAvailable?: boolean;
    ffmpegAvailable?: boolean;
  },
): Promise<StoredWorkerRecord> {
  const safeId = payload.workerId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'external-worker';
  const rec: StoredWorkerRecord = {
    id: safeId,
    device: (payload.device || 'cpu').slice(0, 32),
    gpu_name: payload.gpuName ? String(payload.gpuName).slice(0, 96) : null,
    provider: payload.provider ? String(payload.provider).slice(0, 48) : 'external',
    status: (payload.status || 'ready').slice(0, 32),
    facefusionAvailable: payload.facefusionAvailable !== false,
    ffmpegAvailable: payload.ffmpegAvailable !== false,
    last_heartbeat_at: new Date().toISOString(),
  };

  if (usesRedis(config)) {
    await redisCmd(config, ['SET', workerRedisKey(safeId), JSON.stringify(rec), 'EX', 120]);
    await redisCmd(config, ['SADD', REDIS_WORKERS_SET, safeId]);
  } else if (config.blobToken) {
    await writeBlobJson(config.blobToken, workerBlobPath(safeId), rec);
  }
  return rec;
}

export async function claimNextQueueJob(config: ServerConfig, workerId: string) {
  let claimed: StoredJobRecord | null = null;

  if (usesRedis(config)) {
    for (let i = 0; i < 10; i += 1) {
      const nextId = await redisCmd<string | null>(config, ['RPOP', REDIS_QUEUE_KEY]);
      if (!nextId) break;
      const candidate = await loadJobRecord(config, nextId);
      if (candidate && candidate.status === 'en_cola' && Date.parse(candidate.expiresAt) > Date.now()) {
        claimed = candidate;
        break;
      }
    }
  } else if (config.mode === 'vercel_blob' && config.blobToken) {
    const listed = await blobList({ prefix: BLOB_JOB_PREFIX, limit: 100, token: config.blobToken });
    const candidates: StoredJobRecord[] = [];
    for (const item of listed.blobs) {
      const rec = await readBlobJson<StoredJobRecord>(config.blobToken, item.pathname);
      if (rec && rec.status === 'en_cola' && Date.parse(rec.expiresAt) > Date.now()) {
        candidates.push(rec);
      }
    }
    candidates.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    claimed = candidates[0] ?? null;
  }

  if (!claimed) return null;

  const outputKey = mediaObjectKey(claimed.id, 'output', 'mp4');
  claimed.workerId = workerId;
  claimed.status = 'detectando_rostro';
  claimed.progress = 15;
  claimed.paths.output = outputKey;
  claimed.currentStepDetail = `Reclamado por worker externo (${workerId}). Descargando archivos privados...`;
  claimed.updatedAt = new Date().toISOString();
  appendEvent(claimed, 'detectando_rostro', 15, claimed.currentStepDetail, workerId);
  await saveJobRecord(config, claimed);

  const inputs: Record<string, { url: string; viaApi: boolean; filename: string }> = {};
  for (const kind of ['photo', 'video', 'audio'] as const) {
    const key = claimed.paths[kind];
    if (!key) continue;
    const filename = key.split('/').pop() || `${kind}.bin`;
    if (config.mode === 'upstash_s3' && config.s3) {
      inputs[kind] = {
        url: createS3PresignedUrl(config.s3, { method: 'GET', key, expiresInSec: 900 }),
        viaApi: false,
        filename,
      };
    } else {
      inputs[kind] = {
        url: `/api/worker/artifact?jobId=${encodeURIComponent(claimed.id)}&kind=${kind}`,
        viaApi: true,
        filename,
      };
    }
  }

  let outputUpload: {
    strategy: 'direct_signed' | 'vercel_blob_client' | 'worker_api_chunked';
    url: string;
    pathname?: string;
    clientToken?: string;
    chunkSizeBytes?: number;
  };

  if (config.mode === 'upstash_s3' && config.s3) {
    outputUpload = {
      strategy: 'direct_signed',
      url: createS3PresignedUrl(config.s3, {
        method: 'PUT',
        key: outputKey,
        expiresInSec: 1800,
        contentType: 'video/mp4',
      }),
    };
  } else {
    outputUpload = {
      strategy: 'worker_api_chunked',
      url: `/api/worker/artifact?jobId=${encodeURIComponent(claimed.id)}&kind=output`,
      pathname: outputKey,
      chunkSizeBytes: CHUNK_SIZE_BYTES,
    };
  }

  return {
    id: claimed.id,
    config: claimed.config,
    inputs,
    outputUpload,
    expiresAt: claimed.expiresAt,
  };
}

export async function updateQueueJobFromWorker(
  config: ServerConfig,
  payload: {
    jobId: string;
    workerId: string;
    status: JobStatus;
    progress: number;
    detail: string;
    level?: 'info' | 'warn' | 'error';
    frameCurrent?: number | null;
    frameTotal?: number | null;
    outputReady?: boolean;
    outputSizeBytes?: number | null;
    outputDurationSec?: number | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    purgeInputs?: boolean;
  },
) {
  const job = await loadJobRecord(config, payload.jobId);
  if (!job) return null;

  job.status = payload.status;
  job.progress = Math.max(0, Math.min(100, Math.round(payload.progress)));
  job.currentStepDetail = payload.detail.slice(0, 400);
  if (payload.frameCurrent !== undefined) job.frameCurrent = payload.frameCurrent;
  if (payload.frameTotal !== undefined) job.frameTotal = payload.frameTotal;
  if (payload.outputReady !== undefined) job.outputReady = Boolean(payload.outputReady);
  if (payload.outputSizeBytes !== undefined) job.outputSizeBytes = payload.outputSizeBytes;
  if (payload.outputDurationSec !== undefined) job.outputDurationSec = payload.outputDurationSec;
  if (payload.errorCode !== undefined) job.errorCode = payload.errorCode;
  if (payload.errorMessage !== undefined) job.errorMessage = payload.errorMessage;
  job.workerId = payload.workerId || job.workerId;
  job.updatedAt = new Date().toISOString();

  appendEvent(
    job,
    job.status,
    job.progress,
    job.currentStepDetail,
    payload.workerId || 'worker',
    payload.level || (payload.status === 'error' ? 'error' : 'info'),
  );

  // Immediately purge sensitive source files when entering terminal state
  if (payload.purgeInputs || payload.status === 'completado' || payload.status === 'error') {
    const inputKeys = [job.paths.photo, job.paths.video, job.paths.audio].filter(
      (k): k is string => Boolean(k),
    );
    if (inputKeys.length > 0) {
      const removed = await deleteMediaKeys(config, inputKeys);
      job.paths.photo = undefined;
      job.paths.audio = undefined;
      job.paths.video = '';
      if (removed > 0) {
        job.filesDeletedAt = new Date().toISOString();
      }
    }
  }

  await saveJobRecord(config, job);
  return formatPublicJob(job);
}

export async function getWorkerArtifactFromBlob(
  config: ServerConfig,
  jobId: string,
  kind: MediaKind,
) {
  if (!usesBlob(config) || !config.blobToken) {
    return { ok: false as const, status: 400, error: 'Vercel Blob no está activo.' };
  }
  const job = await loadJobRecord(config, jobId);
  if (!job) return { ok: false as const, status: 404, error: 'Trabajo no encontrado.' };
  const key = job.paths[kind];
  if (!key) return { ok: false as const, status: 404, error: `Archivo ${kind} no registrado.` };
  const res = await blobGet(key, { access: 'private', useCache: false, token: config.blobToken });
  if (!res || res.statusCode !== 200 || !res.stream) {
    return { ok: false as const, status: 404, error: `Archivo ${kind} no encontrado en Blob.` };
  }
  return {
    ok: true as const,
    stream: res.stream,
    size: res.blob.size,
    contentType: res.blob.contentType || 'application/octet-stream',
  };
}

export async function storeWorkerOutputChunkInBlob(
  config: ServerConfig,
  jobId: string,
  uploadId: string,
  chunkIndex: number,
  totalChunks: number,
  chunkBuf: Buffer,
) {
  if (!usesBlob(config) || !config.blobToken) {
    return { ok: false as const, status: 400, error: 'Vercel Blob no está activo.' };
  }
  const job = await loadJobRecord(config, jobId);
  if (!job) return { ok: false as const, status: 404, error: 'Trabajo no encontrado.' };
  const outKey = job.paths.output || mediaObjectKey(jobId, 'output', 'mp4');

  if (totalChunks === 1 && chunkIndex === 0) {
    const check = validateMagicBytes('video', chunkBuf);
    if (!check.valid) {
      return { ok: false as const, status: 422, error: 'El MP4 generado no tiene firma ftyp válida.' };
    }
    await blobPut(outKey, chunkBuf, {
      access: 'private',
      allowOverwrite: true,
      addRandomSuffix: false,
      contentType: 'video/mp4',
      token: config.blobToken,
    });
    job.paths.output = outKey;
    job.outputSizeBytes = chunkBuf.byteLength;
    await saveJobRecord(config, job);
    return { ok: true as const, completed: true, sizeBytes: chunkBuf.byteLength };
  }

  const safeUp = uploadId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
  const partPrefix = `${BLOB_MEDIA_PREFIX}${jobId}/.out-${safeUp}/`;
  const partKey = `${partPrefix}${String(chunkIndex).padStart(5, '0')}.part`;
  await blobPut(partKey, chunkBuf, {
    access: 'private',
    allowOverwrite: true,
    addRandomSuffix: false,
    contentType: 'application/octet-stream',
    token: config.blobToken,
  });

  if (chunkIndex < totalChunks - 1) {
    return { ok: true as const, completed: false, chunkIndex, totalChunks };
  }

  // Reassemble all chunks into private output.mp4 and delete staging parts
  const parts: Buffer[] = [];
  const partKeysToDelete: string[] = [];
  for (let i = 0; i < totalChunks; i += 1) {
    const pk = `${partPrefix}${String(i).padStart(5, '0')}.part`;
    partKeysToDelete.push(pk);
    const res = await blobGet(pk, { access: 'private', useCache: false, token: config.blobToken });
    if (!res || res.statusCode !== 200 || !res.stream) {
      return { ok: false as const, status: 400, error: `Falta fragmento ${i}/${totalChunks} del MP4.` };
    }
    parts.push(Buffer.from(await new Response(res.stream).arrayBuffer()));
  }
  const merged = Buffer.concat(parts);
  const check = validateMagicBytes('video', merged);
  if (!check.valid) {
    await del(partKeysToDelete, { token: config.blobToken }).catch(() => {});
    return { ok: false as const, status: 422, error: 'El MP4 reensamblado no tiene firma ftyp válida.' };
  }
  await blobPut(outKey, merged, {
    access: 'private',
    allowOverwrite: true,
    addRandomSuffix: false,
    contentType: 'video/mp4',
    multipart: merged.byteLength > 8 * 1024 * 1024,
    token: config.blobToken,
  });
  await del(partKeysToDelete, { token: config.blobToken }).catch(() => {});
  job.paths.output = outKey;
  job.outputSizeBytes = merged.byteLength;
  await saveJobRecord(config, job);
  return { ok: true as const, completed: true, sizeBytes: merged.byteLength };
}
