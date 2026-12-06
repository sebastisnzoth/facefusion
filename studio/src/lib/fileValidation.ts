import type { LoadedMediaFile, MediaKind } from '../types/studio';

export const CLIENT_LIMITS = {
  photoMaxBytes: 15 * 1024 * 1024,
  videoMaxBytes: 50 * 1024 * 1024,
  audioMaxBytes: 50 * 1024 * 1024,
} as const;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatDuration(seconds?: number): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '--:--';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  const tenths = Math.floor((seconds - total) * 10);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  let out = '';
  for (let i = start; i < end && i < bytes.length; i += 1) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

async function readMagicHeader(file: File): Promise<Uint8Array> {
  const slice = file.slice(0, 32);
  const buf = await slice.arrayBuffer();
  return new Uint8Array(buf);
}

function checkSignature(kind: MediaKind, header: Uint8Array): { ok: true; label: string } | { ok: false; error: string } {
  if (header.length < 12) {
    return { ok: false, error: 'El archivo es demasiado pequeño o está dañado.' };
  }

  if (kind === 'photo') {
    if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
      return { ok: true, label: 'JPEG' };
    }
    if (
      header[0] === 0x89 &&
      header[1] === 0x50 &&
      header[2] === 0x4e &&
      header[3] === 0x47 &&
      header[4] === 0x0d &&
      header[5] === 0x0a &&
      header[6] === 0x1a &&
      header[7] === 0x0a
    ) {
      return { ok: true, label: 'PNG' };
    }
    if (ascii(header, 0, 4) === 'RIFF' && ascii(header, 8, 12) === 'WEBP') {
      return { ok: true, label: 'WEBP' };
    }
    return {
      ok: false,
      error: 'Firma binaria inválida. Cargá una fotografía real en formato JPG, PNG o WEBP.',
    };
  }

  if (kind === 'video') {
    if (ascii(header, 4, 8) === 'ftyp') {
      const brand = ascii(header, 8, 12).trim() || 'mp4';
      return { ok: true, label: `MP4 (${brand})` };
    }
    return {
      ok: false,
      error: 'Firma binaria inválida. El archivo no corresponde a un contenedor MP4 real (box ftyp ausente).',
    };
  }

  if (ascii(header, 0, 4) === 'RIFF' && ascii(header, 8, 12) === 'WAVE') {
    return { ok: true, label: 'WAV (PCM)' };
  }
  if (ascii(header, 0, 3) === 'ID3') {
    return { ok: true, label: 'MP3 (ID3)' };
  }
  if (header[0] === 0xff && (header[1] & 0xe0) === 0xe0 && (header[1] & 0x06) !== 0) {
    return { ok: true, label: 'MP3 (MPEG)' };
  }
  return {
    ok: false,
    error: 'Firma binaria inválida. Cargá un archivo de audio real en formato WAV o MP3.',
  };
}

function probeImage(objectUrl: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => reject(new Error('El navegador no pudo decodificar la imagen seleccionada.'));
    img.src = objectUrl;
  });
}

function probeVideo(objectUrl: string): Promise<{ width: number; height: number; durationSec: number }> {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    const cleanup = () => {
      video.removeAttribute('src');
      video.load();
    };
    video.onloadedmetadata = () => {
      const meta = {
        width: video.videoWidth,
        height: video.videoHeight,
        durationSec: video.duration,
      };
      cleanup();
      if (!meta.width || !meta.height) {
        reject(new Error('El MP4 no contiene una pista de video decodificable.'));
        return;
      }
      resolve(meta);
    };
    video.onerror = () => {
      cleanup();
      reject(new Error('El navegador no pudo leer los metadatos del video MP4.'));
    };
    video.src = objectUrl;
  });
}

async function probeAudio(
  file: File,
  objectUrl: string,
): Promise<{ durationSec: number; sampleRate?: number; waveformPeaks: number[] }> {
  const durationFromTag = await new Promise<number>((resolve, reject) => {
    const audio = document.createElement('audio');
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => resolve(audio.duration);
    audio.onerror = () => reject(new Error('No se pudieron leer los metadatos del archivo de audio.'));
    audio.src = objectUrl;
  });

  // Decode real waveform peaks only for reasonable file sizes to preserve RAM
  const bars = 48;
  if (file.size <= 25 * 1024 * 1024 && typeof AudioContext !== 'undefined') {
    const ctx = new AudioContext();
    try {
      const arrayBuf = await file.arrayBuffer();
      const decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
      const channel = decoded.getChannelData(0);
      const blockSize = Math.max(1, Math.floor(channel.length / bars));
      const peaks: number[] = [];
      for (let i = 0; i < bars; i += 1) {
        const start = i * blockSize;
        const end = Math.min(channel.length, start + blockSize);
        let max = 0;
        const stride = Math.max(1, Math.floor((end - start) / 256));
        for (let j = start; j < end; j += stride) {
          const v = Math.abs(channel[j]);
          if (v > max) max = v;
        }
        peaks.push(Math.max(0.08, Math.min(1, max)));
      }
      return {
        durationSec: decoded.duration || durationFromTag,
        sampleRate: decoded.sampleRate,
        waveformPeaks: peaks,
      };
    } catch {
      return { durationSec: durationFromTag, waveformPeaks: [] };
    } finally {
      await ctx.close().catch(() => undefined);
    }
  }

  return { durationSec: durationFromTag, waveformPeaks: [] };
}

export async function validateAndLoadMedia(
  kind: MediaKind,
  file: File,
  maxBytesOverride?: number,
): Promise<LoadedMediaFile> {
  const ext = file.name.includes('.') ? file.name.split('.').pop()!.toLowerCase() : '';
  const allowedExt: Record<MediaKind, string[]> = {
    photo: ['jpg', 'jpeg', 'png', 'webp'],
    video: ['mp4'],
    audio: ['wav', 'mp3'],
  };

  if (!allowedExt[kind].includes(ext)) {
    throw new Error(
      `Extensión .${ext || '?'} no permitida. Formatos admitidos: ${allowedExt[kind].map((e) => e.toUpperCase()).join(', ')}.`,
    );
  }

  if (file.size <= 0) {
    throw new Error('El archivo seleccionado está vacío (0 bytes).');
  }

  const defaultMax =
    kind === 'photo'
      ? CLIENT_LIMITS.photoMaxBytes
      : kind === 'video'
        ? CLIENT_LIMITS.videoMaxBytes
        : CLIENT_LIMITS.audioMaxBytes;
  const maxBytes = maxBytesOverride ?? defaultMax;

  if (file.size > maxBytes) {
    throw new Error(
      `El archivo pesa ${formatBytes(file.size)} y supera el máximo gratuito de ${Math.round(maxBytes / (1024 * 1024))} MB.`,
    );
  }

  const header = await readMagicHeader(file);
  const sig = checkSignature(kind, header);
  if (!sig.ok) {
    throw new Error(sig.error);
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    if (kind === 'photo') {
      const { width, height } = await probeImage(objectUrl);
      if (width < 128 || height < 128) {
        throw new Error(
          `Resolución insuficiente (${width}×${height}). Usá una fotografía nítida de al menos 128×128 px.`,
        );
      }
      return {
        kind,
        file,
        objectUrl,
        name: file.name,
        size: file.size,
        mimeType: file.type || 'image/jpeg',
        detectedSignature: sig.label,
        width,
        height,
      };
    }

    if (kind === 'video') {
      const { width, height, durationSec } = await probeVideo(objectUrl);
      return {
        kind,
        file,
        objectUrl,
        name: file.name,
        size: file.size,
        mimeType: file.type || 'video/mp4',
        detectedSignature: sig.label,
        width,
        height,
        durationSec,
      };
    }

    const { durationSec, sampleRate, waveformPeaks } = await probeAudio(file, objectUrl);
    return {
      kind,
      file,
      objectUrl,
      name: file.name,
      size: file.size,
      mimeType: file.type || (ext === 'wav' ? 'audio/wav' : 'audio/mpeg'),
      detectedSignature: sig.label,
      durationSec,
      sampleRate,
      waveformPeaks,
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}
