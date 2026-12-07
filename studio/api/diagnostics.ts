import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getServerConfig } from './_lib/config';
import { probeS3RoundTrip } from './_lib/s3SigV4';
import { setNoStoreHeaders } from './_lib/security';

function constantTimeEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

async function pingUpstash(url: string, token: string): Promise<{ ok: boolean; httpStatus: number; result?: string; error?: string; latencyMs: number }> {
  const started = Date.now();
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/ping`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    const text = await res.text().catch(() => '');
    let parsed: { result?: string; error?: string } = {};
    try {
      parsed = JSON.parse(text) as { result?: string; error?: string };
    } catch {
      // non-JSON
    }
    return {
      ok: res.ok && parsed.result === 'PONG',
      httpStatus: res.status,
      result: parsed.result,
      error: res.ok ? undefined : (parsed.error || `HTTP ${res.status}`),
      latencyMs: Date.now() - started,
    };
  } catch (err) {
    return {
      ok: false,
      httpStatus: -1,
      error: err instanceof Error ? err.message.slice(0, 160) : 'Error de red Upstash.',
      latencyMs: Date.now() - started,
    };
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setNoStoreHeaders(res);

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Método no permitido. Usá GET.' });
  }

  const config = getServerConfig();
  if (!config.diagToken) {
    return res.status(503).json({
      error: 'STUDIO_DIAG_TOKEN no está configurado en este entorno.',
    });
  }

  const headerTok = String(req.headers['x-studio-diag-token'] || '').trim();
  const queryTok = typeof req.query?.token === 'string' ? req.query.token.trim() : '';
  const provided = headerTok || queryTok;

  if (!provided || !constantTimeEquals(provided, config.diagToken)) {
    return res.status(401).json({ error: 'No autorizado.' });
  }

  const upstashProbe =
    config.upstashUrl && config.upstashToken
      ? await pingUpstash(config.upstashUrl, config.upstashToken)
      : { ok: false, skipped: true, reason: 'Upstash Redis no configurado.' };

  const s3Probe = config.s3
    ? await probeS3RoundTrip(config.s3)
    : { ok: false, skipped: true, reason: 'S3/B2 incompleto.' };

  return res.status(200).json({
    service: 'dillingher-ai-video-studio',
    timestamp: new Date().toISOString(),
    environment: config.vercelEnv,
    mode: config.mode,
    secretsExposed: false,
    diagnostics: config.diagnostics,
    probes: {
      upstash: upstashProbe,
      s3: s3Probe,
    },
  });
}
