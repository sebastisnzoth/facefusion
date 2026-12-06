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
    name: 'Google Colab (Gratis)',
    hardware: 'GPU NVIDIA T4 (15 GB VRAM)',
    cost: 'USD 0 (sin tarjeta)',
    mode: 'Pull queue (worker/supabase_worker.py)',
    tos: 'Uso interactivo permitido con notebook (no usar como servidor 24/7 ni túneles permanentes).',
    recommended: true,
  },
  {
    name: 'Kaggle Notebooks (Gratis)',
    hardware: 'GPU T4 ×2 / P100 (~30 h/sem)',
    cost: 'USD 0 (verificación telefónica)',
    mode: 'Pull queue (worker/supabase_worker.py)',
    tos: 'Permitido para sesiones interactivas de inferencia y pruebas; sin hosting permanente.',
  },
  {
    name: 'Equipo local propio',
    hardware: 'CPU / NVIDIA CUDA / Apple MPS',
    cost: 'USD 0',
    mode: 'HTTP local (worker/studio_server.py)',
    tos: 'Privacidad total: los archivos del artista jamás salen de tu máquina.',
    recommended: true,
  },
  {
    name: 'Hugging Face Spaces (CPU Basic)',
    hardware: '2 vCPU · 16 GB RAM',
    cost: 'USD 0 (duerme tras 48h inactivo)',
    mode: 'Docker HTTP (worker/Dockerfile)',
    tos: 'Apto para clips muy breves en CPU; ZeroGPU requiere plan PRO pago (descartado).',
  },
  {
    name: 'GitHub Actions',
    hardware: '4 vCPU · 16 GB RAM (ubuntu-latest)',
    cost: 'USD 0 (repos públicos)',
    mode: 'SOLO CI/CD y validación técnica',
    tos: 'No se utiliza como motor de producción permanente para cumplir las condiciones de uso de GitHub.',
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
              Arquitectura desacoplada · Presupuesto USD 0
            </p>
            <h1 className="font-display mt-1 text-xl font-bold text-[#F3F4F6] sm:text-2xl">
              Coordinación en Vercel + Motor externo FaceFusion
            </h1>
            <p className="mt-2 max-w-3xl text-sm leading-relaxed text-[#9CA3AF]">
              Vercel (plan Hobby gratuito) aloja únicamente el frontend y las funciones serverless livianas de coordinación (<code className="rounded bg-white/[0.06] px-1 py-0.5 text-xs">/api/*</code>). La inferencia de FaceFusion (ONNX Runtime + FFmpeg) se ejecuta fuera de Vercel en hardware gratuito compatible con sus términos de uso.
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
              'Validación real de magic bytes en cliente y servidor',
              'Tokens privados por trabajo (SHA-256) y cero secretos en cliente',
              'Sin inferencia pesada en serverless',
            ]}
          />
          <LayerCard
            icon={<Database className="h-4 w-4 text-[#E5A93C]" />}
            title="2. Almacenamiento temporal privado"
            items={[
              'Bucket privado studio-temp (public = false, RLS estricta)',
              'Modo alternativo: directorio aislado 0700 en worker local',
              'URLs firmadas de vida corta (120s descarga)',
              `Eliminación automática tras TTL (${health?.ttlMinutes ?? 30} min) o al pulsar eliminar`,
            ]}
          />
          <LayerCard
            icon={<Cpu className="h-4 w-4 text-[#E5A93C]" />}
            title="3. Worker FaceFusion 3.9.2"
            items={[
              'Núcleo FaceFusion intacto (0 archivos modificados)',
              'content_analyser verificado y activo',
              'Estados y cuadros reales parseados de stdout/tqdm',
              'Limpieza inmediata en bloque finally{}',
            ]}
          />
        </div>
      </div>

      {/* Live Diagnostics */}
      <div className="rounded-2xl border border-white/[0.08] bg-[#0F1117] p-5">
        <div className="flex items-center justify-between">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-[#F3F4F6]">
            <ShieldCheck className="h-4 w-4 text-[#E5A93C]" />
            Diagnóstico en vivo del despliegue (/api/health)
          </h2>
          <span className="font-mono-tabular text-[11px] text-[#9CA3AF]">
            Modo: <strong className="text-white">{health?.mode ?? 'desconocido'}</strong>
          </span>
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

      {/* Free External Compute Evaluation */}
      <div className="overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0F1117]">
        <div className="border-b border-white/[0.07] px-5 py-3.5">
          <h2 className="text-sm font-semibold text-[#F3F4F6]">
            Evaluación de motores gratuitos externos (USD 0)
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
              {ENGINE_OPTIONS.map((opt) => (
                <tr key={opt.name} className="hover:bg-white/[0.02]">
                  <td className="px-4 py-3 font-semibold text-[#F3F4F6]">
                    {opt.name}
                    {opt.recommended ? (
                      <span className="ml-2 rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono-tabular text-[9px] text-emerald-300">
                        RECOMENDADO
                      </span>
                    ) : null}
                  </td>
                  <td className="px-4 py-3 text-[#D1D5DB]">{opt.hardware}</td>
                  <td className="px-4 py-3 font-mono-tabular text-emerald-300">{opt.cost}</td>
                  <td className="px-4 py-3 font-mono-tabular text-[11px] text-[#9CA3AF]">
                    {opt.mode}
                  </td>
                  <td className="px-4 py-3 leading-relaxed text-[#9CA3AF]">{opt.tos}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Quick Start Commands */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div className="rounded-2xl border border-white/[0.08] bg-[#0F1117] p-5">
          <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-[#E5A93C]">
            <Terminal className="h-3.5 w-3.5" />
            Opción A · Ejecución local privada (USD 0)
          </h3>
          <pre className="mt-3 overflow-x-auto rounded-xl border border-white/[0.07] bg-[#06070A] p-3 font-mono-tabular text-[11px] text-[#D1D5DB]">
{`# 1. Instalar FaceFusion (sin modificar nada)
python install.py default --skip-conda

# 2. Iniciar worker HTTP privado (0700 tmp + TTL 30m)
python worker/studio_server.py --host 127.0.0.1 --port 8787

# 3. Iniciar interfaz conectada al worker local
cd studio && npm install && npm run dev`}
          </pre>
        </div>

        <div className="rounded-2xl border border-white/[0.08] bg-[#0F1117] p-5">
          <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-[#E5A93C]">
            <Lock className="h-3.5 w-3.5" />
            Opción B · Vercel + Supabase + Colab T4 (USD 0)
          </h3>
          <pre className="mt-3 overflow-x-auto rounded-xl border border-white/[0.07] bg-[#06070A] p-3 font-mono-tabular text-[11px] text-[#D1D5DB]">
{`# 1. Aplicar SQL privado en Supabase free:
#    supabase/migrations/001_dillingher_studio.sql
# 2. Configurar en Vercel (Environment Variables):
#    SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
# 3. Abrir worker/dillingher_colab_worker.ipynb en Colab T4:
SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \\
  python worker/supabase_worker.py`}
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
