# DILLINGHER AI VIDEO STUDIO — Arquitectura, Licencias y Operación (USD 0)

## 1. Resumen arquitectónico

`DILLINGHER AI VIDEO STUDIO` extiende el repositorio `sebastisnzoth/facefusion` **sin modificar ningún archivo original de FaceFusion** ni desactivar sus controles de seguridad (`facefusion/content_analyser.py`, hash CRC verificado `068a6158`).

```text
[Navegador del artista (React 19 + TS + Vite + Tailwind)]
        │  1. Validación local real (magic bytes, dimensiones, duración, onda Web Audio)
        │  2. POST /api/jobs (metadatos + consentimiento expreso)
        ▼
[Vercel Hobby — USD 0 (studio/api/* — solo coordinación liviana, sin inferencia)]
        ├── MODO A: worker_http (STUDIO_WORKER_URL + STUDIO_WORKER_TOKEN)
        │     └── worker/studio_server.py (local o Docker HF Spaces CPU Basic)
        │         • Directorios privados 0700 / archivos 0600
        │         • SQLite local + cola FIFO + limpieza TTL cada 60s
        │
        └── MODO B: supabase (SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY)
              ├── Bucket privado `studio-temp` (public = false, sin acceso anon)
              ├── PostgreSQL con RLS estricta (`studio_jobs`, `studio_job_events`, `studio_workers`)
              └── worker/supabase_worker.py (pull queue desde Google Colab / Kaggle T4 gratis)
                    • Sin túneles entrantes (sin ngrok)
                    • FaceFusion 3.9.2 headless-run + FFmpeg
                    • Borrado inmediato de entradas al finalizar o fallar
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

## 3. Evaluación de motores gratuitos externos (USD 0)

| Plataforma | Hardware | Costo | Cumplimiento ToS | Uso recomendado |
|---|---|---|---|---|
| **Google Colab (Free)** | GPU NVIDIA T4 (15 GB) | USD 0 | Sesiones interactivas permitidas; evitar servidores 24/7 o túneles permanentes. | `worker/dillingher_colab_worker.ipynb` (pull queue). |
| **Kaggle Notebooks (Free)** | GPU T4 x2 / P100 (~30h/sem) | USD 0 | Permitido para ejecución interactiva de inferencia. | `worker/supabase_worker.py`. |
| **Equipo local propio** | CPU / NVIDIA CUDA / Apple MPS | USD 0 | Sin restricciones; máxima privacidad. | `worker/studio_server.py`. |
| **Hugging Face Spaces (CPU Basic)** | 2 vCPU / 16 GB RAM | USD 0 | Permitido (hiberna tras 48h inactivo). ZeroGPU requiere plan PRO pago. | `worker/Dockerfile` para clips cortos. |
| **GitHub Actions** | 4 vCPU / 16 GB RAM | USD 0 (repo público) | **Solo CI/CD, lint, build y pruebas de desarrollo.** | `.github/workflows/dillingher-studio-ci.yml`. |

## 4. Auditoría de licencias (verificada en FaceFusion 3.9.2)

- **FaceFusion 3.9.2**: `OpenRAIL-AS` (uso responsable; requiere mantener restricciones y controles).
- **ghost_1_256 / ghost_2_256 / ghost_3_256** (`ai-forever/ghost`): `Apache-2.0` según licencia del repositorio y metadatos. *Nota*: issue #88 de `ai-forever/ghost` reporta código `CC BY-NC-SA 4.0` y pesos `backbone.pth` de terceros en entrenamiento.
- **edtalk_256** (`tanshuai0219/EDTalk`): `Apache-2.0`.
- **yunet** (OpenCV): `MIT` (reemplaza a `retinaface`/`scrfd` Non-Commercial y `yolo_face` GPL-3.0).
- **2dfan4**: `MIT` (`fan_68_5` auxiliar: `OpenRAIL-M`).
- **bisenet_resnet_34**: `MIT`.
- **xseg_1** (`face_masker` occluder por defecto en `pre_check()`): `GPL-3.0`.
- **uvr_mdxnet** (`voice_extractor`): `MIT` (reemplaza a `kim_vocal_1/2` Non-Commercial).
- **fairface** (`face_classifier`): `CC-BY-4.0`.
- **arcface** (`face_recognizer`, InsightFace): **`Non-Commercial`** — cargado como módulo común obligatorio por FaceFusion. **Restricción crítica**: para uso comercial con fines de lucro se requiere licencia de InsightFace o revisión legal formal.
- **nsfw_1 / nsfw_2 / nsfw_3** (`content_analyser`): `Apache-2.0` / `MIT` (intacto y activo).
- **FFmpeg + libx264**: `LGPL-2.1+` / `GPL-2.0+` (ejecutado como binario externo).

## 5. Seguridad, privacidad y eliminación automática

- Ninguna credencial se expone al navegador; todas viven en variables de entorno del servidor en Vercel.
- Cada trabajo genera un token CSPRNG (`32 bytes base64url`) almacenado exclusivamente como hash `SHA-256`.
- Sin `X-Job-Token` válido, cualquier `GET`, `PUT`, `POST /start`, `GET /download` o `DELETE` devuelve `401 Unauthorized`.
- Validación de firmas binarias (`magic bytes`) tanto en navegador como en servidor y worker.
- Eliminación automática de archivos fuente inmediatamente al terminar o fallar el render, limpieza por TTL (`STUDIO_FILE_TTL_MINUTES`, default 30 min), cron diario de respaldo en Vercel (`/api/cleanup`, `0 4 * * *` compatible con plan Hobby) y borrado manual inmediato.

## 6. Nota sobre rama de trabajo

Esta implementación fue construida en la rama `arena/cb0ed1ca-facefusion` (rama fija de la sesión de trabajo) a partir de `master` (`decc6c9d8f8e014878624452c6e8fe208726b4ec`). Puede integrarse en `dillingher/video-studio` o `master` mediante Pull Request.
