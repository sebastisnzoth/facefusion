import { useRef, useState } from 'react';
import {
  Columns2,
  Download,
  Film,
  Maximize2,
  Pause,
  Play,
  Scan,
  Sparkles,
} from 'lucide-react';
import { RESOLUTION_DIMENSIONS } from '../data/catalog';
import { formatBytes, formatDuration } from '../lib/fileValidation';
import type {
  ActiveJobState,
  AspectRatio,
  FramingMode,
  LoadedMediaFile,
  MonitorView,
  Resolution,
} from '../types/studio';

interface VideoMonitorProps {
  originalVideo: LoadedMediaFile | null;
  resultVideoUrl: string | null;
  resultSizeBytes: number | null;
  activeJob: ActiveJobState | null;
  aspectRatio: AspectRatio;
  resolution: Resolution;
  framingMode: FramingMode;
  view: MonitorView;
  onChangeView: (view: MonitorView) => void;
  onDownload: () => void;
}

export function VideoMonitor({
  originalVideo,
  resultVideoUrl,
  resultSizeBytes,
  activeJob,
  aspectRatio,
  resolution,
  framingMode,
  view,
  onChangeView,
  onDownload,
}: VideoMonitorProps) {
  const [showGuide, setShowGuide] = useState(true);
  const [comparePlaying, setComparePlaying] = useState(false);
  const leftRef = useRef<HTMLVideoElement | null>(null);
  const rightRef = useRef<HTMLVideoElement | null>(null);

  const dims = RESOLUTION_DIMENSIONS[aspectRatio][resolution];
  const isVertical = aspectRatio === '9:16';

  const toggleSyncCompare = () => {
    const l = leftRef.current;
    const r = rightRef.current;
    if (!l || !r) return;
    if (l.paused) {
      r.currentTime = l.currentTime;
      Promise.all([l.play(), r.play()])
        .then(() => setComparePlaying(true))
        .catch(() => setComparePlaying(false));
    } else {
      l.pause();
      r.pause();
      setComparePlaying(false);
    }
  };

  return (
    <section className="overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0F1117] shadow-2xl shadow-black/40">
      {/* Monitor Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.07] bg-[#0C0E14] px-4 py-2.5">
        <div className="flex items-center gap-1 rounded-lg border border-white/[0.07] bg-[#07090D] p-0.5">
          <ViewButton
            active={view === 'original'}
            onClick={() => onChangeView('original')}
            icon={<Film className="h-3.5 w-3.5" />}
            label="Original"
          />
          <ViewButton
            active={view === 'result'}
            onClick={() => onChangeView('result')}
            icon={<Sparkles className="h-3.5 w-3.5" />}
            label="Resultado"
            badge={resultVideoUrl ? 'LISTO' : undefined}
          />
          <ViewButton
            active={view === 'compare'}
            onClick={() => onChangeView('compare')}
            icon={<Columns2 className="h-3.5 w-3.5" />}
            label="Comparar"
          />
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowGuide((g) => !g)}
            className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors ${
              showGuide
                ? 'border-[#E5A93C]/40 bg-[#E5A93C]/10 text-[#F3C872]'
                : 'border-white/[0.08] bg-[#0B0D13] text-[#9CA3AF] hover:text-white'
            }`}
          >
            <Scan className="h-3 w-3" />
            Guía {aspectRatio}
          </button>

          <span className="hidden rounded-md border border-white/[0.06] bg-[#07090D] px-2 py-1 font-mono-tabular text-[10px] text-[#9CA3AF] sm:inline-flex">
            {dims.width}×{dims.height} · {resolution}
          </span>

          {resultVideoUrl ? (
            <button
              type="button"
              onClick={onDownload}
              className="inline-flex items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-medium text-emerald-200 transition-colors hover:bg-emerald-500/25"
            >
              <Download className="h-3 w-3" />
              MP4
            </button>
          ) : null}
        </div>
      </div>

      {/* Monitor Stage */}
      <div className="monitor-checker relative flex min-h-[300px] items-center justify-center p-4 sm:min-h-[420px] sm:p-6">
        {view === 'original' ? (
          originalVideo ? (
            <div
              className={`relative overflow-hidden rounded-xl border border-white/[0.1] bg-black shadow-2xl ${
                isVertical ? 'aspect-[9/16] max-h-[500px] w-auto' : 'aspect-video w-full max-w-[820px]'
              }`}
            >
              <video
                key={originalVideo.objectUrl}
                src={originalVideo.objectUrl}
                controls
                playsInline
                className={`h-full w-full ${
                  framingMode === 'cover' ? 'object-cover' : 'object-contain'
                }`}
              />
              {showGuide ? <FrameGuide aspectRatio={aspectRatio} label="ORIGINAL" /> : null}
            </div>
          ) : (
            <EmptyStage
              title="Monitor de video original"
              subtitle="Cargá un archivo MP4 en el panel izquierdo para previsualizar el encuadre real en 16:9 o 9:16."
              aspectRatio={aspectRatio}
            />
          )
        ) : null}

        {view === 'result' ? (
          resultVideoUrl ? (
            <div
              className={`relative overflow-hidden rounded-xl border border-emerald-500/30 bg-black shadow-2xl ${
                isVertical ? 'aspect-[9/16] max-h-[500px] w-auto' : 'aspect-video w-full max-w-[820px]'
              }`}
            >
              <video
                key={resultVideoUrl}
                src={resultVideoUrl}
                controls
                playsInline
                className="h-full w-full object-contain"
              />
              {showGuide ? <FrameGuide aspectRatio={aspectRatio} label="RESULTADO MP4" emerald /> : null}
            </div>
          ) : (
            <EmptyStage
              title="Sin resultado renderizado aún"
              subtitle={
                activeJob && activeJob.status !== 'error'
                  ? `Estado real del motor: ${activeJob.status.replace(/_/g, ' ')}. El video aparecerá aquí cuando FaceFusion y FFmpeg finalicen la exportación.`
                  : 'Aquí se mostrará exclusivamente el video MP4 generado por el motor real de FaceFusion. No se muestran resultados simulados.'
              }
              aspectRatio={aspectRatio}
            />
          )
        ) : null}

        {view === 'compare' ? (
          <div className="w-full space-y-3">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div className="overflow-hidden rounded-xl border border-white/[0.08] bg-black">
                <div className="flex items-center justify-between border-b border-white/[0.07] bg-[#0B0D13] px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                  <span>Original</span>
                  <span className="font-mono-tabular">
                    {originalVideo ? `${originalVideo.width}×${originalVideo.height}` : 'Vacío'}
                  </span>
                </div>
                <div className="flex aspect-video items-center justify-center bg-[#040507]">
                  {originalVideo ? (
                    <video
                      ref={leftRef}
                      src={originalVideo.objectUrl}
                      controls
                      playsInline
                      className="h-full w-full object-contain"
                    />
                  ) : (
                    <span className="text-xs text-[#4B5563]">Cargá el MP4 original</span>
                  )}
                </div>
              </div>

              <div className="overflow-hidden rounded-xl border border-white/[0.08] bg-black">
                <div className="flex items-center justify-between border-b border-white/[0.07] bg-[#0B0D13] px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                  <span>Resultado FaceFusion</span>
                  <span className="font-mono-tabular text-emerald-400">
                    {resultVideoUrl ? `${dims.width}×${dims.height}` : 'Pendiente'}
                  </span>
                </div>
                <div className="flex aspect-video items-center justify-center bg-[#040507]">
                  {resultVideoUrl ? (
                    <video
                      ref={rightRef}
                      src={resultVideoUrl}
                      controls
                      playsInline
                      className="h-full w-full object-contain"
                    />
                  ) : (
                    <span className="px-4 text-center text-xs text-[#4B5563]">
                      Esperando exportación MP4 real
                    </span>
                  )}
                </div>
              </div>
            </div>

            {originalVideo && resultVideoUrl ? (
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={toggleSyncCompare}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#121622] px-3 py-1.5 text-xs font-medium text-white hover:border-[#E5A93C]/50"
                >
                  {comparePlaying ? (
                    <>
                      <Pause className="h-3.5 w-3.5 text-[#E5A93C]" />
                      Pausar ambos
                    </>
                  ) : (
                    <>
                      <Play className="h-3.5 w-3.5 text-[#E5A93C]" />
                      Reproducir sincronizados
                    </>
                  )}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Technical Metadata Strip */}
      <div className="grid grid-cols-2 gap-2 border-t border-white/[0.07] bg-[#0B0D13] px-4 py-2.5 font-mono-tabular text-[11px] sm:grid-cols-4">
        <MetaCell
          label="Entrada"
          value={
            originalVideo && originalVideo.width && originalVideo.height
              ? `${originalVideo.width}×${originalVideo.height}`
              : '—'
          }
        />
        <MetaCell
          label="Duración"
          value={originalVideo ? formatDuration(originalVideo.durationSec) : '—'}
        />
        <MetaCell
          label="Salida objetivo"
          value={`${dims.width}×${dims.height} (${aspectRatio})`}
        />
        <MetaCell
          label="MP4 generado"
          value={
            resultSizeBytes
              ? formatBytes(resultSizeBytes)
              : activeJob?.outputSizeBytes
                ? formatBytes(activeJob.outputSizeBytes)
                : 'Pendiente'
          }
          highlight={Boolean(resultVideoUrl)}
        />
      </div>
    </section>
  );
}

function ViewButton({
  active,
  onClick,
  icon,
  label,
  badge,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  badge?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-all ${
        active
          ? 'bg-white/[0.1] text-[#F3F4F6]'
          : 'text-[#9CA3AF] hover:bg-white/[0.04] hover:text-white'
      }`}
    >
      {icon}
      <span>{label}</span>
      {badge ? (
        <span className="rounded bg-emerald-500/20 px-1 py-0.2 font-mono-tabular text-[9px] text-emerald-300">
          {badge}
        </span>
      ) : null}
    </button>
  );
}

function FrameGuide({
  aspectRatio,
  label,
  emerald,
}: {
  aspectRatio: AspectRatio;
  label: string;
  emerald?: boolean;
}) {
  return (
    <div className="pointer-events-none absolute inset-0">
      <div
        className={`absolute inset-3 rounded border border-dashed ${
          emerald ? 'border-emerald-400/35' : 'border-[#E5A93C]/35'
        }`}
      />
      <div
        className={`absolute left-3 top-3 rounded bg-black/70 px-1.5 py-0.5 font-mono-tabular text-[9px] font-semibold tracking-wider backdrop-blur-sm ${
          emerald ? 'text-emerald-300' : 'text-[#E5A93C]'
        }`}
      >
        {label} · {aspectRatio}
      </div>
    </div>
  );
}

function EmptyStage({
  title,
  subtitle,
  aspectRatio,
}: {
  title: string;
  subtitle: string;
  aspectRatio: AspectRatio;
}) {
  return (
    <div
      className={`flex flex-col items-center justify-center rounded-xl border border-dashed border-white/[0.1] bg-[#07090D]/80 px-6 py-10 text-center ${
        aspectRatio === '9:16'
          ? 'aspect-[9/16] max-h-[400px] w-full max-w-[240px]'
          : 'aspect-video w-full max-w-[680px]'
      }`}
    >
      <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-white/[0.08] bg-[#10131C] text-[#E5A93C]">
        <Maximize2 className="h-5 w-5" />
      </div>
      <h3 className="mt-3 text-sm font-semibold text-[#E5E7EB]">{title}</h3>
      <p className="mt-1.5 max-w-sm text-xs leading-relaxed text-[#6B7280]">{subtitle}</p>
      <span className="mt-4 rounded-full border border-white/[0.07] bg-white/[0.02] px-2.5 py-0.5 font-mono-tabular text-[10px] text-[#6B7280]">
        Encuadre {aspectRatio}
      </span>
    </div>
  );
}

function MetaCell({
  label,
  value,
  highlight,
}: {
  label: string;
  value: string;
  highlight?: boolean;
}) {
  return (
    <div className="min-w-0">
      <span className="block text-[9px] uppercase tracking-wider text-[#6B7280]">{label}</span>
      <span
        className={`block truncate text-[11px] font-medium ${
          highlight ? 'text-emerald-400' : 'text-[#D1D5DB]'
        }`}
      >
        {value}
      </span>
    </div>
  );
}
