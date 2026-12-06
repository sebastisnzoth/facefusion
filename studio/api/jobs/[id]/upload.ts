import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getServerConfig, MAX_BYTES, type MediaKind } from '../../_lib/config';
import { validateMagicBytes } from '../../_lib/magicBytes';
import { extractJobToken, isValidJobId, readRawBody, setNoStoreHeaders } from '../../_lib/security';
import { fetchWorker, workerHeaders } from '../../_lib/workerProxy';

export const config = {
  api: {
    bodyParser: false,
  },
};

const VALID_KINDS: readonly MediaKind[] = ['photo', 'video', 'audio'];

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setNoStoreHeaders(res);

  if (req.method !== 'PUT' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Método no permitido. Usá PUT.' });
  }

  const jobId = req.query.id;
  if (!isValidJobId(jobId)) {
    return res.status(400).json({ error: 'Identificador de trabajo inválido.' });
  }

  const kindRaw = req.query.kind;
  if (typeof kindRaw !== 'string' || !(VALID_KINDS as readonly string[]).includes(kindRaw)) {
    return res.status(400).json({ error: 'Parámetro kind inválido (photo, video o audio).' });
  }
  const kind = kindRaw as MediaKind;

  const token = extractJobToken(req);
  if (!token) {
    return res.status(401).json({ error: 'Token privado X-Job-Token requerido.' });
  }

  const serverConfig = getServerConfig();
  if (serverConfig.mode !== 'worker_http') {
    return res.status(400).json({
      error:
        serverConfig.mode === 'supabase'
          ? 'En modo Supabase debés subir directamente a la URL privada firmada devuelta por POST /api/jobs.'
          : 'No hay backend configurado en Vercel.',
    });
  }

  try {
    const buffer = await readRawBody(req, Math.floor(MAX_BYTES.vercelProxyLimit));
    const check = validateMagicBytes(kind, buffer);
    if (!check.valid) {
      return res.status(422).json({
        code: 'INVALID_MAGIC_BYTES',
        error: check.reason || 'Firma binaria del archivo inválida.',
      });
    }

    const filenameHeader =
      typeof req.headers['x-file-name'] === 'string' ? req.headers['x-file-name'] : `${kind}.bin`;
    const contentType =
      typeof req.headers['content-type'] === 'string'
        ? req.headers['content-type']
        : 'application/octet-stream';

    const upstream = await fetchWorker(
      serverConfig,
      `/api/jobs/${jobId}/upload?kind=${encodeURIComponent(kind)}`,
      {
        method: 'PUT',
        headers: workerHeaders(serverConfig, token, {
          'Content-Type': contentType,
          'X-File-Name': filenameHeader,
        }),
        body: new Uint8Array(buffer),
        timeoutMs: 25_000,
      },
    );
    const text = await upstream.text();
    res.status(upstream.status);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.send(text);
  } catch (err) {
    if (err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE') {
      return res.status(413).json({
        code: 'VERCEL_BODY_LIMIT',
        error:
          'El archivo supera el límite de 4.2 MB de proxy serverless en Vercel Hobby. Para videos más grandes, usá modo Supabase (carga directa con URL firmada hasta 50 MB) o ejecutá la interfaz conectada localmente al worker.',
      });
    }
    const message = err instanceof Error ? err.message : 'Error subiendo archivo al worker.';
    return res.status(502).json({ error: message });
  }
}
