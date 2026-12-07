import {
  CheckCircle2,
  Cpu,
  Database,
  Lock,
  RefreshCw,
  Server,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import type { HealthResponse } from '../types/studio';

interface ArchitectureViewProps {
  health: HealthResponse | null;
  onRefreshHealth: () => void;
}

const ENGINE_OPTIONS = [
  {
    name: 'Equipo local propio',
    hardware: 'CPU / NVIDIA CUDA / Apple Silicon',
    cost: 'USD 0',
    mode: 'worker/studio_server.py o worker/pull_worker.py',
    tos: 'Sin restricciones de terceros; privacidad total y duración ilimitada.',
    badge: 'RECOMENDADO',
    badgeTone: 'emerald',
  },
  {
    name: 'Kaggle Notebooks (Gratis)',
    hardware: 'GPU NVIDIA T4 ×2 (32 GB) · 30 h/sem (P100 retirada sep-2026)',
    cost: 'USD 0 (sin tarjeta)',
    mode: 'Pull queue: worker/dillingher_kaggle_worker.ipynb',
    tos: 'Solo uso personal/interno no comercial de ML; prohibido server farming 24/7.',
    badge: 'GPU GRATIS',
    badgeTone: 'emerald',
  },
  {
    name: 'Hugging Face Spaces (CPU Basic / ZeroGPU)',
    hardware: 'CPU Basic: 2 vCPU · 16 GB RAM | ZeroGPU: 5 min/día gratis',
    cost: 'USD 0 (duerme tras 48h)',
    mode: 'Docker: worker/Dockerfile',
    tos: 'Permitido para demos/inferencia; Inference API gratis fue discontinuada en 2026.',
    badge: 'CPU GRATIS',
    badgeTone: 'amber',
  },
  {
    name: 'Lightning AI Studios (Gratis)',
    hardware: '1 CPU Studio (4h) + 5 créditos iniciales (~9h T4)',
    cost: 'USD 0 sin tarjeta (+25 créd. con tarjeta)',
    mode: 'Pull queue: worker/pull_worker.py',
    tos: 'Apto para desarrollo e inferencia puntual; el saldo gratis se agota tras ~9h GPU.',
    badge: 'LIMITADO',
    badgeTone: 'amber',
  },
  {
    name: 'Google Colab (Gratis)',
    hardware: 'GPU NVIDIA T4 (cuota dinámica, máx. 12h)',
    cost: 'USD 0 (sin tarjeta)',
    mode: 'Solo notebook interactivo (worker/dillingher_colab_worker.ipynb)',
    tos: 'RESTRICCIÓN ToS 2026: el plan gratuito prohíbe túneles/SSH, Web UIs remotas, workers distribuidos y deepfakes no autorizados.',
    badge: 'RESTRINGIDO ToS',
    badgeTone: 'red',
  },
  {
    name: 'Modal Starter',
    hardware: 'GPU serverless T4–H100 (USD 30/mes crédito)',
    cost: 'USD 0 crédito (reportes 2026 piden tarjeta en archivo)',
    mode: 'Contenedor Python serverless',
    tos: 'Descartado si se exige no cargar tarjeta de crédito.',
    badge: 'REQUIERE TARJETA',
    badgeTone: 'red',
  },
  {
    name: 'GitHub Actions',
    hardware: '4 vCPU · 16 GB RAM (ubuntu-latest)',
    cost: 'USD 0 (repos públicos)',
    mode: 'SOLO CI/CD y pruebas de aceptación',
    tos: 'No se utiliza como backend permanente de video para cumplir la AUP de GitHub.',
    badge: 'SOLO CI/CD',
    badgeTone: 'amber',
  },
];

const STORAGE_OPTIONS = [
  {
    name: 'Vercel Blob Private (GA jun-2026)',
    quota: '1 GB/mes · 10 GB tráfico · multipart directo',
    card: 'No',
    mode: 'vercel_blob (1 variable: BLOB_READ_WRITE_TOKEN)',
    notes: 'Incluido en Vercel Hobby (corte duro, sin cargos sorpresa). Evita el límite de 4.5 MB.',
  },
  {
    name: 'Upstash Redis + Backblaze B2 (S3)',
    quota: 'Redis: 250 MB / 500K cmds · B2: 10 GB siempre gratis',
    card: 'No',
    mode: 'upstash_s3 (cola FIFO atómica + URLs SigV4)',
    notes: 'Mayor capacidad gratis sin tocar Supabase ni cargar tarjeta. Subida/descarga directa.',
  },
  {
    name: 'Cloudflare R2',
    quota: '10 GB/mes · egress ilimitado',
    card: 'Sí (requerida)',
    mode: 'upstash_s3 (compatible SigV4)',
    notes: 'Técnicamente soportado por s3SigV4.ts, pero requiere tarjeta para activar.',
  },
  {
    name: 'Dropbox / Google Drive (conectados)',
    quota: 'Dropbox: 1.79 GB libres / 2 GB · Drive: 15 GB',
    card: 'No',
    mode: 'Requiere App OAuth y refresh token propio',
    notes: 'Los conectores de sesión no exportan tokens OAuth hacia Vercel serverless.',
  },
  {
    name: 'Supabase existente',
    quota: 'Cupo lleno (2 proyectos gratuitos activos)',
    card: 'No',
    mode: 'supabase (intacto, no modificado)',
    notes: 'Respetado sin pausar ni alterar proyectos existentes del propietario.',
  },
];

export function ArchitectureView({ health, onRefreshHealth }: ArchitectureViewProps) {
  return (
    <div className="mx-auto max-w-[1200px] space-y-5">
      {/* Architecture Header */}
      <div className="rounded-2xl border border-white/[0.08] bg-[#0F1117] p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="font-mono-tabular text-[10px] font-semibold uppercase tracking-[0.16em] text-[#E5A93C]">
              Arquitectura desacoplada · Presupuesto USD 0 · Sin modificar Supabase
            </p>
            <h1 className="font-display mt-1 text-xl font-bold text-[#F3F4F6] sm:text-2xl">
              Coordinación en Vercel + Cola Persistente + Motor FaceFusion
            </h1>
            <p className="mt-2 max-w-3xl text-sm leading-relaxed text-[#9CA3AF]">
              Vercel (plan Hobby gratuito, 8 funciones serverless) coordina sesiones, validación de firmas binarias y limpieza automática. Los archivos grandes superan el límite de 4.5 MB mediante{' '}
              <strong className="text-[#E5E7EB]">transferencia directa multipart/prefirmada</strong> (Vercel Blob Private / Backblaze B2 SigV4) o{' '}
              <strong className="text-[#E5E7EB]">carga fragmentada autenticada de 3.5 MB con SHA-256</strong>.
            </p>
          </div>
          <button
            type="button"
            onClick={onRefreshHealth}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#141824] px-3 py-2 text-xs font-medium text-white hover:border-[#E5A93C]/50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Re-verificar /api/health
          </button>
        </div>

        {/* 3 Layers */}
        <div className="mt-5 grid grid-cols-1 gap-3 md:grid-cols-3">
          <LayerCard
            icon={<Server className="h-4 w-4 text-[#E5A93C]" />}
            title="1. Frontend + API (Vercel Hobby)"
            items={[
              'React 19 + TypeScript + Vite + Tailwind CSS',
              'Subida directa multipart o fragmentada 3.5 MB (SHA-256)',
              'Tokens por trabajo (SHA-256) + Bearer worker timing-safe',
              'Sin inferencia pesada en serverless (8/12 funciones)',
            ]}
          />
          <LayerCard
            icon={<Database className="h-4 w-4 text-[#E5A93C]" />}
            title="2. Almacenamiento privado + cola"
            items={[
              'Vercel Blob Private (1 GB) o Upstash Redis + B2 (10 GB)',
              'Sin acceso público ni exposición en repositorios',
              'Cola FIFO persistente y heartbeats con TTL 90s',
              `Eliminación inmediata de entradas + TTL (${health?.ttlMinutes ?? 30} min)`,
            ]}
          />
          <LayerCard
            icon={<Cpu className="h-4 w-4 text-[#E5A93C]" />}
            title="3. Worker Pull FaceFusion 3.9.2"
            items={[
              'worker/pull_worker.py (solo STUDIO_API_URL + TOKEN)',
              'Sin túneles entrantes ni secretos de nube en notebooks',
              'content_analyser verificado (CRC 068a6158) e intacto',
              'Estados y cuadros reales parseados de stdout/tqdm',
            ]}
          />
        </div>
      </div>

      {/* Live Diagnostics */}
      <div className="rounded-2xl border border-white/[0.08] bg-[#0F1117] p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-[#F3F4F6]">
            <ShieldCheck className="h-4 w-4 text-[#E5A93C]" />
            Diagnóstico en vivo del despliegue (/api/health)
          </h2>
          <div className="flex items-center gap-3 font-mono-tabular text-[11px] text-[#9CA3AF]">
            <span>
              Modo: <strong className="text-white">{health?.mode ?? 'desconocido'}</strong>
            </span>
            <span>
              configured: <strong className={health?.configured ? 'text-emerald-300' : 'text-red-300'}>{String(Boolean(health?.configured))}</strong>
            </span>
            <span>
              storageReady: <strong className={health?.storageReady ? 'text-emerald-300' : 'text-red-300'}>{String(Boolean(health?.storageReady))}</strong>
            </span>
            <span>
              workers: <strong className={health && health.workersOnline > 0 ? 'text-emerald-300' : 'text-amber-300'}>{health?.workersOnline ?? 0}</strong>
            </span>
          </div>
        </div>

        {health?.blockers && health.blockers.length > 0 ? (
          <ul className="mt-3 space-y-1.5 rounded-xl border border-[#E5A93C]/25 bg-[#E5A93C]/[0.06] p-3.5 text-xs text-[#EBD09A]">
            {health.blockers.map((b, i) => (
              <li key={i} className="leading-relaxed">
                • {b}
              </li>
            ))}
          </ul>
        ) : health ? (
          <div className="mt-3 flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">
            <CheckCircle2 className="h-4 w-4 text-emerald-400" />
            Motor real conectado y operativo ({health.workersOnline} worker/s activo/s).
          </div>
        ) : null}

        <pre className="mt-3 overflow-x-auto rounded-xl border border-white/[0.07] bg-[#06070A] p-3.5 font-mono-tabular text-[11px] text-[#9CA3AF]">
          {JSON.stringify(health ?? { status: 'Sin datos todavía' }, null, 2)}
        </pre>
      </div>

      {/* Private Storage & Queue Evaluation */}
      <div className="overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0F1117]">
        <div className="border-b border-white/[0.07] px-5 py-3.5">
          <h2 className="text-sm font-semibold text-[#F3F4F6]">
            Almacenamiento privado alternativo y cola persistente (USD 0 · sin tocar Supabase)
          </h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[740px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-white/[0.08] bg-[#0B0D13] font-mono-tabular text-[10px] uppercase tracking-wider text-[#9CA3AF]">
                <th className="px-4 py-3">Opción</th>
                <th className="px-4 py-3">Cuota gratuita (2026)</th>
                <th className="px-4 py-3">Tarjeta</th>
                <th className="px-4 py-3">Modo API</th>
                <th className="px-4 py-3">Evaluación</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {STORAGE_OPTIONS.map((opt) => (
                <tr key={opt.name} className="hover:bg-white/[0.02]">
                  <td className="px-4 py-3 font-semibold text-[#F3F4F6]">{opt.name}</td>
                  <td className="px-4 py-3 text-[#D1D5DB]">{opt.quota}</td>
                  <td className="px-4 py-3 font-mono-tabular text-[11px] text-[#E5A93C]">{opt.card}</td>
                  <td className="px-4 py-3 font-mono-tabular text-[11px] text-[#9CA3AF]">{opt.mode}</td>
                  <td className="px-4 py-3 leading-relaxed text-[#9CA3AF]">{opt.notes}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Free External Compute Evaluation */}
      <div className="overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0F1117]">
        <div className="border-b border-white/[0.07] px-5 py-3.5">
          <h2 className="text-sm font-semibold text-[#F3F4F6]">
            Evaluación de motores gratuitos externos y condiciones de uso (2026)
          </h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[740px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-white/[0.08] bg-[#0B0D13] font-mono-tabular text-[10px] uppercase tracking-wider text-[#9CA3AF]">
                <th className="px-4 py-3">Plataforma</th>
                <th className="px-4 py-3">Cómputo</th>
                <th className="px-4 py-3">Costo</th>
                <th className="px-4 py-3">Integración</th>
                <th className="px-4 py-3">Compatibilidad ToS</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {ENGINE_OPTIONS.map((opt) => {
                const badgeCls =
                  opt.badgeTone === 'emerald'
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                    : opt.badgeTone === 'red'
                      ? 'border-red-500/30 bg-red-500/10 text-red-300'
                      : 'border-amber-500/30 bg-amber-500/10 text-amber-300';
                return (
                  <tr key={opt.name} className="hover:bg-white/[0.02]">
                    <td className="px-4 py-3 font-semibold text-[#F3F4F6]">
                      {opt.name}
                      <span className={`ml-2 rounded border px-1.5 py-0.5 font-mono-tabular text-[9px] ${badgeCls}`}>
                        {opt.badge}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-[#D1D5DB]">{opt.hardware}</td>
                    <td className="px-4 py-3 font-mono-tabular text-emerald-300">{opt.cost}</td>
                    <td className="px-4 py-3 font-mono-tabular text-[11px] text-[#9CA3AF]">
                      {opt.mode}
                    </td>
                    <td className="px-4 py-3 leading-relaxed text-[#9CA3AF]">{opt.tos}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Quick Start Commands */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div className="rounded-2xl border border-white/[0.08] bg-[#0F1117] p-5">
          <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-[#E5A93C]">
            <Lock className="h-3.5 w-3.5" />
            Opción 1 · Vercel Blob Private + Pull Worker (USD 0, 1 clic)
          </h3>
          <pre className="mt-3 overflow-x-auto rounded-xl border border-white/[0.07] bg-[#06070A] p-3 font-mono-tabular text-[11px] text-[#D1D5DB]">
{`# 1. En Vercel Dashboard -> dillingher-video-studio -> Storage:
#    Create Database -> Blob (Access: Private, Hobby USD 0)
#    (crea BLOB_READ_WRITE_TOKEN automáticamente)
# 2. Agregar variable sensible STUDIO_WORKER_TOKEN y redeploy.
# 3. En Kaggle T4 x2 o tu PC (sin túneles ni secretos S3):
STUDIO_API_URL=https://dillingher-video-studio.vercel.app \\
STUDIO_WORKER_TOKEN="<tu-token>" \\
  python worker/pull_worker.py`}
          </pre>
        </div>

        <div className="rounded-2xl border border-white/[0.08] bg-[#0F1117] p-5">
          <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-[#E5A93C]">
            <Terminal className="h-3.5 w-3.5" />
            Opción 2 · Upstash Redis + Backblaze B2 (10 GB gratis)
          </h3>
          <pre className="mt-3 overflow-x-auto rounded-xl border border-white/[0.07] bg-[#06070A] p-3 font-mono-tabular text-[11px] text-[#D1D5DB]">
{`# 1. Cargar en Vercel (Environment Variables, solo servidor):
#    UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN
#    S3_ENDPOINT, S3_REGION, S3_BUCKET
#    S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY
#    STUDIO_WORKER_TOKEN
# 2. Iniciar worker pull (Kaggle notebook o PC local):
STUDIO_API_URL=https://dillingher-video-studio.vercel.app \\
STUDIO_WORKER_TOKEN="<tu-token>" \\
  python worker/pull_worker.py`}
          </pre>
        </div>
      </div>
    </div>
  );
}

function LayerCard({
  icon,
  title,
  items,
}: {
  icon: React.ReactNode;
  title: string;
  items: string[];
}) {
  return (
    <div className="rounded-xl border border-white/[0.07] bg-[#0B0D13] p-4">
      <div className="flex items-center gap-2">
        {icon}
        <h3 className="text-xs font-semibold text-[#F3F4F6]">{title}</h3>
      </div>
      <ul className="mt-2.5 space-y-1.5 text-[11px] leading-relaxed text-[#9CA3AF]">
        {items.map((item) => (
          <li key={item}>• {item}</li>
        ))}
      </ul>
    </div>
  );
}
