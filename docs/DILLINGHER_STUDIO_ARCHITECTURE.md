# DILLINGHER AI VIDEO STUDIO — Arquitectura, Licencias y Operación (USD 0 · Fase 2)

## 1. Resumen arquitectónico

`DILLINGHER AI VIDEO STUDIO` extiende el repositorio `sebastisnzoth/facefusion` **sin modificar ningún archivo original de FaceFusion** ni desactivar sus controles de seguridad (`facefusion/content_analyser.py`, CRC verificado `068a6158`).

Los proyectos Supabase existentes del propietario **no se pausan ni modifican**. El backend serverless en Vercel Hobby (`studio/api/*`, **8/12** funciones) resuelve automáticamente el modo según las variables de entorno del servidor (por orden de prioridad):

```text
[Navegador del artista (React 19 + TS + Vite + Tailwind)]
        │  1. Validación local real (magic bytes, dimensiones, duración, onda Web Audio)
        │  2. POST /api/jobs (metadatos + consentimiento expreso)
        │  3. Carga autenticada sin tope de 4.5 MB:
        │       • vercel_blob_client  (multipart directo a Vercel Blob Private)
        │       • direct_signed       (PUT directo SigV4 a Backblaze B2 / S3 / R2)
        │       • direct_worker       (PUT directo HMAC-SHA256 al worker con CORS estricto)
        │       • chunked_proxy       (fragmentos autenticados de 3.5 MB + SHA-256)
        ▼
[Vercel Hobby — USD 0 (8 funciones serverless · sin inferencia pesada)]
        ├── 1. upstash_s3    : Upstash Redis REST (cola FIFO + heartbeats) + Backblaze B2/S3 (SigV4 privado)
        ├── 2. upstash_blob  : Upstash Redis REST (cola FIFO + heartbeats) + Vercel Blob Private
        ├── 3. vercel_blob   : Vercel Blob Private autónomo (1 sola variable: BLOB_READ_WRITE_TOKEN)
        ├── 4. supabase      : Opcional si hay proyecto libre (no modifica proyectos existentes)
        ├── 5. worker_http   : Proxy HTTP hacia worker/studio_server.py (fragmentos 3.5 MB + Range 206)
        └── 6. unconfigured  : Reporta ENGINE_NOT_CONFIGURED (HTTP 503) — CERO simulaciones
        │
        ▼  [HTTPS saliente con Authorization: Bearer <STUDIO_WORKER_TOKEN>]
[Worker externo FaceFusion 3.9.2 (worker/pull_worker.py o worker/studio_server.py)]
        • Sin túneles entrantes (sin ngrok) ni secretos S3/Blob en Kaggle/Colab
        • Directorios privados 0700 / archivos 0600
        • Verifica content_analyser CRC 068a6158 antes de cada trabajo
        • Purga inmediata de archivos fuente al completar o fallar + TTL automático (30 min)
```

## 2. Estados reales del procesamiento

Todos los estados provienen exclusivamente del servidor y del worker Python real (parseando `tqdm` y `-progress pipe:1` de FFmpeg). No existe ningún temporizador simulado.

1. `archivo_recibido` — Archivo recibido
2. `validando_archivos` — Validando archivos
3. `en_cola` — En cola
4. `detectando_rostro` — Detectando rostro (`face_probe.py` con `yunet`)
5. `reemplazando_rostro` — Reemplazando rostro (`face_swapper`, default `ghost_2_256`)
6. `sincronizando_labios` — Sincronizando labios (`lip_syncer`, default `edtalk_256` + `uvr_mdxnet`)
7. `exportando_video` — Exportando video (`ffmpeg` H.264/AAC, `480p`/`720p`/`1080p`, `9:16` o `16:9`)
8. `completado` — Completado
9. `error` — Error

## 3. Evaluación de almacenamiento privado y cola persistente (USD 0 · sin tocar Supabase)

| Opción | Cuota gratuita (2026) | ¿Tarjeta? | Modo API | Evaluación |
|---|---|---|---|---|
| **Vercel Blob Private** *(GA jun-2026)* | 1 GB/mes · 10 GB egress · 10K simple ops · 2K advanced ops | **No** (corte duro en Hobby) | `vercel_blob` | Activación en 1 clic desde Vercel Dashboard (`BLOB_READ_WRITE_TOKEN`). Subida multipart directa sin límite de 4.5 MB. |
| **Upstash Redis + Backblaze B2 (S3)** | Redis: 250 MB / 500K cmds · B2: 10 GB siempre gratis (3× egress) | **No** | `upstash_s3` | Mayor capacidad gratuita sin tocar Supabase. Cola FIFO atómica (`LPUSH`/`RPOP`) + URLs prefirmadas AWS SigV4 (`s3SigV4.ts`). |
| **Upstash Redis + Vercel Blob Private** | Redis 250 MB + Blob 1 GB | **No** | `upstash_blob` | Combina cola FIFO atómica con almacenamiento nativo privado de Vercel. |
| **Cloudflare R2** | 10 GB/mes · egress gratis | **Sí** | `upstash_s3` | Soportado por `s3SigV4.ts`, pero descartado si no se carga tarjeta. |
| **Dropbox / Google Drive** | 2 GB / 15 GB | No | N/A | Los conectores de sesión no exportan tokens OAuth raw para Vercel serverless; requeriría crear App OAuth propia. |
| **Supabase existente** | Cupo lleno (2 proyectos gratuitos activos) | No | `supabase` | **No se toca ni pausa** ningún proyecto existente. |

## 4. Evaluación de motores gratuitos externos y ToS (2026)

| Plataforma | Hardware | Costo | Cumplimiento ToS (dic-2026) | Uso recomendado |
|---|---|---|---|---|
| **Equipo local propio** | CPU / NVIDIA CUDA / Apple Silicon | **USD 0** | Sin restricciones de terceros; privacidad total y duración ilimitada. | `worker/pull_worker.py` o `worker/studio_server.py`. |
| **Kaggle Notebooks (Free)** | **GPU NVIDIA T4 ×2** (~30 h/sem, 12h máx.; P100 retirada 15-sep-2026) | **USD 0** (sin tarjeta) | Solo uso **personal/interno no comercial** de ML; prohibido *server farming* 24/7. | `worker/dillingher_kaggle_worker.ipynb` (pull queue). |
| **Hugging Face Spaces** | CPU Basic: 2 vCPU / 16 GB RAM · ZeroGPU: 5 min/día gratis (>30d) | **USD 0** (duerme tras 48h) | Permitido para demos/inferencia. *(HF Inference API gratis discontinuada en 2026.)* | `worker/Dockerfile` para clips cortos. |
| **Lightning AI Studios** | 1 CPU Studio (4h) + 5 créditos iniciales (~9h T4) | **USD 0** sin tarjeta | Apto para inferencia puntual; créditos limitados sin tarjeta. | `worker/pull_worker.py`. |
| **Google Colab (Free)** | GPU NVIDIA T4 | USD 0 | **RESTRINGIDO:** prohíbe túneles SSH/proxies, evitar la UI del notebook con Web UIs, workers distribuidos y deepfakes. | Solo pruebas interactivas locales (`worker/dillingher_colab_worker.ipynb`). |
| **Modal Starter** | Crédito USD 30/mes (~50h T4) | USD 0 crédito | Reportes de oct-2026 exigen **tarjeta en archivo**. | Descartado sin tarjeta. |
| **GitHub Actions** | 4 vCPU / 16 GB RAM | USD 0 (repo público) | **SOLO CI/CD y pruebas de aceptación.** Nunca backend permanente. | `.github/workflows/dillingher-studio-ci.yml`. |

## 5. Activación definitiva en producción (USD 0 · ~2 minutos)

1. **Crear almacén privado en Vercel** (`https://vercel.com` → `dillingher-video-studio` → **Storage** → **Create Database** → **Blob** → **Access: Private**). Esto inyecta `BLOB_READ_WRITE_TOKEN` automáticamente en el proyecto.
2. **Agregar `STUDIO_WORKER_TOKEN`** (tipo *Sensitive*) en Vercel → Settings → Environment Variables (`openssl rand -base64 32`) y hacer **Redeploy** a producción.
3. **Conectar el worker real** (sin túneles ni secretos S3/Blob):
   - **En Kaggle GPU T4 ×2 (gratis):** importar `worker/dillingher_kaggle_worker.ipynb`, cargar `STUDIO_WORKER_TOKEN` en Kaggle Secrets y ejecutar.
   - **En tu PC local:**
     ```bash
     STUDIO_API_URL=https://dillingher-video-studio.vercel.app \
     STUDIO_WORKER_TOKEN="<tu-token>" \
       python worker/pull_worker.py
     ```
4. **Verificar** `https://dillingher-video-studio.vercel.app/api/health` → `configured: true`, `storageReady: true`, `workersOnline >= 1`.

## 6. Seguridad, privacidad y licencias

- **Credenciales solo en servidor:** `BLOB_READ_WRITE_TOKEN`, `UPSTASH_REDIS_REST_TOKEN`, `S3_SECRET_ACCESS_KEY`, `STUDIO_WORKER_TOKEN`, `CRON_SECRET` (`sensitive`) nunca llegan al navegador.
- **Control de acceso:** cada trabajo genera un token CSPRNG (solo se persiste su SHA-256); endpoints de worker exigen `Authorization: Bearer <STUDIO_WORKER_TOKEN>` con comparación en tiempo constante (`timingSafeEqual`).
- **Validación binaria estricta:** magic bytes verificados en navegador, en el primer fragmento en Vercel y en disco en el worker + SHA-256 por fragmento.
- **Limpieza automática:** los archivos de entrada se eliminan inmediatamente al pasar a `completado` o `error`, además del TTL (30 min) ejecutado por cron diario (`0 4 * * *` → `/api/cleanup`) y botón manual de borrado (`DELETE /api/jobs/:id`).
- **Bloqueante legal para uso comercial:** FaceFusion core (`OpenRAIL-AS`), `ghost_2_256` (`Apache-2.0*`, issue #88 señala archivo `CC BY-NC-SA 4.0`), `edtalk_256` (`Apache-2.0`), `yunet`/`2dfan4`/`bisenet_resnet_34`/`uvr_mdxnet` (`MIT`), `xseg_1` (`GPL-3.0`). Sin embargo, **`arcface` (`face_recognizer`, InsightFace)** es obligatorio en el swap y tiene licencia **`Non-Commercial`**. No se autoriza uso comercial sin reemplazo/licencia expresa.
