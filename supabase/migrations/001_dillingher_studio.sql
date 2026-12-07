-- =============================================================================
-- DILLINGHER AI VIDEO STUDIO — Esquema Supabase (Plan Gratuito / USD 0)
-- Almacenamiento temporal privado + cola real + auditoría de eventos
-- =============================================================================
-- Aplicar en SQL Editor de Supabase cuando haya un cupo gratuito disponible.
-- Seguridad: RLS activada en TODAS las tablas SIN políticas públicas/anon.
-- Todo acceso ocurre exclusivamente desde Vercel API y worker Python mediante
-- SUPABASE_SERVICE_ROLE_KEY (solo en variables de entorno del servidor).
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Bucket PRIVADO de almacenamiento temporal (nunca público)
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'studio-temp',
  'studio-temp',
  false,
  52428800, -- 50 MB (límite gratuito Supabase Storage)
  ARRAY[
    'image/jpeg',
    'image/png',
    'image/webp',
    'video/mp4',
    'audio/wav',
    'audio/x-wav',
    'audio/mpeg',
    'audio/mp3'
  ]
)
ON CONFLICT (id) DO UPDATE
SET public = false,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

-- 2. Tipo enumerado estricto con los 9 estados reales del procesamiento
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'studio_job_status') THEN
    CREATE TYPE public.studio_job_status AS ENUM (
      'archivo_recibido',
      'validando_archivos',
      'en_cola',
      'detectando_rostro',
      'reemplazando_rostro',
      'sincronizando_labios',
      'exportando_video',
      'completado',
      'error'
    );
  END IF;
END$$;

-- 3. Tabla principal de trabajos (token guardado SOLO como hash SHA-256)
CREATE TABLE IF NOT EXISTS public.studio_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text NOT NULL,
  status public.studio_job_status NOT NULL DEFAULT 'archivo_recibido',
  progress integer NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 100),
  current_step_detail text,
  frame_current integer,
  frame_total integer,
  worker_id text,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  photo_path text,
  video_path text NOT NULL,
  audio_path text,
  output_path text,
  output_size_bytes bigint,
  output_duration_sec double precision,
  error_code text,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 minutes'),
  files_deleted_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_studio_jobs_status_created
  ON public.studio_jobs (status, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_studio_jobs_expires
  ON public.studio_jobs (expires_at ASC);

-- 4. Registro de eventos y errores reales del motor
CREATE TABLE IF NOT EXISTS public.studio_job_events (
  id bigserial PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES public.studio_jobs (id) ON DELETE CASCADE,
  level text NOT NULL CHECK (level IN ('info', 'warn', 'error')),
  status public.studio_job_status NOT NULL,
  progress integer NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 100),
  message text NOT NULL,
  source text NOT NULL DEFAULT 'vercel-api',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_studio_job_events_job
  ON public.studio_job_events (job_id, created_at ASC);

-- 5. Heartbeat real de workers externos de FaceFusion
CREATE TABLE IF NOT EXISTS public.studio_workers (
  id text PRIMARY KEY,
  device text NOT NULL DEFAULT 'cpu',
  gpu_name text,
  status text NOT NULL DEFAULT 'ready',
  last_heartbeat_at timestamptz NOT NULL DEFAULT now()
);

-- 6. RLS estricta: ZERO acceso para roles anon o authenticated
ALTER TABLE public.studio_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.studio_job_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.studio_workers ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.studio_jobs FROM anon, authenticated;
REVOKE ALL ON public.studio_job_events FROM anon, authenticated;
REVOKE ALL ON public.studio_workers FROM anon, authenticated;

-- 7. Función atómica para reclamar el próximo trabajo en cola sin race conditions
CREATE OR REPLACE FUNCTION public.claim_next_studio_job(p_worker_id text)
RETURNS SETOF public.studio_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_job_id uuid;
BEGIN
  SELECT id
    INTO v_job_id
    FROM public.studio_jobs
   WHERE status = 'en_cola'
     AND expires_at > now()
   ORDER BY created_at ASC
   FOR UPDATE SKIP LOCKED
   LIMIT 1;

  IF v_job_id IS NULL THEN
    RETURN;
  END IF;

  UPDATE public.studio_jobs
     SET status = 'detectando_rostro',
         progress = 15,
         worker_id = p_worker_id,
         current_step_detail = 'Trabajo reclamado por worker real ' || p_worker_id || '.',
         updated_at = now()
   WHERE id = v_job_id;

  INSERT INTO public.studio_job_events (job_id, level, status, progress, message, source)
  VALUES (
    v_job_id,
    'info',
    'detectando_rostro',
    15,
    'Trabajo reclamado de la cola por worker ' || p_worker_id || '.',
    p_worker_id
  );

  RETURN QUERY SELECT * FROM public.studio_jobs WHERE id = v_job_id;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_next_studio_job(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_next_studio_job(text) TO service_role;
