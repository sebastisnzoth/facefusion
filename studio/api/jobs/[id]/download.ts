import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getServerConfig } from '../../_lib/config';
import { extractJobToken, isValidJobId, setNoStoreHeaders } from '../../_lib/security';
import { getSupabaseDownload } from '../../_lib/supabaseBackend';
import { fetchWorker, workerHeaders } from '../../_lib/workerProxy';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setNoStoreHeaders(res);

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Método no permitido. Usá GET.' });
  }

  const jobId = req.query.id;
  if (!isValidJobId(jobId)) {
    return res.status(400).json({ error: 'Identificador de trabajo inválido.' });
  }

  const token = extractJobToken(req);
  if (!token) {
    return res.status(401).json({
      error: 'Se requiere token privado X-Job-Token para descargar el resultado.',
    });
  }

  const config = getServerConfig();
  if (config.mode === 'unconfigured') {
    return res.status(503).json({ error: 'Motor de procesamiento no configurado.' });
  }

  if (config.mode === 'supabase') {
    const result = await getSupabaseDownload(config, jobId, token);
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }
    return res.status(200).json({
      strategy: 'signed_url',
      url: result.signedUrl,
      filename: result.filename,
      expiresInSec: result.expiresInSec,
    });
  }

  try {
    const upstream = await fetchWorker(config, `/api/jobs/${jobId}/download`, {
      method: 'GET',
      headers: workerHeaders(config, token),
      timeoutMs: 25_000,
    });
    if (!upstream.ok) {
      const text = await upstream.text();
      res.status(upstream.status);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.send(text);
    }
    const contentType = upstream.headers.get('content-type') || 'video/mp4';
    const filename = `dillingher-studio-${jobId.slice(0, 8)}.mp4`;
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', String(buf.length));
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.status(200).send(buf);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Error descargando resultado.';
    return res.status(503).json({ error: message });
  }
}
