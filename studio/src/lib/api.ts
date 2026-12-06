import { put as putVercelBlob } from '@vercel/blob/client';
import type {
  ActiveJobState,
  CreateJobResponse,
  HealthResponse,
  LoadedMediaFile,
  StudioFormConfig,
  UploadTarget,
} from '../types/studio';

const DEFAULT_CHUNK_SIZE_BYTES = 3_500_000; // 3.5 MB — safely under Vercel Hobby 4.5 MB cap
const CHUNK_RETRY_LIMIT = 2;

export class ApiError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

async function parseJsonOrThrow<T>(res: Response): Promise<T> {
  const text = await res.text();
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  } catch {
    parsed = null;
  }

  if (!res.ok) {
    const message =
      (parsed && typeof parsed.error === 'string' && parsed.error) ||
      `El servidor devolvió HTTP ${res.status}.`;
    const code = parsed && typeof parsed.code === 'string' ? parsed.code : undefined;
    throw new ApiError(message, res.status, code);
  }

  return (parsed ?? {}) as T;
}

export async function fetchHealth(): Promise<HealthResponse> {
  const res = await fetch('/api/health', {
    method: 'GET',
    cache: 'no-store',
  });
  return parseJsonOrThrow<HealthResponse>(res);
}

export async function createJob(
  config: StudioFormConfig,
  files: { photo: LoadedMediaFile | null; video: LoadedMediaFile; audio: LoadedMediaFile | null },
  accessPin?: string,
): Promise<CreateJobResponse> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (accessPin && accessPin.trim()) {
    headers['X-Studio-Pin'] = accessPin.trim();
  }

  const res = await fetch('/api/jobs', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      enableFaceSwap: config.enableFaceSwap,
      faceSwapperModel: config.faceSwapperModel,
      faceSwapperWeight: config.faceSwapperWeight,
      enableLipSync: config.enableLipSync,
      lipSyncerModel: config.lipSyncerModel,
      lipSyncerWeight: config.lipSyncerWeight,
      resolution: config.resolution,
      aspectRatio: config.aspectRatio,
      framingMode: config.framingMode,
      testClipSeconds: config.useTestClip ? config.testClipSeconds : null,
      authorizedConsent: config.authorizedConsent,
      files: {
        photo: files.photo
          ? { name: files.photo.name, size: files.photo.size, mimeType: files.photo.mimeType }
          : undefined,
        video: { name: files.video.name, size: files.video.size, mimeType: files.video.mimeType },
        audio: files.audio
          ? { name: files.audio.name, size: files.audio.size, mimeType: files.audio.mimeType }
          : undefined,
      },
    }),
  });
  return parseJsonOrThrow<CreateJobResponse>(res);
}

async function computeSha256Hex(blob: Blob): Promise<string | null> {
  if (typeof crypto === 'undefined' || !crypto.subtle) return null;
  try {
    const ab = await blob.arrayBuffer();
    const hash = await crypto.subtle.digest('SHA-256', ab);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return null;
  }
}

function generateUploadId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '');
  }
  return `up_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

function sendXhrBinary(
  method: 'PUT' | 'POST',
  url: string,
  body: Blob,
  headers: Record<string, string>,
  label: string,
  onProgress: (loadedBytes: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url, true);
    for (const [k, v] of Object.entries(headers)) {
      xhr.setRequestHeader(k, v);
    }

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) {
        onProgress(ev.loaded);
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(body.size);
        resolve();
        return;
      }
      let message = `Error al subir ${label} (HTTP ${xhr.status}).`;
      let code: string | undefined;
      try {
        const parsed = JSON.parse(xhr.responseText) as { error?: string; message?: string; code?: string };
        if (parsed.error) message = parsed.error;
        else if (parsed.message) message = parsed.message;
        if (parsed.code) code = parsed.code;
      } catch {
        // Keep fallback HTTP error text
      }
      reject(new ApiError(message, xhr.status, code));
    };

    xhr.onerror = () => {
      reject(new ApiError(`Error de red subiendo ${label}.`, 0));
    };

    xhr.send(body);
  });
}

async function uploadChunkedAuthenticated(
  target: UploadTarget,
  file: File,
  jobToken: string,
  onProgress: (fraction: number) => void,
): Promise<void> {
  const chunkSize = Math.min(
    Math.max(target.chunkSizeBytes || DEFAULT_CHUNK_SIZE_BYTES, 512 * 1024),
    3_700_000,
  );
  const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));
  const uploadId = generateUploadId();
  const contentType = target.contentType || file.type || 'application/octet-stream';
  const encodedName = encodeURIComponent(file.name);

  let uploadedBefore = 0;

  for (let i = 0; i < totalChunks; i += 1) {
    const start = i * chunkSize;
    const end = Math.min(file.size, start + chunkSize);
    const slice = file.slice(start, end);
    const sha256 = await computeSha256Hex(slice);

    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'X-Job-Token': jobToken,
      'X-File-Name': encodedName,
      'X-Upload-Id': uploadId,
      'X-Chunk-Index': String(i),
      'X-Total-Chunks': String(totalChunks),
    };
    if (sha256) {
      headers['X-Chunk-Sha256'] = sha256;
    }

    let attempt = 0;
    while (true) {
      try {
        await sendXhrBinary(
          target.method,
          target.url,
          slice,
          headers,
          `${file.name} (parte ${i + 1}/${totalChunks})`,
          (loaded) => {
            onProgress(Math.min(1, (uploadedBefore + loaded) / Math.max(1, file.size)));
          },
        );
        break;
      } catch (err) {
        const retryable =
          err instanceof ApiError && (err.status === 0 || err.status >= 500 || err.status === 429);
        if (!retryable || attempt >= CHUNK_RETRY_LIMIT) {
          throw err;
        }
        attempt += 1;
        await new Promise((r) => setTimeout(r, 600 * attempt));
      }
    }
    uploadedBefore += slice.size;
    onProgress(Math.min(1, uploadedBefore / Math.max(1, file.size)));
  }
}

/**
 * Supports all 4 real transfer mechanisms with accurate byte-level progress:
 *  1. `vercel_blob_client` — Direct multipart upload to Private Vercel Blob (no 4.5 MB cap).
 *  2. `direct_signed`      — Direct PUT to presigned S3 / Backblaze B2 / Supabase Storage URL.
 *  3. `direct_worker`      — Direct HMAC-signed PUT to external HTTPS worker (CORS).
 *  4. `chunked_proxy` / `api_proxy` — Automatic 3.5 MB authenticated SHA-256 chunks through Vercel
 *     whenever file > chunk size, bypassing Vercel Hobby's 4.5 MB serverless body limit.
 */
export async function uploadFileWithProgress(
  target: UploadTarget,
  file: File,
  jobToken: string,
  onProgress: (fraction: number) => void,
): Promise<void> {
  // 1. Direct multipart upload to Vercel Blob Private (zero serverless payload)
  if (target.strategy === 'vercel_blob_client' && target.clientToken && target.pathname) {
    await putVercelBlob(target.pathname, file, {
      access: 'private',
      token: target.clientToken,
      contentType: target.contentType || file.type || 'application/octet-stream',
      multipart: file.size > 4 * 1024 * 1024,
      onUploadProgress: (ev) => {
        if (ev.total > 0) {
          onProgress(Math.min(1, ev.loaded / ev.total));
        }
      },
    });
    onProgress(1);
    return;
  }

  // 2. Direct presigned URL (Backblaze B2 / S3 / R2 / Supabase Storage)
  if (target.strategy === 'direct_signed') {
    await sendXhrBinary(
      target.method,
      target.url,
      file,
      { 'Content-Type': target.contentType || file.type || 'application/octet-stream' },
      file.name,
      (loaded) => onProgress(Math.min(1, loaded / Math.max(1, file.size))),
    );
    return;
  }

  // 3. Direct HMAC-signed upload straight to external worker HTTPS
  if (target.strategy === 'direct_worker') {
    await sendXhrBinary(
      target.method,
      target.url,
      file,
      {
        'Content-Type': target.contentType || file.type || 'application/octet-stream',
        'X-Job-Token': jobToken,
        'X-File-Name': encodeURIComponent(file.name),
      },
      file.name,
      (loaded) => onProgress(Math.min(1, loaded / Math.max(1, file.size))),
    );
    return;
  }

  // 4. Chunked authenticated proxy upload whenever > 3.5 MB (bypasses Vercel 4.5 MB limit)
  const chunkThreshold = target.chunkSizeBytes || DEFAULT_CHUNK_SIZE_BYTES;
  if (target.strategy === 'chunked_proxy' || file.size > chunkThreshold) {
    await uploadChunkedAuthenticated(target, file, jobToken, onProgress);
    return;
  }

  // Fast single-request authenticated upload for small files (<= 3.5 MB)
  const sha = await computeSha256Hex(file);
  const headers: Record<string, string> = {
    'X-Job-Token': jobToken,
    'X-File-Name': encodeURIComponent(file.name),
    'Content-Type': target.contentType || file.type || 'application/octet-stream',
  };
  if (sha) headers['X-Chunk-Sha256'] = sha;

  await sendXhrBinary(target.method, target.url, file, headers, file.name, (loaded) =>
    onProgress(Math.min(1, loaded / Math.max(1, file.size))),
  );
}

export async function startJob(jobId: string, accessToken: string): Promise<Omit<ActiveJobState, 'accessToken'>> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/start`, {
    method: 'POST',
    headers: {
      'X-Job-Token': accessToken,
      'Content-Type': 'application/json',
    },
  });
  return parseJsonOrThrow<Omit<ActiveJobState, 'accessToken'>>(res);
}

export async function fetchJob(jobId: string, accessToken: string): Promise<Omit<ActiveJobState, 'accessToken'>> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, {
    method: 'GET',
    cache: 'no-store',
    headers: {
      'X-Job-Token': accessToken,
    },
  });
  return parseJsonOrThrow<Omit<ActiveJobState, 'accessToken'>>(res);
}

export async function fetchResultVideoBlob(
  jobId: string,
  accessToken: string,
): Promise<{ blobUrl: string; filename: string; sizeBytes: number }> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/download`, {
    method: 'GET',
    cache: 'no-store',
    headers: {
      'X-Job-Token': accessToken,
    },
  });

  if (!res.ok) {
    await parseJsonOrThrow(res);
  }

  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const payload = (await res.json()) as {
      strategy?: string;
      url?: string;
      filename?: string;
      requiresJobTokenHeader?: boolean;
    };
    if (!payload.url) {
      throw new ApiError('El servidor no entregó URL firmada de descarga.', 502);
    }
    const headers: Record<string, string> = {};
    if (payload.requiresJobTokenHeader) {
      headers['X-Job-Token'] = accessToken;
    }
    const mediaRes = await fetch(payload.url, { method: 'GET', cache: 'no-store', headers });
    if (!mediaRes.ok) {
      throw new ApiError(`No se pudo descargar el MP4 desde la URL firmada (${mediaRes.status}).`, mediaRes.status);
    }
    const blob = await mediaRes.blob();
    return {
      blobUrl: URL.createObjectURL(blob),
      filename: payload.filename || `dillingher-studio-${jobId.slice(0, 8)}.mp4`,
      sizeBytes: blob.size,
    };
  }

  const blob = await res.blob();
  return {
    blobUrl: URL.createObjectURL(blob),
    filename: `dillingher-studio-${jobId.slice(0, 8)}.mp4`,
    sizeBytes: blob.size,
  };
}

export async function deleteJob(
  jobId: string,
  accessToken: string,
): Promise<{ deleted: boolean; deletedObjects?: number; message?: string }> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
    headers: {
      'X-Job-Token': accessToken,
    },
  });
  return parseJsonOrThrow(res);
}
