/**
 * Minimal, zero-dependency AWS Signature Version 4 implementation for private
 * S3-compatible object storage (Backblaze B2 Free 10 GB, Cloudflare R2, MinIO, AWS S3).
 */
import crypto from 'node:crypto';
import type { S3Config } from './config';

function hmac(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeS3Key(key: string): string {
  return key
    .replace(/^\/+/, '')
    .split('/')
    .map((segment) => encodeRfc3986(segment))
    .join('/');
}

function formatAmzDates(now: Date): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

function deriveSigningKey(secretKey: string, dateStamp: string, region: string): Buffer {
  const kDate = hmac(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  return hmac(kService, 'aws4_request');
}

function buildTargetUrl(s3: S3Config, key: string): { host: string; canonicalUri: string; origin: string } {
  const parsed = new URL(s3.endpoint);
  const encodedKey = encodeS3Key(key);
  if (s3.forcePathStyle) {
    const basePath = parsed.pathname.replace(/\/+$/, '');
    return {
      host: parsed.host,
      canonicalUri: `${basePath}/${encodeRfc3986(s3.bucket)}/${encodedKey}`,
      origin: parsed.origin,
    };
  }
  const host = `${s3.bucket}.${parsed.host}`;
  return {
    host,
    canonicalUri: `/${encodedKey}`,
    origin: `${parsed.protocol}//${host}`,
  };
}

export function createS3PresignedUrl(
  s3: S3Config,
  options: {
    method: 'GET' | 'PUT' | 'DELETE' | 'HEAD';
    key: string;
    expiresInSec: number;
    contentType?: string;
    responseContentDisposition?: string;
    now?: Date;
  },
): string {
  const now = options.now ?? new Date();
  const { amzDate, dateStamp } = formatAmzDates(now);
  const { host, canonicalUri, origin } = buildTargetUrl(s3, options.key);
  const expires = Math.max(30, Math.min(3600, Math.floor(options.expiresInSec)));
  const credentialScope = `${dateStamp}/${s3.region}/s3/aws4_request`;

  const signedHeaderNames = ['host'];
  const headerLines = [`host:${host}`];
  if (options.method === 'PUT' && options.contentType) {
    signedHeaderNames.unshift('content-type');
    headerLines.unshift(`content-type:${options.contentType.trim()}`);
  }
  const signedHeaders = signedHeaderNames.join(';');
  const canonicalHeaders = `${headerLines.join('\n')}\n`;

  const queryEntries: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${s3.accessKeyId}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(expires)],
    ['X-Amz-SignedHeaders', signedHeaders],
  ];
  if (options.method === 'GET' && options.responseContentDisposition) {
    queryEntries.push(['response-content-disposition', options.responseContentDisposition]);
  }
  queryEntries.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));

  const canonicalQuery = queryEntries
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');

  const canonicalRequest = [
    options.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = deriveSigningKey(s3.secretAccessKey, dateStamp, s3.region);
  const signature = crypto
    .createHmac('sha256', signingKey)
    .update(stringToSign, 'utf8')
    .digest('hex');

  return `${origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

export async function readS3ObjectRange(
  s3: S3Config,
  key: string,
  startByte: number,
  endByte: number,
): Promise<{ ok: true; data: Buffer; totalSize: number | null } | { ok: false; status: number }> {
  const url = createS3PresignedUrl(s3, { method: 'GET', key, expiresInSec: 60 });
  const res = await fetch(url, {
    method: 'GET',
    headers: { Range: `bytes=${startByte}-${endByte}` },
  });
  if (!res.ok && res.status !== 206) {
    return { ok: false, status: res.status };
  }
  const cr = res.headers.get('content-range') || '';
  const match = /\/(\d+)$/.exec(cr);
  const totalSize = match ? Number.parseInt(match[1], 10) : null;
  const data = Buffer.from(await res.arrayBuffer());
  return { ok: true, data, totalSize };
}

export async function deleteS3Objects(s3: S3Config, keys: string[]): Promise<number> {
  const unique = Array.from(new Set(keys.filter(Boolean)));
  let deleted = 0;
  for (const key of unique) {
    try {
      const url = createS3PresignedUrl(s3, { method: 'DELETE', key, expiresInSec: 60 });
      const res = await fetch(url, { method: 'DELETE' });
      if (res.ok || res.status === 204 || res.status === 404) {
        deleted += 1;
      }
    } catch {
      // Best-effort cleanup
    }
  }
  return deleted;
}

function extractXmlTag(xml: string, tag: string): string | null {
  const re = new RegExp(`<${tag}>([^<]{1,240})</${tag}>`, 'i');
  const m = re.exec(xml);
  return m ? m[1].trim() : null;
}

export interface S3RoundTripProbe {
  ok: boolean;
  step: 'put' | 'get' | 'delete' | 'done';
  httpStatus: number;
  s3Code: string | null;
  s3Message: string | null;
  latencyMs: number;
}

/**
 * Active minimal round-trip probe (PUT -> GET -> DELETE of a 12-byte object).
 * Never returns presigned URLs or credentials.
 */
export async function probeS3RoundTrip(s3: S3Config): Promise<S3RoundTripProbe> {
  const started = Date.now();
  const nonce = crypto.randomBytes(8).toString('hex');
  const key = `_dillingher_diag/probe-${nonce}.txt`;
  const payload = Buffer.from(`ok:${nonce}`, 'utf8');

  try {
    const putUrl = createS3PresignedUrl(s3, {
      method: 'PUT',
      key,
      expiresInSec: 60,
      contentType: 'text/plain',
    });
    const putRes = await fetch(putUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/plain' },
      body: payload,
    });
    if (!putRes.ok) {
      const txt = await putRes.text().catch(() => '');
      return {
        ok: false,
        step: 'put',
        httpStatus: putRes.status,
        s3Code: extractXmlTag(txt, 'Code'),
        s3Message: extractXmlTag(txt, 'Message'),
        latencyMs: Date.now() - started,
      };
    }

    const getUrl = createS3PresignedUrl(s3, { method: 'GET', key, expiresInSec: 60 });
    const getRes = await fetch(getUrl, { method: 'GET' });
    if (!getRes.ok) {
      const txt = await getRes.text().catch(() => '');
      await deleteS3Objects(s3, [key]);
      return {
        ok: false,
        step: 'get',
        httpStatus: getRes.status,
        s3Code: extractXmlTag(txt, 'Code'),
        s3Message: extractXmlTag(txt, 'Message'),
        latencyMs: Date.now() - started,
      };
    }
    const got = Buffer.from(await getRes.arrayBuffer());
    const matched = got.equals(payload);

    const delUrl = createS3PresignedUrl(s3, { method: 'DELETE', key, expiresInSec: 60 });
    const delRes = await fetch(delUrl, { method: 'DELETE' });
    if (!delRes.ok && delRes.status !== 204 && delRes.status !== 404) {
      const txt = await delRes.text().catch(() => '');
      return {
        ok: false,
        step: 'delete',
        httpStatus: delRes.status,
        s3Code: extractXmlTag(txt, 'Code'),
        s3Message: extractXmlTag(txt, 'Message'),
        latencyMs: Date.now() - started,
      };
    }

    return {
      ok: matched,
      step: 'done',
      httpStatus: 200,
      s3Code: matched ? null : 'PAYLOAD_MISMATCH',
      s3Message: matched ? null : 'Los bytes leídos no coinciden con los escritos.',
      latencyMs: Date.now() - started,
    };
  } catch (err) {
    return {
      ok: false,
      step: 'put',
      httpStatus: -1,
      s3Code: 'NETWORK_ERROR',
      s3Message: err instanceof Error ? err.message.slice(0, 180) : 'Error de red en S3/B2.',
      latencyMs: Date.now() - started,
    };
  }
}
