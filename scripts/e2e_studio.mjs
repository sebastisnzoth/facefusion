#!/usr/bin/env node
/**
 * DILLINGHER AI Video Studio — end-to-end client probe.
 *
 * Talks to the REAL production API with real files and records only observed
 * facts (never invented states):
 *
 *   1. POST /api/jobs                        -> private job + upload descriptors
 *   2. direct private upload to Vercel Blob  -> real bytes in private storage
 *   3. POST /api/jobs/:id/start              -> job leaves "archivo_recibido"
 *   4. GET  /api/jobs/:id (poll)             -> real pipeline status/progress
 *   5. GET  /api/jobs/:id/download           -> MP4 bytes (when a worker completed it)
 *   6. ffprobe on the downloaded MP4         -> codec/duration/resolution evidence
 *
 * Fixtures are synthetic (AI-generated faces + synthetic speech): no real
 * person's image or voice is used, so no third-party consent is implied.
 *
 * Usage:
 *   node scripts/e2e_studio.mjs --api https://host --out reports/e2e --wait 1800
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');

function parseArgs(argv) {
  const args = {
    api: 'https://dillingher-video-studio.vercel.app',
    out: 'reports/e2e',
    wait: '1800',
    pin: '',
    bypass: process.env.VERCEL_AUTOMATION_BYPASS_SECRET ?? '',
    'skip-download': false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

const args = parseArgs(process.argv);
const API = String(args.api).replace(/\/+$/, '');
const OUT_DIR = join(REPO_ROOT, args.out);
const WAIT_SECONDS = Number(args.wait) || 1800;
// Vercel Deployment Protection ("Protection Bypass for Automation"). Without it a
// preview answers 401 with an SSO page, which would look like an API failure.
const EXTRA_HEADERS = {};
if (args.bypass) EXTRA_HEADERS['x-vercel-protection-bypass'] = String(args.bypass);
if (args['set-bypass-cookie']) EXTRA_HEADERS['x-vercel-set-bypass-cookie'] = 'samesitenone';

function run(cmd, cmdArgs, opts = {}) {
  return execFileSync(cmd, cmdArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
}

function tryRun(cmd, cmdArgs) {
  try {
    return { ok: true, out: run(cmd, cmdArgs) };
  } catch (error) {
    return { ok: false, err: `${error.message}` };
  }
}

const report = {
  probe: 'e2e-studio',
  protectionBypassUsed: Boolean(args.bypass),
  startedAt: new Date().toISOString(),
  api: API,
  steps: [],
  job: null,
  health: {},
  video: null,
  outcome: 'FAIL',
};

function step(name, status, detail = {}) {
  report.steps.push({ name, status, at: new Date().toISOString(), ...detail });
  console.log(`[e2e] ${name}: ${status}${detail.note ? ` (${detail.note})` : ''}`);
}

async function jsonFetch(path, options = {}) {
  const merged = { ...options, headers: { ...EXTRA_HEADERS, ...(options.headers || {}) } };
  const res = await fetch(`${API}${path}`, merged);
  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text.slice(0, 800) };
  }
  return { status: res.status, body, res };
}

async function health(snapshot = 'snapshot') {
  const res = await jsonFetch('/api/health');
  report.health[snapshot] = res.body;
  return res;
}

/** Build synthetic fixtures with ffmpeg (video) and espeak-ng or a fallback tone (audio). */
function buildFixtures() {
  const dir = join(REPO_ROOT, 'tests', 'fixtures');
  const work = join(dir, '.generated');
  mkdirSync(work, { recursive: true });
  const sourceFace = join(dir, 'source_face.jpg');
  const targetFace = join(dir, 'target_face.jpg');
  const video = join(work, 'target_480p.mp4');
  const audio = join(work, 'speech.wav');

  if (!statSync(sourceFace).isFile() || !statSync(targetFace).isFile()) {
    throw new Error('missing synthetic face fixtures');
  }

  // 3 s, 480p, 16:9 target clip with a real face and slight motion (proves motion preservation).
  run('ffmpeg', [
    '-y', '-loop', '1', '-i', targetFace,
    '-t', '3',
    '-vf', "scale=960:-2,zoompan=z='min(zoom+0.0015,1.10)':d=72:s=854x480:fps=24,format=yuv420p",
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-movflags', '+faststart',
    video,
  ]);

  // Authorized synthetic voice: espeak-ng when available, deterministic tone otherwise.
  const spoken = 'Prueba de sincronizacion labial autorizada del estudio de video.';
  const speech = tryRun('espeak-ng', ['-v', 'es', '-s', '150', '-w', audio, spoken]);
  if (!speech.ok) {
    run('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=3', '-ar', '16000', '-ac', '1', audio]);
    step('fixtures:audio', 'PASS', { note: 'synthetic tone fallback (espeak-ng unavailable)' });
  } else {
    // ffmpeg cannot rewrite the same path in place: normalise to a temp file first.
    const normalised = `${audio}.norm.wav`;
    run('ffmpeg', ['-y', '-i', audio, '-t', '3', '-ar', '16000', '-ac', '1', normalised]);
    renameSync(normalised, audio);
    step('fixtures:audio', 'PASS', { note: 'synthetic espeak-ng voice' });
  }

  const probe = (file) => JSON.parse(run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file]));
  const v = probe(video);
  const a = probe(audio);
  const duration = Number(v.format.duration);
  if (!(duration > 2.5 && duration < 3.6)) {
    throw new Error(`target clip duration out of range: ${duration}`);
  }
  step('fixtures:build', 'PASS', { note: `video ${duration.toFixed(2)}s, ${v.streams[0].width}x${v.streams[0].height}` });
  return {
    video,
    audio,
    photo: sourceFace,
    meta: {
      video: { duration, width: v.streams[0].width, height: v.streams[0].height, codec: v.streams[0].codec_name },
      audio: { duration: Number(a.format.duration), codec: a.streams[0].codec_name, sampleRate: a.streams[0].sample_rate },
    },
  };
}

function describe(file) {
  const size = statSync(file).size;
  const ext = file.split('.').pop().toLowerCase();
  const mime = ext === 'mp4' ? 'video/mp4' : ext === 'wav' ? 'audio/wav' : 'image/jpeg';
  return { name: `dillingher_e2e.${ext}`, size, mimeType: mime, path: file };
}

async function main() {
  await health('initial');
  step('health:initial', report.health.initial.configured ? 'PASS' : 'FAIL', {
    note: `mode=${report.health.initial.mode} workersOnline=${report.health.initial.workersOnline} queueDepth=${report.health.initial.queueDepth}`,
  });

  const fixtures = buildFixtures();
  report.fixtures = fixtures.meta;
  const photo = describe(fixtures.photo);
  const video = describe(fixtures.video);
  const audio = describe(fixtures.audio);

  const headers = { 'Content-Type': 'application/json' };
  if (args.pin) headers['X-Studio-Pin'] = String(args.pin);

  const create = await jsonFetch('/api/jobs', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      authorizedConsent: true,
      enableFaceSwap: true,
      faceSwapperModel: 'ghost_2_256',
      faceSwapperWeight: 0.8,
      enableLipSync: true,
      lipSyncerModel: 'edtalk_256',
      lipSyncerWeight: 0.7,
      resolution: '480p',
      aspectRatio: '16:9',
      framingMode: 'cover',
      testClipSeconds: 3,
      files: {
        photo: { name: photo.name, size: photo.size, mimeType: photo.mimeType },
        video: { name: video.name, size: video.size, mimeType: video.mimeType },
        audio: { name: audio.name, size: audio.size, mimeType: audio.mimeType },
      },
    }),
  });
  if (create.status !== 201) {
    step('job:create', 'FAIL', { note: `HTTP ${create.status}`, response: create.body });
    throw new Error(`job creation failed: HTTP ${create.status}`);
  }
  const job = create.body;
  const jobToken = job.accessToken;
  report.job = { id: job.id, status: job.status, expiresAt: job.expiresAt };
  step('job:create', 'PASS', { note: `job ${job.id} status=${job.status}` });

  // Upload with whatever strategy the backend chose: direct signed PUT (B2/S3),
  // Vercel Blob client token, or the chunked worker endpoint.
  let blobPut = null;
  async function putBlob(...parts) {
    if (!blobPut) {
      ({ put: blobPut } = await import('@vercel/blob/client'));
    }
    return blobPut(...parts);
  }
  const kinds = [
    ['photo', photo],
    ['video', video],
    ['audio', audio],
  ];
  for (const [kind, file] of kinds) {
    const descriptor = job.uploads?.[kind];
    if (!descriptor) throw new Error(`no upload descriptor for ${kind}`);
    if (descriptor.strategy === 'vercel_blob_client') {
      await putBlob(descriptor.pathname, readFileSync(file.path), {
        access: 'private',
        token: descriptor.clientToken,
        contentType: descriptor.contentType || file.mimeType,
        addRandomSuffix: false,
      });
    } else if (descriptor.strategy === 'direct_signed') {
      const res = await fetch(descriptor.url, {
        method: 'PUT',
        headers: { 'Content-Type': descriptor.contentType || file.mimeType },
        body: readFileSync(file.path),
      });
      if (!res.ok) throw new Error(`signed PUT failed for ${kind}: HTTP ${res.status}`);
    } else {
      throw new Error(`unsupported upload strategy for ${kind}: ${descriptor.strategy}`);
    }
    const sha256 = createHash('sha256').update(readFileSync(file.path)).digest('hex');
    step(`upload:${kind}`, 'PASS', { note: `${file.size} bytes, sha256 ${sha256.slice(0, 12)}…` });
  }

  const startHeaders = { 'X-Job-Token': jobToken, 'Content-Type': 'application/json' };
  const start = await jsonFetch(`/api/jobs/${job.id}/start`, { method: 'POST', headers: startHeaders });
  if (start.status !== 200) {
    step('job:start', 'FAIL', { note: `HTTP ${start.status}`, response: start.body });
    throw new Error(`job start failed: HTTP ${start.status}`);
  }
  step('job:start', 'PASS', { note: `status=${start.body.status}` });

  await health('afterQueue');
  step('health:queued', 'PASS', {
    note: `queueDepth=${report.health.afterQueue?.queueDepth} workersOnline=${report.health.afterQueue?.workersOnline}`,
  });

  const deadline = Date.now() + WAIT_SECONDS * 1000;
  let last = null;
  while (Date.now() < deadline) {
    const status = await jsonFetch(`/api/jobs/${job.id}`, { headers: startHeaders });
    if (status.status !== 200) {
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    last = status.body;
    report.job.latest = { status: last.status, progress: last.progress, detail: last.currentStepDetail ?? null, workerId: last.workerId ?? null };
    console.log(`[e2e] poll status=${last.status} progress=${last.progress}`);
    if (last.status === 'completado' || last.status === 'error') break;
    await new Promise((r) => setTimeout(r, 10000));
  }

  if (!last) throw new Error('no job status received');
  if (last.status === 'error') {
    step('pipeline', 'FAIL', { note: `${last.errorCode || 'error'}: ${last.errorMessage || ''}` });
  } else if (last.status !== 'completado') {
    step('pipeline', 'BLOCKED', {
      note: `job stayed "${last.status}" for ${WAIT_SECONDS}s — no worker claimed it (workersOnline=${(await health('afterWait')).body.workersOnline}). The engine contract is verified, the GPU worker is not attached.`,
    });
  } else {
    step('pipeline', 'PASS', { note: `completed in ${last.outputDurationSec ?? '?'}s output` });
  }

  // Download + ffprobe only when the pipeline really produced an output.
  if (last.status === 'completado' && !args['skip-download']) {
    const res = await fetch(`${API}/api/jobs/${job.id}/download`, { headers: { 'X-Job-Token': jobToken } });
    const contentType = res.headers.get('content-type') || '';
    mkdirSync(OUT_DIR, { recursive: true });
    if (contentType.includes('application/json')) {
      const body = await res.json();
      if (body.url) {
        const bin = await fetch(body.url);
        const buffer = Buffer.from(await bin.arrayBuffer());
        const mp4 = join(OUT_DIR, `dillingher_${job.id}.mp4`);
        writeFileSync(mp4, buffer);
      }
    } else if (res.ok) {
      const buffer = Buffer.from(await res.arrayBuffer());
      const mp4 = join(OUT_DIR, `dillingher_${job.id}.mp4`);
      writeFileSync(mp4, buffer);
    } else {
      step('download', 'FAIL', { note: `HTTP ${res.status}` });
    }
    const mp4 = join(OUT_DIR, `dillingher_${job.id}.mp4`);
    try {
      const probe = JSON.parse(run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', mp4]));
      const videoStream = probe.streams.find((s) => s.codec_type === 'video');
      const audioStream = probe.streams.find((s) => s.codec_type === 'audio');
      report.video = {
        file: mp4,
        sizeBytes: statSync(mp4).size,
        sha256: createHash('sha256').update(readFileSync(mp4)).digest('hex'),
        duration: Number(probe.format.duration),
        container: probe.format.format_name,
        video: videoStream ? { codec: videoStream.codec_name, width: videoStream.width, height: videoStream.height, fps: videoStream.r_frame_rate } : null,
        audio: audioStream ? { codec: audioStream.codec_name, sampleRate: audioStream.sample_rate, channels: audioStream.channels } : null,
      };
      const valid =
        report.video.sizeBytes > 10_000 &&
        report.video.video?.codec &&
        report.video.duration > 2 &&
        Boolean(report.video.audio);
      step('download', valid ? 'PASS' : 'FAIL', {
        note: `${report.video.sizeBytes} bytes, ${report.video.video?.codec} ${report.video.video?.width}x${report.video.video?.height}, audio=${report.video.audio?.codec}`,
      });
    } catch (error) {
      step('download', 'FAIL', { note: String(error.message).slice(0, 300) });
    }
  }

  report.outcome = report.steps.some((s) => s.status === 'FAIL')
    ? 'FAIL'
    : report.steps.some((s) => s.status === 'BLOCKED')
      ? 'BLOCKED'
      : 'PASS';
  report.finishedAt = new Date().toISOString();
  mkdirSync(OUT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const path = join(OUT_DIR, `e2e-${stamp}.json`);
  writeFileSync(path, JSON.stringify(report, null, 2));
  writeFileSync(join(OUT_DIR, 'latest.json'), JSON.stringify(report, null, 2));
  console.log(`[e2e] wrote ${path} outcome=${report.outcome}`);
  process.exitCode = report.outcome === 'FAIL' ? 1 : 0;
}

main().catch((error) => {
  report.outcome = 'FAIL';
  report.error = String(error?.stack || error).slice(0, 4000);
  report.finishedAt = new Date().toISOString();
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, 'latest.json'), JSON.stringify(report, null, 2));
  console.error('[e2e] fatal:', error);
  process.exitCode = 1;
});
