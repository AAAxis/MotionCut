/**
 * MotionCut explainer renderer.
 *
 *   POST /render  (Authorization: Bearer RENDER_SECRET)
 *        { jobId, uid, prompt, seconds, cost }  → 202, renders in the background
 *   GET  /health
 *
 * Each job: plan scenes (Azure GPT) → narrate each scene (Azure TTS) → render
 * with Remotion → upload videos/<uid>/<jobId>.mp4 to Blob Storage. Progress and
 * the outcome are written to videos/<uid>/<jobId>.json, which the Cloudflare
 * worker reads for status polling and refunds.
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { renderMedia, selectComposition } from '@remotion/renderer';
import { azureSpeech, putBlob, wavSeconds } from './azure.mjs';
import { layoutScenes, paletteFor, planVideo, shortenVoiceovers } from './plan.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const BUNDLE = process.env.BUNDLE_DIR || path.join(ROOT, 'build');
const PORT = Number(process.env.PORT || 8080);
const CONCURRENCY = Math.max(1, Number(process.env.CONCURRENCY || 1));
const JOB_ID = /^ex_[a-f0-9]{32}$/;
const UID = /^[A-Za-z0-9]{6,128}$/;

const queue = [];
const active = new Set(); // jobs rendering right now
let running = 0;
let draining = false;

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) throw new Error('body too large');
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

async function writeStatus(job, fields) {
  // A job handed to another replica on shutdown belongs to that replica now.
  if (job.abandoned) return;
  Object.assign(job.state, fields, { updatedAt: new Date().toISOString() });
  await putBlob(`videos/${job.uid}/${job.jobId}.json`, JSON.stringify(job.state), 'application/json');
}

async function speakScenes(job, plan, dir, only) {
  return Promise.all(plan.scenes.map(async (scene, i) => {
    if (only && !only.includes(i)) return null;
    delete scene.audio;
    if (!scene.voiceover) return 0;
    try {
      const wav = await azureSpeech({ text: scene.voiceover, voice: plan.voice, instructions: plan.voiceStyle || undefined });
      await fs.writeFile(path.join(dir, `s${i}.wav`), wav);
      scene.audio = `jobs/${job.jobId}/s${i}.wav`;
      return wavSeconds(wav);
    } catch (e) {
      console.error('[tts] scene failed, rendering it silent', job.jobId, i, e.message);
      return 0;
    }
  }));
}

async function narrate(job, plan) {
  const dir = path.join(BUNDLE, 'public', 'jobs', job.jobId);
  await fs.mkdir(dir, { recursive: true });
  let seconds = await speakScenes(job, plan, dir);
  // Narration much longer than the video: shorten the lines once and re-voice them.
  const spoken = seconds.reduce((a, b) => a + b, 0);
  const budget = job.seconds * 0.9;
  if (spoken > budget * 1.15) {
    const ratio = budget / spoken;
    const targets = plan.scenes.map((s) => Math.max(3, Math.floor(s.voiceover.split(/\s+/).length * ratio)));
    const lines = await shortenVoiceovers(plan.scenes.map((s) => s.voiceover), targets);
    const changed = lines.map((l, i) => (l !== plan.scenes[i].voiceover ? i : -1)).filter((i) => i >= 0);
    changed.forEach((i) => { plan.scenes[i].voiceover = lines[i]; });
    if (changed.length) {
      const redo = await speakScenes(job, plan, dir, changed);
      seconds = seconds.map((s, i) => (redo[i] == null ? s : redo[i]));
    }
    console.log('[tts] shortened narration', job.jobId, { before: spoken.toFixed(1), after: seconds.reduce((a, b) => a + b, 0).toFixed(1) });
  }
  return { dir, seconds };
}

async function runJob(job) {
  const started = Date.now();
  let audioDir = null;
  const out = path.join(os.tmpdir(), `${job.jobId}.mp4`);
  try {
    await writeStatus(job, { status: 'planning', progress: 5 });
    const plan = await planVideo({ prompt: job.prompt, seconds: job.seconds });
    plan.palette = paletteFor(job.jobId);
    const narration = await narrate(job, plan);
    audioDir = narration.dir;
    const laid = layoutScenes(plan, narration.seconds);
    console.log('[job] planned', job.jobId, JSON.stringify(laid.scenes.map((s) => ({ type: s.type, frames: s.frames, rate: s.audioRate, vo: s.voiceover }))));
    await writeStatus(job, { status: 'rendering', progress: 15, title: laid.scenes[0]?.title || laid.scenes[0]?.heading || '' });

    const inputProps = { plan: laid };
    const composition = await selectComposition({ serveUrl: BUNDLE, id: 'Explainer', inputProps });
    let lastReported = 15;
    await renderMedia({
      composition,
      serveUrl: BUNDLE,
      codec: 'h264',
      audioCodec: 'aac',
      outputLocation: out,
      inputProps,
      concurrency: Number(process.env.RENDER_CONCURRENCY) || null,
      chromiumOptions: { gl: 'swangle' },
      onProgress: ({ progress }) => {
        const pct = Math.round(15 + progress * 80);
        if (pct - lastReported >= 10) {
          lastReported = pct;
          writeStatus(job, { progress: pct }).catch(() => {});
        }
      },
    });
    const mp4 = await fs.readFile(out);
    await putBlob(`videos/${job.uid}/${job.jobId}.mp4`, mp4, 'video/mp4');
    await writeStatus(job, { status: 'succeeded', progress: 100, bytes: mp4.length, renderMs: Date.now() - started });
    console.log('[job] done', job.jobId, { ms: Date.now() - started, bytes: mp4.length });
  } catch (e) {
    console.error('[job] failed', job.jobId, e.stack || e.message);
    await writeStatus(job, { status: 'failed', error: 'Rendering failed. Your credits were returned.' })
      .catch((err) => console.error('[job] could not record failure', job.jobId, err.message));
  } finally {
    await fs.rm(out, { force: true }).catch(() => {});
    if (audioDir) await fs.rm(audioDir, { recursive: true, force: true }).catch(() => {});
  }
}

function pump() {
  while (running < CONCURRENCY && queue.length) {
    const job = queue.shift();
    running += 1;
    active.add(job);
    runJob(job).finally(() => { running -= 1; active.delete(job); pump(); });
  }
  keepAwake();
}

// Container Apps scales replicas to zero when no HTTP request has arrived for
// the cooldown period (5 min), even mid-render. While there is work, hold one
// request open to ourselves through the public ingress so we count as busy.
const SELF_URL = process.env.SELF_URL
  || (process.env.CONTAINER_APP_NAME && process.env.CONTAINER_APP_ENV_DNS_SUFFIX
    ? `https://${process.env.CONTAINER_APP_NAME}.${process.env.CONTAINER_APP_ENV_DNS_SUFFIX}` : '');
let awake = false;
const busy = () => running > 0 || queue.length > 0;

async function keepAwake() {
  if (awake || !SELF_URL || !busy()) return;
  awake = true;
  while (busy() && !draining) {
    try {
      await fetch(`${SELF_URL}/keepalive`, {
        headers: { Authorization: `Bearer ${process.env.RENDER_SECRET}` },
        signal: AbortSignal.timeout(70_000),
      });
    } catch (e) {
      console.error('[keepalive]', e.message);
      await new Promise((r) => setTimeout(r, 5_000));
    }
  }
  awake = false;
}

// Answers once we are idle, or after 55 s.
function holdUntilIdle(res) {
  const started = Date.now();
  const tick = setInterval(() => {
    if (!busy() || draining || Date.now() - started > 55_000) {
      clearInterval(tick);
      send(res, 200, { ok: true, running, queued: queue.length });
    }
  }, 1_000);
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/health') {
      return send(res, 200, { ok: true, running, queued: queue.length });
    }
    const secret = process.env.RENDER_SECRET;
    const authorized = Boolean(secret) && req.headers.authorization === `Bearer ${secret}`;
    if (req.method === 'GET' && req.url === '/keepalive') {
      if (!authorized) return send(res, 401, { error: 'unauthorized' });
      return holdUntilIdle(res);
    }
    if (req.method === 'POST' && req.url === '/render') {
      if (!authorized) return send(res, 401, { error: 'unauthorized' });
      if (draining) return send(res, 503, { error: 'shutting down' });
      const body = await readJson(req);
      const seconds = [4, 8, 12].includes(Number(body.seconds)) ? Number(body.seconds) : 8;
      if (!JOB_ID.test(body.jobId || '') || !UID.test(body.uid || '') || !String(body.prompt || '').trim()) {
        return send(res, 400, { error: 'jobId, uid and prompt are required' });
      }
      const now = new Date().toISOString();
      const job = {
        jobId: body.jobId,
        uid: body.uid,
        prompt: String(body.prompt).slice(0, 4000),
        seconds,
        state: { jobId: body.jobId, status: 'queued', progress: 0, seconds, cost: Number(body.cost) || 0, createdAt: now },
      };
      // The status blob must exist before we answer: the worker treats a missing one as unknown.
      await writeStatus(job, {});
      queue.push(job);
      pump();
      return send(res, 202, { ok: true, jobId: job.jobId, queued: queue.length });
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('[http]', e.message);
    send(res, 500, { error: 'internal error' });
  }
});

// Hands a queued job to another replica through the public ingress (on a
// revision change that is the new revision). Returns true when it was accepted.
async function handOff(job) {
  if (!SELF_URL) return false;
  // The ingress may route the first tries back to this draining replica (503).
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const res = await fetch(`${SELF_URL}/render`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.RENDER_SECRET}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: job.jobId, uid: job.uid, prompt: job.prompt, seconds: job.seconds, cost: job.state.cost }),
        signal: AbortSignal.timeout(60_000),
      });
      if (res.status === 202) return true;
    } catch (e) {
      console.error('[shutdown] hand-off attempt failed', job.jobId, e.message);
    }
    await new Promise((r) => setTimeout(r, 3_000));
  }
  return false;
}

// On shutdown (scale-in or a new revision), hand every job to another replica
// through the public ingress. Running renders restart there: Remotion stops its
// browser and ffmpeg on SIGTERM, so they cannot finish here. A job nobody takes
// is marked failed so the worker refunds it.
process.on('SIGTERM', async () => {
  draining = true;
  const jobs = [...active, ...queue.splice(0)];
  console.log('[shutdown] SIGTERM', { running, queued: jobs.length - active.size });
  for (const job of jobs) {
    job.abandoned = true; // stop this replica's status writes first
    const moved = await handOff(job);
    console.log('[shutdown] job', job.jobId, moved ? 'handed off' : 'failed');
    if (!moved) {
      job.abandoned = false;
      await writeStatus(job, { status: 'failed', error: 'Rendering was interrupted. Your credits were returned.' }).catch(() => {});
      job.abandoned = true;
    }
  }
  process.exit(0);
});

server.listen(PORT, () => console.log(`renderer listening on ${PORT}, bundle ${BUNDLE}, concurrency ${CONCURRENCY}, keepalive ${SELF_URL || 'off'}`));
