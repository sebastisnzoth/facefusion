import {
  MAX_BYTES,
  RESOLUTION_DIMENSIONS,
  type JobStatus,
  type MediaKind,
  type ServerConfig,
} from './config';
import { validateMagicBytes } from './magicBytes';
import {
  generateJobId,
  generateJobToken,
  hashToken,
  safeEqual,
  type ParsedJobInput,
} from './security';

interface SupabaseJobRow {
  id: string;
  token_hash: string;
  status: JobStatus;
  progress: number;
  current_step_detail: string | null;
  frame_current: number | null;
  frame_total: number | null;
  worker_id: string | null;
  config: Record<string, unknown>;
  photo_path: string | null;
  video_path: string;
  audio_path: string | null;
  output_path: string | null;
  output_size_bytes: number | null;
  output_duration_sec: number | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
  files_deleted_at: string | null;
}

interface SupabaseEventRow {
  id: number;
  job_id: string;
  level: 'info' | 'warn' | 'error';
  status: JobStatus;
  progress: number;
  message: string;
  source: string;
  created_at: string;
}

function supabaseHeaders(config: ServerConfig, extra?: Record<string, string>): Record<string, string> {
  return {
    apikey: config.supabaseServiceKey!,
    Authorization: `Bearer ${config.supabaseServiceKey!}`,
    'Content-Type': 'application/json',
    ...extra,
  };
}

async function createSignedUploadUrl(config: ServerConfig, objectPath: string): Promise<string> {
  const endpoint = `${config.supabaseUrl}/storage/v1/object/upload/sign/${encodeURIComponent(config.supabaseBucket)}/${objectPath}`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: supabaseHeaders(config),
    body: JSON.stringify({}),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`No se pudo generar URL privada de carga (${res.status}): ${text.slice(0, 180)}`);
  }
  const data = (await res.json()) as { url?: string };
  if (!data.url) {
    throw new Error('Supabase Storage no devolvió URL firmada de carga.');
  }
  if (data.url.startsWith('http://') || data.url.startsWith('https://')) {
    return data.url;
  }
  const prefix = data.url.startsWith('/storage/v1') ? '' : '/storage/v1';
  return `${config.supabaseUrl}${prefix}${data.url}`;
}

async function createSignedDownloadUrl(
  config: ServerConfig,
  objectPath: string,
  expiresInSec: number,
  downloadName?: string,
): Promise<string> {
  const endpoint = `${config.supabaseUrl}/storage/v1/object/sign/${encodeURIComponent(config.supabaseBucket)}/${objectPath}`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: supabaseHeaders(config),
    body: JSON.stringify({ expiresIn: expiresInSec }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`No se pudo generar URL firmada de descarga (${res.status}): ${text.slice(0, 180)}`);
  }
  const data = (await res.json()) as { signedURL?: string; signedUrl?: string };
  const raw = data.signedURL || data.signedUrl;
  if (!raw) throw new Error('Supabase Storage no devolvió signedURL.');
  const full = raw.startsWith('http')
    ? raw
    : `${config.supabaseUrl}${raw.startsWith('/storage/v1') ? '' : '/storage/v1'}${raw}`;
  if (downloadName) {
    const sep = full.includes('?') ? '&' : '?';
    return `${full}${sep}download=${encodeURIComponent(downloadName)}`;
  }
  return full;
}

async function removeStorageObjects(config: ServerConfig, paths: string[]): Promise<number> {
  const valid = paths.filter((p) => p && p.length > 0);
  if (valid.length === 0) return 0;
  const endpoint = `${config.supabaseUrl}/storage/v1/object/${encodeURIComponent(config.supabaseBucket)}`;
  const res = await fetch(endpoint, {
    method: 'DELETE',
    headers: supabaseHeaders(config),
    body: JSON.stringify({ prefixes: valid }),
  });
  if (!res.ok) {
    return 0;
  }
  return valid.length;
}

async function appendEvent(
  config: ServerConfig,
  jobId: string,
  level: 'info' | 'warn' | 'error',
  status: JobStatus,
  progress: number,
  message: string,
  source = 'vercel-api',
): Promise<void> {
  await fetch(`${config.supabaseUrl}/rest/v1/studio_job_events`, {
    method: 'POST',
    headers: supabaseHeaders(config, { Prefer: 'return=minimal' }),
    body: JSON.stringify({
      job_id: jobId,
      level,
      status,
      progress,
      message,
      source,
    }),
  });
}

async function fetchAuthorizedJob(
  config: ServerConfig,
  jobId: string,
  token: string,
): Promise<{ ok: true; row: SupabaseJobRow } | { ok: false; status: number; error: string }> {
  const res = await fetch(
    `${config.supabaseUrl}/rest/v1/studio_jobs?id=eq.${encodeURIComponent(jobId)}&select=*&limit=1`,
    { headers: supabaseHeaders(config) },
  );
  if (!res.ok) {
    return { ok: false, status: 502, error: `Error consultando base de datos (${res.status}).` };
  }
  const rows = (await res.json()) as SupabaseJobRow[];
  const row = rows[0];
  if (!row) {
    return { ok: false, status: 404, error: 'Trabajo no encontrado o ya eliminado automáticamente.' };
  }
  const expected = row.token_hash;
  const provided = hashToken(token);
  if (!safeEqual(expected, provided)) {
    return { ok: false, status: 401, error: 'Token de trabajo inválido o ausente.' };
  }
  return { ok: true, row };
}

async function inspectStorageHeader(
  config: ServerConfig,
  objectPath: string,
  kind: MediaKind,
  maxBytes: number,
): Promise<{ ok: true; size: number; detectedFormat: string } | { ok: false; error: string }> {
  const endpoint = `${config.supabaseUrl}/storage/v1/object/${encodeURIComponent(config.supabaseBucket)}/${objectPath}`;
  const res = await fetch(endpoint, {
    method: 'GET',
    headers: {
      apikey: config.supabaseServiceKey!,
      Authorization: `Bearer ${config.supabaseServiceKey!}`,
      Range: 'bytes=0-31',
    },
  });
  if (!res.ok && res.status !== 206) {
    return {
      ok: false,
      error: `Archivo de ${kind} no encontrado en almacenamiento privado (${res.status}).`,
    };
  }
  const contentRange = res.headers.get('content-range');
  let totalSize = Number.parseInt(res.headers.get('content-length') || '0', 10);
  if (contentRange && contentRange.includes('/')) {
    const parsedTotal = Number.parseInt(contentRange.split('/').pop() || '0', 10);
    if (Number.isFinite(parsedTotal) && parsedTotal > 0) {
      totalSize = parsedTotal;
    }
  }
  if (totalSize <= 0) {
    return { ok: false, error: `El archivo ${kind} subido está vacío.` };
  }
  if (totalSize > maxBytes) {
    return { ok: false, error: `El archivo ${kind} excede el límite permitido (${Math.round(maxBytes / (1024 * 1024))} MB).` };
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  const check = validateMagicBytes(kind, bytes);
  if (!check.valid) {
    return { ok: false, error: check.reason || `Firma binaria inválida para ${kind}.` };
  }
  return { ok: true, size: totalSize, detectedFormat: check.detectedFormat || 'ok' };
}

export async function getSupabaseHealth(config: ServerConfig) {
  await cleanupExpiredSupabaseJobs(config).catch(() => ({ deletedJobs: 0, deletedObjects: 0 }));

  const cutoff = new Date(Date.now() - 90_000).toISOString();
  const res = await fetch(
    `${config.supabaseUrl}/rest/v1/studio_workers?last_heartbeat_at=gte.${encodeURIComponent(cutoff)}&select=id,device,gpu_name,last_heartbeat_at,status`,
    { headers: supabaseHeaders(config) },
  );
  if (!res.ok) {
    return {
      ok: false,
      workersOnline: 0,
      workers: [],
      dbReachable: false,
      error: `Supabase respondió ${res.status}. Verificá la migración 001_dillingher_studio.sql.`,
    };
  }
  const workers = (await res.json()) as Array<{
    id: string;
    device: string;
    gpu_name: string | null;
    last_heartbeat_at: string;
    status: string;
  }>;
  return {
    ok: true,
    workersOnline: workers.length,
    workers,
    dbReachable: true,
    error: null,
  };
}

export async function createSupabaseJob(config: ServerConfig, input: ParsedJobInput) {
  await cleanupExpiredSupabaseJobs(config).catch(() => null);

  const jobId = generateJobId();
  const accessToken = generateJobToken();
  const tokenHash = hashToken(accessToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + config.ttlMinutes * 60_000);

  const photoPath = input.files.photo ? `jobs/${jobId}/source_photo.${input.files.photo.extension}` : null;
  const videoPath = `jobs/${jobId}/target_video.mp4`;
  const audioPath = input.files.audio ? `jobs/${jobId}/source_audio.${input.files.audio.extension}` : null;
  const dimensions = RESOLUTION_DIMENSIONS[input.aspectRatio][input.resolution];

  const insertRes = await fetch(`${config.supabaseUrl}/rest/v1/studio_jobs`, {
    method: 'POST',
    headers: supabaseHeaders(config, { Prefer: 'return=minimal' }),
    body: JSON.stringify({
      id: jobId,
      token_hash: tokenHash,
      status: 'archivo_recibido',
      progress: 0,
      current_step_detail: 'Esperando carga privada de archivos mediante URLs firmadas.',
      config: {
        enableFaceSwap: input.enableFaceSwap,
        faceSwapperModel: input.faceSwapperModel,
        faceSwapperWeight: input.faceSwapperWeight,
        enableLipSync: input.enableLipSync,
        lipSyncerModel: input.lipSyncerModel,
        lipSyncerWeight: input.lipSyncerWeight,
        resolution: input.resolution,
        aspectRatio: input.aspectRatio,
        width: dimensions.width,
        height: dimensions.height,
        framingMode: input.framingMode,
        testClipSeconds: input.testClipSeconds,
        authorizedConsent: true,
      },
      photo_path: photoPath,
      video_path: videoPath,
      audio_path: audioPath,
      expires_at: expiresAt.toISOString(),
    }),
  });

  if (!insertRes.ok) {
    const detail = await insertRes.text();
    throw new Error(`Error creando registro de trabajo (${insertRes.status}): ${detail.slice(0, 180)}`);
  }

  const uploads: Record<string, { url: string; method: 'PUT'; strategy: 'direct_signed'; contentType: string }> = {
    video: {
      url: await createSignedUploadUrl(config, videoPath),
      method: 'PUT',
      strategy: 'direct_signed',
      contentType: 'video/mp4',
    },
  };
  if (photoPath && input.files.photo) {
    uploads.photo = {
      url: await createSignedUploadUrl(config, photoPath),
      method: 'PUT',
      strategy: 'direct_signed',
      contentType: input.files.photo.mimeType || 'image/jpeg',
    };
  }
  if (audioPath && input.files.audio) {
    uploads.audio = {
      url: await createSignedUploadUrl(config, audioPath),
      method: 'PUT',
      strategy: 'direct_signed',
      contentType: input.files.audio.mimeType || 'audio/mpeg',
    };
  }

  await appendEvent(
    config,
    jobId,
    'info',
    'archivo_recibido',
    0,
    `Sesión privada creada (${dimensions.width}x${dimensions.height}, expiración automática en ${config.ttlMinutes} min).`,
  );

  return {
    id: jobId,
    accessToken,
    status: 'archivo_recibido' as JobStatus,
    progress: 0,
    expiresAt: expiresAt.toISOString(),
    uploads,
  };
}

export async function startSupabaseJob(config: ServerConfig, jobId: string, token: string) {
  const auth = await fetchAuthorizedJob(config, jobId, token);
  if (!auth.ok) return auth;
  const row = auth.row;

  if (row.status !== 'archivo_recibido') {
    return {
      ok: false as const,
      status: 409,
      error: `El trabajo ya está en estado "${row.status}".`,
    };
  }

  await fetch(`${config.supabaseUrl}/rest/v1/studio_jobs?id=eq.${encodeURIComponent(jobId)}`, {
    method: 'PATCH',
    headers: supabaseHeaders(config, { Prefer: 'return=minimal' }),
    body: JSON.stringify({
      status: 'validando_archivos',
      progress: 8,
      current_step_detail: 'Verificando firmas binarias (magic bytes) y tamaños en bucket privado.',
      updated_at: new Date().toISOString(),
    }),
  });
  await appendEvent(
    config,
    jobId,
    'info',
    'validando_archivos',
    8,
    'Validando archivos subidos en almacenamiento privado.',
  );

  const checks: Array<{ kind: MediaKind; path: string; max: number }> = [
    { kind: 'video', path: row.video_path, max: MAX_BYTES.video },
  ];
  if (row.photo_path) checks.push({ kind: 'photo', path: row.photo_path, max: MAX_BYTES.photo });
  if (row.audio_path) checks.push({ kind: 'audio', path: row.audio_path, max: MAX_BYTES.audio });

  const details: string[] = [];
  for (const item of checks) {
    const result = await inspectStorageHeader(config, item.path, item.kind, item.max);
    if (!result.ok) {
      await fetch(`${config.supabaseUrl}/rest/v1/studio_jobs?id=eq.${encodeURIComponent(jobId)}`, {
        method: 'PATCH',
        headers: supabaseHeaders(config, { Prefer: 'return=minimal' }),
        body: JSON.stringify({
          status: 'error',
          error_code: 'INVALID_UPLOAD_HEADER',
          error_message: result.error,
          current_step_detail: result.error,
          updated_at: new Date().toISOString(),
        }),
      });
      await appendEvent(config, jobId, 'error', 'error', 8, result.error);
      return { ok: false as const, status: 422, error: result.error };
    }
    details.push(`${item.kind}: ${result.detectedFormat} (${(result.size / (1024 * 1024)).toFixed(2)} MB)`);
  }

  await fetch(`${config.supabaseUrl}/rest/v1/studio_jobs?id=eq.${encodeURIComponent(jobId)}`, {
    method: 'PATCH',
    headers: supabaseHeaders(config, { Prefer: 'return=minimal' }),
    body: JSON.stringify({
      status: 'en_cola',
      progress: 12,
      current_step_detail: 'Archivos validados. En cola esperando worker real de FaceFusion.',
      updated_at: new Date().toISOString(),
    }),
  });
  await appendEvent(
    config,
    jobId,
    'info',
    'en_cola',
    12,
    `Validación real superada (${details.join(' · ')}). Trabajo en cola.`,
  );

  return getSupabaseJob(config, jobId, token);
}

export async function getSupabaseJob(config: ServerConfig, jobId: string, token: string) {
  const auth = await fetchAuthorizedJob(config, jobId, token);
  if (!auth.ok) return auth;
  const row = auth.row;

  const eventsRes = await fetch(
    `${config.supabaseUrl}/rest/v1/studio_job_events?job_id=eq.${encodeURIComponent(jobId)}&order=created_at.asc&limit=100`,
    { headers: supabaseHeaders(config) },
  );
  const events: SupabaseEventRow[] = eventsRes.ok ? ((await eventsRes.json()) as SupabaseEventRow[]) : [];

  return {
    ok: true as const,
    job: {
      id: row.id,
      status: row.status,
      progress: row.progress,
      currentStepDetail: row.current_step_detail,
      frameCurrent: row.frame_current,
      frameTotal: row.frame_total,
      workerId: row.worker_id,
      config: row.config,
      outputReady: row.status === 'completado' && Boolean(row.output_path) && !row.files_deleted_at,
      outputSizeBytes: row.output_size_bytes,
      outputDurationSec: row.output_duration_sec,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
      filesDeletedAt: row.files_deleted_at,
      events: events.map((ev) => ({
        id: String(ev.id),
        level: ev.level,
        status: ev.status,
        progress: ev.progress,
        message: ev.message,
        source: ev.source,
        timestamp: ev.created_at,
      })),
    },
  };
}

export async function getSupabaseDownload(config: ServerConfig, jobId: string, token: string) {
  const auth = await fetchAuthorizedJob(config, jobId, token);
  if (!auth.ok) return auth;
  const row = auth.row;
  if (row.status !== 'completado' || !row.output_path || row.files_deleted_at) {
    return {
      ok: false as const,
      status: 409,
      error: 'El video MP4 aún no está listo o ya fue eliminado automáticamente.',
    };
  }
  const filename = `dillingher-studio-${jobId.slice(0, 8)}.mp4`;
  const signedUrl = await createSignedDownloadUrl(config, row.output_path, 120, filename);
  return { ok: true as const, signedUrl, filename, expiresInSec: 120 };
}

export async function deleteSupabaseJob(config: ServerConfig, jobId: string, token: string) {
  const auth = await fetchAuthorizedJob(config, jobId, token);
  if (!auth.ok) return auth;
  const row = auth.row;

  const paths = [row.photo_path, row.video_path, row.audio_path, row.output_path].filter(
    (p): p is string => Boolean(p),
  );
  const removed = await removeStorageObjects(config, paths);

  await fetch(`${config.supabaseUrl}/rest/v1/studio_jobs?id=eq.${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
    headers: supabaseHeaders(config, { Prefer: 'return=minimal' }),
  });

  return { ok: true as const, deletedObjects: removed, jobId };
}

export async function cleanupExpiredSupabaseJobs(config: ServerConfig) {
  const nowIso = new Date().toISOString();
  const res = await fetch(
    `${config.supabaseUrl}/rest/v1/studio_jobs?expires_at=lt.${encodeURIComponent(nowIso)}&select=id,photo_path,video_path,audio_path,output_path&limit=50`,
    { headers: supabaseHeaders(config) },
  );
  if (!res.ok) return { deletedJobs: 0, deletedObjects: 0 };

  const expired = (await res.json()) as Array<{
    id: string;
    photo_path: string | null;
    video_path: string;
    audio_path: string | null;
    output_path: string | null;
  }>;
  if (expired.length === 0) return { deletedJobs: 0, deletedObjects: 0 };

  const allPaths: string[] = [];
  for (const row of expired) {
    if (row.photo_path) allPaths.push(row.photo_path);
    if (row.video_path) allPaths.push(row.video_path);
    if (row.audio_path) allPaths.push(row.audio_path);
    if (row.output_path) allPaths.push(row.output_path);
  }
  const deletedObjects = await removeStorageObjects(config, allPaths);

  const idsList = expired.map((r) => r.id).join(',');
  await fetch(`${config.supabaseUrl}/rest/v1/studio_jobs?id=in.(${idsList})`, {
    method: 'DELETE',
    headers: supabaseHeaders(config, { Prefer: 'return=minimal' }),
  });

  return { deletedJobs: expired.length, deletedObjects };
}
