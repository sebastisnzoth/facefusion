#!/usr/bin/env node
/**
 * Non-secret, offline structural env var shape check for Vercel Preview builds ONLY.
 *
 * Security guarantee:
 *   - Runs ONLY when VERCEL_ENV === 'preview' (silent on production and local dev).
 *   - NEVER reads, slices, hashes, or prints any character of any secret value.
 *   - Emits ONLY integer lengths, boolean character-class predicates, and format enums.
 *   - Never fails the build (always exits 0).
 */

if (process.env.VERCEL_ENV !== 'preview') {
  process.exit(0);
}

const INVISIBLE_RE = /[\uFEFF\u200B-\u200F\u202A-\u202E\u2060\u00AD\u00A0]/;
const CONTROL_RE = /[\u0000-\u001F\u007F]/;
const NON_ASCII_RE = /[^\u0020-\u007E]/;

function clean(raw) {
  if (!raw) return '';
  let v = raw
    .replace(/[\uFEFF\u200B-\u200F\u202A-\u202E\u2060\u00AD]/g, '')
    .replace(/\u00A0/g, ' ')
    .trim();
  if (
    v.length >= 2 &&
    ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))
  ) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

function classifyKey(raw) {
  const s = raw ?? '';
  const v = clean(s);
  if (!v) return { present: s.length > 0, rawLen: s.length, cleanLen: 0, format: 'empty' };
  let format = 'malformed_other';
  if (CONTROL_RE.test(v)) format = 'contains_control';
  else if (NON_ASCII_RE.test(v)) format = 'contains_non_ascii';
  else if (v.includes(':') || v.includes('=')) format = 'contains_label_or_kv';
  else if (/\s/.test(v)) format = 'contains_internal_whitespace';
  else if (v.includes('/')) format = 'contains_slash';
  else if (/^K00[0-9]/.test(v)) format = 'b2_secret_swapped_k00';
  else if (/^00[0-9][0-9a-f]{22}$/.test(v)) format = 'b2_app_key_id_25hex';
  else if (/^[0-9a-f]{25}$/.test(v)) format = 'b2_app_key_id_25hex_nonstandard_prefix';
  else if (/^[0-9a-fA-F]{12}$/.test(v)) format = 'b2_master_key_id_12hex_invalid_for_s3';
  else if (/^(AKIA|ASIA)[0-9A-Z]{16}$/.test(v)) format = 'aws_akia_20';
  else if (/^[0-9a-fA-F]+$/.test(v)) format = 'hex_wrong_length';
  else if (/^[A-Za-z0-9._-]+$/.test(v)) format = 'non_hex_identifier';

  return {
    present: true,
    rawLen: s.length,
    cleanLen: v.length,
    format,
    isHex: /^[0-9a-fA-F]+$/.test(v),
    isLowerHex: /^[0-9a-f]+$/.test(v),
    starts00d: /^00[0-9]/.test(v),
    startsK00: /^K00[0-9]/.test(v),
    edgeWs: s !== s.trim(),
    innerWs: /\s/.test(v),
    ctrl: CONTROL_RE.test(s),
    invis: INVISIBLE_RE.test(s),
    quotes: s.includes('"') || s.includes("'"),
    colonOrEq: v.includes(':') || v.includes('='),
    slash: v.includes('/'),
    upper: /[A-Z]/.test(v),
    dashOrUnder: /[_-]/.test(v),
    nonAscii: NON_ASCII_RE.test(v),
  };
}

function classifyEndpoint(raw) {
  const s = raw ?? '';
  const v = clean(s);
  if (!v) return { present: s.length > 0, rawLen: s.length, cleanLen: 0 };
  const candidate = /^https?:\/\//i.test(v) ? v : `https://${v}`;
  let isB2Host = false;
  let validUrl = false;
  let regionLen = 0;
  try {
    const u = new URL(candidate);
    validUrl = u.hostname.includes('.');
    const m = /^s3\.([a-z0-9-]+)\.backblazeb2\.com$/i.exec(u.hostname);
    isB2Host = Boolean(m);
    regionLen = m ? m[1].length : 0;
  } catch {
    validUrl = false;
  }
  return {
    present: true,
    rawLen: s.length,
    cleanLen: v.length,
    hasHttps: /^https:\/\//i.test(v),
    hasHttp: /^http:\/\//i.test(v),
    edgeWs: s !== s.trim(),
    innerWs: /\s/.test(v),
    validUrl,
    isB2Host,
    b2HostRegionLen: regionLen,
  };
}

function classifyBucket(raw) {
  const s = raw ?? '';
  const v = clean(s);
  return {
    present: s.length > 0,
    rawLen: s.length,
    cleanLen: v.length,
    validLower: /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(v),
    validIfLower: /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(v.toLowerCase()),
    edgeWs: s !== s.trim(),
    innerWs: /\s/.test(v),
    upper: /[A-Z]/.test(v),
    slash: v.includes('/'),
    under: v.includes('_'),
  };
}

const keyId = classifyKey(process.env.S3_ACCESS_KEY_ID);
const secret = classifyKey(process.env.S3_SECRET_ACCESS_KEY);
const legacy = classifyKey(process.env.Dillingher_api_key_Buket);
const regionRaw = process.env.S3_REGION ?? '';
const regionClean = clean(regionRaw);

const summary = {
  vercelEnv: process.env.VERCEL_ENV,
  gitRef: process.env.VERCEL_GIT_COMMIT_REF || null,
  backendModeEnv: process.env.STUDIO_BACKEND_MODE || null,
  secretsExposed: false,
  pairSwapped: Boolean(keyId.startsK00 && secret.format === 'b2_app_key_id_25hex'),
  S3_ACCESS_KEY_ID: keyId,
  S3_SECRET_ACCESS_KEY: secret,
  Dillingher_api_key_Buket: legacy,
  S3_ENDPOINT: classifyEndpoint(process.env.S3_ENDPOINT),
  S3_BUCKET: classifyBucket(process.env.S3_BUCKET),
  S3_REGION: {
    present: regionRaw.length > 0,
    rawLen: regionRaw.length,
    cleanLen: regionClean.length,
    edgeWs: regionRaw !== regionRaw.trim(),
    matchesB2Region: /^[a-z]{2}-[a-z]+-\d{3}$/.test(regionClean),
    upper: /[A-Z]/.test(regionClean),
  },
  UPSTASH_REDIS_REST_URL: { present: Boolean(process.env.UPSTASH_REDIS_REST_URL), len: (process.env.UPSTASH_REDIS_REST_URL ?? '').trim().length },
  UPSTASH_REDIS_REST_TOKEN: { present: Boolean(process.env.UPSTASH_REDIS_REST_TOKEN), len: (process.env.UPSTASH_REDIS_REST_TOKEN ?? '').trim().length },
  STUDIO_WORKER_TOKEN: { present: Boolean(process.env.STUDIO_WORKER_TOKEN), len: (process.env.STUDIO_WORKER_TOKEN ?? '').trim().length },
  STUDIO_DIAG_TOKEN: { present: Boolean(process.env.STUDIO_DIAG_TOKEN), len: (process.env.STUDIO_DIAG_TOKEN ?? '').trim().length },
};

console.log('[dillingher-env-shape]', JSON.stringify(summary));
