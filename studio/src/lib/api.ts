import type {
  ActiveJobState,
  CreateJobResponse,
  HealthResponse,
  LoadedMediaFile,
  StudioFormConfig,
  UploadTarget,
} from '../types/studio';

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

export function uploadFileWithProgress(
  target: UploadTarget,
  file: File,
  jobToken: string,
  onProgress: (fraction: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(target.method, target.url, true);

    if (target.strategy === 'api_proxy') {
      xhr.setRequestHeader('X-Job-Token', jobToken);
      xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    }
    xhr.setRequestHeader('Content-Type', target.contentType || file.type || 'application/octet-stream');

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        onProgress(Math.min(1, ev.loaded / ev.total));
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(1);
        resolve();
        return;
      }
      let message = `Error al subir ${file.name} (HTTP ${xhr.status}).`;
      try {
        const parsed = JSON.parse(xhr.responseText) as { error?: string; message?: string };
        if (parsed.error) message = parsed.error;
        else if (parsed.message) message = parsed.message;
      } catch {
        // Keep fallback HTTP error text
      }
      reject(new ApiError(message, xhr.status));
    };

    xhr.onerror = () => {
      reject(new ApiError(`Error de red subiendo ${file.name}.`, 0));
    };

    xhr.send(file);
  });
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
    };
    if (!payload.url) {
      throw new ApiError('El servidor no entregó URL firmada de descarga.', 502);
    }
    const mediaRes = await fetch(payload.url, { method: 'GET', cache: 'no-store' });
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
