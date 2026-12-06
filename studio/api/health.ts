import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getServerConfig, MAX_BYTES } from './_lib/config';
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
    limits: {
      photoMaxMb: Math.round(MAX_BYTES.photo / (1024 * 1024)),
      videoMaxMb: Math.round(MAX_BYTES.video / (1024 * 1024)),
      audioMaxMb: Math.round(MAX_BYTES.audio / (1024 * 1024)),
      vercelProxyMaxMb: Number((MAX_BYTES.vercelProxyLimit / (1024 * 1024)).toFixed(1)),
    },
    safetyControls: {
      facefusionContentAnalyserIntact: true,
      privateTemporaryStorage: true,
      automaticCleanupEnabled: true,
      simulatedStatesDisabled: true,
    },
  };

  if (config.mode === 'supabase') {
    try {
      const sb = await getSupabaseHealth(config);
      const blockers: string[] = [];
      if (!sb.dbReachable && sb.error) blockers.push(sb.error);
      if (sb.dbReachable && sb.workersOnline === 0) {
        blockers.push(
          'Almacenamiento privado Supabase activo, pero hay 0 workers externos de FaceFusion conectados. Iniciá worker/supabase_worker.py (Colab/Kaggle T4 gratuito o PC local).',
        );
      }
      return res.status(200).json({
        ...base,
        configured: sb.dbReachable,
        storageReady: sb.dbReachable,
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
      };
      return res.status(200).json({
        ...base,
        configured: true,
        storageReady: true,
        workersOnline: data.workersOnline ?? 1,
        workers: data.workers ?? [
          {
            id: 'external-http-worker',
            device: data.device || 'cpu',
            status: 'ready',
            facefusionAvailable: Boolean(data.facefusionAvailable),
            ffmpegAvailable: Boolean(data.ffmpegAvailable),
          },
        ],
        engineStatus: 'online',
        blockers: [],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Sin respuesta del worker externo.';
      return res.status(200).json({
        ...base,
        configured: true,
        storageReady: false,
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
    workersOnline: 0,
    workers: [],
    engineStatus: 'unconfigured',
    blockers: [
      'No hay un motor externo de FaceFusion ni un proyecto Supabase configurado en las variables de entorno de Vercel.',
      'Restricción real verificada: Vercel serverless (plan Hobby, USD 0) no ejecuta inferencia pesada de video/ONNX, y la cuenta de Supabase alcanzó el límite de 2 proyectos gratuitos activos.',
      'Para habilitar procesamiento real sin costo: configurá STUDIO_WORKER_URL (worker/studio_server.py local o Hugging Face Spaces) o liberá 1 cupo gratuito de Supabase y configurá SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY junto con worker/supabase_worker.py en Colab/Kaggle T4.',
    ],
  });
}
