import { useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Terminal,
  Trash2,
} from 'lucide-react';
import type { JobEventEntry } from '../types/studio';

interface EventConsoleProps {
  events: JobEventEntry[];
  onClearLocalLogs: () => void;
}

export function EventConsole({ events, onClearLocalLogs }: EventConsoleProps) {
  const [filter, setFilter] = useState<'errors' | 'all'>('all');
  const [copied, setCopied] = useState(false);

  const errorEvents = events.filter((e) => e.level === 'error');
  const visible = filter === 'errors' ? errorEvents : events;

  const copyLogs = async () => {
    const lines = visible.map(
      (ev) => `[${formatTime(ev.timestamp)}] [${ev.level.toUpperCase()}] [${ev.source}] ${ev.message}`,
    );
    try {
      await navigator.clipboard.writeText(lines.join('\n') || 'Sin registros.');
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted environments
    }
  };

  return (
    <section className="overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0F1117] shadow-xl shadow-black/30">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.07] bg-[#0C0E14] px-4 py-2.5">
        <div className="flex items-center gap-2">
          <Terminal className="h-3.5 w-3.5 text-[#E5A93C]" />
          <h3 className="text-xs font-semibold text-[#F3F4F6]">
            Registro de errores y eventos del motor
          </h3>
        </div>

        <div className="flex items-center gap-1.5">
          <div className="flex items-center rounded-md border border-white/[0.07] bg-[#07090D] p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setFilter('all')}
              className={`rounded px-2 py-0.5 font-medium transition-colors ${
                filter === 'all' ? 'bg-white/[0.1] text-white' : 'text-[#9CA3AF] hover:text-white'
              }`}
            >
              Todos ({events.length})
            </button>
            <button
              type="button"
              onClick={() => setFilter('errors')}
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 font-medium transition-colors ${
                filter === 'errors'
                  ? 'bg-red-500/20 text-red-200'
                  : errorEvents.length > 0
                    ? 'text-red-300 hover:bg-red-500/10'
                    : 'text-[#9CA3AF] hover:text-white'
              }`}
            >
              <AlertTriangle className="h-3 w-3" />
              Errores ({errorEvents.length})
            </button>
          </div>

          <button
            type="button"
            onClick={copyLogs}
            title="Copiar registro"
            className="inline-flex items-center gap-1 rounded-md border border-white/[0.08] bg-[#0B0D13] px-2 py-1 text-[11px] text-[#9CA3AF] transition-colors hover:text-white"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
            <span className="hidden sm:inline">{copied ? 'Copiado' : 'Copiar'}</span>
          </button>

          <button
            type="button"
            onClick={onClearLocalLogs}
            title="Limpiar vista de registros"
            className="inline-flex items-center gap-1 rounded-md border border-white/[0.08] bg-[#0B0D13] px-2 py-1 text-[11px] text-[#9CA3AF] transition-colors hover:text-white"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        </div>
      </div>

      <div
        data-testid="event-console"
        className="max-h-52 overflow-y-auto bg-[#06070A] px-4 py-3 font-mono-tabular text-[11px] leading-relaxed"
      >
        {visible.length === 0 ? (
          <p className="text-[#4B5563]">
            {filter === 'errors'
              ? 'No se registraron errores en esta sesión.'
              : 'Esperando actividad. Cada validación, carga privada y respuesta del motor se registra aquí con marca de tiempo real.'}
          </p>
        ) : (
          <ul className="space-y-1.5">
            {visible.map((ev) => (
              <li key={ev.id} className="flex items-start gap-2 break-words">
                <span className="shrink-0 text-[#4B5563]">{formatTime(ev.timestamp)}</span>
                <span
                  className={`shrink-0 rounded px-1 py-0.2 text-[9px] font-semibold uppercase ${
                    ev.level === 'error'
                      ? 'bg-red-500/20 text-red-300'
                      : ev.level === 'warn'
                        ? 'bg-[#E5A93C]/20 text-[#F3C872]'
                        : 'bg-white/[0.07] text-[#9CA3AF]'
                  }`}
                >
                  {ev.level}
                </span>
                <span className="shrink-0 text-[#6B7280]">[{ev.source}]</span>
                <span
                  className={`min-w-0 flex-1 ${
                    ev.level === 'error'
                      ? 'text-red-200'
                      : ev.level === 'warn'
                        ? 'text-[#EBD09A]'
                        : 'text-[#D1D5DB]'
                  }`}
                >
                  {ev.message}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '--:--:--';
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}
