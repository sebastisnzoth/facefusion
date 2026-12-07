import type { VercelRequest, VercelResponse } from '@vercel/node';
import { CHUNK_SIZE_BYTES, getServerConfig, isPullQueueMode, MAX_BYTES } from './_lib/config';
import { getQueueHealth, probeBlobWritable } from './_lib/queueBackend';
import { setNoStoreHeaders } from './_lib/security';
import { getSupabaseHealth } from './_lib/supabaseBackend';
import { fetchWorker, workerHeaders } from './_lib/workerProxy';

let writeProbeCache: { at: number; ok: boolean; error?: string } | null = null;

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
  };

  if (isPullQueueMode(config.mode)) {
    const q = await getQueueHealth(config);
    const blockers: string[] = [];

    // A suspended / exhausted private store still answers list() calls, so the
    // deployment used to advertise storageReady=true while every job creation
    // failed with 502. Probe a real write (cached for 60s to stay polite).
    let storageWritable = q.storageReady;
    let storageError: string | undefined;
    if (
      q.storageReady &&
      (config.mode === 'vercel_blob' || config.mode === 'upstash_blob' || config.mode === 'upstash_s3')
    ) {
      const cached = writeProbeCache;
      if (cached && Date.now() - cached.at < 60_000) {
        storageWritable = cached.ok;
        storageError = cached.error;
      } else {
        const probe = await probeBlobWritable(config);
        writeProbeCache = { at: Date.now(), ok: probe.ok, error: probe.error };
        storageWritable = probe.ok;
        storageError = probe.error;
      }
    }
    if (!storageWritable) {
      blockers.push(
        `El almacenamiento privado ${config.mode} está configurado pero rechaza escrituras${
          storageError ? `: ${storageError}` : '.'
        } Revisá la cuota/estado del store de Vercel Blob o configurá un backend alternativo (Upstash + S3) antes de crear trabajos.`,
      );
    }
    if (!q.storageReady && q.error) blockers.push(q.error);
    for (const issue of config.diagnostics.issues) {
      blockers.push(`${issue.code}: ${issue.message}${issue.missing?.length ? ` Faltan: ${issue.missing.join(', ')}.` : ''}`);
    }
    if (!config.workerToken) {
      blockers.push(
        'Falta configurar STUDIO_WORKER_TOKEN en Vercel para autenticar workers externos en /api/worker/*.',
      );
    }
    if (storageWritable && q.workersOnline === 0) {
      blockers.push(
        `Almacenamiento privado y cola persistente (${config.mode}) activos, pero hay 0 workers externos FaceFusion conectados. Ejecutá: python worker/pull_worker.py (Kaggle T4 x2 gratis o equipo local).`,
      );
    }
    return res.status(200).json({
      ...base,
      configured: storageWritable && Boolean(config.workerToken),
      storageReady: storageWritable,
      storageWritable,
      queueReady: q.queueReady,
      queueDepth: q.queueDepth,
      quotaPolicy: config.quotas,
      diagnostics: config.diagnostics,
      workersOnline: q.workersOnline,
      workers: q.workers,
      engineStatus:
        !storageWritable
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

  return res.status(200).json({
    ...base,
    configured: false,
    storageReady: false,
    queueReady: false,
    queueDepth: 0,
    workersOnline: 0,
    workers: [],
    engineStatus: 'unconfigured',
    diagnostics: config.diagnostics,
    blockers: [
      ...config.diagnostics.issues.map(
        (issue) => `${issue.code}: ${issue.message}${issue.missing?.length ? ` Faltan: ${issue.missing.join(', ')}.` : ''}`,
      ),
      'No hay almacenamiento privado externo ni worker FaceFusion configurado en las variables de entorno de Vercel (los proyectos Supabase existentes no se modifican).',
      'Opción 1 (1 clic en Vercel Hobby, USD 0, sin tarjeta): habilitá Vercel Blob Private (BLOB_READ_WRITE_TOKEN) + STUDIO_WORKER_TOKEN y ejecutá worker/pull_worker.py en Kaggle T4 x2 o PC local.',
      'Opción 2 (USD 0, sin tarjeta, 10 GB): configurá Upstash Redis (UPSTASH_REDIS_REST_URL/TOKEN) + Backblaze B2 (S3_*) + STUDIO_WORKER_TOKEN y ejecutá worker/pull_worker.py.',
      'Opción 3 (HTTP directo con carga fragmentada 3.5 MB): configurá STUDIO_WORKER_URL + STUDIO_WORKER_TOKEN apuntando a worker/studio_server.py (PC local / HF Spaces CPU).',
    ],
  });
}
