import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getServerConfig, isPullQueueMode } from '../../_lib/config';
import { startQueueJob } from '../../_lib/queueBackend';
import { extractJobToken, isValidJobId, setNoStoreHeaders } from '../../_lib/security';
import { startSupabaseJob } from '../../_lib/supabaseBackend';
import { fetchWorker, workerHeaders } from '../../_lib/workerProxy';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setNoStoreHeaders(res);

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método no permitido. Usá POST.' });
  }

  const jobId = req.query.id;
  if (!isValidJobId(jobId)) {
    return res.status(400).json({ error: 'Identificador de trabajo inválido.' });
  }

  const token = extractJobToken(req);
  if (!token) {
    return res.status(401).json({ error: 'Token privado X-Job-Token requerido.' });
  }

  const config = getServerConfig();
  if (config.mode === 'unconfigured') {
    return res.status(503).json({ code: 'ENGINE_NOT_CONFIGURED', error: 'Motor de procesamiento no configurado.' });
  }

  if (isPullQueueMode(config.mode)) {
    const result = await startQueueJob(config, jobId, token);
    if (!result.ok) {
      return res.status(result.status).json({ status: 'error', error: result.error });
    }
    return res.status(200).json(result.job);
  }

  if (config.mode === 'supabase') {
    const result = await startSupabaseJob(config, jobId, token);
    if (!result.ok) {
      return res.status(result.status).json({ status: 'error', error: result.error });
    }
    return res.status(200).json(result.job);
  }

  try {
    const upstream = await fetchWorker(config, `/api/jobs/${jobId}/start`, {
      method: 'POST',
      headers: workerHeaders(config, token, { 'Content-Type': 'application/json' }),
      timeoutMs: 15_000,
    });
    const text = await upstream.text();
    res.status(upstream.status);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.send(text);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Error de red.';
    return res.status(503).json({ status: 'error', error: `Worker externo inalcanzable: ${message}` });
  }
}
