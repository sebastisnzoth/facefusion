# DILLINGHER AI Video Studio — estado real de recuperación

Rama de trabajo: `arena/5f92beec-facefusion` (base `a1db284`, master).
Fecha de este informe: 2026-12-07. Presupuesto ejecutado: **USD 0**.

Este documento no resume intenciones: cada afirmación tiene un archivo, un commit o una
ejecución verificable. Lo que no se pudo probar está marcado como `BLOCKED` o `NOT TESTED`.

---

## 1. Estado inicial verificado

| Elemento | Estado observado |
| --- | --- |
| `GET /api/health` (producción) | HTTP 200, `mode=vercel_blob`, `configured=true`, `pinRequired=false`, `workersOnline=0`, `queueDepth=0`, `engineStatus=waiting_worker` |
| Despliegue de producción | `dpl_7jCGyvpW5iMA2FyXxsy6DvUsYXsc` (`READY`, redeploy de `8fb53c1`, rama `arena/cb0ed1ca-facefusion`) |
| Root directory del proyecto Vercel | `studio` (los despliegues desde `master` fallan con `NOW_SANDBOX_WORKER_ROOTDIR_NOT_EXIST`) |
| Storage del proyecto | un único Blob store `store_NoaP0m4MxFkudGA1` vía `BLOB_READ_WRITE_TOKEN` |
| Kaggle | sin acceso desde este entorno: `KAGGLE_API_TOKEN` **no existe** en `sebastisnzoth/facefusion` (solo en `kaggle-cli`) |

Rama `arena/cb0ed1ca-facefusion` vs `arena/5f92beec-facefusion`: **0 archivos faltantes**;
todo el trabajo del estudio (studio/, worker/, notebooks/, docs/, supabase/) está presente.
No hubo nada que "recuperar": se portó íntegro y se continuó desde ahí.

---

## 2. Hallazgos con causa identificada

### 2.1 La creación de trabajos en producción falla (storage suspendido)

`POST /api/jobs` devuelve **HTTP 502**:

```json
{"code":"STORAGE_ERROR","status":"error",
 "error":"Vercel Blob: This store has been suspended."}
```

Evidencia: `reports/e2e/latest.json` (paso `job:create`), confirmado dos veces en producción:
ejecución **47732317920** y re-verificación **47733744379** (`startedAt 2026-12-07T02:10:35Z`).
El health **mentía**: `blobList()` sigue respondiendo en un store suspendido, así que se
anunciaba `storageReady:true` con todas las escrituras rechazadas.

### 2.2 El worker marcaba como `error` trabajos que sí terminaban

En `worker/pull_worker.py`, tras subir el MP4 correctamente:

```python
output_size_bytes=int(result['sizeBytes'])      # result es un dataclass PipelineResult
output_duration_sec=float(result['durationSec'])
```

`PipelineResult` no soporta indexación → `TypeError` **después** de un render exitoso. Cualquier
trabajo real terminaba en `error` con el MP4 ya subido. Corregido a `result.size_bytes` /
`result.duration_sec` (commit `41d54d8`).

### 2.3 `--once` abandonaba la cola antes de que existiera el trabajo

El worker con `--once` salía inmediatamente si la cola estaba vacía, de modo que un notebook
de Kaggle lanzado antes del trabajo nunca procesaba nada. Ahora espera una ventana real
(`STUDIO_WAIT_FOR_JOB_SECONDS`, 900 s por defecto) sin inventar latidos: el proceso sigue vivo
mientras espera de verdad.

### 2.4 `ci` (workflow upstream) falla por una acción de terceros

`AnimMouse/setup-ffmpeg@v1` falla en `macos-latest` (exit 4) y arrastra la matriz. El job `lint`
pasa. Es preexistente (también fallaba en `cb0ed1ca`) y ajeno al estudio; no se modificó.

---

## 3. Correcciones aplicadas

| Archivo | Cambio |
| --- | --- |
| `worker/pull_worker.py` | indexación del dataclass, espera real con `--once`, evidencia por trabajo (`STUDIO_EVIDENCE_DIR`) |
| `studio/api/_lib/queueBackend.ts` | `probeBlobWritable()`: sonda de **escritura** real al store privado |
| `studio/api/health.ts` | `storageReady` refleja la sonda (cache 60 s), bloqueador explícito cuando el store rechaza escrituras |
| `notebooks/*.ipynb` + `notebooks/build_notebooks.py` | notebooks generados desde una sola fuente, rama nueva, manifiesto SHA-256, restauración desde dataset privado con verificación de integridad, descarga autónoma si no hay cache, evidencia en `/kaggle/working/dillingher_evidence` |
| `worker/dillingher_kaggle_worker.ipynb`, `worker/dillingher_colab_worker.ipynb` | referencias de rama actualizadas |
| `.github/workflows/dillingher-kaggle-bridge.yml` + `.github/dillingher/bridge.py` | operaciones `status/prepare-models/validate-models/save-worker/run-worker/verify-worker`, guardas anti-duplicado, informe commiteado a la rama |
| `.github/workflows/dillingher-engine-acceptance.yml` | aceptación real de 11 puntos disparable desde cualquier rama, evidencia commiteada |
| `.github/workflows/dillingher-e2e.yml` + `scripts/e2e_studio.mjs` | prueba E2E contra producción con archivos reales (crear → subir → iniciar → sondear → descargar → ffprobe) |
| `.github/dillingher/annotate.sh` | los fallos se publican como *check annotations* (los logs de Actions no son recuperables desde este entorno) |
| `tests/fixtures/*.jpg` | rostros sintéticos generados (sin identidad real) para material autorizado |

Commits relevantes: `fd7082a`, `2d1ed1d`, `6ed8745`, `41d54d8`, `aec70ab` (más los `chore(...)` de evidencia).

---

## 4. MP4 real generado — PASS

Ejecución **47732565782** (`Dillingher engine acceptance`), 11/11 puntos PASS, 279 s:

| Punto | Resultado |
| --- | --- |
| Detección facial (YuNet) | foto 1 rostro (0.8579), video 5/5 cuadros (0.8797) |
| Reemplazo facial (ghost_2_256) | 84 eventos de progreso reales |
| Sincronización labial (edtalk_256 + uvr_mdxnet) | 40 eventos de progreso reales |
| Exportación FFmpeg H.264/AAC | `854x480`, `3.00 s`, 25 fps |
| Descarga autenticada + Range 206 | HTTP 200 / 206, 347 713 bytes |
| Seguridad | 401 sin token, 422 con archivo falso, dir `0700`, `content_analyser` CRC `068a6158` |
| Limpieza | entradas purgadas, DELETE 200, GET posterior 404 |

Evidencia en el repositorio:

* `reports/engine-acceptance/dillingher-acceptance-3s-480p-16x9.mp4` — **el MP4 real** (347 713 B)
* `reports/engine-acceptance/dillingher-acceptance-3s-480p-9x16.mp4` — variante vertical 480x854
* `reports/engine-acceptance/acceptance-report.json` — los 11 puntos con detalles
* `reports/engine-acceptance/ffprobe.json`, `mp4.sha256`, `frame.jpg`, `runtime.txt`
* SHA-256: `2c036bea5ecd7b1dabe70603a7fa829de29f5425a5cb9c3ee3364180be387b6c`
* Estados reales observados: `archivo_recibido → validando_archivos → en_cola → detectando_rostro → reemplazando_rostro → sincronizando_labios → exportando_video → completado`

Fixtures: assets públicos oficiales de FaceFusion (`examples-3.0.0`); ningún dato personal.
Modelos: open-weight locales. Runner gratuito. **USD 0**.

---

## 5. Clasificación final

| Objetivo | Resultado | Evidencia |
| --- | --- | --- |
| Motor FaceFusion ejecuta reemplazo facial + lip sync | **PASS** | aceptación 11/11 |
| MP4 válido, reproducible, H.264/AAC | **PASS** | ffprobe + MP4 en el repo |
| Descarga autenticada + integridad | **PASS** | Range 206, sha256 verificado |
| Controles de seguridad intactos | **PASS** | CRC `068a6158`, 401/422, `0700` |
| Limpieza de temporales | **PASS** | purga + DELETE + 404 |
| Sugerencia: UI refleja estado real | **FAIL (corregido, no desplegado)** | health decía `storageReady:true` con el store suspendido |
| Flujo hospedado en Vercel (crear trabajo → MP4 descargable desde la web) | **BLOCKED** | `Vercel Blob: This store has been suspended.` |
| Worker Kaggle automatizado desde Actions | **PASS** | run `47735109394`, `tokenPresent:true` |
| Worker Kaggle en GPU T4 con inferencia CUDA | **BLOCKED (externo)** | kernel `sebastianzoth/dillingher-gpu-aceptacion` en `QUEUED` desde 2026-12-07T02:23Z; diagnóstico real: 6 kernels, 2 en cola, **ninguno ejecutándose** (`reports/kaggle/latest-diagnose.json`) |
| Validación del `health` corregido en runtime | **NOT TESTED** | el preview queda tras SSO de Vercel (`public:false`) |
| `ci` upstream (matriz macOS) | **FAIL (externo)** | `AnimMouse/setup-ffmpeg@v1` |
| Regresión del bug de dataclass | **PASS** | `worker/tests/test_worker_unit.py::test_completed_job_reports_completado_and_records_evidence` (13/13 tests) |
| `Dillingher Studio CI & Validation` (lint, typecheck, lógica de API, build, auditoría UI) | **PASS** | ejecuciones 47732877350 y 47733744326 |
| Backend `upstash_s3` (cola Redis + B2 privado + firmas + cuotas + TTL) | **PASS** | `studio/scripts/test-upstash-s3-backend.mjs` → 10/10 grupos contra el código real |
| Registro real de trabajo → validación de firmas → `en_cola` | **PASS** | grupo 4 del test: `startQueueJob` lee cabeceras por S3 firmado y valida magic bytes |
| Reclamo atómico por un solo worker | **PASS** | grupo 5: segundo `claimNextQueueJob` devuelve `null` |
| URLs temporales de subida/descarga/entrega | **PASS** | 600 s subida, 900 s entradas, 120 s descarga final (grupos 2, 4, 6) |
| Borrado manual y automático por TTL | **PASS** | grupos 8 y 9 (`deleteQueueJob`, `cleanupExpiredQueueJobs`) |
| Activación en Vercel del backend `upstash_s3` | **BLOCKED** | requiere credenciales Upstash + B2 del titular (ver B1) |
| Costos | **PASS** | USD 0: runner gratuito, modelos open-weight, plan Hobby |

---

## 6. Bloqueos y acciones exactas para desbloquear

### B1 — Vercel Blob store suspendido (bloquea el flujo hospedado)

No es un bug del código: el store `store_NoaP0m4MxFkudGA1` rechaza escrituras. Con USD 0 no se
puede ampliar cuota. Opciones, en orden de simplicidad:

1. Vercel → Project `dillingher-video-studio` → Storage → Blob: revisar el estado del store y,
   si está agotado, **crear un store nuevo** (Hobby, 1 GB gratis) y renovar `BLOB_READ_WRITE_TOKEN`.
2. Esperar el reinicio de cuota del ciclo mensual.
3. Alternativa USD 0 sin tarjeta **ya implementada y probada**: Upstash Redis + Backblaze B2
   (modo `upstash_s3`). El código no necesita cambios; solo faltan las credenciales gratuitas
   del titular. Ver `docs/DILLINGHER_BACKEND_UPSTASH_B2.md` para las variables exactas y el
   orden de activación (preview primero, producción al final).

Tras cualquiera de ellas basta ejecutar la prueba E2E ya incluida (`.dillingher/e2e/*.txt`).

### B2 — `KAGGLE_API_TOKEN` ausente en este repositorio (bloquea Kaggle)

El token existe en `sebastisnzoth/kaggle-cli`, pero la integración de GitHub de esta sesión no
puede leer ni escribir secretos (HTTP 403) y no debe exponer credenciales por chat.
Acción: en `sebastisnzoth/facefusion` → Settings → Secrets → Actions, agregar `KAGGLE_API_TOKEN`
(mismo valor ya usado en `kaggle-cli`).

Con eso, el puente ya implementado (`Dillingher Kaggle bridge`) ejecuta sin más cambios:
`status` → `prepare-models` → `validate-models` (publica dataset privado con hashes) →
`run-worker` → `verify-worker`, con informes commiteados a la rama.

### B3 — Producción intacta (decisión deliberada)

Se creó además un despliegue **preview** de esta rama (`dpl_Fg6pzXXy7VGapZdDpsUpc3MXVJVd`,
rama `arena/5f92beec-facefusion`) para validar el código en entorno controlado sin tocar
producción. El preview queda detrás del SSO de Vercel (`public:false`), por lo que no es
sondeable sin token de protección de despliegues.

La producción sigue en `8fb53c1`. La corrección de `health` y las del worker están en esta rama,
validadas por typecheck, tests de lógica de API (5/5), tests unitarios del worker (12/12) y
build del estudio. Se desplegará **después** de superar el E2E hospedado (B1).
