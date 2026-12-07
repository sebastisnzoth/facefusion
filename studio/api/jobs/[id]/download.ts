import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getServerConfig, isPullQueueMode } from '../../_lib/config';
import { getQueueDownload } from '../../_lib/queueBackend';
import {
  createWorkerDirectSignature,
  extractJobToken,
  isValidJobId,
  setNoStoreHeaders,
} from '../../_lib/security';
import { getSupabaseDownload } from '../../_lib/supabaseBackend';
import { fetchWorker, workerHeaders } from '../../_lib/workerProxy';

async function pipeWebStream(stream: ReadableStream<Uint8Array>, res: VercelResponse): Promise<void> {
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const ok = res.write(Buffer.from(value));
        if (!ok) {
          await new Promise<void>((resolve) => res.once('drain', resolve));
        }
      }
    }
  } finally {
    reader.releaseLock();
    res.end();
  }
}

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
    return res.status(503).json({ code: 'ENGINE_NOT_CONFIGURED', error: 'Motor de procesamiento no configurado.' });
  }

  if (isPullQueueMode(config.mode)) {
    const result = await getQueueDownload(config, jobId, token);
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }
    if (result.kind === 'signed_url') {
      return res.status(200).json({
        strategy: 'signed_url',
        url: result.signedUrl,
        filename: result.filename,
        expiresInSec: result.expiresInSec,
      });
    }
    res.status(200);
    res.setHeader('Content-Type', result.contentType);
    if (result.size > 0) {
      res.setHeader('Content-Length', String(result.size));
    }
    res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
    await pipeWebStream(result.stream, res);
    return;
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

  // worker_http: return direct HMAC-signed download URL when STUDIO_WORKER_PUBLIC_URL is set
  const filename = `dillingher-studio-${jobId.slice(0, 8)}.mp4`;
  if (config.workerPublicUrl && config.workerToken && req.query.stream !== '1') {
    const exp = Math.floor(Date.now() / 1000) + 180;
    const sig = createWorkerDirectSignature(config.workerToken, 'download', jobId, 'output', exp);
    return res.status(200).json({
      strategy: 'signed_url',
      url: `${config.workerPublicUrl}/api/jobs/${encodeURIComponent(jobId)}/download?exp=${exp}&sig=${encodeURIComponent(sig)}`,
      filename,
      expiresInSec: 180,
      requiresJobTokenHeader: true,
    });
  }

  try {
    const extra: Record<string, string> = {};
    if (typeof req.headers.range === 'string') {
      extra.Range = req.headers.range;
    }
    const upstream = await fetchWorker(config, `/api/jobs/${jobId}/download`, {
      method: 'GET',
      headers: workerHeaders(config, token, extra),
      timeoutMs: 25_000,
    });
    if (!upstream.ok && upstream.status !== 206) {
      const text = await upstream.text();
      res.status(upstream.status);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.send(text);
    }
    const contentType = upstream.headers.get('content-type') || 'video/mp4';
    const contentLength = upstream.headers.get('content-length');
    const contentRange = upstream.headers.get('content-range');
    const acceptRanges = upstream.headers.get('accept-ranges');
    res.status(upstream.status);
    res.setHeader('Content-Type', contentType);
    if (contentLength) res.setHeader('Content-Length', contentLength);
    if (contentRange) res.setHeader('Content-Range', contentRange);
    if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    if (upstream.body) {
      await pipeWebStream(upstream.body, res);
      return;
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    return res.send(buf);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Error descargando resultado.';
    return res.status(503).json({ error: message });
  }
}
