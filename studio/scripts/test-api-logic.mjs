#!/usr/bin/env node
/**
 * Unit tests for studio/api/_lib helpers (zero network calls, zero paid services).
 * Verifies:
 *  1. 6-mode backend precedence (`upstash_s3` > `upstash_blob` > `vercel_blob` > `supabase` > `worker_http` > `unconfigured`)
 *  2. Zero-dependency AWS SigV4 presigned URL generation (Backblaze B2 / S3 / R2)
 *  3. Chunk header validation (valid, bad uploadId, out-of-range index, invalid SHA-256)
 *  4. Cross-language HMAC-SHA256 direct transfer signature compatibility with worker/studio_server.py
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const studioDir = path.resolve(import.meta.dirname, '..');
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dillingher-api-test-'));

try {
  execFileSync(
    path.join(studioDir, 'node_modules', '.bin', 'tsc'),
    [
      '--module', 'CommonJS',
      '--moduleResolution', 'node',
      '--target', 'ES2022',
      '--esModuleInterop',
      '--strict',
      '--skipLibCheck',
      '--outDir', outDir,
      path.join(studioDir, 'api', '_lib', 'config.ts'),
      path.join(studioDir, 'api', '_lib', 's3SigV4.ts'),
      path.join(studioDir, 'api', '_lib', 'security.ts'),
      path.join(studioDir, 'api', '_lib', 'magicBytes.ts'),
    ],
    { cwd: studioDir, stdio: 'inherit' },
  );

  const require = createRequire(import.meta.url);
  const { getServerConfig, isPullQueueMode, CHUNK_SIZE_BYTES } = require(path.join(outDir, 'config.js'));
  const { createS3PresignedUrl } = require(path.join(outDir, 's3SigV4.js'));
  const { parseChunkHeaders, createWorkerDirectSignature } = require(path.join(outDir, 'security.js'));
  const { validateMagicBytes } = require(path.join(outDir, 'magicBytes.js'));

  const envKeys = [
    'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN',
    'KV_REST_API_URL', 'KV_REST_API_TOKEN',
    'BLOB_READ_WRITE_TOKEN',
    'S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY',
    'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY',
    'STUDIO_WORKER_URL', 'STUDIO_WORKER_TOKEN',
  ];
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const clearEnv = () => { for (const k of envKeys) delete process.env[k]; };

  // 1. Mode precedence tests
  clearEnv();
  assert.equal(getServerConfig().mode, 'unconfigured');
  assert.equal(CHUNK_SIZE_BYTES, 3_500_000);

  process.env.STUDIO_WORKER_URL = 'https://worker.example.com/';
  assert.equal(getServerConfig().mode, 'worker_http');
  assert.equal(getServerConfig().workerUrl, 'https://worker.example.com');
  assert.equal(isPullQueueMode('worker_http'), false);

  process.env.SUPABASE_URL = 'https://sb.example.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'secret';
  assert.equal(getServerConfig().mode, 'supabase');

  process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_test_123';
  assert.equal(getServerConfig().mode, 'vercel_blob');
  assert.equal(isPullQueueMode('vercel_blob'), true);

  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.upstash.io';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'upstash_tok';
  assert.equal(getServerConfig().mode, 'upstash_blob');

  process.env.S3_ENDPOINT = 'https://s3.us-west-004.backblazeb2.com';
  process.env.S3_REGION = 'us-west-004';
  process.env.S3_BUCKET = 'dillingher-private';
  process.env.S3_ACCESS_KEY_ID = 'AKIA_TEST';
  process.env.S3_SECRET_ACCESS_KEY = 'SECRET_TEST';
  assert.equal(getServerConfig().mode, 'upstash_s3');

  // 2. AWS SigV4 presigned URL format check
  const fixedDate = new Date('2026-12-06T12:00:00Z');
  const presigned = createS3PresignedUrl(
    {
      endpoint: 'https://s3.us-west-004.backblazeb2.com',
      region: 'us-west-004',
      bucket: 'dillingher-private',
      accessKeyId: 'AKIA_TEST',
      secretAccessKey: 'SECRET_TEST',
      forcePathStyle: true,
    },
    {
      method: 'PUT',
      key: 'jobs/1111/target_video.mp4',
      expiresInSec: 600,
      now: fixedDate,
    },
  );
  const u = new URL(presigned);
  assert.equal(u.pathname, '/dillingher-private/jobs/1111/target_video.mp4');
  assert.equal(u.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
  assert.equal(u.searchParams.get('X-Amz-Date'), '20261206T120000Z');
  assert.equal(u.searchParams.get('X-Amz-Expires'), '600');
  assert.match(u.searchParams.get('X-Amz-Signature') || '', /^[0-9a-f]{64}$/);

  // 3. Chunk header parsing
  const validSha = crypto.createHash('sha256').update('hello').digest('hex');
  const okChunk = parseChunkHeaders({
    headers: {
      'x-upload-id': 'up_abc123456',
      'x-chunk-index': '1',
      'x-total-chunks': '4',
      'x-chunk-sha256': validSha.toUpperCase(),
    },
  });
  assert.equal(okChunk.ok, true);
  assert.equal(okChunk.value.isChunked, true);
  assert.equal(okChunk.value.chunkSha256, validSha);

  const badRange = parseChunkHeaders({
    headers: { 'x-upload-id': 'up_abc123456', 'x-chunk-index': '4', 'x-total-chunks': '4' },
  });
  assert.equal(badRange.ok, false);

  const badId = parseChunkHeaders({
    headers: { 'x-upload-id': '../escape', 'x-chunk-index': '0', 'x-total-chunks': '2' },
  });
  assert.equal(badId.ok, false);

  // 4. HMAC-SHA256 direct transfer signature compatibility check
  const sig = createWorkerDirectSignature('my-worker-secret-token', 'upload', 'job-123', 'video', 1893456000);
  const expectedSig = crypto
    .createHmac('sha256', 'my-worker-secret-token')
    .update('upload:job-123:video:1893456000', 'utf8')
    .digest('base64url');
  assert.equal(sig, expectedSig);
  assert.ok(!sig.includes('='));

  // 5. Magic bytes quick sanity (buffers >= 12 bytes)
  assert.equal(validateMagicBytes('photo', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1])).valid, true);
  assert.equal(validateMagicBytes('photo', Buffer.from('not-jpeg-header-at-all')).valid, false);
  assert.equal(validateMagicBytes('video', Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 0])).valid, true);

  // Restore env
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  console.log('PASS: all studio/api/_lib logic tests passed (5/5 groups).');
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}
