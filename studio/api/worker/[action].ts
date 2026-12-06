/**
 * Unified Pull-Worker API (1 serverless function to stay well under Vercel Hobby's 12-function limit).
 *
 * Routes:
 *   POST /api/worker/heartbeat — Registers live external GPU/CPU worker heartbeat (TTL 120s).
 *   POST /api/worker/claim     — Atomically claims the next `en_cola` job with private URLs.
 *   POST /api/worker/update    — Reports real FaceFusion/FFmpeg progress & purges inputs on completion/error.
 *   GET  /api/worker/artifact  — Streams private input artifact (photo/video/audio) when using Vercel Blob.
 *   PUT  /api/worker/artifact  — Accepts single or 3.5 MB chunked output.mp4 upload into Vercel Blob.
 *
 * All routes strictly require `Authorization: Bearer <STUDIO_WORKER_TOKEN>` (timing-safe comparison).
 */
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getServerConfig, isPullQueueMode, MAX_BYTES, type JobStatus, type MediaKind } from '../_lib/config';
import {
  claimNextQueueJob,
  getWorkerArtifactFromBlob,
  recordWorkerHeartbeat,
  storeWorkerOutputChunkInBlob,
  updateQueueJobFromWorker,
} from '../_lib/queueBackend';
import {
  isValidJobId,
  parseChunkHeaders,
  readRawBody,
  setNoStoreHeaders,
  sha256HexBuffer,
  verifyWorkerBearer,
} from '../_lib/security';

export const config = {
  api: {
    bodyParser: false,
  },
};

const VALID_STATUSES: readonly JobStatus[] = [
  'archivo_recibido',
  'validando_archivos',
  'en_cola',
  'detectando_rostro',
  'reemplazando_rostro',
  'sincronizando_labios',
  'exportando_video',
  'completado',
  'error',
];

const VALID_MEDIA: readonly MediaKind[] = ['photo', 'video', 'audio'];

async function readJsonBody(req: VercelRequest): Promise<Record<string, unknown>> {
  const raw = await readRawBody(req, 256 * 1024);
  if (raw.byteLength === 0) return {};
  return JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setNoStoreHeaders(res);

  const serverConfig = getServerConfig();
  if (!serverConfig.workerToken) {
    return res.status(503).json({
      code: 'WORKER_AUTH_NOT_CONFIGURED',
      error: 'STUDIO_WORKER_TOKEN no está configurado en las variables de entorno de Vercel.',
    });
  }
  if (!verifyWorkerBearer(req, serverConfig)) {
    return res.status(401).json({
      code: 'UNAUTHORIZED_WORKER',
      error: 'Token Bearer de worker inválido o ausente.',
    });
  }

  if (!isPullQueueMode(serverConfig.mode)) {
    return res.status(400).json({
      code: 'INVALID_BACKEND_MODE',
      error: `El endpoint /api/worker/* requiere un modo de cola persistente (upstash_s3, upstash_blob o vercel_blob). Modo actual: ${serverConfig.mode}.`,
    });
  }

  const action = Array.isArray(req.query.action) ? req.query.action[0] : req.query.action;

  if (action === 'heartbeat') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Usá POST.' });
    try {
      const body = await readJsonBody(req);
      const workerId = typeof body.workerId === 'string' && body.workerId.trim() ? body.workerId.trim() : 'external-worker';
      const rec = await recordWorkerHeartbeat(serverConfig, {
        workerId,
        device: typeof body.device === 'string' ? body.device : 'cpu',
        gpuName: typeof body.gpuName === 'string' ? body.gpuName : null,
        provider: typeof body.provider === 'string' ? body.provider : 'external',
        status: typeof body.status === 'string' ? body.status : 'ready',
        facefusionAvailable: body.facefusionAvailable !== false,
        ffmpegAvailable: body.ffmpegAvailable !== false,
      });
      return res.status(200).json({ ok: true, worker: rec });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Error registrando heartbeat.';
      return res.status(400).json({ error: msg });
    }
  }

  if (action === 'claim') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Usá POST.' });
    try {
      const body = await readJsonBody(req);
      const workerId = typeof body.workerId === 'string' && body.workerId.trim() ? body.workerId.trim() : 'external-worker';
      const job = await claimNextQueueJob(serverConfig, workerId);
      if (!job) {
        return res.status(200).json({ job: null });
      }
      return res.status(200).json({ job });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Error reclamando trabajo de la cola.';
      return res.status(500).json({ error: msg });
    }
  }

  if (action === 'update') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Usá POST.' });
    try {
      const body = await readJsonBody(req);
      const jobId = typeof body.jobId === 'string' ? body.jobId : '';
      if (!isValidJobId(jobId)) {
        return res.status(400).json({ error: 'jobId inválido.' });
      }
      const status = typeof body.status === 'string' ? (body.status as JobStatus) : null;
      if (!status || !(VALID_STATUSES as readonly string[]).includes(status)) {
        return res.status(400).json({ error: 'Estado de pipeline inválido.' });
      }
      const progress = typeof body.progress === 'number' ? body.progress : 0;
      const detail = typeof body.detail === 'string' ? body.detail : '';
      const workerId = typeof body.workerId === 'string' ? body.workerId : 'external-worker';
      const level =
        body.level === 'error' || body.level === 'warn' || body.level === 'info'
          ? body.level
          : undefined;

      const updated = await updateQueueJobFromWorker(serverConfig, {
        jobId,
        workerId,
        status,
        progress,
        detail,
        level,
        frameCurrent: typeof body.frameCurrent === 'number' ? body.frameCurrent : undefined,
        frameTotal: typeof body.frameTotal === 'number' ? body.frameTotal : undefined,
        outputReady: typeof body.outputReady === 'boolean' ? body.outputReady : undefined,
        outputSizeBytes: typeof body.outputSizeBytes === 'number' ? body.outputSizeBytes : undefined,
        outputDurationSec: typeof body.outputDurationSec === 'number' ? body.outputDurationSec : undefined,
        errorCode: typeof body.errorCode === 'string' ? body.errorCode : undefined,
        errorMessage: typeof body.errorMessage === 'string' ? body.errorMessage : undefined,
        purgeInputs: body.purgeInputs === true,
      });
      if (!updated) {
        return res.status(404).json({ error: 'Trabajo no encontrado.' });
      }
      return res.status(200).json({ ok: true, job: updated });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Error actualizando estado del trabajo.';
      return res.status(400).json({ error: msg });
    }
  }

  if (action === 'artifact') {
    const jobId = req.query.jobId;
    if (!isValidJobId(jobId)) {
      return res.status(400).json({ error: 'jobId inválido.' });
    }
    const kind = Array.isArray(req.query.kind) ? req.query.kind[0] : req.query.kind;

    if (req.method === 'GET') {
      if (!kind || !(VALID_MEDIA as readonly string[]).includes(kind)) {
        return res.status(400).json({ error: 'Parámetro kind inválido (photo, video, audio).' });
      }
      const art = await getWorkerArtifactFromBlob(serverConfig, jobId, kind as MediaKind);
      if (!art.ok) {
        return res.status(art.status).json({ error: art.error });
      }
      res.status(200);
      res.setHeader('Content-Type', art.contentType);
      if (art.size > 0) res.setHeader('Content-Length', String(art.size));
      const reader = art.stream.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) res.write(Buffer.from(value));
        }
      } finally {
        reader.releaseLock();
        res.end();
      }
      return;
    }

    if (req.method === 'PUT') {
      if (kind !== 'output') {
        return res.status(400).json({ error: 'Solo se permite PUT para kind=output.' });
      }
      const parsedChunk = parseChunkHeaders(req);
      if (!parsedChunk.ok) {
        return res.status(400).json({ error: parsedChunk.error });
      }
      const meta = parsedChunk.value;
      try {
        const buf = await readRawBody(req, Math.floor(MAX_BYTES.chunkMaxBytes));
        if (buf.byteLength === 0) {
          return res.status(400).json({ error: 'Fragmento vacío.' });
        }
        if (meta.chunkSha256 && sha256HexBuffer(buf) !== meta.chunkSha256) {
          return res.status(422).json({ error: 'Hash SHA-256 del fragmento no coincide.' });
        }
        const stored = await storeWorkerOutputChunkInBlob(
          serverConfig,
          jobId,
          meta.uploadId || 'single',
          meta.chunkIndex,
          meta.totalChunks,
          buf,
        );
        if (!stored.ok) {
          return res.status(stored.status).json({ error: stored.error });
        }
        return res.status(200).json(stored);
      } catch (err) {
        if (err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE') {
          return res.status(413).json({ error: 'Fragmento supera 3.8 MB.' });
        }
        return res.status(500).json({ error: err instanceof Error ? err.message : 'Error guardando MP4.' });
      }
    }

    return res.status(405).json({ error: 'Usá GET o PUT.' });
  }

  return res.status(404).json({ error: 'Acción de worker no encontrada.' });
}
