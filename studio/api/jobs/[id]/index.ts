import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getServerConfig, isPullQueueMode } from '../../_lib/config';
import { deleteQueueJob, getQueueJob } from '../../_lib/queueBackend';
import { extractJobToken, isValidJobId, setNoStoreHeaders } from '../../_lib/security';
import { deleteSupabaseJob, getSupabaseJob } from '../../_lib/supabaseBackend';
import { fetchWorker, workerHeaders } from '../../_lib/workerProxy';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setNoStoreHeaders(res);

  const jobId = req.query.id;
  if (!isValidJobId(jobId)) {
    return res.status(400).json({ code: 'INVALID_JOB_ID', error: 'Identificador de trabajo inválido.' });
  }

  const token = extractJobToken(req);
  if (!token) {
    return res.status(401).json({
      code: 'UNAUTHORIZED',
      error: 'Se requiere token privado del trabajo (X-Job-Token) para acceder o eliminar archivos.',
    });
  }

  const config = getServerConfig();
  if (config.mode === 'unconfigured') {
    return res.status(503).json({
      code: 'ENGINE_NOT_CONFIGURED',
      error: 'No hay backend de almacenamiento/procesamiento configurado en Vercel.',
    });
  }

  if (req.method === 'GET') {
    if (isPullQueueMode(config.mode)) {
      const result = await getQueueJob(config, jobId, token);
      if (!result.ok) {
        return res.status(result.status).json({ error: result.error });
      }
      return res.status(200).json(result.job);
    }
    if (config.mode === 'supabase') {
      const result = await getSupabaseJob(config, jobId, token);
      if (!result.ok) {
        return res.status(result.status).json({ error: result.error });
      }
      return res.status(200).json(result.job);
    }
    try {
      const upstream = await fetchWorker(config, `/api/jobs/${jobId}`, {
        method: 'GET',
        headers: workerHeaders(config, token),
      });
      const text = await upstream.text();
      res.status(upstream.status);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.send(text);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Error de red.';
      return res.status(503).json({ error: `Worker externo inalcanzable: ${message}` });
    }
  }

  if (req.method === 'DELETE') {
    if (isPullQueueMode(config.mode)) {
      const result = await deleteQueueJob(config, jobId, token);
      if (!result.ok) {
        return res.status(result.status).json({ error: result.error });
      }
      return res.status(200).json({
        deleted: true,
        jobId: result.jobId,
        deletedObjects: result.deletedObjects,
        message: 'Archivos temporales privados eliminados permanentemente.',
      });
    }
    if (config.mode === 'supabase') {
      const result = await deleteSupabaseJob(config, jobId, token);
      if (!result.ok) {
        return res.status(result.status).json({ error: result.error });
      }
      return res.status(200).json({
        deleted: true,
        jobId: result.jobId,
        deletedObjects: result.deletedObjects,
        message: 'Archivos temporales privados eliminados permanentemente.',
      });
    }
    try {
      const upstream = await fetchWorker(config, `/api/jobs/${jobId}`, {
        method: 'DELETE',
        headers: workerHeaders(config, token),
      });
      const text = await upstream.text();
      res.status(upstream.status);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.send(text);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Error de red.';
      return res.status(503).json({ error: `Worker externo inalcanzable: ${message}` });
    }
  }

  return res.status(405).json({ error: 'Método no permitido. Usá GET o DELETE.' });
}
