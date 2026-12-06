import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getServerConfig } from '../_lib/config';
import { parseJobInput, setNoStoreHeaders, verifyAccessPin } from '../_lib/security';
import { createSupabaseJob } from '../_lib/supabaseBackend';
import { fetchWorker, workerHeaders } from '../_lib/workerProxy';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setNoStoreHeaders(res);

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método no permitido. Usá POST /api/jobs.' });
  }

  const config = getServerConfig();
  if (!verifyAccessPin(req, config)) {
    return res.status(401).json({
      code: 'INVALID_PIN',
      error: 'PIN de acceso al estudio inválido o ausente.',
    });
  }

  const parsed = parseJobInput(req.body);
  if (!parsed.ok) {
    return res.status(400).json({
      code: 'VALIDATION_ERROR',
      status: 'error',
      error: parsed.error,
    });
  }

  if (config.mode === 'unconfigured') {
    return res.status(503).json({
      code: 'ENGINE_NOT_CONFIGURED',
      status: 'error',
      error:
        'Motor de procesamiento no conectado en este despliegue. Configurá SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY o STUDIO_WORKER_URL en las variables de entorno de Vercel. No se simulan procesos ni videos.',
    });
  }

  if (config.mode === 'supabase') {
    try {
      const created = await createSupabaseJob(config, parsed.value);
      return res.status(201).json(created);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Error creando trabajo en Supabase.';
      return res.status(502).json({
        code: 'STORAGE_ERROR',
        status: 'error',
        error: message,
      });
    }
  }

  try {
    const upstream = await fetchWorker(config, '/api/jobs', {
      method: 'POST',
      headers: workerHeaders(config, null, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(parsed.value),
      timeoutMs: 12_000,
    });
    const text = await upstream.text();
    res.status(upstream.status);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.send(text);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Worker externo inalcanzable.';
    return res.status(503).json({
      code: 'WORKER_UNREACHABLE',
      status: 'error',
      error: `No se pudo contactar al worker externo de FaceFusion: ${message}`,
    });
  }
}
