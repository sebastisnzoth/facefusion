export type JobStatus =
  | 'archivo_recibido'
  | 'validando_archivos'
  | 'en_cola'
  | 'detectando_rostro'
  | 'reemplazando_rostro'
  | 'sincronizando_labios'
  | 'exportando_video'
  | 'completado'
  | 'error';

export type Resolution = '480p' | '720p' | '1080p';
export type AspectRatio = '16:9' | '9:16';
export type FramingMode = 'cover' | 'contain';
export type MediaKind = 'photo' | 'video' | 'audio';
export type StudioTab = 'studio' | 'licenses' | 'architecture';
export type MonitorView = 'original' | 'result' | 'compare';

export interface PipelineStepDef {
  id: JobStatus;
  label: string;
  shortLabel: string;
  description: string;
}

export interface ModelOption {
  id: string;
  name: string;
  vendor: string;
  year: number;
  license: string;
  licenseTier: 'permissive' | 'research' | 'non-commercial' | 'copyleft';
  recommended?: boolean;
  resolution: string;
  summary: string;
  caveat?: string;
}

export interface PipelineDependencyLicense {
  component: string;
  module: string;
  vendor: string;
  license: string;
  tier: 'permissive' | 'research' | 'non-commercial' | 'copyleft';
  usedBy: string;
  notes: string;
}

export interface LoadedMediaFile {
  kind: MediaKind;
  file: File;
  objectUrl: string;
  name: string;
  size: number;
  mimeType: string;
  detectedSignature: string;
  width?: number;
  height?: number;
  durationSec?: number;
  sampleRate?: number;
  waveformPeaks?: number[];
}

export interface JobEventEntry {
  id: string;
  level: 'info' | 'warn' | 'error';
  status: JobStatus | 'idle';
  progress: number;
  message: string;
  source: string;
  timestamp: string;
}

export interface ActiveJobState {
  id: string;
  accessToken: string;
  status: JobStatus;
  progress: number;
  currentStepDetail: string | null;
  frameCurrent: number | null;
  frameTotal: number | null;
  workerId: string | null;
  outputReady: boolean;
  outputSizeBytes: number | null;
  outputDurationSec: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  filesDeletedAt: string | null;
  events: JobEventEntry[];
}

export interface WorkerInfo {
  id: string;
  device: string;
  gpu_name?: string | null;
  status: string;
  last_heartbeat_at?: string;
  facefusionAvailable?: boolean;
  ffmpegAvailable?: boolean;
}

export type BackendMode =
  | 'upstash_s3'
  | 'upstash_blob'
  | 'vercel_blob'
  | 'supabase'
  | 'worker_http'
  | 'unconfigured';

export interface HealthResponse {
  service: string;
  timestamp: string;
  environment: string;
  mode: BackendMode;
  configured: boolean;
  storageReady: boolean;
  queueReady?: boolean;
  queueDepth?: number;
  workersOnline: number;
  workers: WorkerInfo[];
  engineStatus: 'online' | 'waiting_worker' | 'offline' | 'unconfigured' | 'error';
  pinRequired: boolean;
  ttlMinutes: number;
  costTier: string;
  uploadCapabilities?: {
    chunkedEnabled: boolean;
    chunkSizeMb: number;
    directUploadEnabled: boolean;
  };
  limits: {
    photoMaxMb: number;
    videoMaxMb: number;
    audioMaxMb: number;
    vercelProxyMaxMb: number;
    chunkSizeMb?: number;
  };
  diagnostics?: {
    override: string | null;
    issues: Array<{ code: string; message: string; missing?: string[] }>;
    blobFallbackInUse: boolean;
    s3?: { complete: boolean; partial: boolean };
  };
  safetyControls: {
    facefusionContentAnalyserIntact: boolean;
    privateTemporaryStorage: boolean;
    automaticCleanupEnabled: boolean;
    simulatedStatesDisabled: boolean;
  };
  blockers: string[];
}

export interface StudioFormConfig {
  enableFaceSwap: boolean;
  faceSwapperModel: string;
  faceSwapperWeight: number;
  enableLipSync: boolean;
  lipSyncerModel: string;
  lipSyncerWeight: number;
  resolution: Resolution;
  aspectRatio: AspectRatio;
  framingMode: FramingMode;
  useTestClip: boolean;
  testClipSeconds: number;
  authorizedConsent: boolean;
}

export interface UploadTarget {
  url: string;
  method: 'PUT' | 'POST';
  strategy: 'direct_signed' | 'vercel_blob_client' | 'direct_worker' | 'api_proxy' | 'chunked_proxy';
  contentType: string;
  pathname?: string;
  clientToken?: string;
  chunkSizeBytes?: number;
}

export interface CreateJobResponse {
  id: string;
  accessToken: string;
  status: JobStatus;
  progress: number;
  expiresAt: string;
  uploads: {
    photo?: UploadTarget;
    video: UploadTarget;
    audio?: UploadTarget;
  };
}
