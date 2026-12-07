#!/usr/bin/env node
/**
 * Regression test for the backend-mode selection (root cause of the "Error de backend"
 * preview: a half-configured B2 silently fell back to the suspended Vercel Blob store).
 *
 * Runs the real studio/api/_lib/config.ts under controlled environments.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const studioDir = path.resolve(import.meta.dirname, '..');
const outDir = fs.mkdtempSync(path.join(studioDir, 'node_modules', '.cache-config-'));

try {
  execFileSync(
    process.platform === 'win32' ? 'npx.cmd' : 'npx',
    ['tsc', path.join(studioDir, 'api', '_lib', 'config.ts'), '--outDir', outDir,
      '--module', 'commonjs', '--target', 'es2022', '--moduleResolution', 'node',
      '--skipLibCheck', '--esModuleInterop'],
    { cwd: studioDir, stdio: 'pipe' },
  );
} catch (error) {
  if (!fs.existsSync(path.join(outDir, 'config.js'))) {
    throw new Error(`tsc no emitió config.js: ${error.stdout?.toString?.()?.slice(0, 500) ?? error.message}`);
  }
}

const require = createRequire(path.join(studioDir, 'package.json'));
const { getServerConfig } = require(path.join(outDir, 'config.js'));

const MANAGED = [
  'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'S3_ENDPOINT', 'S3_REGION',
  'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'BLOB_READ_WRITE_TOKEN',
  'STUDIO_BACKEND_MODE', 'STUDIO_WORKER_TOKEN', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY',
  'STUDIO_WORKER_URL',
];

function withEnv(vars, fn) {
  const saved = Object.fromEntries(MANAGED.map((key) => [key, process.env[key]]));
  for (const key of MANAGED) delete process.env[key];
  Object.assign(process.env, vars);
  try {
    return fn(getServerConfig());
  } finally {
    for (const key of MANAGED) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

const UPSTASH = {
  UPSTASH_REDIS_REST_URL: 'https://example-12345.upstash.io',
  UPSTASH_REDIS_REST_TOKEN: 'token-value',
};
const S3_FULL = {
  S3_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com',
  S3_REGION: 'us-west-004',
  S3_BUCKET: 'dillingher-private',
  S3_ACCESS_KEY_ID: 'key-id',
  S3_SECRET_ACCESS_KEY: 'secret-key',
};
const BLOB = { BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_token' };

// 1. Healthy configuration resolves to upstash_s3.
withEnv({ ...UPSTASH, ...S3_FULL }, (config) => {
  assert.equal(config.mode, 'upstash_s3');
  assert.equal(config.diagnostics.issues.length, 0, JSON.stringify(config.diagnostics.issues));
  assert.equal(config.diagnostics.s3.complete, true);
  assert.equal(config.diagnostics.blobFallbackInUse, false);
});
console.log('GROUP 1 PASS: Upstash + B2 completos → mode=upstash_s3, sin avisos');

// 2. THE REGRESSION: B2 half configured + a Blob token must NOT become upstash_blob.
withEnv({ ...UPSTASH, ...S3_FULL, S3_SECRET_ACCESS_KEY: '', ...BLOB }, (config) => {
  assert.equal(config.mode, 'unconfigured', 'un B2 incompleto no debe caer en Vercel Blob');
  assert.equal(config.diagnostics.s3.partial, true);
  const issue = config.diagnostics.issues.find((item) => item.code === 'S3_INCOMPLETE');
  assert.ok(issue, 'debe reportar S3_INCOMPLETE');
  assert.deepEqual(issue.missing, ['S3_SECRET_ACCESS_KEY']);
  assert.equal(config.diagnostics.blobFallbackInUse, false);
});
console.log('GROUP 2 PASS: B2 incompleto → unconfigured + S3_INCOMPLETE (sin fallback silencioso)');

// 3. Copy-paste artifacts are repaired deterministically and reported (never silent).
withEnv({ ...UPSTASH, ...S3_FULL, S3_SECRET_ACCESS_KEY: '  secret-with-spaces  ' }, (config) => {
  assert.equal(config.mode, 'upstash_s3');
  assert.deepEqual(config.diagnostics.s3.sanitized.S3_SECRET_ACCESS_KEY, ['trimmed_whitespace']);
  assert.ok(config.diagnostics.notices.some((n) => n.startsWith('S3_SECRET_ACCESS_KEY')));
  assert.equal(JSON.stringify(config.diagnostics).includes('secret-with-spaces'), false, 'nunca debe exponer valores');
});
console.log('GROUP 3 PASS: espacios al borde reparados + reportados, sin exponer valores');

// 3.a Endpoint pasted without scheme (the real preview failure).
withEnv({ ...UPSTASH, ...S3_FULL, S3_ENDPOINT: 's3.us-west-004.backblazeb2.com\n' }, (config) => {
  assert.equal(config.mode, 'upstash_s3', JSON.stringify(config.diagnostics.issues));
  assert.equal(config.diagnostics.s3.endpointHost, 's3.us-west-004.backblazeb2.com');
  assert.equal(config.diagnostics.s3.endpointHostKind, 'backblaze_b2');
  assert.deepEqual(config.diagnostics.s3.sanitized.S3_ENDPOINT, ['trimmed_whitespace', 'added_https_scheme']);
});
console.log('GROUP 3.a PASS: endpoint sin https:// y con salto de línea → reparado y validado como B2');

// 3.b Bucket with quotes, uppercase and a pasted URL.
withEnv({ ...UPSTASH, ...S3_FULL, S3_BUCKET: ' "Dillingher-Private " ' }, (config) => {
  assert.equal(config.mode, 'upstash_s3');
  assert.equal(config.diagnostics.s3.bucket, 'dillingher-private');
  assert.deepEqual(
    [...config.diagnostics.s3.sanitized.S3_BUCKET].sort(),
    ['lowercased', 'stripped_quotes', 'trimmed_whitespace'],
  );
});
withEnv({ ...UPSTASH, ...S3_FULL, S3_BUCKET: 'https://s3.us-west-004.backblazeb2.com/my-bucket' }, (config) => {
  assert.equal(config.mode, 'upstash_s3');
  assert.equal(config.diagnostics.s3.bucket, 'my-bucket');
});
console.log('GROUP 3.b PASS: bucket con comillas/mayúsculas/URL → saneado al nombre real');

// 3.c Quoted secret is repaired but never rewritten in the report.
withEnv({ ...UPSTASH, ...S3_FULL, S3_SECRET_ACCESS_KEY: '"abcDEF123456"' }, (config) => {
  assert.equal(config.mode, 'upstash_s3');
  assert.deepEqual(config.diagnostics.s3.sanitized.S3_SECRET_ACCESS_KEY, ['stripped_quotes']);
  assert.equal(JSON.stringify(config.diagnostics).includes('abcDEF123456'), false);
});
console.log('GROUP 3.c PASS: secreto entre comillas reparado sin exponer su valor');

// 4. Explicit legacy opt-in still works (no regressions for the old path).
withEnv({ ...UPSTASH, ...BLOB, STUDIO_BACKEND_MODE: 'upstash_blob' }, (config) => {
  assert.equal(config.mode, 'upstash_blob');
  assert.equal(config.diagnostics.blobFallbackInUse, true);
});
console.log('GROUP 4 PASS: STUDIO_BACKEND_MODE=upstash_blob sigue disponible como opt-in explícito');

// 5. Override asking for upstash_s3 without B2 fails loudly.
withEnv({ ...UPSTASH, ...BLOB, STUDIO_BACKEND_MODE: 'upstash_s3' }, (config) => {
  assert.equal(config.mode, 'unconfigured');
  assert.ok(config.diagnostics.issues.some((item) => item.code === 'S3_INCOMPLETE'));
});
console.log('GROUP 5 PASS: override upstash_s3 sin B2 → unconfigured, nunca Blob');

// 6. Endpoint/region mismatch and bad bucket names are caught.
withEnv({ ...UPSTASH, ...S3_FULL, S3_REGION: 'us-east-005', S3_BUCKET: 'Bucket_With_Underscores' }, (config) => {
  const codes = config.diagnostics.issues.map((item) => item.code);
  assert.ok(codes.includes('S3_REGION_MISMATCH'), codes.join(','));
  assert.ok(codes.includes('S3_BUCKET_INVALID'), codes.join(','));
  assert.equal(config.mode, 'unconfigured', 'una configuración inválida no debe reportarse como lista');
});
console.log('GROUP 6 PASS: región/bucket inválidos detectados y el modo no se declara listo');

// 7. Missing Upstash with full B2 is reported explicitly.
withEnv({ ...S3_FULL }, (config) => {
  assert.equal(config.mode, 'unconfigured');
  const issue = config.diagnostics.issues.find((item) => item.code === 'UPSTASH_MISSING');
  assert.ok(issue);
  assert.deepEqual(issue.missing, ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']);
});
console.log('GROUP 7 PASS: B2 sin Upstash → UPSTASH_MISSING con las variables exactas');

// 8. Nothing configured at all is explicit, not a mystery.
withEnv({}, (config) => {
  assert.equal(config.mode, 'unconfigured');
  assert.ok(config.diagnostics.issues.some((item) => item.code === 'NO_STORAGE_BACKEND'));
});
console.log('GROUP 8 PASS: entorno vacío → NO_STORAGE_BACKEND explícito');

fs.rmSync(outDir, { recursive: true, force: true });
console.log('PASS: all backend mode selection tests passed (8/8 groups).');
