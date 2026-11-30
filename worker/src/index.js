/**
 * CreatorAI Cloudflare Worker
 *
 * AI runs on our Azure AI Foundry resource; there is no database.
 *   Explainers — video generation. Azure retired Sora 2 on 2026-11-02 and has
 *                no other video model, so each clip is an animated explainer
 *                rendered by motioncut-renderer (../renderer, Azure Container
 *                Apps): GPT plans the scenes, Azure TTS narrates, Remotion
 *                renders. Results live in Azure Blob Storage for 30 days.
 *   GPT-5 mini — the app's planner (scene scripts, clip prompts, timeline edits).
 *
 * Routes:
 *   POST /api/create/generate    — Start a clip (any modelId; old apps send openai/sora-2)
 *   GET  /api/create/status/:id  — Poll a clip
 *   GET  /api/create/video/:id   — Download a finished clip (MP4)
 *   POST /api/ai/script          — Ad scene script (JSON)
 *   POST /api/ai/chat            — One chat completion
 *   POST /api/auth/token         — No-op; shipped app versions still call it
 *   GET  /health                 — Health check
 *   GET  /templates.json         — Home screen templates (static, from public/)
 *   GET  /templates/:id.mp4      — Template preview loops (static, from public/)
 *
 * Access: generate, chat and script need a Firebase ID token (Authorization:
 * Bearer) from project FIREBASE_PROJECT_ID.
 * Credits: RevenueCat in-app currency CREDIT_CODE, 1 credit = 1 second of
 * video. Generate deducts the cost up front (idempotent) and refunds when the
 * renderer refuses the job, the job fails or it times out. Pro and credit
 * packs grant credits in RevenueCat (product grants), so there is no database.
 * Status and video downloads are open: their ids are unguessable and cost
 * nothing to read. Per-user rate limits: SORA_LIMITER (videos), CHAT_LIMITER.
 *
 *   GET  /api/credits             — Signed-in user's credit balance
 *   POST /api/account/delete      — Delete the signed-in user's RevenueCat record,
 *                                   rendered videos and old Sora backups
 *
 * Old Sora clips: until early December 2026 their 30-day backups in Firebase
 * Storage (backups/<uid>/<video id>.mp4, GCS_SERVICE_ACCOUNT) still download.
 */

async function safeJson(res) {
  const text = await res.text();
  if (!text) return {};
  try { return JSON.parse(text); } catch { return { _raw: text.slice(0, 300) }; }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
  });
}

async function withinLimit(limiter, key) {
  if (!limiter) return true;
  const { success } = await limiter.limit({ key });
  return success;
}

// ── Access: Firebase sign-in + RevenueCat Pro ───────────────────────
const FIREBASE_JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
let firebaseKeys = { keys: new Map(), expiresAt: 0 };

function base64UrlDecode(part) {
  const b64 = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=');
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

async function firebaseKey(kid) {
  if (Date.now() > firebaseKeys.expiresAt || !firebaseKeys.keys.has(kid)) {
    const res = await fetch(FIREBASE_JWKS_URL);
    if (!res.ok) throw new Error(`Firebase keys HTTP ${res.status}`);
    const { keys } = await res.json();
    const maxAge = Number((res.headers.get('cache-control') || '').match(/max-age=(\d+)/)?.[1] || 3600);
    const imported = new Map();
    for (const jwk of keys) {
      imported.set(jwk.kid, await crypto.subtle.importKey(
        'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'],
      ));
    }
    firebaseKeys = { keys: imported, expiresAt: Date.now() + maxAge * 1000 };
  }
  return firebaseKeys.keys.get(kid);
}

// Returns the Firebase uid, or null when the token is missing or invalid.
async function verifyFirebaseToken(request, env) {
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[0])));
    const claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[1])));
    if (header.alg !== 'RS256' || !header.kid) return null;
    const key = await firebaseKey(header.kid);
    if (!key) return null;
    const valid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5', key, base64UrlDecode(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    const now = Math.floor(Date.now() / 1000);
    const project = env.FIREBASE_PROJECT_ID;
    if (!valid || claims.aud !== project || claims.iss !== `https://securetoken.google.com/${project}`) return null;
    if (!claims.sub || claims.exp < now || claims.iat > now + 60) return null;
    return claims.sub;
  } catch (e) {
    console.error('[auth] token check failed', e.message);
    return null;
  }
}


// ── Credits (RevenueCat in-app currency) ────────────────────────────
const CREDIT_CODE = 'CRD';

function rcCustomerUrl(env, uid, suffix = '') {
  return `https://api.revenuecat.com/v2/projects/${env.REVENUECAT_PROJECT_ID}/customers/${encodeURIComponent(uid)}${suffix}`;
}

async function creditBalance(env, uid) {
  const res = await fetch(rcCustomerUrl(env, uid, '/virtual_currencies'), {
    headers: { Authorization: `Bearer ${env.REVENUECAT_SECRET_KEY}` },
  });
  if (res.status === 404) return 0;
  if (!res.ok) throw new Error(`RevenueCat balance HTTP ${res.status}`);
  const { items } = await res.json();
  const entry = (items || []).find((c) => (c.currency_code || c.code) === CREDIT_CODE);
  return Number(entry?.balance) || 0;
}

// Adds (positive) or deducts (negative) credits. Returns 'ok', 'insufficient'
// or throws. The idempotency key makes a retried request apply only once.
async function adjustCredits(env, uid, delta, idempotencyKey) {
  const res = await fetch(rcCustomerUrl(env, uid, '/virtual_currencies/transactions'), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.REVENUECAT_SECRET_KEY}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify({ adjustments: { [CREDIT_CODE]: delta } }),
  });
  if (res.ok) return 'ok';
  // Not enough credits (422), or a customer RevenueCat has never seen (404).
  if (delta < 0 && (res.status === 422 || res.status === 404)) return 'insufficient';
  throw new Error(`RevenueCat credits HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

// Signed-in user, credits checked per video. Returns { uid } or { response }.
async function requireUser(request, env) {
  if (!env.FIREBASE_PROJECT_ID || !env.REVENUECAT_PROJECT_ID || !env.REVENUECAT_SECRET_KEY) {
    return { response: json({ error: 'Server access check is not configured', code: 'not_configured' }, 503) };
  }
  const uid = await verifyFirebaseToken(request, env);
  if (!uid) return { response: json({ error: 'Sign in to create videos', code: 'sign_in_required' }, 401) };
  return { uid };
}

async function handleCredits(request, env) {
  const access = await requireUser(request, env);
  if (access.response) return access.response;
  try {
    return json({ credits: await creditBalance(env, access.uid), perSecond: 1 });
  } catch (e) {
    return json({ error: e.message }, 503);
  }
}

// Deletes the RevenueCat customer, rendered videos and old Sora backups of the signed-in user
// (the app has just deleted the Firebase account; its token is still valid).
async function handleAccountDelete(request, env) {
  const access = await requireUser(request, env);
  if (access.response) return access.response;
  const res = await fetch(rcCustomerUrl(env, access.uid), {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${env.REVENUECAT_SECRET_KEY}` },
  });
  console.log('[account] delete RevenueCat customer', { status: res.status });
  const [backups, videos] = await Promise.all([
    deleteBackups(env, access.uid).catch((e) => { console.error('[backup] delete failed', e.message); return -1; }),
    deleteRenderedVideos(env, access.uid).catch((e) => { console.error('[videos] delete failed', e.message); return -1; }),
  ]);
  console.log('[account] deleted backups and videos', { backups, videos });
  return json({ ok: res.ok || res.status === 404 });
}

// ── Firebase Storage backups ─────────────────────────────────────────
const BACKUP_BUCKET = 'ai-editor-5101c.firebasestorage.app';
let gcsToken = null; // { token, expires } — reused while this isolate lives

function base64Url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// OAuth access token for the backup service account (signed JWT grant).
async function gcsAccessToken(env) {
  if (gcsToken && gcsToken.expires > Date.now() + 60_000) return gcsToken.token;
  const sa = JSON.parse(env.GCS_SERVICE_ACCOUNT);
  const now = Math.floor(Date.now() / 1000);
  const encode = (obj) => base64Url(new TextEncoder().encode(JSON.stringify(obj)));
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/devstorage.read_write',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  })}`;
  const der = Uint8Array.from(atob(sa.private_key.replace(/-----[^-]+-----|\s/g, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${unsigned}.${base64Url(signature)}`,
  });
  const data = await safeJson(res);
  if (!data.access_token) throw new Error(`GCS token HTTP ${res.status}`);
  gcsToken = { token: data.access_token, expires: Date.now() + (data.expires_in || 3600) * 1000 };
  return gcsToken.token;
}

function backupObjectUrl(uid, videoId, suffix = '') {
  const name = encodeURIComponent(`backups/${uid}/${videoId}.mp4`);
  return `https://storage.googleapis.com/storage/v1/b/${BACKUP_BUCKET}/o/${name}${suffix}`;
}

async function deleteBackups(env, uid) {
  if (!env.GCS_SERVICE_ACCOUNT) return 0;
  const token = await gcsAccessToken(env);
  const prefix = encodeURIComponent(`backups/${uid}/`);
  const list = await safeJson(await fetch(`https://storage.googleapis.com/storage/v1/b/${BACKUP_BUCKET}/o?prefix=${prefix}&fields=items(name)`, {
    headers: { Authorization: `Bearer ${token}` },
  }));
  const items = list.items || [];
  await Promise.all(items.map((item) => fetch(
    `https://storage.googleapis.com/storage/v1/b/${BACKUP_BUCKET}/o/${encodeURIComponent(item.name)}`,
    { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } },
  )));
  return items.length;
}

// ── Azure Blob Storage (rendered videos) ─────────────────────────────
// The renderer writes videos/<uid>/<job id>.mp4 and .json (status). The worker
// reads them with BLOB_SAS (read/list/delete). A lifecycle rule on the storage
// account deletes them after 30 days.
function blobUrl(env, name, query = '') {
  const base = String(env.BLOB_CONTAINER_URL || '').replace(/\/+$/, '');
  const sas = String(env.BLOB_SAS || '').replace(/^\?/, '');
  const path = name ? `/${name.split('/').map(encodeURIComponent).join('/')}` : '';
  return `${base}${path}?${query ? `${query}&` : ''}${sas}`;
}

async function readJobStatus(env, uid, jobId) {
  const res = await fetch(blobUrl(env, `videos/${uid}/${jobId}.json`), { headers: { 'x-ms-version': '2023-11-03' } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Blob status HTTP ${res.status}`);
  // Blob Storage may prefix JSON with a byte-order mark.
  return JSON.parse((await res.text()).replace(/^﻿/, ''));
}

async function deleteRenderedVideos(env, uid) {
  if (!env.BLOB_CONTAINER_URL || !env.BLOB_SAS) return 0;
  const list = await fetch(blobUrl(env, '', `restype=container&comp=list&prefix=${encodeURIComponent(`videos/${uid}/`)}`), {
    headers: { 'x-ms-version': '2023-11-03' },
  });
  if (!list.ok) throw new Error(`Blob list HTTP ${list.status}`);
  const names = [...(await list.text()).matchAll(/<Name>([^<]+)<\/Name>/g)].map((m) => m[1]);
  await Promise.all(names.map((name) => fetch(blobUrl(env, name), { method: 'DELETE', headers: { 'x-ms-version': '2023-11-03' } })));
  return names.length;
}

// ── Explainer videos (renderer on Azure Container Apps) ──────────────
// Azure retired Sora 2 (2026-11-02) and has no other video model, so clips are
// now animated explainers: the renderer plans scenes with Azure GPT, narrates
// them with Azure TTS and renders the MP4 with Remotion. Shipped app versions
// still send modelId "openai/sora-2"; every model id renders an explainer.
const EXPLAINER_MODEL_ID = 'motioncut/explainer';
const EXPLAINER_JOB_ID = /^ex_[a-f0-9]{32}$/;
const LEGACY_SORA_ID = /^video_[A-Za-z0-9]+$/; // jobs from before 2026-11-02
const STALE_MS = { queued: 15 * 60_000, planning: 8 * 60_000, rendering: 8 * 60_000 };

// The app asks for 4, 8 or 12 s (the old Sora lengths); keep them.
function clipSeconds(duration) {
  if (duration <= 4) return 4;
  if (duration <= 8) return 8;
  return 12;
}

async function handleCreateGenerate(request, env) {
  const { prompt, duration = 8 } = await request.json();
  if (!prompt || !String(prompt).trim()) return json({ error: 'prompt is required' }, 400);
  if (!env.RENDER_URL || !env.RENDER_SECRET || !env.BLOB_CONTAINER_URL || !env.BLOB_SAS) {
    return json({ error: 'Video rendering is not configured on the server' }, 501);
  }

  const access = await requireUser(request, env);
  if (access.response) return access.response;
  if (!(await withinLimit(env.SORA_LIMITER, access.uid))) {
    return json({ error: 'Too many videos at once. Try again in a minute.' }, 429);
  }

  // 1 credit per second of video, taken before rendering starts.
  const seconds = clipSeconds(Number(duration) || 8);
  const cost = seconds;
  const jobId = `ex_${crypto.randomUUID().replace(/-/g, '')}`;
  try {
    const charged = await adjustCredits(env, access.uid, -cost, `charge-${jobId}`);
    if (charged === 'insufficient') {
      const balance = await creditBalance(env, access.uid).catch(() => 0);
      return json({ error: `Not enough credits: this video needs ${cost}, you have ${balance}.`, code: 'insufficient_credits', cost, credits: balance }, 402);
    }
  } catch (e) {
    console.error('[credits] charge failed', e.message);
    return json({ error: 'Could not check your credits. Try again.', code: 'credits_unavailable' }, 503);
  }
  const refund = () => adjustCredits(env, access.uid, cost, `refund-${jobId}`)
    .catch((e) => console.error('[credits] refund failed', e.message));

  let res;
  let data = {};
  try {
    // A cold renderer replica takes ~10-20 s to start.
    res = await fetch(`${String(env.RENDER_URL).replace(/\/+$/, '')}/render`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RENDER_SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId, uid: access.uid, prompt: String(prompt).slice(0, 4000), seconds, cost }),
      signal: AbortSignal.timeout(45_000),
    });
    data = await safeJson(res);
  } catch (e) {
    console.error('[render] submit failed', e.message);
  }
  console.log('[render] submit', { httpStatus: res?.status, jobId, seconds });
  if (!res || res.status !== 202) {
    await refund();
    return json({ error: data.error ? `Renderer: ${data.error}` : 'Video service is busy. Try again.' }, 502);
  }
  // The job id carries the payer so a failed job can be refunded once.
  return json({ success: true, id: `${jobId}~${access.uid}`, mode: 'text-to-video', model: EXPLAINER_MODEL_ID, status: 'processing', cost });
}

// Job ids are "<job id>~<firebase uid>" (pre-2026-11 Sora ids may lack the uid).
function parseJobId(id) {
  const [videoId, uid] = String(id).split('~');
  return { videoId, uid: uid && /^[A-Za-z0-9]{6,128}$/.test(uid) ? uid : null };
}

async function handleCreateStatus(id, env, origin) {
  const { videoId, uid } = parseJobId(id);
  const base = { id, mode: 'text-to-video', model: EXPLAINER_MODEL_ID };
  const videoUrl = `${origin}/api/create/video/${encodeURIComponent(id)}`;

  if (LEGACY_SORA_ID.test(videoId)) {
    // Azure has deleted Sora jobs; only the 30-day backup can still answer.
    const backedUp = uid && env.GCS_SERVICE_ACCOUNT && await gcsAccessToken(env)
      .then((token) => fetch(backupObjectUrl(uid, videoId), { headers: { Authorization: `Bearer ${token}` } }))
      .then((r) => r.ok).catch(() => false);
    return json(backedUp
      ? { ...base, status: 'succeeded', outputUrl: videoUrl, error: null, progress: 100 }
      : { ...base, status: 'failed', outputUrl: null, error: 'This video is no longer available', progress: 0 });
  }
  if (!EXPLAINER_JOB_ID.test(videoId) || !uid) return json({ error: 'Not found' }, 404);

  let job;
  try {
    job = await readJobStatus(env, uid, videoId);
  } catch (e) {
    // Transient storage error: keep the app polling rather than failing the clip.
    console.error('[render] status read failed', e.message);
    return json({ ...base, status: 'processing', outputUrl: null, error: null, progress: 0 });
  }
  if (!job) return json({ error: 'Not found' }, 404);

  let status = job.status === 'succeeded' ? 'succeeded' : job.status === 'failed' ? 'failed' : 'processing';
  let error = job.error || null;
  // A renderer replica that died mid-job never writes "failed": time it out.
  const age = Date.now() - Date.parse(job.updatedAt || job.createdAt || 0);
  if (status === 'processing' && age > (STALE_MS[job.status] || STALE_MS.rendering)) {
    console.error('[render] job timed out', { videoId, status: job.status, age });
    status = 'failed';
    error = 'Rendering timed out. Your credits were returned.';
  }
  if (status === 'failed') {
    // Give the credits back once; the key makes repeat polls a no-op.
    await adjustCredits(env, uid, Number(job.cost) || 0, `refund-${videoId}`)
      .catch((e) => console.error('[credits] refund failed', e.message));
  }
  return json({
    ...base,
    status,
    outputUrl: status === 'succeeded' ? videoUrl : null,
    error: status === 'failed' ? (error || 'Generation failed') : null,
    progress: Number(job.progress) || 0,
    duration: Number(job.seconds) || null,
  });
}

// Streams a finished clip. Explainers come from Blob Storage; pre-November
// Sora clips only from their 30-day Firebase Storage backup.
async function handleCreateVideo(id, env, request) {
  const { videoId, uid } = parseJobId(id);
  let res = null;
  if (EXPLAINER_JOB_ID.test(videoId) && uid) {
    const headers = { 'x-ms-version': '2023-11-03' };
    const range = request.headers.get('range');
    if (range) headers.Range = range;
    res = await fetch(blobUrl(env, `videos/${uid}/${videoId}.mp4`), { headers });
  } else if (LEGACY_SORA_ID.test(videoId) && uid && env.GCS_SERVICE_ACCOUNT) {
    const token = await gcsAccessToken(env);
    res = await fetch(backupObjectUrl(uid, videoId, '?alt=media'), { headers: { Authorization: `Bearer ${token}` } });
  } else {
    return json({ error: 'Not found' }, 404);
  }
  if (!res.ok) return json({ error: `Video download failed: ${res.status}` }, res.status === 404 ? 404 : 502);
  const headers = { 'Content-Type': 'video/mp4', 'Access-Control-Allow-Origin': '*', 'Accept-Ranges': 'bytes' };
  for (const h of ['content-length', 'content-range']) {
    const v = res.headers.get(h);
    if (v) headers[h] = v;
  }
  return new Response(res.body, { status: res.status === 206 ? 206 : 200, headers });
}

// ── Ad scripts ───────────────────────────────────────────────────────
function scriptSystemPrompt() {
  return `You are a senior short-form ad writer and video editor.
Return only valid JSON. No markdown. No commentary.
Write punchy, specific, non-generic vertical video ads.
Each scene must include searchQuery, subtitleText, voiceoverText, and durationSeconds.
Subtitles must be natural spoken captions, 3-9 words each, written like a real creator talking.
Voiceover must sound human, specific, and useful. No vague hype.
Search queries must be concrete visual stock-footage queries, 2-5 words, no abstract marketing words.
Avoid filler like "this changes everything", "nobody talks about this", "follow for more", "save this", "game changer", and vague motivational lines unless the user explicitly asks for that style.
Do not repeat the same caption idea. Every scene must add a new concrete point.`;
}

function scriptUserPrompt({ topic, language = 'en', clipCount = 6, durationSeconds }) {
  const count = Math.max(3, Math.min(8, Number(clipCount) || 6));
  const total = Number(durationSeconds) || count * 2.5;
  const languageLine = !language || language === 'auto'
    ? 'Language: write every line in the same language as the notes below.'
    : `Language code: ${language}`;
  return `Create a ${count}-scene short ad script.
${languageLine}
Target total duration: ${total}s
Product / idea / raw notes:
${topic}

JSON shape:
{
  "topic": "clear campaign title",
  "scenes": [
    {
      "searchQuery": "visual stock search",
      "subtitleText": "caption on screen",
      "voiceoverText": "voiceover line",
      "durationSeconds": 2.5
    }
  ],
  "fullVoiceover": "all voiceover lines joined"
}`;
}

function extractJsonObject(text) {
  const trimmed = String(text || '').trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) return trimmed.slice(start, end + 1);
  return trimmed;
}

function normalizeScriptPayload(payload, fallbackTopic, clipCount) {
  const scenes = Array.isArray(payload.scenes) ? payload.scenes : [];
  const limited = scenes.slice(0, Math.max(3, Math.min(8, Number(clipCount) || 6))).map((scene) => ({
    searchQuery: String(scene.searchQuery || fallbackTopic).slice(0, 80),
    subtitleText: String(scene.subtitleText || scene.voiceoverText || fallbackTopic).slice(0, 160),
    voiceoverText: String(scene.voiceoverText || scene.subtitleText || fallbackTopic).slice(0, 260),
    durationSeconds: Math.max(1.5, Math.min(6, Number(scene.durationSeconds) || 2.5)),
  }));
  if (!limited.length) throw new Error('AI returned no scenes');
  return {
    topic: String(payload.topic || fallbackTopic).slice(0, 120),
    scenes: limited,
    fullVoiceover: String(payload.fullVoiceover || limited.map((s) => s.voiceoverText).join(' ')),
    totalDuration: limited.reduce((sum, scene) => sum + scene.durationSeconds, 0),
  };
}

// ── Azure OpenAI (chat) ──────────────────────────────────────────────
// The app's planner (scene scripts, clip prompts, timeline edits) runs on the
// same Azure resource as Sora, deployment AZURE_CHAT_DEPLOYMENT.
const CHAT_MAX_INPUT_CHARS = 20000;
const CHAT_MAX_TOKENS = 4000;

async function azureChat(env, { system, user, maxTokens = 1200, json: wantsJson = false }) {
  if (!env.AZURE_OPENAI_ENDPOINT || !env.AZURE_OPENAI_KEY) {
    throw new Error('Azure chat is not configured on the server');
  }
  const base = String(env.AZURE_OPENAI_ENDPOINT).replace(/\/+$/, '');
  const body = {
    model: env.AZURE_CHAT_DEPLOYMENT || 'gpt-5-mini',
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    // GPT-5 models take max_completion_tokens and no temperature; minimal
    // reasoning keeps the planner fast and leaves the budget for the answer.
    max_completion_tokens: Math.min(CHAT_MAX_TOKENS, Math.max(256, maxTokens * 2)),
    reasoning_effort: 'minimal',
  };
  if (wantsJson) body.response_format = { type: 'json_object' };

  const res = await fetch(`${base}/openai/v1/chat/completions`, {
    method: 'POST',
    headers: { 'api-key': env.AZURE_OPENAI_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await safeJson(res);
  if (!res.ok) {
    const err = new Error(data.error?.message || `Azure chat HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const content = data.choices?.[0]?.message?.content || '';
  if (!content) throw new Error('Azure chat returned no content');
  return content;
}

async function handleAIChat(request, env) {
  const access = await requireUser(request, env);
  if (access.response) return access.response;
  if (!(await withinLimit(env.CHAT_LIMITER, access.uid))) return json({ error: 'Too many requests' }, 429);
  const { system, user, maxTokens } = await request.json();
  if (typeof system !== 'string' || typeof user !== 'string' || !user.trim()) {
    return json({ error: 'system and user are required' }, 400);
  }
  if (system.length + user.length > CHAT_MAX_INPUT_CHARS) {
    return json({ error: 'Request is too long' }, 413);
  }
  try {
    const content = await azureChat(env, { system, user, maxTokens: Number(maxTokens) || 1200 });
    return json({ content, model: env.AZURE_CHAT_DEPLOYMENT || 'gpt-5-mini' });
  } catch (e) {
    return json({ error: e.message }, e.status === 429 ? 429 : 502);
  }
}

async function handleAIScript(request, env) {
  const input = await request.json();
  if (!input.topic) return json({ error: 'topic is required' }, 400);
  const access = await requireUser(request, env);
  if (access.response) return access.response;
  if (!(await withinLimit(env.CHAT_LIMITER, access.uid))) return json({ error: 'Too many requests' }, 429);

  try {
    const text = await azureChat(env, {
      system: scriptSystemPrompt(),
      user: scriptUserPrompt(input),
      maxTokens: 1800,
      json: true,
    });
    const payload = JSON.parse(extractJsonObject(text));
    return json({ success: true, provider: 'azure', script: normalizeScriptPayload(payload, input.topic, input.clipCount) });
  } catch (e) {
    return json({ error: e.message }, e.status === 429 ? 429 : 502);
  }
}

// ── Router ───────────────────────────────────────────────────────────
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        },
      });
    }

    try {
      if (path === '/health') return json({ status: 'ok', time: new Date().toISOString() });
      if (path === '/api/auth/token' && request.method === 'POST') return json({ ok: true });
      if (path === '/api/credits' && request.method === 'GET') return handleCredits(request, env);
      if (path === '/api/account/delete' && request.method === 'POST') return handleAccountDelete(request, env);

      if (path === '/api/ai/script' && request.method === 'POST') return handleAIScript(request, env);
      if (path === '/api/ai/chat' && request.method === 'POST') return handleAIChat(request, env);

      if (path === '/api/create/generate' && request.method === 'POST') return handleCreateGenerate(request, env);
      if (path.startsWith('/api/create/status/') && request.method === 'GET') {
        return handleCreateStatus(decodeURIComponent(path.split('/').pop()), env, url.origin);
      }
      if (path.startsWith('/api/create/video/') && request.method === 'GET') {
        return handleCreateVideo(decodeURIComponent(path.split('/').pop()), env, request);
      }

      return json({ error: 'Not found' }, 404);
    } catch (err) {
      console.error('Worker error:', err);
      return json({ error: err.message }, 500);
    }
  },
};
