import {
  AlertCircle,
  ArrowRight,
  Check,
  Clock,
  Loader2,
  ServerOff,
} from 'lucide-react';
import { PIPELINE_STEPS, STATUS_LABEL_MAP } from '../data/catalog';
import type { ActiveJobState, HealthResponse, JobStatus } from '../types/studio';

interface PipelineTrackerProps {
  currentStatus: JobStatus | null;
  progress: number;
  detail: string | null;
  activeJob: ActiveJobState | null;
  health: HealthResponse | null;
  onOpenArchitecture: () => void;
}

const ORDERED_NORMAL_STATES: JobStatus[] = [
  'archivo_recibido',
  'validando_archivos',
  'en_cola',
  'detectando_rostro',
  'reemplazando_rostro',
  'sincronizando_labios',
  'exportando_video',
  'completado',
];

export function PipelineTracker({
  currentStatus,
  progress,
  detail,
  activeJob,
  health,
  onOpenArchitecture,
}: PipelineTrackerProps) {
  const isError = currentStatus === 'error';
  const activeIdx =
    currentStatus && currentStatus !== 'error'
      ? ORDERED_NORMAL_STATES.indexOf(currentStatus)
      : -1;

  const clampedProgress = Math.min(100, Math.max(0, Math.round(progress)));
  const statusLabel = currentStatus ? STATUS_LABEL_MAP[currentStatus] || currentStatus : 'En espera';

  const showWorkerNotice =
    health && (health.engineStatus === 'unconfigured' || health.engineStatus === 'waiting_worker' || health.engineStatus === 'offline');

  return (
    <section className="rounded-2xl border border-white/[0.08] bg-[#0F1117] p-4 shadow-xl shadow-black/30">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <p className="font-mono-tabular text-[10px] font-semibold uppercase tracking-[0.16em] text-[#E5A93C]">
              Estado real del procesamiento
            </p>
            {activeJob ? (
              <span className="rounded border border-white/[0.08] bg-[#080A0F] px-1.5 py-0.5 font-mono-tabular text-[10px] text-[#9CA3AF]">
                ID {activeJob.id.slice(0, 8)}
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 truncate text-xs text-[#9CA3AF]">
            {detail || 'Estados sincronizados exclusivamente con el motor real (sin temporizadores simulados).'}
          </p>
        </div>

        <div className="flex items-center gap-3">
          {activeJob?.frameTotal ? (
            <span className="font-mono-tabular text-[11px] text-[#9CA3AF]">
              Cuadro {activeJob.frameCurrent ?? 0}/{activeJob.frameTotal}
            </span>
          ) : null}
          <span
            data-testid="pipeline-status-badge"
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold ${
              isError
                ? 'border-red-500/40 bg-red-500/15 text-red-200'
                : currentStatus === 'completado'
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200'
                  : currentStatus
                    ? 'border-[#E5A93C]/40 bg-[#E5A93C]/15 text-[#FDE68A]'
                    : 'border-white/[0.08] bg-[#0A0C11] text-[#9CA3AF]'
            }`}
          >
            {statusLabel}
          </span>
          <span className="w-10 text-right font-mono-tabular text-sm font-semibold text-[#F3F4F6]">
            {clampedProgress}%
          </span>
        </div>
      </div>

      {/* Real Progress Bar */}
      <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-[#07090D] ring-1 ring-white/[0.06]">
        <div
          className={`h-full rounded-full transition-all duration-300 ${
            isError
              ? 'bg-red-500'
              : currentStatus === 'completado'
                ? 'bg-emerald-400'
                : 'bg-gradient-to-r from-[#C88E28] to-[#F3C872]'
          }`}
          style={{ width: `${clampedProgress}%` }}
        />
      </div>

      {/* 9 Exact States Grid */}
      <ol
        aria-label="Estados del pipeline"
        className="mt-4 grid grid-cols-2 gap-1.5 sm:grid-cols-3 xl:grid-cols-9"
      >
        {PIPELINE_STEPS.map((step) => {
          const isErrorStep = step.id === 'error';
          const stepIndex = ORDERED_NORMAL_STATES.indexOf(step.id);

          let stateKind: 'idle' | 'done' | 'active' | 'error' = 'idle';
          if (isErrorStep) {
            stateKind = isError ? 'error' : 'idle';
          } else if (currentStatus === 'completado') {
            stateKind = 'done';
          } else if (activeIdx >= 0) {
            if (stepIndex < activeIdx) stateKind = 'done';
            else if (stepIndex === activeIdx) stateKind = 'active';
          }

          return (
            <li
              key={step.id}
              title={step.description}
              className={`flex items-center gap-1.5 rounded-lg border px-2 py-2 text-[11px] transition-colors ${
                stateKind === 'error'
                  ? 'border-red-500/50 bg-red-500/15 font-semibold text-red-200'
                  : stateKind === 'done'
                    ? 'border-emerald-500/30 bg-emerald-500/[0.09] text-emerald-200'
                    : stateKind === 'active'
                      ? 'border-[#E5A93C]/60 bg-[#E5A93C]/15 font-semibold text-[#FDE68A]'
                      : 'border-white/[0.06] bg-[#0A0C11] text-[#6B7280]'
              }`}
            >
              <span className="shrink-0">
                {stateKind === 'done' ? (
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                ) : stateKind === 'active' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-[#E5A93C]" />
                ) : stateKind === 'error' ? (
                  <AlertCircle className="h-3.5 w-3.5 text-red-400" />
                ) : (
                  <span className="block h-2 w-2 rounded-full bg-white/15" />
                )}
              </span>
              <span className="truncate leading-tight">{step.label}</span>
            </li>
          );
        })}
      </ol>

      {activeJob?.expiresAt ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#6B7280]">
          <span className="inline-flex items-center gap-1 font-mono-tabular">
            <Clock className="h-3 w-3" />
            Eliminación automática programada:{' '}
            {new Date(activeJob.expiresAt).toLocaleTimeString('es-AR', {
              hour: '2-digit',
              minute: '2-digit',
            })}
          </span>
          {activeJob.workerId ? (
            <span className="font-mono-tabular">Worker: {activeJob.workerId}</span>
          ) : null}
        </div>
      ) : null}

      {showWorkerNotice ? (
        <div className="mt-3 flex flex-col items-start justify-between gap-2 rounded-xl border border-[#E5A93C]/25 bg-[#E5A93C]/[0.06] px-3.5 py-2.5 text-xs text-[#EBD09A] sm:flex-row sm:items-center">
          <div className="flex items-start gap-2">
            <ServerOff className="mt-0.5 h-4 w-4 shrink-0 text-[#E5A93C]" />
            <p className="leading-relaxed">
              {health.engineStatus === 'waiting_worker'
                ? 'Cola privada activa, pero hay 0 workers de FaceFusion conectados. Al generar, el trabajo quedará realmente "En cola" hasta iniciar tu worker gratuito.'
                : health.engineStatus === 'offline'
                  ? 'El worker externo configurado en STUDIO_WORKER_URL no responde actualmente.'
                  : 'Vista desplegada en Vercel (USD 0). Conectá un worker externo gratuito de FaceFusion (Colab T4 / Kaggle / local) o Supabase privado para ejecutar inferencia real.'}
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenArchitecture}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[#E5A93C]/40 bg-[#E5A93C]/15 px-2.5 py-1 text-[11px] font-semibold text-[#FDE68A] transition-colors hover:bg-[#E5A93C]/25"
          >
            Conectar worker
            <ArrowRight className="h-3 w-3" />
          </button>
        </div>
      ) : null}
    </section>
  );
}
