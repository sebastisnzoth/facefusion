import type { VercelRequest, VercelResponse } from '@vercel/node';
import { CHUNK_SIZE_BYTES, getServerConfig, isPullQueueMode, MAX_BYTES } from './_lib/config';
import { getQueueHealth } from './_lib/queueBackend';
import { setNoStoreHeaders } from './_lib/security';
import { getSupabaseHealth } from './_lib/supabaseBackend';
import { fetchWorker, workerHeaders } from './_lib/workerProxy';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setNoStoreHeaders(res);

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Método no permitido. Usá GET.' });
  }

  const config = getServerConfig();
  const base = {
    service: 'dillingher-ai-video-studio',
    timestamp: new Date().toISOString(),
    environment: config.vercelEnv,
    mode: config.mode,
    pinRequired: Boolean(config.accessPin),
    ttlMinutes: config.ttlMinutes,
    costTier: 'USD 0 (Vercel Hobby)',
    uploadCapabilities: {
      chunkedEnabled: true,
      chunkSizeMb: Number((CHUNK_SIZE_BYTES / (1024 * 1024)).toFixed(2)),
      directUploadEnabled:
        config.mode === 'upstash_s3' ||
        config.mode === 'upstash_blob' ||
        config.mode === 'vercel_blob' ||
        config.mode === 'supabase' ||
        Boolean(config.mode === 'worker_http' && config.workerPublicUrl && config.workerToken),
    },
    limits: {
      photoMaxMb: Math.round(MAX_BYTES.photo / (1024 * 1024)),
      videoMaxMb: Math.round(MAX_BYTES.video / (1024 * 1024)),
      audioMaxMb: Math.round(MAX_BYTES.audio / (1024 * 1024)),
      vercelProxyMaxMb: Number((MAX_BYTES.vercelProxyLimit / (1024 * 1024)).toFixed(1)),
      chunkSizeMb: Number((CHUNK_SIZE_BYTES / (1024 * 1024)).toFixed(2)),
    },
    safetyControls: {
      facefusionContentAnalyserIntact: true,
      privateTemporaryStorage: true,
      automaticCleanupEnabled: true,
      simulatedStatesDisabled: true,
    },
    diagnostics: {
      override: config.diagnostics.override,
      issues: config.diagnostics.issues,
      notices: config.diagnostics.notices,
      sanitized: config.diagnostics.sanitized,
      s3: config.diagnostics.s3,
      upstash: config.diagnostics.upstash,
      blobFallbackInUse: config.diagnostics.blobFallbackInUse,
    },
  };

  if (isPullQueueMode(config.mode)) {
    const q = await getQueueHealth(config);
    const blockers: string[] = [];
    if (!q.storageReady && q.error) blockers.push(q.error);
    for (const issue of config.diagnostics.issues) {
      if (issue.severity === 'error') {
        blockers.push(`[${issue.code}] ${issue.message}`);
      }
    }
    if (!config.workerToken) {
      blockers.push(
        'Falta configurar STUDIO_WORKER_TOKEN en Vercel para autenticar workers externos en /api/worker/*.',
      );
    }
    if (q.storageReady && q.workersOnline === 0) {
      blockers.push(
        `Almacenamiento privado y cola persistente (${config.mode}) activos, pero hay 0 workers externos FaceFusion conectados. Ejecutá: python worker/pull_worker.py (Kaggle T4 x2 gratis o equipo local).`,
      );
    }
    return res.status(200).json({
      ...base,
      configured: q.storageReady && Boolean(config.workerToken),
      storageReady: q.storageReady,
      queueReady: q.queueReady,
      queueDepth: q.queueDepth,
      workersOnline: q.workersOnline,
      workers: q.workers,
      engineStatus:
        !q.storageReady
          ? 'error'
          : !config.workerToken
            ? 'error'
            : q.workersOnline > 0
              ? 'online'
              : 'waiting_worker',
      blockers,
    });
  }

  if (config.mode === 'supabase') {
    try {
      const sb = await getSupabaseHealth(config);
      const blockers: string[] = [];
      if (!sb.dbReachable && sb.error) blockers.push(sb.error);
      if (sb.dbReachable && sb.workersOnline === 0) {
        blockers.push(
          'Almacenamiento privado Supabase activo, pero hay 0 workers externos de FaceFusion conectados. Iniciá worker/supabase_worker.py (Kaggle T4 x2 o PC local).',
        );
      }
      return res.status(200).json({
        ...base,
        configured: sb.dbReachable,
        storageReady: sb.dbReachable,
        queueReady: sb.dbReachable,
        workersOnline: sb.workersOnline,
        workers: sb.workers,
        engineStatus: !sb.dbReachable ? 'error' : sb.workersOnline > 0 ? 'online' : 'waiting_worker',
        blockers,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Error inesperado consultando Supabase.';
      return res.status(200).json({
        ...base,
        configured: false,
        storageReady: false,
        queueReady: false,
        workersOnline: 0,
        workers: [],
        engineStatus: 'error',
        blockers: [msg],
      });
    }
  }

  if (config.mode === 'worker_http') {
    try {
      const upstream = await fetchWorker(config, '/api/health', {
        method: 'GET',
        headers: workerHeaders(config),
        timeoutMs: 6_000,
      });
      if (!upstream.ok) {
        return res.status(200).json({
          ...base,
          configured: true,
          storageReady: false,
          queueReady: false,
          workersOnline: 0,
          workers: [],
          engineStatus: 'offline',
          blockers: [`El worker externo respondió HTTP ${upstream.status}.`],
        });
      }
      const data = (await upstream.json()) as {
        workersOnline?: number;
        device?: string;
        facefusionAvailable?: boolean;
        ffmpegAvailable?: boolean;
        workers?: Array<Record<string, unknown>>;
        queueDepth?: number;
        blockers?: string[];
      };
      const onlineCount = data.workersOnline ?? 0;
      return res.status(200).json({
        ...base,
        configured: true,
        storageReady: true,
        queueReady: true,
        queueDepth: data.queueDepth ?? 0,
        workersOnline: onlineCount,
        workers: data.workers ?? [
          {
            id: 'external-http-worker',
            device: data.device || 'cpu',
            status: onlineCount > 0 ? 'ready' : 'missing_dependencies',
            facefusionAvailable: Boolean(data.facefusionAvailable),
            ffmpegAvailable: Boolean(data.ffmpegAvailable),
          },
        ],
        engineStatus: onlineCount > 0 ? 'online' : 'error',
        blockers: Array.isArray(data.blockers) ? data.blockers : [],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Sin respuesta del worker externo.';
      return res.status(200).json({
        ...base,
        configured: true,
        storageReady: false,
        queueReady: false,
        workersOnline: 0,
        workers: [],
        engineStatus: 'offline',
        blockers: [`No se pudo conectar al worker externo configurado: ${msg}`],
      });
    }
  }

  const diagBlockers = config.diagnostics.issues.map((i) => `[${i.code}] ${i.message}`);

  return res.status(200).json({
    ...base,
    configured: false,
    storageReady: false,
    queueReady: false,
    queueDepth: 0,
    workersOnline: 0,
    workers: [],
    engineStatus: 'unconfigured',
    blockers:
      diagBlockers.length > 0
        ? diagBlockers
        : [
            'No hay almacenamiento privado externo ni worker FaceFusion configurado en las variables de entorno de Vercel (los proyectos Supabase existentes no se modifican).',
            'Opción 1 (USD 0, sin tarjeta, 10 GB): configurá Upstash Redis (UPSTASH_REDIS_REST_URL/TOKEN) + Backblaze B2 (S3_*) + STUDIO_WORKER_TOKEN y ejecutá worker/pull_worker.py.',
            'Opción 2 (Vercel Hobby, USD 0): habilitá Vercel Blob Private (BLOB_READ_WRITE_TOKEN) + STUDIO_WORKER_TOKEN y ejecutá worker/pull_worker.py.',
            'Opción 3 (HTTP directo con carga fragmentada 3.5 MB): configurá STUDIO_WORKER_URL + STUDIO_WORKER_TOKEN apuntando a worker/studio_server.py.',
          ],
  });
}
