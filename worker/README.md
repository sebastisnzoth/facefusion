# DILLINGHER AI Video Studio — Worker externo FaceFusion (USD 0)

Este directorio contiene el motor de coordinación y ejecución externa que integra **FaceFusion 3.9.2 sin modificar ningún archivo original** ni desactivar `content_analyser`.

## Modos de ejecución soportados (todos USD 0)

### 1. Equipo local propio (privacidad total)
```bash
python install.py default --skip-conda
python worker/studio_server.py --host 127.0.0.1 --port 8787
```
En otra terminal:
```bash
cd studio && npm install && npm run dev
```
Abrí `http://localhost:5173`. Vite redirige `/api/*` automáticamente al worker local.

### 2. Google Colab / Kaggle GPU T4 gratuita + Supabase Free + Vercel Hobby
1. Creá o reutilizá un proyecto gratuito en Supabase y ejecutá `supabase/migrations/001_dillingher_studio.sql`.
2. Configurá `SUPABASE_URL` y `SUPABASE_SERVICE_ROLE_KEY` en las variables de entorno del proyecto `dillingher-video-studio` en Vercel.
3. Abrí `worker/dillingher_colab_worker.ipynb` en Colab (GPU T4) o ejecutá:
   ```bash
   SUPABASE_URL="https://xxxx.supabase.co" \
   SUPABASE_SERVICE_ROLE_KEY="..." \
   python worker/supabase_worker.py
   ```

### 3. Contenedor Docker (Hugging Face Spaces CPU Basic gratuito o servidor propio)
```bash
docker build -f worker/Dockerfile -t dillingher-studio-worker .
docker run --rm -p 7860:7860 -e STUDIO_WORKER_TOKEN="tu-token-seguro" dillingher-studio-worker
```
Luego configurá `STUDIO_WORKER_URL` y `STUDIO_WORKER_TOKEN` en Vercel.

## Seguridad y limpieza automática
- Directorios temporales creados con permisos `0700` y archivos `0600`.
- Cada trabajo requiere su token privado CSPRNG (`X-Job-Token`), guardado únicamente como hash SHA-256.
- Los archivos de entrada (foto, video original, audio) se eliminan automáticamente al terminar o fallar el render.
- El MP4 resultante se purga automáticamente al vencer el TTL (`STUDIO_FILE_TTL_MINUTES`, default 30 min) o de inmediato con `DELETE /api/jobs/:id`.
- Se valida `zlib.crc32(facefusion/content_analyser.py) == 068a6158` antes de cada ejecución.
