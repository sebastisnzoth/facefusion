import { useEffect, useRef, useState } from 'react';
import { Pause, Play } from 'lucide-react';
import { formatDuration } from '../lib/fileValidation';

interface AudioWaveformProps {
  objectUrl: string;
  peaks: number[];
  durationSec?: number;
  sampleRate?: number;
}

export function AudioWaveform({
  objectUrl,
  peaks,
  durationSec,
  sampleRate,
}: AudioWaveformProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);

  useEffect(() => {
    setPlaying(false);
    setCurrentTime(0);
  }, [objectUrl]);

  const toggle = () => {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) {
      el.play().then(() => setPlaying(true)).catch(() => setPlaying(false));
    } else {
      el.pause();
      setPlaying(false);
    }
  };

  const progressRatio =
    durationSec && durationSec > 0 ? Math.min(1, currentTime / durationSec) : 0;

  return (
    <div className="mt-2.5 rounded-md border border-white/[0.06] bg-[#07090D] p-2.5">
      <audio
        ref={audioRef}
        src={objectUrl}
        preload="metadata"
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
        onEnded={() => {
          setPlaying(false);
          setCurrentTime(0);
        }}
      />
      <div className="flex items-center gap-2.5">
        <button
          type="button"
          onClick={toggle}
          aria-label={playing ? 'Pausar audio' : 'Reproducir audio'}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[#E5A93C]/40 bg-[#E5A93C]/15 text-[#E5A93C] transition-colors hover:bg-[#E5A93C]/25"
        >
          {playing ? (
            <Pause className="h-3.5 w-3.5" />
          ) : (
            <Play className="ml-0.5 h-3.5 w-3.5" />
          )}
        </button>

        {peaks.length > 0 ? (
          <div
            className="flex h-7 flex-1 cursor-pointer items-center gap-[2px]"
            onClick={(e) => {
              const el = audioRef.current;
              if (!el || !durationSec) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
              el.currentTime = ratio * durationSec;
              setCurrentTime(el.currentTime);
            }}
            title="Hacé clic para ubicar la reproducción"
          >
            {peaks.map((peak, idx) => {
              const barRatio = idx / peaks.length;
              const active = barRatio <= progressRatio;
              return (
                <span
                  key={idx}
                  className={`flex-1 rounded-full transition-colors ${
                    active ? 'bg-[#E5A93C]' : 'bg-white/20'
                  }`}
                  style={{ height: `${Math.round(Math.max(16, peak * 100))}%` }}
                />
              );
            })}
          </div>
        ) : (
          <div className="flex-1 text-[11px] text-[#9CA3AF]">
            Audio listo para reproducción (onda omitida para archivos &gt;25 MB).
          </div>
        )}
      </div>

      <div className="mt-1.5 flex items-center justify-between font-mono-tabular text-[10px] text-[#6B7280]">
        <span>
          {formatDuration(currentTime)} / {formatDuration(durationSec)}
        </span>
        {sampleRate ? <span>{(sampleRate / 1000).toFixed(1)} kHz</span> : null}
      </div>
    </div>
  );
}
