import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getServerConfig } from './_lib/config';
import { probeS3RoundTrip } from './_lib/s3SigV4';
import { setNoStoreHeaders } from './_lib/security';

/**
 * Authenticated, self-contained verification endpoint (zero secrets in the payload).
 *
 * It exists because Vercel env vars of type `sensitive` cannot be read from the API:
 * the only way to know whether the runtime really got a valid Backblaze B2 endpoint,
 * bucket and key pair is to run the real operations from inside the deployment.
 *
 * Auth: `Authorization: Bearer $STUDIO_DIAG_TOKEN` (or `?token=`), or `$CRON_SECRET`.
 * Nothing is written except one 32-byte object and one Redis key, both deleted again.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  setNoStoreHeaders(res);

  if (process.env.STUDIO_DIAGNOSTICS_DISABLED === '1') {
    return res.status(404).json({ error: 'Diagnóstico deshabilitado en este entorno.' });
  }

  const config = getServerConfig();
  const expected = [config.cronSecret, process.env.STUDIO_DIAG_TOKEN].filter(Boolean) as string[];
  const auth = String(req.headers.authorization || '');
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const queryToken = typeof req.query.token === 'string' ? req.query.token : '';
  const provided = bearer || queryToken;

  if (expected.length === 0) {
    return res.status(503).json({
      error: 'Diagnóstico no configurado: definí STUDIO_DIAG_TOKEN (o CRON_SECRET) para habilitarlo.',
    });
  }
  if (!provided || !expected.includes(provided)) {
    return res.status(401).json({ error: 'Token de diagnóstico inválido.' });
  }

  const started = Date.now();
  const result: Record<string, unknown> = {
    service: 'dillingher-ai-video-studio',
    timestamp: new Date().toISOString(),
    environment: config.vercelEnv,
    mode: config.mode,
    diagnostics: config.diagnostics,
  };

  // ---------------------------------------------------------------- Upstash Redis
  if (config.upstashUrl && config.upstashToken) {
    const redis: Record<string, unknown> = {};
    const key = `_studio:diag:${Date.now()}`;
    const call = async (command: Array<string | number>) => {
      const res0 = await fetch(config.upstashUrl as string, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.upstashToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(command),
      });
      const body = (await res0.json()) as { result?: unknown; error?: string };
      if (!res0.ok || body.error) throw new Error(`HTTP ${res0.status} ${body.error ?? ''}`);
      return body.result;
    };
    try {
      redis.ping = (await call(['PING'])) === 'PONG';
      redis.set = (await call(['SET', key, 'diag', 'EX', 60])) === 'OK';
      redis.get = (await call(['GET', key])) === 'diag';
      const ttl = await call(['TTL', key]);
      redis.ttlSeconds = typeof ttl === 'number' ? ttl : null;
      redis.ttlOk = typeof ttl === 'number' && ttl > 0 && ttl <= 60;
      redis.del = (await call(['DEL', key])) === 1;
      redis.goneAfterDelete = (await call(['GET', key])) === null;

      const listKey = `${key}:queue`;
      await call(['LPUSH', listKey, 'job-a']);
      redis.queueDepth = await call(['LLEN', listKey]);
      redis.queuePop = (await call(['RPOP', listKey])) === 'job-a';
      await call(['DEL', listKey]);
      redis.queueEmptyAfterPop = (await call(['LLEN', listKey])) === 0;
      redis.ok = Boolean(
        redis.ping && redis.set && redis.get && redis.ttlOk && redis.del && redis.goneAfterDelete &&
          redis.queueDepth === 1 && redis.queuePop && redis.queueEmptyAfterPop,
      );
    } catch (err) {
      redis.ok = false;
      redis.error = err instanceof Error ? err.message : 'Error de Redis';
    }
    result.redis = redis;
  } else {
    result.redis = { ok: false, error: 'Upstash Redis no configurado.' };
  }

  // ------------------------------------------------------------- Backblaze B2 / S3
  if (config.s3) {
    const b2 = await probeS3RoundTrip(config.s3, '_studio/diag');
    result.b2 = {
      ok: b2.ok,
      steps: b2.steps,
      bytes: b2.bytes,
      bucket: config.s3.bucket,
      endpointHost: new URL(config.s3.endpoint).hostname,
      region: config.s3.region,
      forcePathStyle: config.s3.forcePathStyle,
      error: b2.error,
    };

    // CORS preflight: browsers PUT directly to the bucket, so the rule must exist.
    try {
      const origin = req.headers.origin || `https://${req.headers.host ?? 'localhost'}`;
      const pre = await fetch(`${config.s3.endpoint.replace(/\/+$/, '')}/${config.s3.bucket}/_studio/diag/cors-probe`, {
        method: 'OPTIONS',
        headers: {
          Origin: String(origin),
          'Access-Control-Request-Method': 'PUT',
          'Access-Control-Request-Headers': 'content-type',
        },
      });
      result.cors = {
        status: pre.status,
        allowOrigin: pre.headers.get('access-control-allow-origin'),
        allowMethods: pre.headers.get('access-control-allow-methods'),
        ok: pre.ok || pre.status === 204,
      };
    } catch (err) {
      result.cors = { ok: false, error: err instanceof Error ? err.message : 'Error en la verificación CORS' };
    }
  } else {
    result.b2 = {
      ok: false,
      error: 'S3 no está completo en el runtime: ver diagnostics.issues / diagnostics.vars.',
    };
  }

  result.elapsedMs = Date.now() - started;
  result.verdict =
    result.redis && (result.redis as { ok?: boolean }).ok && (result.b2 as { ok?: boolean }).ok
      ? 'PASS'
      : 'FAIL';

  return res.status(200).json(result);
}
