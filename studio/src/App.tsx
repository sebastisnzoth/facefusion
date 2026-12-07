import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArchitectureView } from './components/ArchitectureView';
import { ControlRack } from './components/ControlRack';
import { EventConsole } from './components/EventConsole';
import { Header } from './components/Header';
import { LicensesView } from './components/LicensesView';
import { PipelineTracker } from './components/PipelineTracker';
import { VideoMonitor } from './components/VideoMonitor';
import {
  ApiError,
  createJob,
  deleteJob,
  fetchHealth,
  fetchJob,
  fetchResultVideoBlob,
  startJob,
  uploadFileWithProgress,
} from './lib/api';
import { formatBytes, validateAndLoadMedia } from './lib/fileValidation';
import type {
  ActiveJobState,
  HealthResponse,
  JobEventEntry,
  JobStatus,
  LoadedMediaFile,
  MediaKind,
  MonitorView,
  StudioFormConfig,
  StudioTab,
} from './types/studio';

const INITIAL_CONFIG: StudioFormConfig = {
  enableFaceSwap: true,
  faceSwapperModel: 'ghost_2_256',
  faceSwapperWeight: 0.75,
  enableLipSync: true,
  lipSyncerModel: 'edtalk_256',
  lipSyncerWeight: 0.7,
  resolution: '720p',
  aspectRatio: '16:9',
  framingMode: 'cover',
  useTestClip: true,
  testClipSeconds: 3,
  authorizedConsent: false,
};

const TERMINAL_STATUSES: ReadonlySet<JobStatus> = new Set(['completado', 'error']);

export default function App() {
  const [activeTab, setActiveTab] = useState<StudioTab>('studio');
  const [monitorView, setMonitorView] = useState<MonitorView>('original');
  const [config, setConfig] = useState<StudioFormConfig>(INITIAL_CONFIG);
  const [accessPin, setAccessPin] = useState('');

  const [photo, setPhoto] = useState<LoadedMediaFile | null>(null);
  const [video, setVideo] = useState<LoadedMediaFile | null>(null);
  const [audio, setAudio] = useState<LoadedMediaFile | null>(null);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthLoading, setHealthLoading] = useState(true);

  const [submitting, setSubmitting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<Partial<Record<MediaKind, number>>>({});
  const [localStatus, setLocalStatus] = useState<JobStatus | null>(null);
  const [localProgress, setLocalProgress] = useState(0);
  const [localDetail, setLocalDetail] = useState<string | null>(null);

  const [activeJob, setActiveJob] = useState<ActiveJobState | null>(null);
  const [localLogs, setLocalLogs] = useState<JobEventEntry[]>([]);

  const [resultVideoUrl, setResultVideoUrl] = useState<string | null>(null);
  const [resultFilename, setResultFilename] = useState<string>('dillingher-video.mp4');
  const [resultSizeBytes, setResultSizeBytes] = useState<number | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const fetchedResultForJobRef = useRef<string | null>(null);
  const mediaUrlsRef = useRef<{ photo?: string; video?: string; audio?: string; result?: string }>({});

  const pushLocalLog = useCallback(
    (level: 'info' | 'warn' | 'error', message: string, status: JobStatus | 'idle' = 'idle') => {
      setLocalLogs((prev) => [
        ...prev.slice(-149),
        {
          id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          level,
          status,
          progress: 0,
          message,
          source: 'cliente',
          timestamp: new Date().toISOString(),
        },
      ]);
    },
    [],
  );

  // Revoke object URLs on unmount
  useEffect(() => {
    const urls = mediaUrlsRef.current;
    return () => {
      if (urls.photo) URL.revokeObjectURL(urls.photo);
      if (urls.video) URL.revokeObjectURL(urls.video);
      if (urls.audio) URL.revokeObjectURL(urls.audio);
      if (urls.result) URL.revokeObjectURL(urls.result);
    };
  }, []);

  const refreshHealth = useCallback(async () => {
    setHealthLoading(true);
    try {
      const data = await fetchHealth();
      setHealth(data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'No se pudo consultar /api/health.';
      setHealth(null);
      pushLocalLog('error', `Fallo al verificar estado del motor: ${msg}`);
    } finally {
      setHealthLoading(false);
    }
  }, [pushLocalLog]);

  useEffect(() => {
    void refreshHealth();
    const interval = window.setInterval(() => {
      void refreshHealth();
    }, 30_000);
    return () => window.clearInterval(interval);
  }, [refreshHealth]);

  // Real polling against backend job state ONLY while a real job is non-terminal
  const activeJobId = activeJob?.id ?? null;
  const activeJobToken = activeJob?.accessToken ?? null;
  const activeJobStatus = activeJob?.status ?? null;

  useEffect(() => {
    if (!activeJobId || !activeJobToken || !activeJobStatus) return;
    if (TERMINAL_STATUSES.has(activeJobStatus)) return;

    let cancelled = false;
    const poll = async () => {
      try {
        const latest = await fetchJob(activeJobId, activeJobToken);
        if (cancelled) return;
        setActiveJob((prev) => (prev && prev.id === activeJobId ? { ...latest, accessToken: prev.accessToken } : prev));
      } catch (err) {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : 'Error consultando estado del trabajo.';
        pushLocalLog('warn', `Error temporal consultando /api/jobs/${activeJobId.slice(0, 8)}: ${msg}`);
      }
    };

    const timer = window.setInterval(() => {
      void poll();
    }, 2500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeJobId, activeJobToken, activeJobStatus, pushLocalLog]);

  // Automatically load authenticated MP4 preview once the real engine reports completado
  useEffect(() => {
    if (!activeJob || activeJob.status !== 'completado' || !activeJob.outputReady) return;
    if (fetchedResultForJobRef.current === activeJob.id) return;
    fetchedResultForJobRef.current = activeJob.id;

    let cancelled = false;
    const loadResult = async () => {
      try {
        const { blobUrl, filename, sizeBytes } = await fetchResultVideoBlob(
          activeJob.id,
          activeJob.accessToken,
        );
        if (cancelled) {
          URL.revokeObjectURL(blobUrl);
          return;
        }
        if (mediaUrlsRef.current.result) {
          URL.revokeObjectURL(mediaUrlsRef.current.result);
        }
        mediaUrlsRef.current.result = blobUrl;
        setResultVideoUrl(blobUrl);
        setResultFilename(filename);
        setResultSizeBytes(sizeBytes);
        setMonitorView('result');
        pushLocalLog(
          'info',
          `MP4 real recibido del motor (${filename}, ${formatBytes(sizeBytes)}). Listo para previsualizar y descargar.`,
          'completado',
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'No se pudo cargar la previsualización del MP4.';
        pushLocalLog('error', msg, 'error');
      }
    };

    void loadResult();
    return () => {
      cancelled = true;
    };
  }, [activeJob, pushLocalLog]);

  const handleSelectFile = useCallback(
    async (kind: MediaKind, rawFile: File) => {
      const limitMb =
        kind === 'photo'
          ? health?.limits.photoMaxMb ?? 15
          : kind === 'video'
            ? health?.limits.videoMaxMb ?? 50
            : health?.limits.audioMaxMb ?? 50;

      try {
        const loaded = await validateAndLoadMedia(kind, rawFile, limitMb * 1024 * 1024);

        const oldUrl = mediaUrlsRef.current[kind];
        if (oldUrl) URL.revokeObjectURL(oldUrl);
        mediaUrlsRef.current[kind] = loaded.objectUrl;

        if (kind === 'photo') setPhoto(loaded);
        else if (kind === 'video') {
          setVideo(loaded);
          setMonitorView('original');
        } else setAudio(loaded);

        const kindName =
          kind === 'photo' ? 'Fotografía' : kind === 'video' ? 'Video MP4' : 'Audio musical';
        const extra =
          loaded.width && loaded.height
            ? ` · ${loaded.width}×${loaded.height}`
            : loaded.sampleRate
              ? ` · ${(loaded.sampleRate / 1000).toFixed(1)} kHz`
              : '';
        pushLocalLog(
          'info',
          `${kindName} validada localmente: ${loaded.name} [${loaded.detectedSignature} · ${formatBytes(loaded.size)}${extra}].`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Archivo inválido.';
        pushLocalLog('error', `Rechazo de archivo (${rawFile.name}): ${msg}`, 'error');
      }
    },
    [health, pushLocalLog],
  );

  const handleClearFile = useCallback(
    (kind: MediaKind) => {
      const oldUrl = mediaUrlsRef.current[kind];
      if (oldUrl) {
        URL.revokeObjectURL(oldUrl);
        delete mediaUrlsRef.current[kind];
      }
      if (kind === 'photo') setPhoto(null);
      else if (kind === 'video') setVideo(null);
      else setAudio(null);
      pushLocalLog('info', `Archivo removido de la sesión local (${kind}).`);
    },
    [pushLocalLog],
  );

  const handleGenerate = useCallback(async () => {
    if (!video) return;

    // Clear previous result video URL
    if (mediaUrlsRef.current.result) {
      URL.revokeObjectURL(mediaUrlsRef.current.result);
      delete mediaUrlsRef.current.result;
    }
    setResultVideoUrl(null);
    setResultSizeBytes(null);
    fetchedResultForJobRef.current = null;
    setActiveJob(null);
    setSubmitting(true);
    setUploadProgress({});
    setLocalStatus('archivo_recibido');
    setLocalProgress(1);
    setLocalDetail('Creando sesión privada con token único en el servidor...');

    pushLocalLog(
      'info',
      `Solicitando creación de trabajo real (${config.resolution} ${config.aspectRatio}${config.useTestClip ? `, clip de prueba ${config.testClipSeconds}s` : ''}).`,
      'archivo_recibido',
    );

    try {
      const created = await createJob(
        config,
        {
          photo: config.enableFaceSwap ? photo : photo,
          video,
          audio: config.enableLipSync ? audio : audio,
        },
        accessPin,
      );

      pushLocalLog(
        'info',
        `Sesión privada ${created.id.slice(0, 8)} creada. Iniciando carga segura de archivos.`,
        'archivo_recibido',
      );

      const tasks: Array<{ kind: MediaKind; file: File; target: NonNullable<typeof created.uploads.photo> }> = [];
      if (photo && created.uploads.photo) {
        tasks.push({ kind: 'photo', file: photo.file, target: created.uploads.photo });
      }
      tasks.push({ kind: 'video', file: video.file, target: created.uploads.video });
      if (audio && created.uploads.audio) {
        tasks.push({ kind: 'audio', file: audio.file, target: created.uploads.audio });
      }

      const fractions: Record<string, number> = {};
      for (const t of tasks) fractions[t.kind] = 0;

      for (const task of tasks) {
        setLocalDetail(`Subiendo ${task.file.name} al almacenamiento temporal privado...`);
        await uploadFileWithProgress(task.target, task.file, created.accessToken, (frac) => {
          fractions[task.kind] = frac;
          setUploadProgress({ ...fractions });
          const avg = Object.values(fractions).reduce((a, b) => a + b, 0) / tasks.length;
          setLocalProgress(Math.max(2, Math.round(avg * 7)));
        });
        pushLocalLog('info', `Archivo subido de forma privada: ${task.file.name}.`, 'archivo_recibido');
      }

      setUploadProgress({});
      setLocalStatus('validando_archivos');
      setLocalProgress(8);
      setLocalDetail('Verificando firmas binarias (magic bytes) e integridad en el servidor...');

      const started = await startJob(created.id, created.accessToken);
      setActiveJob({ ...started, accessToken: created.accessToken });
      setLocalStatus(null);
      setLocalDetail(null);
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? `${err.message}${err.code ? ` [${err.code}]` : ''}`
          : err instanceof Error
            ? err.message
            : 'Error inesperado al iniciar el procesamiento.';
      setLocalStatus('error');
      setLocalProgress(0);
      setLocalDetail(msg);
      setUploadProgress({});
      pushLocalLog('error', msg, 'error');
    } finally {
      setSubmitting(false);
    }
  }, [accessPin, audio, config, photo, pushLocalLog, video]);

  const handleDownload = useCallback(async () => {
    if (resultVideoUrl) {
      const a = document.createElement('a');
      a.href = resultVideoUrl;
      a.download = resultFilename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      pushLocalLog('info', `Descarga iniciada: ${resultFilename}.`, 'completado');
      return;
    }

    if (!activeJob || !activeJob.outputReady) return;
    setDownloading(true);
    try {
      const { blobUrl, filename, sizeBytes } = await fetchResultVideoBlob(
        activeJob.id,
        activeJob.accessToken,
      );
      if (mediaUrlsRef.current.result) URL.revokeObjectURL(mediaUrlsRef.current.result);
      mediaUrlsRef.current.result = blobUrl;
      setResultVideoUrl(blobUrl);
      setResultFilename(filename);
      setResultSizeBytes(sizeBytes);

      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      pushLocalLog('info', `Descarga MP4 completada (${filename}, ${formatBytes(sizeBytes)}).`, 'completado');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Error descargando el archivo MP4.';
      pushLocalLog('error', msg, 'error');
    } finally {
      setDownloading(false);
    }
  }, [activeJob, pushLocalLog, resultFilename, resultVideoUrl]);

  const handleDeleteTemp = useCallback(async () => {
    if (!activeJob) return;
    setDeleting(true);
    try {
      const resp = await deleteJob(activeJob.id, activeJob.accessToken);
      if (mediaUrlsRef.current.result) {
        URL.revokeObjectURL(mediaUrlsRef.current.result);
        delete mediaUrlsRef.current.result;
      }
      setResultVideoUrl(null);
      setResultSizeBytes(null);
      fetchedResultForJobRef.current = null;
      setActiveJob(null);
      setLocalStatus(null);
      setLocalProgress(0);
      setLocalDetail('Archivos temporales eliminados permanentemente del servidor.');
      pushLocalLog(
        'info',
        resp.message ||
          `Trabajo ${activeJob.id.slice(0, 8)} y sus archivos temporales eliminados permanentemente.`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Error eliminando archivos temporales.';
      pushLocalLog('error', msg, 'error');
    } finally {
      setDeleting(false);
    }
  }, [activeJob, pushLocalLog]);

  const combinedEvents = useMemo(() => {
    const serverEvents = activeJob?.events ?? [];
    const merged = [...localLogs, ...serverEvents];
    merged.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    return merged;
  }, [activeJob?.events, localLogs]);

  const effectiveStatus = activeJob ? activeJob.status : localStatus;
  const effectiveProgress = activeJob ? activeJob.progress : localProgress;
  const effectiveDetail = activeJob
    ? activeJob.errorMessage || activeJob.currentStepDetail
    : localDetail;

  const isBusy =
    submitting ||
    (activeJob !== null && !TERMINAL_STATUSES.has(activeJob.status));
  const canDownload = Boolean(
    resultVideoUrl || (activeJob?.status === 'completado' && activeJob.outputReady),
  );

  return (
    <div className="studio-grid-bg flex min-h-screen flex-col bg-[#08090C] text-[#F3F4F6]">
      <Header
        activeTab={activeTab}
        onTabChange={setActiveTab}
        health={health}
        healthLoading={healthLoading}
        onRefreshHealth={() => void refreshHealth()}
      />

      <main className="mx-auto w-full max-w-[1600px] flex-1 px-4 py-5 sm:px-6 sm:py-6">
        {activeTab === 'studio' ? (
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-[390px_minmax(0,1fr)] xl:grid-cols-[420px_minmax(0,1fr)]">
            <ControlRack
              config={config}
              onChangeConfig={(patch) => setConfig((prev) => ({ ...prev, ...patch }))}
              photo={photo}
              video={video}
              audio={audio}
              uploadProgress={uploadProgress}
              onSelectFile={(kind, file) => void handleSelectFile(kind, file)}
              onClearFile={handleClearFile}
              health={health}
              accessPin={accessPin}
              onChangePin={setAccessPin}
              isBusy={isBusy}
              activeJob={activeJob}
              canDownload={canDownload}
              downloading={downloading}
              deleting={deleting}
              onGenerate={() => void handleGenerate()}
              onDownload={() => void handleDownload()}
              onDeleteTemp={() => void handleDeleteTemp()}
              onOpenLicenses={() => setActiveTab('licenses')}
            />

            <div className="flex min-w-0 flex-col gap-4">
              <VideoMonitor
                originalVideo={video}
                resultVideoUrl={resultVideoUrl}
                resultSizeBytes={resultSizeBytes}
                activeJob={activeJob}
                aspectRatio={config.aspectRatio}
                resolution={config.resolution}
                framingMode={config.framingMode}
                view={monitorView}
                onChangeView={setMonitorView}
                onDownload={() => void handleDownload()}
              />

              <PipelineTracker
                currentStatus={effectiveStatus}
                progress={effectiveProgress}
                detail={effectiveDetail}
                activeJob={activeJob}
                health={health}
                onOpenArchitecture={() => setActiveTab('architecture')}
              />

              <EventConsole
                events={combinedEvents}
                onClearLocalLogs={() => setLocalLogs([])}
              />
            </div>
          </div>
        ) : null}

        {activeTab === 'licenses' ? <LicensesView /> : null}

        {activeTab === 'architecture' ? (
          <ArchitectureView health={health} onRefreshHealth={() => void refreshHealth()} />
        ) : null}
      </main>

      <footer className="border-t border-white/[0.06] bg-[#06070A] px-4 py-3 text-[11px] text-[#6B7280] sm:px-6">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-2">
          <span>
            <strong className="font-display tracking-wider text-[#9CA3AF]">DILLINGHER</strong> AI
            VIDEO STUDIO · Basado en FaceFusion 3.9.2 (sin modificar)
          </span>
          <span className="font-mono-tabular">
            Plan USD 0 · Almacenamiento temporal privado · Solo material autorizado
          </span>
        </div>
      </footer>
    </div>
  );
}
