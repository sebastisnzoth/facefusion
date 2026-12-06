import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getServerConfig, MAX_BYTES, type MediaKind } from '../../_lib/config';
import { validateMagicBytes } from '../../_lib/magicBytes';
import {
  extractJobToken,
  isValidJobId,
  parseChunkHeaders,
  readRawBody,
  setNoStoreHeaders,
  sha256HexBuffer,
} from '../../_lib/security';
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
    const hint =
      serverConfig.mode === 'unconfigured'
        ? 'No hay backend configurado en Vercel.'
        : `En modo ${serverConfig.mode} la transferencia se realiza directamente al almacenamiento privado autenticado devuelto por POST /api/jobs.`;
    return res.status(400).json({ code: 'USE_DIRECT_UPLOAD', error: hint });
  }

  const chunkMeta = parseChunkHeaders(req);
  if (!chunkMeta.ok) {
    return res.status(400).json({ code: 'INVALID_CHUNK_HEADERS', error: chunkMeta.error });
  }
  const meta = chunkMeta.value;

  try {
    const maxPerReq = meta.isChunked
      ? Math.floor(MAX_BYTES.chunkMaxBytes)
      : Math.floor(MAX_BYTES.vercelProxyLimit);
    const buffer = await readRawBody(req, maxPerReq);

    if (buffer.byteLength === 0) {
      return res.status(400).json({ error: 'Cuerpo binario vacío (0 bytes).' });
    }

    // Verify per-chunk SHA-256 integrity when provided by the client
    if (meta.chunkSha256) {
      const actualSha = sha256HexBuffer(buffer);
      if (actualSha !== meta.chunkSha256) {
        return res.status(422).json({
          code: 'CHUNK_HASH_MISMATCH',
          error: `Integridad SHA-256 fallida en fragmento ${meta.chunkIndex + 1}/${meta.totalChunks}.`,
        });
      }
    }

    // Validate binary magic bytes immediately on full uploads or the first chunk (fail fast)
    if (!meta.isChunked || meta.chunkIndex === 0) {
      const check = validateMagicBytes(kind, buffer);
      if (!check.valid) {
        return res.status(422).json({
          code: 'INVALID_MAGIC_BYTES',
          error: check.reason || 'Firma binaria del archivo inválida.',
        });
      }
    }

    const filenameHeader =
      typeof req.headers['x-file-name'] === 'string' ? req.headers['x-file-name'] : `${kind}.bin`;
    const contentType =
      typeof req.headers['content-type'] === 'string'
        ? req.headers['content-type']
        : 'application/octet-stream';

    const extraHeaders: Record<string, string> = {
      'Content-Type': contentType,
      'X-File-Name': filenameHeader,
    };
    if (meta.isChunked) {
      extraHeaders['X-Upload-Id'] = meta.uploadId;
      extraHeaders['X-Chunk-Index'] = String(meta.chunkIndex);
      extraHeaders['X-Total-Chunks'] = String(meta.totalChunks);
      if (meta.chunkSha256) {
        extraHeaders['X-Chunk-Sha256'] = meta.chunkSha256;
      }
    }

    const upstream = await fetchWorker(
      serverConfig,
      `/api/jobs/${jobId}/upload?kind=${encodeURIComponent(kind)}`,
      {
        method: 'PUT',
        headers: workerHeaders(serverConfig, token, extraHeaders),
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
          'Fragmento o archivo superior al límite de Vercel Hobby (4.2 MB por solicitud). Enviá en fragmentos autenticados de 3.5 MB (X-Upload-Id / X-Chunk-Index / X-Total-Chunks).',
      });
    }
    const message = err instanceof Error ? err.message : 'Error subiendo archivo al worker.';
    return res.status(502).json({ error: message });
  }
}
