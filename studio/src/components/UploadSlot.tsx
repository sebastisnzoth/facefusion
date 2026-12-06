import { useRef, useState } from 'react';
import {
  CheckCircle2,
  Film,
  Image as ImageIcon,
  Music,
  Upload,
  X,
} from 'lucide-react';
import type { LoadedMediaFile, MediaKind } from '../types/studio';
import { formatBytes, formatDuration } from '../lib/fileValidation';
import { AudioWaveform } from './AudioWaveform';

interface UploadSlotProps {
  kind: MediaKind;
  title: string;
  accept: string;
  formatHint: string;
  maxMb: number;
  required: boolean;
  file: LoadedMediaFile | null;
  uploadFraction: number | null;
  disabled: boolean;
  onSelectFile: (kind: MediaKind, file: File) => void;
  onClearFile: (kind: MediaKind) => void;
}

export function UploadSlot({
  kind,
  title,
  accept,
  formatHint,
  maxMb,
  required,
  file,
  uploadFraction,
  disabled,
  onSelectFile,
  onClearFile,
}: UploadSlotProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);

  const icon =
    kind === 'photo' ? (
      <ImageIcon className="h-4 w-4 text-[#E5A93C]" />
    ) : kind === 'video' ? (
      <Film className="h-4 w-4 text-[#E5A93C]" />
    ) : (
      <Music className="h-4 w-4 text-[#E5A93C]" />
    );

  const handleFiles = (list: FileList | null) => {
    if (!list || list.length === 0 || disabled) return;
    onSelectFile(kind, list[0]);
    if (inputRef.current) inputRef.current.value = '';
  };

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        if (!disabled) setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        handleFiles(e.dataTransfer.files);
      }}
      className={`rounded-xl border p-3.5 transition-all ${
        dragging
          ? 'border-[#E5A93C] bg-[#E5A93C]/[0.07]'
          : file
            ? 'border-white/[0.12] bg-[#11141D]'
            : 'border-dashed border-white/[0.12] bg-[#0B0D13] hover:border-white/[0.22]'
      } ${disabled ? 'opacity-70' : ''}`}
    >
      <input
        ref={inputRef}
        id={`upload-${kind}`}
        data-testid={`input-${kind}`}
        type="file"
        accept={accept}
        disabled={disabled}
        className="sr-only"
        onChange={(e) => handleFiles(e.target.files)}
      />

      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-white/[0.08] bg-[#161A25]">
            {icon}
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <label
                htmlFor={`upload-${kind}`}
                className="cursor-pointer truncate text-xs font-semibold text-[#F3F4F6]"
              >
                {title}
              </label>
              <span
                className={`rounded px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wider ${
                  required
                    ? 'bg-[#E5A93C]/12 text-[#E5A93C]'
                    : 'bg-white/[0.06] text-[#9CA3AF]'
                }`}
              >
                {required ? 'Requerido' : 'Opcional'}
              </span>
            </div>
            <p className="text-[11px] text-[#6B7280]">
              {formatHint} · máx. {maxMb} MB
            </p>
          </div>
        </div>

        {file && !disabled ? (
          <button
            type="button"
            onClick={() => onClearFile(kind)}
            aria-label={`Quitar ${title}`}
            className="rounded-md p-1 text-[#6B7280] transition-colors hover:bg-white/[0.06] hover:text-[#F3F4F6]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </div>

      {!file ? (
        <button
          type="button"
          disabled={disabled}
          onClick={() => inputRef.current?.click()}
          className="mt-3 flex w-full items-center justify-center gap-2 rounded-lg border border-white/[0.08] bg-[#131722] px-3 py-2 text-xs font-medium text-[#D1D5DB] transition-colors hover:border-[#E5A93C]/40 hover:bg-[#171C29] hover:text-white disabled:cursor-not-allowed"
        >
          <Upload className="h-3.5 w-3.5 text-[#E5A93C]" />
          Seleccionar o arrastrar archivo
        </button>
      ) : (
        <div className="mt-3">
          <div className="flex items-center gap-3 rounded-lg border border-white/[0.06] bg-[#080A0F] p-2">
            {kind === 'photo' ? (
              <img
                src={file.objectUrl}
                alt="Vista previa del artista"
                className="h-12 w-12 shrink-0 rounded-md border border-white/10 object-cover"
              />
            ) : (
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-emerald-500/25 bg-emerald-500/10">
                <CheckCircle2 className="h-4 w-4 text-emerald-400" />
              </div>
            )}

            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-medium text-[#F3F4F6]" title={file.name}>
                {file.name}
              </p>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono-tabular text-[10px] text-[#9CA3AF]">
                <span className="text-emerald-400">{file.detectedSignature}</span>
                <span>·</span>
                <span>{formatBytes(file.size)}</span>
                {file.width && file.height ? (
                  <>
                    <span>·</span>
                    <span>
                      {file.width}×{file.height}
                    </span>
                  </>
                ) : null}
                {file.durationSec !== undefined ? (
                  <>
                    <span>·</span>
                    <span>{formatDuration(file.durationSec)}</span>
                  </>
                ) : null}
              </div>
            </div>

            {!disabled ? (
              <button
                type="button"
                onClick={() => inputRef.current?.click()}
                className="shrink-0 rounded-md border border-white/[0.08] px-2 py-1 text-[10px] font-medium text-[#9CA3AF] transition-colors hover:border-white/20 hover:text-white"
              >
                Cambiar
              </button>
            ) : null}
          </div>

          {kind === 'audio' ? (
            <AudioWaveform
              objectUrl={file.objectUrl}
              peaks={file.waveformPeaks || []}
              durationSec={file.durationSec}
              sampleRate={file.sampleRate}
            />
          ) : null}

          {uploadFraction !== null ? (
            <div className="mt-2">
              <div className="flex items-center justify-between font-mono-tabular text-[10px] text-[#9CA3AF]">
                <span>Subiendo de forma privada...</span>
                <span>{Math.round(uploadFraction * 100)}%</span>
              </div>
              <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-white/[0.08]">
                <div
                  className="h-full rounded-full bg-[#E5A93C] transition-all duration-150"
                  style={{ width: `${Math.round(uploadFraction * 100)}%` }}
                />
              </div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
