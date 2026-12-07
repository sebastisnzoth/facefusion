import {
  AlertTriangle,
  Download,
  Loader2,
  Lock,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  FACE_SWAPPER_MODELS,
  LIP_SYNCER_MODELS,
  RESOLUTION_DIMENSIONS,
} from '../data/catalog';
import type {
  ActiveJobState,
  AspectRatio,
  HealthResponse,
  LoadedMediaFile,
  MediaKind,
  Resolution,
  StudioFormConfig,
} from '../types/studio';
import { UploadSlot } from './UploadSlot';

interface ControlRackProps {
  config: StudioFormConfig;
  onChangeConfig: (patch: Partial<StudioFormConfig>) => void;
  photo: LoadedMediaFile | null;
  video: LoadedMediaFile | null;
  audio: LoadedMediaFile | null;
  uploadProgress: Partial<Record<MediaKind, number>>;
  onSelectFile: (kind: MediaKind, file: File) => void;
  onClearFile: (kind: MediaKind) => void;
  health: HealthResponse | null;
  accessPin: string;
  onChangePin: (pin: string) => void;
  isBusy: boolean;
  activeJob: ActiveJobState | null;
  canDownload: boolean;
  downloading: boolean;
  deleting: boolean;
  onGenerate: () => void;
  onDownload: () => void;
  onDeleteTemp: () => void;
  onOpenLicenses: () => void;
}

export function ControlRack({
  config,
  onChangeConfig,
  photo,
  video,
  audio,
  uploadProgress,
  onSelectFile,
  onClearFile,
  health,
  accessPin,
  onChangePin,
  isBusy,
  activeJob,
  canDownload,
  downloading,
  deleting,
  onGenerate,
  onDownload,
  onDeleteTemp,
  onOpenLicenses,
}: ControlRackProps) {
  const limits = health?.limits ?? {
    photoMaxMb: 15,
    videoMaxMb: 50,
    audioMaxMb: 50,
    vercelProxyMaxMb: 4.2,
  };

  const selectedSwapModel =
    FACE_SWAPPER_MODELS.find((m) => m.id === config.faceSwapperModel) ?? FACE_SWAPPER_MODELS[0];
  const selectedLipModel =
    LIP_SYNCER_MODELS.find((m) => m.id === config.lipSyncerModel) ?? LIP_SYNCER_MODELS[0];
  const targetDims = RESOLUTION_DIMENSIONS[config.aspectRatio][config.resolution];

  const missingReasons: string[] = [];
  if (!config.enableFaceSwap && !config.enableLipSync) {
    missingReasons.push('Activá reemplazo facial o sincronización labial.');
  }
  if (!video) missingReasons.push('Cargá un video MP4.');
  if (config.enableFaceSwap && !photo) missingReasons.push('Cargá la fotografía del artista.');
  if (config.enableLipSync && !audio) missingReasons.push('Cargá el audio WAV o MP3.');
  if (!config.authorizedConsent) {
    missingReasons.push('Confirmá la autorización de imagen y voz.');
  }
  if (health?.pinRequired && !accessPin.trim()) {
    missingReasons.push('Ingresá el PIN del estudio.');
  }

  const canSubmit = !isBusy && missingReasons.length === 0;

  return (
    <aside className="flex flex-col gap-4">
      {/* Section 1: Media Ingestion */}
      <section className="rounded-2xl border border-white/[0.08] bg-[#0F1117] p-4 shadow-xl shadow-black/30">
        <div className="mb-3 flex items-center justify-between">
          <div>
            <p className="font-mono-tabular text-[10px] font-semibold uppercase tracking-[0.16em] text-[#E5A93C]">
              01 · Ingesta privada
            </p>
            <h2 className="mt-0.5 text-sm font-semibold text-[#F3F4F6]">
              Archivos fuente del videoclip
            </h2>
          </div>
          <span
            title="Los archivos no se publican en repositorios y se eliminan automáticamente al expirar el TTL"
            className="inline-flex items-center gap-1 rounded-md border border-white/[0.07] bg-[#0A0C11] px-2 py-1 text-[10px] text-[#9CA3AF]"
          >
            <Lock className="h-3 w-3 text-[#E5A93C]" />
            TTL {health?.ttlMinutes ?? 30}m
          </span>
        </div>

        <div className="space-y-2.5">
          <UploadSlot
            kind="photo"
            title="Fotografía del artista"
            accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp"
            formatHint="JPG, PNG, WEBP"
            maxMb={limits.photoMaxMb}
            required={config.enableFaceSwap}
            file={photo}
            uploadFraction={uploadProgress.photo ?? null}
            disabled={isBusy}
            onSelectFile={onSelectFile}
            onClearFile={onClearFile}
          />
          <UploadSlot
            kind="video"
            title="Video original"
            accept=".mp4,video/mp4"
            formatHint="MP4 (H.264 / H.265)"
            maxMb={limits.videoMaxMb}
            required
            file={video}
            uploadFraction={uploadProgress.video ?? null}
            disabled={isBusy}
            onSelectFile={onSelectFile}
            onClearFile={onClearFile}
          />
          <UploadSlot
            kind="audio"
            title="Audio musical"
            accept=".wav,.mp3,audio/wav,audio/mpeg"
            formatHint="WAV o MP3"
            maxMb={limits.audioMaxMb}
            required={config.enableLipSync}
            file={audio}
            uploadFraction={uploadProgress.audio ?? null}
            disabled={isBusy}
            onSelectFile={onSelectFile}
            onClearFile={onClearFile}
          />
        </div>

        <label className="mt-3.5 flex cursor-pointer items-start gap-2.5 rounded-lg border border-white/[0.07] bg-[#090B10] p-2.5 text-[11px] leading-relaxed text-[#9CA3AF] transition-colors hover:border-white/[0.14]">
          <input
            type="checkbox"
            checked={config.authorizedConsent}
            disabled={isBusy}
            onChange={(e) => onChangeConfig({ authorizedConsent: e.target.checked })}
            className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[#E5A93C]"
          />
          <span>
            Confirmo que las imágenes, video y voz utilizados cuentan con{' '}
            <strong className="font-medium text-[#E5E7EB]">
              autorización expresa de sus titulares
            </strong>{' '}
            y acepto los controles de seguridad activos de FaceFusion.
          </span>
        </label>

        {health?.pinRequired ? (
          <div className="mt-3">
            <label
              htmlFor="studio-pin"
              className="mb-1 block text-[11px] font-medium text-[#D1D5DB]"
            >
              PIN de acceso al estudio
            </label>
            <input
              id="studio-pin"
              type="password"
              value={accessPin}
              disabled={isBusy}
              onChange={(e) => onChangePin(e.target.value)}
              placeholder="Ingresá el PIN configurado en Vercel"
              className="w-full rounded-lg border border-white/[0.1] bg-[#080A0F] px-3 py-2 text-xs text-white placeholder-[#6B7280] focus:border-[#E5A93C] focus:outline-none"
            />
          </div>
        ) : null}
      </section>

      {/* Section 2: AI Modules */}
      <section className="rounded-2xl border border-white/[0.08] bg-[#0F1117] p-4 shadow-xl shadow-black/30">
        <div className="mb-3 flex items-center justify-between">
          <div>
            <p className="font-mono-tabular text-[10px] font-semibold uppercase tracking-[0.16em] text-[#E5A93C]">
              02 · Motor FaceFusion
            </p>
            <h2 className="mt-0.5 text-sm font-semibold text-[#F3F4F6]">
              Módulos de inteligencia artificial
            </h2>
          </div>
          <button
            type="button"
            onClick={onOpenLicenses}
            className="text-[11px] font-medium text-[#E5A93C] underline-offset-2 hover:underline"
          >
            Ver licencias
          </button>
        </div>

        {/* Face Swapper */}
        <div className="rounded-xl border border-white/[0.08] bg-[#0B0D13] p-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <span className="text-xs font-semibold text-[#F3F4F6]">Reemplazo facial</span>
              <p className="text-[11px] text-[#6B7280]">Face Swapper · Ghost / FaceFusion</p>
            </div>
            <ToggleSwitch
              checked={config.enableFaceSwap}
              disabled={isBusy}
              label="Activar reemplazo facial"
              onChange={(v) => onChangeConfig({ enableFaceSwap: v })}
            />
          </div>

          {config.enableFaceSwap ? (
            <div className="mt-3 space-y-2.5 border-t border-white/[0.06] pt-3">
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label
                    htmlFor="face-swapper-model"
                    className="text-[11px] font-medium text-[#9CA3AF]"
                  >
                    Modelo Face Swapper
                  </label>
                  <LicenseChip
                    label={selectedSwapModel.license}
                    tier={selectedSwapModel.licenseTier}
                  />
                </div>
                <select
                  id="face-swapper-model"
                  value={config.faceSwapperModel}
                  disabled={isBusy}
                  onChange={(e) => onChangeConfig({ faceSwapperModel: e.target.value })}
                  className="w-full rounded-lg border border-white/[0.1] bg-[#080A0F] px-2.5 py-2 text-xs text-[#F3F4F6] focus:border-[#E5A93C] focus:outline-none"
                >
                  {FACE_SWAPPER_MODELS.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name} — {m.license}
                      {m.recommended ? ' (Recomendado)' : ''}
                    </option>
                  ))}
                </select>
                <p className="mt-1 text-[11px] leading-snug text-[#9CA3AF]">
                  {selectedSwapModel.summary}
                </p>
              </div>

              <div>
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-[#9CA3AF]">Fidelidad de rasgos del artista</span>
                  <span className="font-mono-tabular font-medium text-[#F3F4F6]">
                    {Math.round(config.faceSwapperWeight * 100)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  disabled={isBusy}
                  value={config.faceSwapperWeight}
                  onChange={(e) =>
                    onChangeConfig({ faceSwapperWeight: Number.parseFloat(e.target.value) })
                  }
                  className="studio-slider w-full"
                />
              </div>

              {selectedSwapModel.caveat ? (
                <div className="flex items-start gap-1.5 rounded-md border border-[#E5A93C]/20 bg-[#E5A93C]/[0.06] px-2 py-1.5 text-[10px] leading-relaxed text-[#E5C98E]">
                  <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-[#E5A93C]" />
                  <span>{selectedSwapModel.caveat}</span>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Lip Syncer */}
        <div className="mt-2.5 rounded-xl border border-white/[0.08] bg-[#0B0D13] p-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <span className="text-xs font-semibold text-[#F3F4F6]">Sincronización labial</span>
              <p className="text-[11px] text-[#6B7280]">Lip Syncer · EDTalk + UVR MDXNet</p>
            </div>
            <ToggleSwitch
              checked={config.enableLipSync}
              disabled={isBusy}
              label="Activar sincronización labial"
              onChange={(v) => onChangeConfig({ enableLipSync: v })}
            />
          </div>

          {config.enableLipSync ? (
            <div className="mt-3 space-y-2.5 border-t border-white/[0.06] pt-3">
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label
                    htmlFor="lip-syncer-model"
                    className="text-[11px] font-medium text-[#9CA3AF]"
                  >
                    Modelo Lip Syncer
                  </label>
                  <LicenseChip
                    label={selectedLipModel.license}
                    tier={selectedLipModel.licenseTier}
                  />
                </div>
                <select
                  id="lip-syncer-model"
                  value={config.lipSyncerModel}
                  disabled={isBusy}
                  onChange={(e) => onChangeConfig({ lipSyncerModel: e.target.value })}
                  className="w-full rounded-lg border border-white/[0.1] bg-[#080A0F] px-2.5 py-2 text-xs text-[#F3F4F6] focus:border-[#E5A93C] focus:outline-none"
                >
                  {LIP_SYNCER_MODELS.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name} — {m.license}
                      {m.recommended ? ' (Recomendado)' : ''}
                    </option>
                  ))}
                </select>
                <p className="mt-1 text-[11px] leading-snug text-[#9CA3AF]">
                  {selectedLipModel.summary}
                </p>
              </div>

              <div>
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-[#9CA3AF]">Intensidad de articulación</span>
                  <span className="font-mono-tabular font-medium text-[#F3F4F6]">
                    {Math.round(config.lipSyncerWeight * 100)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  disabled={isBusy}
                  value={config.lipSyncerWeight}
                  onChange={(e) =>
                    onChangeConfig({ lipSyncerWeight: Number.parseFloat(e.target.value) })
                  }
                  className="studio-slider w-full"
                />
              </div>

              {selectedLipModel.caveat ? (
                <div className="flex items-start gap-1.5 rounded-md border border-red-500/25 bg-red-500/[0.06] px-2 py-1.5 text-[10px] leading-relaxed text-red-200">
                  <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-red-400" />
                  <span>{selectedLipModel.caveat}</span>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </section>

      {/* Section 3: Resolution & Format */}
      <section className="rounded-2xl border border-white/[0.08] bg-[#0F1117] p-4 shadow-xl shadow-black/30">
        <div className="mb-3 flex items-center justify-between">
          <div>
            <p className="font-mono-tabular text-[10px] font-semibold uppercase tracking-[0.16em] text-[#E5A93C]">
              03 · Exportación FFmpeg
            </p>
            <h2 className="mt-0.5 text-sm font-semibold text-[#F3F4F6]">
              Resolución y formato de salida
            </h2>
          </div>
          <span className="font-mono-tabular text-[11px] text-[#9CA3AF]">
            {targetDims.width}×{targetDims.height}
          </span>
        </div>

        {/* Resolution */}
        <div>
          <span className="mb-1.5 block text-[11px] font-medium text-[#9CA3AF]">Resolución</span>
          <div className="grid grid-cols-3 gap-1.5">
            {(['480p', '720p', '1080p'] as Resolution[]).map((res) => {
              const active = config.resolution === res;
              return (
                <button
                  key={res}
                  type="button"
                  disabled={isBusy}
                  onClick={() => onChangeConfig({ resolution: res })}
                  className={`rounded-lg border py-2 font-mono-tabular text-xs font-semibold transition-all ${
                    active
                      ? 'border-[#E5A93C]/70 bg-[#E5A93C]/15 text-[#FDE68A]'
                      : 'border-white/[0.08] bg-[#0B0D13] text-[#9CA3AF] hover:border-white/20 hover:text-white'
                  }`}
                >
                  {res}
                </button>
              );
            })}
          </div>
        </div>

        {/* Aspect Ratio */}
        <div className="mt-3">
          <span className="mb-1.5 block text-[11px] font-medium text-[#9CA3AF]">
            Relación de aspecto
          </span>
          <div className="grid grid-cols-2 gap-2">
            {(
              [
                { id: '16:9', title: '16:9 Horizontal', sub: 'YouTube / Cine' },
                { id: '9:16', title: '9:16 Vertical', sub: 'Reels / Shorts' },
              ] as Array<{ id: AspectRatio; title: string; sub: string }>
            ).map((opt) => {
              const active = config.aspectRatio === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  disabled={isBusy}
                  onClick={() => onChangeConfig({ aspectRatio: opt.id })}
                  className={`flex items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-all ${
                    active
                      ? 'border-[#E5A93C]/70 bg-[#E5A93C]/15 text-[#F3F4F6]'
                      : 'border-white/[0.08] bg-[#0B0D13] text-[#9CA3AF] hover:border-white/20 hover:text-white'
                  }`}
                >
                  <span
                    className={`shrink-0 rounded-[2px] border ${
                      active ? 'border-[#E5A93C] bg-[#E5A93C]/25' : 'border-white/30'
                    } ${opt.id === '16:9' ? 'h-4 w-6' : 'h-6 w-3.5'}`}
                  />
                  <span className="min-w-0">
                    <span className="block truncate text-xs font-semibold">{opt.title}</span>
                    <span className="block truncate text-[10px] opacity-75">{opt.sub}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Framing mode */}
        <div className="mt-3">
          <span className="mb-1.5 block text-[11px] font-medium text-[#9CA3AF]">
            Conservación de perspectiva
          </span>
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => onChangeConfig({ framingMode: 'cover' })}
              className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition-colors ${
                config.framingMode === 'cover'
                  ? 'border-white/25 bg-white/[0.09] text-white'
                  : 'border-white/[0.07] bg-[#0B0D13] text-[#9CA3AF] hover:text-white'
              }`}
            >
              Recorte centrado
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => onChangeConfig({ framingMode: 'contain' })}
              className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition-colors ${
                config.framingMode === 'contain'
                  ? 'border-white/25 bg-white/[0.09] text-white'
                  : 'border-white/[0.07] bg-[#0B0D13] text-[#9CA3AF] hover:text-white'
              }`}
            >
              Fondo completo (matte)
            </button>
          </div>
        </div>

        {/* Short test clip recommendation */}
        <div className="mt-3 rounded-lg border border-white/[0.07] bg-[#0A0C11] p-2.5">
          <div className="flex items-center justify-between gap-2">
            <label className="flex cursor-pointer items-center gap-2 text-[11px] font-medium text-[#D1D5DB]">
              <input
                type="checkbox"
                checked={config.useTestClip}
                disabled={isBusy}
                onChange={(e) => onChangeConfig({ useTestClip: e.target.checked })}
                className="h-3.5 w-3.5 accent-[#E5A93C]"
              />
              Validar con clip breve primero
            </label>
            {config.useTestClip ? (
              <div className="flex items-center gap-1 font-mono-tabular text-[11px]">
                <input
                  type="number"
                  min={1}
                  max={30}
                  disabled={isBusy}
                  value={config.testClipSeconds}
                  onChange={(e) => {
                    const n = Number.parseInt(e.target.value || '2', 10);
                    onChangeConfig({
                      testClipSeconds: Number.isFinite(n) ? Math.min(30, Math.max(1, n)) : 2,
                    });
                  }}
                  className="w-12 rounded border border-white/15 bg-[#07090D] px-1.5 py-0.5 text-center text-xs text-white focus:border-[#E5A93C] focus:outline-none"
                />
                <span className="text-[#9CA3AF]">seg</span>
              </div>
            ) : null}
          </div>
          <p className="mt-1 text-[10px] text-[#6B7280]">
            {config.useTestClip
              ? `Procesa solo los primeros ${config.testClipSeconds}s para validar rostro y labios antes del video completo.`
              : 'Procesará la duración exacta completa del video original.'}
          </p>
        </div>

        {/* Primary CTA Buttons */}
        <div className="mt-4 space-y-2">
          <button
            type="button"
            data-testid="btn-generate"
            disabled={!canSubmit}
            onClick={onGenerate}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#E5A93C] px-4 py-3 text-sm font-semibold text-[#08090C] shadow-[0_10px_30px_-10px_rgba(229,169,60,0.65)] transition-all hover:bg-[#EEB955] active:scale-[0.99] disabled:cursor-not-allowed disabled:bg-[#2A2E3A] disabled:text-[#6B7280] disabled:shadow-none"
          >
            {isBusy ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Procesando en motor real...
              </>
            ) : (
              <>
                <Sparkles className="h-4 w-4" />
                Generar video
              </>
            )}
          </button>

          <button
            type="button"
            data-testid="btn-download"
            disabled={!canDownload || downloading}
            onClick={onDownload}
            className="flex w-full items-center justify-center gap-2 rounded-xl border border-white/[0.12] bg-[#141824] px-4 py-2.5 text-xs font-semibold text-[#F3F4F6] transition-all hover:border-emerald-400/50 hover:bg-emerald-500/10 hover:text-emerald-200 disabled:cursor-not-allowed disabled:border-white/[0.06] disabled:bg-[#0B0D13] disabled:text-[#4B5563]"
          >
            {downloading ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Preparando descarga MP4...
              </>
            ) : (
              <>
                <Download className="h-3.5 w-3.5" />
                Descargar MP4
              </>
            )}
          </button>

          {activeJob ? (
            <button
              type="button"
              data-testid="btn-delete-temp"
              disabled={deleting}
              onClick={onDeleteTemp}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-red-500/20 bg-transparent px-3 py-1.5 text-[11px] font-medium text-red-300/80 transition-colors hover:border-red-500/40 hover:bg-red-500/10 hover:text-red-200 disabled:opacity-50"
            >
              <Trash2 className="h-3 w-3" />
              {deleting ? 'Eliminando archivos...' : 'Eliminar archivos temporales ahora'}
            </button>
          ) : null}

          {!isBusy && missingReasons.length > 0 ? (
            <p className="pt-1 text-center text-[11px] text-[#6B7280]">{missingReasons[0]}</p>
          ) : null}
        </div>
      </section>
    </aside>
  );
}

function ToggleSwitch({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled: boolean;
  label: string;
  onChange: (value: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:cursor-not-allowed ${
        checked
          ? 'border-[#E5A93C] bg-[#E5A93C]'
          : 'border-white/15 bg-[#1B1F2B]'
      }`}
    >
      <span
        className={`inline-block h-3.5 w-3.5 transform rounded-full transition-transform ${
          checked ? 'translate-x-4 bg-[#08090C]' : 'translate-x-0.5 bg-[#9CA3AF]'
        }`}
      />
    </button>
  );
}

function LicenseChip({
  label,
  tier,
}: {
  label: string;
  tier: 'permissive' | 'research' | 'non-commercial' | 'copyleft';
}) {
  const styles = {
    permissive: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
    research: 'border-sky-500/30 bg-sky-500/10 text-sky-300',
    'non-commercial': 'border-red-500/30 bg-red-500/10 text-red-300',
    copyleft: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
  }[tier];

  return (
    <span
      className={`rounded border px-1.5 py-0.5 font-mono-tabular text-[9px] font-semibold ${styles}`}
    >
      {label}
    </span>
  );
}
