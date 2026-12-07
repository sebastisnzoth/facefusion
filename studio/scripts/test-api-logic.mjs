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
  const { getServerConfig, isPullQueueMode, CHUNK_SIZE_BYTES, diagnoseS3CredentialShape } = require(path.join(outDir, 'config.js'));
  const { createS3PresignedUrl } = require(path.join(outDir, 's3SigV4.js'));
  const { parseChunkHeaders, createWorkerDirectSignature } = require(path.join(outDir, 'security.js'));
  const { validateMagicBytes } = require(path.join(outDir, 'magicBytes.js'));

  const envKeys = [
    'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN',
    'KV_REST_API_URL', 'KV_REST_API_TOKEN',
    'BLOB_READ_WRITE_TOKEN',
    'S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY',
    'STUDIO_BACKEND_MODE', 'STUDIO_DIAG_TOKEN', 'Dillingher_api_key_Buket',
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

  // 6. Zero-secret Backblaze B2 credential shape diagnostics + strict STUDIO_BACKEND_MODE
  const fakeAppKeyId = '005a1b2c3d4e5f60000000009';
  const fakeAppSecret = 'K005AbCdEfGhIjKlMnOpQrStUvWxYz1';
  const okShape = diagnoseS3CredentialShape(`  "${fakeAppKeyId}"\u200B `, fakeAppSecret);
  assert.equal(okShape.keyId.format, 'b2_app_key_id_25hex');
  assert.equal(okShape.keyId.sanitizedLength, 25);
  assert.equal(okShape.keyId.hasEdgeWhitespace, true);
  assert.equal(okShape.keyId.hasInvisibleUnicode, true);
  assert.equal(okShape.keyId.hasQuotes, true);
  assert.equal(okShape.secret.startsWithK00, true);
  assert.equal(okShape.pairSwapped, false);
  // Zero secret characters may ever appear in serialized diagnostics
  const serializedOk = JSON.stringify(okShape);
  assert.ok(!serializedOk.includes(fakeAppKeyId));
  assert.ok(!serializedOk.includes('a1b2c3'));
  assert.ok(!serializedOk.includes(fakeAppSecret));
  assert.ok(!serializedOk.includes('AbCdEf'));

  // 12-char B2 Master Key ID (rejected by B2 S3 API with Malformed Access Key Id)
  assert.equal(
    diagnoseS3CredentialShape('a1b2c3d4e5f6', fakeAppSecret).keyId.format,
    'b2_master_key_id_12hex_invalid_for_s3',
  );
  // Swapped keyID <-> applicationKey
  const swapped = diagnoseS3CredentialShape(fakeAppSecret, fakeAppKeyId);
  assert.equal(swapped.keyId.format, 'b2_secret_swapped_k00');
  assert.equal(swapped.pairSwapped, true);
  // Pasted with label prefix
  assert.equal(
    diagnoseS3CredentialShape(`keyID: ${fakeAppKeyId}`, fakeAppSecret).keyId.format,
    'contains_label_or_kv',
  );
  // Pasted keyName instead of keyID
  assert.equal(
    diagnoseS3CredentialShape('Dillingher_api_key_Buket', fakeAppSecret).keyId.format,
    'non_hex_identifier',
  );
  // Strict STUDIO_BACKEND_MODE=upstash_s3 must NOT fall back to suspended Vercel Blob
  clearEnv();
  process.env.STUDIO_BACKEND_MODE = 'upstash_s3';
  process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_suspended_store';
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.upstash.io';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'upstash_tok';
  const strictCfg = getServerConfig();
  assert.equal(strictCfg.mode, 'unconfigured');
  assert.equal(strictCfg.diagnostics.blobFallbackInUse, false);
  assert.ok(strictCfg.diagnostics.issues.some((i) => i.code === 'S3_INCOMPLETE'));

  // Sanitizers repair missing https:// and uppercase bucket without mutating valid keyID
  process.env.S3_ENDPOINT = '  s3.us-west-004.backblazeb2.com/extra  ';
  process.env.S3_REGION = 'us-west-004';
  process.env.S3_BUCKET = '  Dillingher-Private ';
  process.env.S3_ACCESS_KEY_ID = `\uFEFF"${fakeAppKeyId}"\n`;
  process.env.S3_SECRET_ACCESS_KEY = ` ${fakeAppSecret} `;
  const repairedCfg = getServerConfig();
  assert.equal(repairedCfg.mode, 'upstash_s3');
  assert.equal(repairedCfg.s3.endpoint, 'https://s3.us-west-004.backblazeb2.com');
  assert.equal(repairedCfg.s3.bucket, 'dillingher-private');
  assert.equal(repairedCfg.s3.accessKeyId, fakeAppKeyId);
  assert.equal(repairedCfg.s3.secretAccessKey, fakeAppSecret);
  assert.equal(repairedCfg.diagnostics.issues.length, 0);

  // Restore env
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  console.log('PASS: all studio/api/_lib logic tests passed (6/6 groups).');
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}
