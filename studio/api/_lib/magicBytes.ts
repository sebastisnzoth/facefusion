import type { MediaKind } from './config';

export interface MagicValidationResult {
  valid: boolean;
  detectedFormat: string | null;
  reason?: string;
}

export function validateMagicBytes(kind: MediaKind, header: Uint8Array): MagicValidationResult {
  if (header.length < 12) {
    return {
      valid: false,
      detectedFormat: null,
      reason: 'Encabezado binario demasiado corto o archivo corrupto.',
    };
  }

  if (kind === 'photo') {
    // JPEG: FF D8 FF
    if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
      return { valid: true, detectedFormat: 'image/jpeg' };
    }
    // PNG: 89 50 4E 47 0D 0A 1A 0A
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
      return { valid: true, detectedFormat: 'image/png' };
    }
    // WEBP: RIFF....WEBP
    if (ascii(header, 0, 4) === 'RIFF' && ascii(header, 8, 12) === 'WEBP') {
      return { valid: true, detectedFormat: 'image/webp' };
    }
    return {
      valid: false,
      detectedFormat: null,
      reason: 'La fotografía no coincide con firma binaria JPEG, PNG ni WEBP.',
    };
  }

  if (kind === 'video') {
    // ISO Base Media File Format: [4-byte size]['ftyp'][brand]
    if (ascii(header, 4, 8) === 'ftyp') {
      return { valid: true, detectedFormat: `video/mp4 (${ascii(header, 8, 12).trim()})` };
    }
    return {
      valid: false,
      detectedFormat: null,
      reason: 'El video no contiene firma binaria MP4 válida (box ftyp ausente).',
    };
  }

  // audio: WAV (RIFF....WAVE) or MP3 (ID3 tag or MPEG sync frame)
  if (ascii(header, 0, 4) === 'RIFF' && ascii(header, 8, 12) === 'WAVE') {
    return { valid: true, detectedFormat: 'audio/wav' };
  }
  if (ascii(header, 0, 3) === 'ID3') {
    return { valid: true, detectedFormat: 'audio/mpeg (ID3)' };
  }
  if (header[0] === 0xff && (header[1] & 0xe0) === 0xe0 && (header[1] & 0x06) !== 0) {
    return { valid: true, detectedFormat: 'audio/mpeg (frame sync)' };
  }
  return {
    valid: false,
    detectedFormat: null,
    reason: 'El audio no coincide con firma binaria WAV (RIFF/WAVE) ni MP3 (ID3/MPEG).',
  };
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  let out = '';
  for (let i = start; i < end && i < bytes.length; i += 1) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}
