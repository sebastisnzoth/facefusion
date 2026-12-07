# DILLINGHER — Backend privado alternativo (Upstash Redis + Backblaze B2), USD 0

Vercel Blob está suspendido por cuota Hobby hasta 2027-01-05. Este documento deja listo el
reemplazo que **no usa Vercel Blob**, no requiere tarjeta y conserva Vercel solo para el frontend
y las funciones serverless.

Modo resultante: **`upstash_s3`** (ya implementado en `studio/api/_lib/`):

| Pieza | Servicio | Plan gratuito | Uso en el estudio |
| --- | --- | --- | --- |
| Cola FIFO atómica + índice de trabajos + latidos de workers | Upstash Redis (REST) | 10 000 comandos/día, 256 MB | `LPUSH`/`RPOP`, `SET`/`GET` por trabajo, `SMEMBERS` |
| Almacenamiento privado de foto/video/audio/MP4 | Backblaze B2 (S3-compatible) | 10 GB, egreso 1 GB/día | PUT firmado (subida directa), GET firmado (descarga) |

## 1. Variables de entorno (Vercel → Project → Settings → Environment Variables)

Cargar solo en `production` **y** `preview` (nunca en el frontend):

```ini
# --- Upstash Redis (cola + estado) ---
UPSTASH_REDIS_REST_URL=https://<region>.upstash.io
UPSTASH_REDIS_REST_TOKEN=<token REST>
# Alternativa si usás la integración KV de Vercel (se leen automáticamente):
# KV_REST_API_URL / KV_REST_API_TOKEN

# --- Backblaze B2 (S3 compatible) ---
S3_ENDPOINT=https://s3.us-west-004.backblazeb2.com
S3_REGION=us-west-004
S3_BUCKET=<bucket-privado>
S3_ACCESS_KEY_ID=<keyID>
S3_SECRET_ACCESS_KEY=<applicationKey>
S3_FORCE_PATH_STYLE=true

# --- Control de gasto (todo en el plan gratuito) ---
STUDIO_MAX_QUEUE_DEPTH=8          # nunca más de 8 trabajos esperando (protege la cola)
STUDIO_DAILY_JOB_LIMIT=20         # 20 trabajos/24h: techo de comandos Redis y de egress B2
STUDIO_MAX_ACTIVE_MEDIA_MB=2048   # 2 GB de trabajo activo (B2 gratis: 10 GB)
STUDIO_FILE_TTL_MINUTES=30        # borra entradas y salidas 30 min después del alta
```

`STUDIO_WORKER_TOKEN` y `CRON_SECRET` ya existen y **no se tocan**.

El modo se elige solo: con `UPSTASH_*` + `S3_*` presentes, `getServerConfig()` devuelve
`mode=upstash_s3`; si además quedara `BLOB_READ_WRITE_TOKEN`, gana `upstash_s3` porque se evalúa
primero (podés borrar el token de Blob sin romper nada).

## 2. Controles de consumo implementados

| Control | Dónde | Efecto |
| --- | --- | --- |
| `QUEUE_QUOTA_REACHED` (HTTP 429) | `checkQuota()` en `queueBackend.ts`, invocado por `POST /api/jobs` | Rechaza trabajo nuevo si la cola ya está llena |
| `DAILY_QUOTA_REACHED` (HTTP 429) | idem | Techo de trabajos en 24 h (comandos Redis y egress) |
| `STORAGE_QUOTA_REACHED` (HTTP 507) | idem | Proyecta bytes declarados de archivos activos y rechaza antes de escribir |
| TTL obligatorio | `createQueueJob` / `cleanupExpiredQueueJobs` | `expiresAt` por trabajo; el cron diario y `GET /api/cleanup` purgan vencidos |
| Purga al terminar | worker (`purgeInputs`) + `deleteQueueJob` | Borra foto/video/audio en cuanto el MP4 se sube |
| URLs firmadas de vida corta | `s3SigV4.ts` | Subida 600 s; descarga firmada bajo demanda, sin exponer credenciales al navegador |
| Validación de tamaño y firma binaria | `magicBytes.ts`, `MAX_BYTES` | Foto ≤15 MB, video ≤50 MB, audio ≤50 MB; rechazo 422 si el contenido no coincide |
| Límite duro de cuerpo | `CHUNK_SIZE_BYTES` 3.5 MB | Nunca se supera el límite de 4.5 MB de las funciones Hobby |

Presupuesto peor caso por trabajo: 50 MB (video) + 15 MB (foto) + 50 MB (audio) + salida MP4.
Con `STUDIO_DAILY_JOB_LIMIT=20` el máximo diario teórico de egress queda muy por debajo de
1 GB/día si los clips son cortos; para clips largos bajá el límite a 5–8.

## 2.a Causa raíz del `mode: upstash_blob` en el preview (corregida)

Síntoma: `/api/health` devolvía `mode: upstash_blob`, `configured: false`, `engineStatus: error`.

Diagnóstico con evidencia (API de Vercel, sin leer valores):

| Hecho verificado | Dato |
| --- | --- |
| Variables `S3_*` adjuntas al deployment `dpl_Dv9Q…` | sí, las 5 (`build.env` y `env`) |
| Fecha de creación de las variables | 02:47–03:00Z |
| Fecha del deployment | 03:00:42Z (posterior) |
| Comportamiento del código anterior | `s3 = null` si **cualquiera** de las 4 claves está vacía; luego `upstash_blob` si hay `BLOB_READ_WRITE_TOKEN` |

Conclusión: el deployment tenía las variables, pero **al menos un valor llegó vacío o inválido**
(p. ej. `S3_SECRET_ACCESS_KEY` vacío teniendo la clave real en `Dillingher_api_key_Buket`), y el
código anterior caía en silencio al store de Vercel Blob **suspendido**. No era un problema de
alcance de entorno ni de rama.

Correcciones:

1. `STUDIO_BACKEND_MODE=upstash_s3` fuerza el modo pedido; si falta algo, la API queda en
   `unconfigured` y lo dice, **nunca** cae a Blob.
2. Un B2 incompleto (`S3_INCOMPLETE`) o inválido (región/bucket/http/espacios) ya no se anuncia
   como listo (`s3Usable`).
3. `/api/health` publica `diagnostics` (presencia, esquema, coincidencia región/endpoint,
   validez del bucket) **sin valores**.
4. `GET /api/diagnostics?token=$STUDIO_DIAG_TOKEN` ejecuta la prueba real de Redis y B2 desde
   dentro del deployment (necesario porque los valores `sensitive` no son legibles por API).

## 2.a.2 Segunda causa: higiene de los valores pegados en Vercel

La consulta autenticada al preview (diagnóstico real en runtime) devolvió:

| Variable | Hallazgo |
| --- | --- |
| `S3_ENDPOINT` | `endpointSchemeOk=false`, `endpointLooksValid=false` (valor sin `https://` y/o con salto de línea) |
| `S3_BUCKET` | `hasEdgeWhitespace=true`, `bucketNameValid=false` |
| `S3_ACCESS_KEY_ID` | `hasEdgeWhitespace=true` |
| `STUDIO_BACKEND_MODE` | correcto (`upstash_s3`) |

Los valores son de tipo `sensitive`: no se pueden leer por API. Por eso el runtime ahora los
**sanea de forma determinista y auditable** antes de validarlos, y publica qué hizo en
`diagnostics.s3.sanitized` y `diagnostics.notices`:

| Campo | Reparación |
| --- | --- |
| endpoint | trim, quitar comillas, quitar espacios internos, anteponer `https://` si falta, quedarse con el origen |
| bucket | trim, quitar comillas, tomar el último segmento si pegaron una URL, minúsculas |
| access key id / secret / region | trim y quitar comillas (nunca se pasan a minúsculas) |

La validación sigue siendo estricta después del saneamiento (`https`, host con punto, regex de
bucket, región vs endpoint). Si aun así algo no cuadra, `/api/health` lo dice con nombre y apellido
(`S3_BUCKET_INVALID`, `S3_REGION_MISMATCH`, …) en vez de un `Error de backend` genérico.

## 2.b Verificación ya ejecutada (prueba de integración real, sin cuentas)

`studio/scripts/test-upstash-s3-backend.mjs` (también `npm run test:backend`, y paso del
workflow `Dillingher Studio CI & Validation`) compila los módulos TypeScript **reales** de
`studio/api/_lib` y los ejecuta contra un Upstash REST en memoria con el mismo protocolo que
el código usa, más un S3 simulado que guarda los bytes subidos. Resultado verificado:
**10/10 grupos PASS**.

| Grupo | Qué demuestra |
| --- | --- |
| 1 | `getServerConfig()` resuelve `mode=upstash_s3` y aplica los topes |
| 2 | Subida directa firmada (600 s) — los archivos no pasan por Vercel |
| 3 | `checkQuota` acepta el trabajo dentro del presupuesto |
| 4 | `startQueueJob` lee cabeceras por S3 firmado (900 s), valida magic bytes y encola; la salida se sube directa con URL de 1800 s |
| 5 | Reclamo atómico: un segundo worker recibe `null` |
| 6 | Progreso real del worker y descarga final firmada de 120 s |
| 7 | Tope de cola (`QUEUE_QUOTA_REACHED`) |
| 8 | Borrado manual elimina el trabajo y bloquea la descarga |
| 9 | `cleanupExpiredQueueJobs` purga por TTL |
| 10 | Tope diario (`DAILY_QUOTA_REACHED`) |

Esto prueba el camino completo de la API sin gastar un solo comando de Upstash ni un byte de B2.
Lo único que la prueba no puede cubrir es la red real de ambos proveedores y el dominio de
Vercel: eso lo valida el E2E del punto 3.

## 3. Pasos de activación (sin tocar producción antes del E2E)

1. Crear **Upstash Redis** (plan Free, sin tarjeta) → copiar `UPSTASH_REDIS_REST_URL` / `TOKEN`.
2. Crear **Backblaze B2** (10 GB gratis, sin tarjeta) → bucket **privado**; crear Application Key
   con permiso sobre ese bucket; anotar `endpoint`, `region`, `keyID`, `applicationKey`.
3. Cargar las variables del punto 1 en Vercel con target `preview` **solamente**.
4. Desplegar un preview de la rama y ejecutar:
   ```bash
   node scripts/e2e_studio.mjs --api https://<preview> --wait 900
   ```
   (el preview requiere desactivar la protección SSO o usar el *Protection Bypass for Automation*).
5. Con el E2E en verde, replicar las variables en `production` y promover el despliegue.

## 4. Verificación sin quemar cuota

- `GET /api/health` informa `mode`, `queueDepth`, `quotaPolicy` y bloqueadores reales.
- `POST /api/jobs` con un archivo inválido consume **un** comando y devuelve 400/422 (no escribe).
- `GET /api/cleanup` con `Authorization: Bearer $CRON_SECRET` purga vencidos y devuelve cuántos
  objetos borró; sirve para dejar el bucket en cero antes de medir consumo.
- Backblaze B2 → *Caps & Alerts*: fijar un **cap de 10 GB** y una alerta de egress. Upstash →
  *Usage*: revisar comandos/día tras el primer E2E.

## 5. Reversión

Quitar `UPSTASH_*`/`S3_*` y reponer un `BLOB_READ_WRITE_TOKEN` válido devuelve el proyecto al
modo `vercel_blob` sin cambios de código.
