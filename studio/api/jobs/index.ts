import type { VercelRequest, VercelResponse } from '@vercel/node';
import { CHUNK_SIZE_BYTES, getServerConfig, isPullQueueMode, type MediaKind } from '../_lib/config';
import { checkQuota, createQueueJob } from '../_lib/queueBackend';
import {
  createWorkerDirectSignature,
  parseJobInput,
  setNoStoreHeaders,
  verifyAccessPin,
} from '../_lib/security';
import { createSupabaseJob } from '../_lib/supabaseBackend';
import { fetchWorker, workerHeaders } from '../_lib/workerProxy';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setNoStoreHeaders(res);

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método no permitido. Usá POST /api/jobs.' });
  }

  const config = getServerConfig();
  if (!verifyAccessPin(req, config)) {
    return res.status(401).json({
      code: 'INVALID_PIN',
      error: 'PIN de acceso al estudio inválido o ausente.',
    });
  }

  const parsed = parseJobInput(req.body);
  if (!parsed.ok) {
    return res.status(400).json({
      code: 'VALIDATION_ERROR',
      status: 'error',
      error: parsed.error,
    });
  }

  if (config.mode === 'unconfigured') {
    return res.status(503).json({
      code: 'ENGINE_NOT_CONFIGURED',
      status: 'error',
      error:
        'Motor de procesamiento no conectado en este despliegue. Configurá Vercel Blob Private (BLOB_READ_WRITE_TOKEN), Upstash+S3/Backblaze B2, o STUDIO_WORKER_URL junto con STUDIO_WORKER_TOKEN en Vercel. No se simulan procesos ni videos.',
    });
  }

  if (isPullQueueMode(config.mode)) {
    // Enforce the free-tier budget before touching private storage.
    const incomingBytes = ['photo', 'video', 'audio'].reduce((total, kind) => {
      const entry = parsed.value.files[kind as MediaKind];
      return total + (entry ? entry.size : 0);
    }, 0);
    const quota = await checkQuota(config, incomingBytes);
    if (!quota.ok) {
      return res.status(quota.status ?? 429).json({
        code: quota.code ?? 'QUOTA_REACHED',
        status: 'error',
        error: quota.error,
        usage: quota.usage,
        limits: quota.limits,
      });
    }
    try {
      const created = await createQueueJob(config, parsed.value);
      return res.status(201).json(created);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Error creando trabajo en cola persistente.';
      return res.status(502).json({
        code: 'STORAGE_ERROR',
        status: 'error',
        error: message,
      });
    }
  }

  if (config.mode === 'supabase') {
    try {
      const created = await createSupabaseJob(config, parsed.value);
      return res.status(201).json(created);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Error creando trabajo en Supabase.';
      return res.status(502).json({
        code: 'STORAGE_ERROR',
        status: 'error',
        error: message,
      });
    }
  }

  try {
    const upstream = await fetchWorker(config, '/api/jobs', {
      method: 'POST',
      headers: workerHeaders(config, null, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(parsed.value),
      timeoutMs: 12_000,
    });
    const text = await upstream.text();
    if (!upstream.ok) {
      res.status(upstream.status);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.send(text);
    }

    const created = JSON.parse(text) as {
      id: string;
      accessToken: string;
      status: string;
      progress: number;
      expiresAt: string;
      uploads?: Record<string, { url: string; method: string; strategy: string; contentType: string; chunkSizeBytes?: number }>;
    };

    // Upgrade upload descriptors with either HMAC-signed direct-to-worker URL or
    // authenticated 3.5 MB chunked proxy strategy (bypasses Vercel Hobby 4.5 MB body limit).
    if (created.uploads && created.id) {
      const exp = Math.floor(Date.now() / 1000) + 600;
      for (const kind of ['photo', 'video', 'audio'] as MediaKind[]) {
        const entry = created.uploads[kind];
        if (!entry) continue;
        if (config.workerPublicUrl && config.workerToken) {
          const sig = createWorkerDirectSignature(config.workerToken, 'upload', created.id, kind, exp);
          created.uploads[kind] = {
            ...entry,
            url: `${config.workerPublicUrl}/api/jobs/${encodeURIComponent(created.id)}/upload?kind=${kind}&exp=${exp}&sig=${encodeURIComponent(sig)}`,
            strategy: 'direct_worker',
            chunkSizeBytes: CHUNK_SIZE_BYTES,
          };
        } else {
          created.uploads[kind] = {
            ...entry,
            url: `/api/jobs/${encodeURIComponent(created.id)}/upload?kind=${kind}`,
            strategy: 'chunked_proxy',
            chunkSizeBytes: CHUNK_SIZE_BYTES,
          };
        }
      }
    }

    return res.status(upstream.status).json(created);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Worker externo inalcanzable.';
    return res.status(503).json({
      code: 'WORKER_UNREACHABLE',
      status: 'error',
      error: `No se pudo contactar al worker externo de FaceFusion: ${message}`,
    });
  }
}
