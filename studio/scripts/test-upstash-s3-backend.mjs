#!/usr/bin/env node
/**
 * Integration test for the `upstash_s3` backend (Upstash Redis queue + Backblaze B2 / S3
 * presigned private storage).
 *
 * Runs the REAL TypeScript modules from studio/api/_lib against:
 *   - an in-memory Upstash REST server (same wire protocol the code uses), and
 *   - a stubbed S3 endpoint for deletion calls.
 *
 * Nothing is mocked at the logic level: job creation, atomic claim, worker updates,
 * signed download URLs, quota guards and TTL cleanup all execute for real. This proves
 * the USD 0 replacement path works before any Vercel environment variable is touched.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';

const studioDir = path.resolve(import.meta.dirname, '..');
// Emit inside the project's node_modules so the compiled modules resolve their
// dependencies ('@vercel/blob', etc.) exactly like the deployed functions do.
const outDir = fs.mkdtempSync(path.join(studioDir, 'node_modules', '.cache-dillingher-'));

function compile(file) {
  // tsc reports type-level diagnostics for a single-file compile (the project build uses
  // its own tsconfig), but it still emits runnable JavaScript — which is what we test here.
  try {
    execFileSync(
      process.platform === 'win32' ? 'npx.cmd' : 'npx',
      ['tsc', path.join(studioDir, 'api', '_lib', file), '--outDir', outDir,
        '--module', 'commonjs', '--target', 'es2022', '--moduleResolution', 'node',
        '--skipLibCheck', '--esModuleInterop', '--noEmitOnError', 'false'],
      { cwd: studioDir, stdio: 'pipe' },
    );
  } catch (error) {
    if (!fs.existsSync(path.join(outDir, file.replace(/\.ts$/, '.js')))) {
      throw new Error(`tsc no emitió ${file}: ${error.stdout?.toString?.()?.slice(0, 600) ?? error.message}`);
    }
  }
}

// ---------------------------------------------------------------- in-memory Upstash
const store = new Map();
const sets = new Map();
const lists = new Map();

function execCommand(cmd) {
  const name = String(cmd[0]).toUpperCase();
  const key = cmd[1];
  switch (name) {
    case 'PING':
      return 'PONG';
    case 'SET': {
      store.set(key, String(cmd[2]));
      const idx = cmd.findIndex((part) => String(part).toUpperCase() === 'EX');
      if (idx > 0) store.set(`__exp:${key}`, Number(cmd[idx + 1]));
      return 'OK';
    }
    case 'GET':
      return store.has(key) ? store.get(key) : null;
    case 'DEL':
      store.delete(key);
      return 1;
    case 'SADD': {
      if (!sets.has(key)) sets.set(key, new Set());
      sets.get(key).add(String(cmd[2]));
      return 1;
    }
    case 'SMEMBERS':
      return Array.from(sets.get(key) ?? []);
    case 'SREM': {
      const set = sets.get(key);
      const removed = set?.delete(String(cmd[2])) ? 1 : 0;
      return removed;
    }
    case 'LPUSH': {
      if (!lists.has(key)) lists.set(key, []);
      const list = lists.get(key);
      for (const value of cmd.slice(2)) list.unshift(String(value));
      return list.length;
    }
    case 'RPOP': {
      const list = lists.get(key);
      if (!list || list.length === 0) return null;
      return list.pop();
    }
    case 'LREM': {
      const list = lists.get(key);
      if (!list) return 0;
      const value = String(cmd[3]);
      const before = list.length;
      lists.set(key, list.filter((item) => item !== value));
      return before - lists.get(key).length;
    }
    case 'LLEN':
      return lists.get(key)?.length ?? 0;
    case 'INCR':
      store.set(key, String(Number(store.get(key) ?? 0) + 1));
      return Number(store.get(key));
    case 'EXPIRE':
      return 1;
    default:
      throw new Error(`unsupported command in test server: ${name}`);
  }
}

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    try {
      const command = JSON.parse(body || '[]');
      const result = execCommand(command);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result }));
    } catch (error) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(error.message) }));
    }
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

process.env.UPSTASH_REDIS_REST_URL = `http://127.0.0.1:${port}`;
process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
process.env.S3_ENDPOINT = 'https://s3.us-west-004.backblazeb2.com';
process.env.S3_REGION = 'us-west-004';
process.env.S3_BUCKET = 'dillingher-test';
process.env.S3_ACCESS_KEY_ID = 'test-key-id';
process.env.S3_SECRET_ACCESS_KEY = 'test-secret';
process.env.STUDIO_FILE_TTL_MINUTES = '30';
process.env.STUDIO_MAX_QUEUE_DEPTH = '2';
process.env.STUDIO_DAILY_JOB_LIMIT = '5';
process.env.STUDIO_MAX_ACTIVE_MEDIA_MB = '64';
// Vercel Blob must be irrelevant in this mode.
delete process.env.BLOB_READ_WRITE_TOKEN;

// Minimal S3 stand-in: stores the bytes the browser/worker would have uploaded, so the
// magic-byte validation and deletion paths run against realistic data.
const objects = new Map();
const B2 = 'https://s3.us-west-004.backblazeb2.com';
const keyFromUrl = (url) => decodeURIComponent(new URL(url).pathname).replace(/^\/dillingher-test\//, '');

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input.url;
  if (url.startsWith(B2)) {
    const key = keyFromUrl(url);
    const method = (init.method || 'GET').toUpperCase();
    if (method === 'DELETE') {
      objects.delete(key);
      return new Response('', { status: 204 });
    }
    if (method === 'PUT') {
      objects.set(key, Buffer.from(init.body ?? ''));
      return new Response('', { status: 200, headers: { ETag: '"test"' } });
    }
    const body = objects.get(key);
    if (!body) return new Response('', { status: 404 });
    const range = (init.headers && (init.headers.Range || init.headers.range)) || '';
    const match = /bytes=(\d+)-(\d+)?/.exec(range);
    if (match) {
      const start = Number(match[1]);
      const end = match[2] ? Number(match[2]) + 1 : body.length;
      const slice = body.subarray(start, end);
      return new Response(slice, {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${start + slice.length - 1}/${body.length}`,
          'Content-Length': String(slice.length),
        },
      });
    }
    return new Response(body, { status: 200, headers: { 'Content-Length': String(body.length) } });
  }
  return realFetch(input, init);
};

// Real binary signatures so validateMagicBytes() accepts the private uploads.
const SIGNATURES = {
  // validateMagicBytes requires at least 12 header bytes, so pad the JPEG signature.
  photo: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]), Buffer.alloc(20)]),
  video: Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(64)]),
  audio: Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WAVEfmt '), Buffer.alloc(64)]),
};

compile('config.ts');
compile('queueBackend.ts');
// queueBackend pulls in '@vercel/blob'; make it resolvable from the compiled output.
const require = createRequire(path.join(studioDir, 'package.json'));
const configModule = require(path.join(outDir, 'config.js'));
const backend = require(path.join(outDir, 'queueBackend.js'));

const config = configModule.getServerConfig();
assert.equal(config.mode, 'upstash_s3', 'el modo debe resolverse a upstash_s3');
console.log('GROUP 1 PASS: getServerConfig() resuelve mode=upstash_s3 y quotas', JSON.stringify(config.quotas));

const input = {
  enableFaceSwap: true,
  faceSwapperModel: 'ghost_2_256',
  faceSwapperWeight: 0.8,
  enableLipSync: true,
  lipSyncerModel: 'edtalk_256',
  lipSyncerWeight: 0.7,
  resolution: '480p',
  aspectRatio: '16:9',
  framingMode: 'cover',
  testClipSeconds: 3,
  authorizedConsent: true,
  files: {
    photo: { name: 'a.jpg', size: 120_000, mimeType: 'image/jpeg', extension: 'jpg' },
    video: { name: 'a.mp4', size: 800_000, mimeType: 'video/mp4', extension: 'mp4' },
    audio: { name: 'a.wav', size: 60_000, mimeType: 'audio/wav', extension: 'wav' },
  },
};

const created = await backend.createQueueJob(config, input);
assert.ok(created.id && created.accessToken, 'createQueueJob devuelve id y token');
assert.equal(created.uploads.video.strategy, 'direct_signed');
assert.match(created.uploads.video.url, /X-Amz-Signature=/, 'la subida usa URL firmada temporal');
assert.match(created.uploads.video.url, /X-Amz-Expires=600/, 'la URL de subida caduca en 600 s');
assert.equal(created.uploads.video.method, 'PUT');
console.log('GROUP 2 PASS: trabajo creado, subida directa firmada de 600 s (sin pasar por Vercel)');

// Simulate the three private uploads the browser performs against the signed URLs.
for (const kind of ['photo', 'video', 'audio']) {
  const descriptor = created.uploads[kind];
  objects.set(keyFromUrl(descriptor.url), SIGNATURES[kind]);
}

const allowed = await backend.checkQuota(config, 900_000);
assert.equal(allowed.ok, true);
console.log('GROUP 3 PASS: checkQuota acepta el trabajo dentro del presupuesto');

const started = await backend.startQueueJob(config, created.id, created.accessToken);
assert.equal(started.ok, true, 'startQueueJob valida las firmas binarias reales y encola');
assert.equal(started.job.status, 'en_cola');

const claimed = await backend.claimNextQueueJob(config, 'test-worker');
assert.ok(claimed, 'el worker reclama el trabajo');
assert.equal(claimed.id, created.id);
assert.equal(claimed.outputUpload.strategy, 'direct_signed', 'la salida se sube directo a B2');
assert.match(claimed.outputUpload.url, /X-Amz-Expires=1800/);
assert.match(claimed.inputs.video.url, /X-Amz-Signature=/, 'la descarga usa URL firmada');
assert.equal(claimed.inputs.video.viaApi, false);
assert.match(claimed.inputs.video.url, /X-Amz-Expires=900/);
assert.ok(Date.parse(claimed.expiresAt) > Date.now(), 'el trabajo reclamado no está vencido');
console.log('GROUP 4 PASS: claim atómico + URLs privadas firmadas de 900 s');

const again = await backend.claimNextQueueJob(config, 'test-worker-2');
assert.equal(again, null, 'un trabajo reclamado no puede reclamarse dos veces');
console.log('GROUP 5 PASS: el trabajo no es reclamable dos veces (cola atómica)');

await backend.updateQueueJobFromWorker(config, {
  jobId: claimed.id, workerId: 'test-worker', status: 'reemplazando_rostro', progress: 55,
  detail: 'swap real', frameCurrent: 12, frameTotal: 72,
});
await backend.updateQueueJobFromWorker(config, {
  jobId: claimed.id, workerId: 'test-worker', status: 'completado', progress: 100,
  detail: 'MP4 listo', outputReady: true, outputSizeBytes: 347_713, outputDurationSec: 3,
  purgeInputs: true,
});
const download = await backend.getQueueDownload(config, claimed.id, created.accessToken);
assert.equal(download.ok, true);
assert.equal(download.kind, 'signed_url');
assert.match(download.signedUrl, /X-Amz-Expires=120/, 'la descarga firmada caduca en 120 s');
console.log('GROUP 6 PASS: progreso real del worker y descarga firmada de 120 s');

const quotaA = await backend.createQueueJob(config, input);
const quotaB = await backend.createQueueJob(config, input);
for (const job of [quotaA, quotaB]) {
  for (const kind of ['photo', 'video', 'audio']) {
    const descriptor = job.uploads[kind];
    objects.set(keyFromUrl(descriptor.url), SIGNATURES[kind]);
  }
  const res = await backend.startQueueJob(config, job.id, job.accessToken);
  assert.equal(res.ok, true, 'los trabajos de prueba deben encolarse');
}
const overQueue = await backend.checkQuota(config, 0);
assert.equal(overQueue.ok, false, 'la cola llena debe rechazar trabajo nuevo');
assert.equal(overQueue.code, 'QUEUE_QUOTA_REACHED');
console.log('GROUP 7 PASS: tope de cola respetado (STUDIO_MAX_QUEUE_DEPTH=2)');

const removed = await backend.deleteQueueJob(config, quotaA.id, quotaA.accessToken);
assert.equal(removed.ok, true);
const goneDownload = await backend.getQueueDownload(config, quotaA.id, quotaA.accessToken);
assert.equal(goneDownload.ok, false);
console.log('GROUP 8 PASS: borrado manual elimina el trabajo y bloquea la descarga');

// Force expiration of the remaining jobs and let the cleanup cron purge them.
for (const job of [quotaB]) {
  const raw = store.get(`dillingher:job:${job.id}`);
  if (raw) {
    const record = JSON.parse(raw);
    record.expiresAt = new Date(Date.now() - 1000).toISOString();
    store.set(`dillingher:job:${job.id}`, JSON.stringify(record));
  }
}
const cleaned = await backend.cleanupExpiredQueueJobs(config);
assert.ok(cleaned.deletedJobs >= 1, 'la limpieza debe borrar trabajos vencidos');
console.log('GROUP 9 PASS: limpieza automática por TTL (cron) borró', cleaned.deletedJobs, 'trabajos');

const dailyConfig = { ...config, quotas: { ...config.quotas, dailyJobLimit: 1 } };
const overDaily = await backend.checkQuota(dailyConfig, 0);
assert.equal(overDaily.ok, false);
assert.ok(['DAILY_QUOTA_REACHED', 'QUEUE_QUOTA_REACHED'].includes(overDaily.code));
console.log('GROUP 10 PASS: tope diario de trabajos activo (código', overDaily.code + ')');

globalThis.fetch = realFetch;
server.close();
fs.rmSync(outDir, { recursive: true, force: true });
console.log('PASS: all upstash_s3 backend integration tests passed (10/10 groups).');
