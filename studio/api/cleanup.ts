import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getServerConfig, isPullQueueMode } from './_lib/config';
import { cleanupExpiredQueueJobs } from './_lib/queueBackend';
import { safeEqual, setNoStoreHeaders } from './_lib/security';
import { cleanupExpiredSupabaseJobs } from './_lib/supabaseBackend';
import { fetchWorker, workerHeaders } from './_lib/workerProxy';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setNoStoreHeaders(res);

  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Método no permitido.' });
  }

  const config = getServerConfig();
  if (config.cronSecret) {
    const auth = req.headers.authorization;
    const expected = `Bearer ${config.cronSecret}`;
    if (typeof auth !== 'string' || !safeEqual(auth, expected)) {
      return res.status(401).json({ error: 'Autorización inválida para limpieza programada.' });
    }
  }

  if (isPullQueueMode(config.mode)) {
    try {
      const stats = await cleanupExpiredQueueJobs(config);
      return res.status(200).json({
        ok: true,
        mode: config.mode,
        timestamp: new Date().toISOString(),
        ...stats,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Error en limpieza programada.';
      return res.status(500).json({ ok: false, error: message });
    }
  }

  if (config.mode === 'supabase') {
    try {
      const stats = await cleanupExpiredSupabaseJobs(config);
      return res.status(200).json({
        ok: true,
        mode: 'supabase',
        timestamp: new Date().toISOString(),
        ...stats,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Error en limpieza Supabase.';
      return res.status(500).json({ ok: false, error: message });
    }
  }

  if (config.mode === 'worker_http') {
    try {
      const upstream = await fetchWorker(config, '/api/cleanup', {
        method: 'POST',
        headers: workerHeaders(config),
      });
      const text = await upstream.text();
      res.status(upstream.status);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.send(text);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Worker inalcanzable.';
      return res.status(503).json({ ok: false, error: message });
    }
  }

  return res.status(200).json({
    ok: true,
    mode: 'unconfigured',
    deletedJobs: 0,
    deletedObjects: 0,
    timestamp: new Date().toISOString(),
    note: 'Sin almacenamiento externo configurado; no existen archivos persistidos en Vercel.',
  });
}
