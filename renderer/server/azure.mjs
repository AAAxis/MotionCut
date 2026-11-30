// Azure OpenAI (planner + voiceover) and Azure Blob Storage (results) helpers.

const env = process.env;

function aoaiBase() {
  return String(env.AZURE_OPENAI_ENDPOINT || '').replace(/\/+$/, '');
}

export async function azureChatJson({ system, user, maxTokens = 3000 }) {
  const res = await fetch(`${aoaiBase()}/openai/v1/chat/completions`, {
    method: 'POST',
    headers: { 'api-key': env.AZURE_OPENAI_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: env.AZURE_CHAT_DEPLOYMENT || 'gpt-5-mini',
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      max_completion_tokens: maxTokens,
      reasoning_effort: 'minimal',
      response_format: { type: 'json_object' },
    }),
    signal: AbortSignal.timeout(90_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Azure chat HTTP ${res.status}: ${text.slice(0, 200)}`);
  const content = JSON.parse(text).choices?.[0]?.message?.content || '';
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  return JSON.parse(start >= 0 ? content.slice(start, end + 1) : content);
}

// Returns a WAV buffer for one voiceover line.
export async function azureSpeech({ text, voice = 'alloy', instructions }) {
  const res = await fetch(`${aoaiBase()}/openai/v1/audio/speech`, {
    method: 'POST',
    headers: { 'api-key': env.AZURE_OPENAI_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: env.AZURE_TTS_DEPLOYMENT || 'gpt-4o-mini-tts',
      input: text,
      voice,
      response_format: 'wav',
      ...(instructions ? { instructions } : {}),
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`Azure speech HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return Buffer.from(await res.arrayBuffer());
}

// Seconds of audio in a WAV file (handles streamed WAVs whose data size is unset).
export function wavSeconds(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF') return 0;
  let off = 12;
  let byteRate = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') byteRate = buf.readUInt32LE(off + 16);
    if (id === 'data') {
      const available = buf.length - (off + 8);
      const bytes = size === 0 || size === 0xffffffff || size > available ? available : size;
      return byteRate ? bytes / byteRate : 0;
    }
    off += 8 + size + (size % 2);
  }
  return 0;
}

// ── Blob Storage (container URL + SAS token with create/write) ──────
function blobUrl(name) {
  const base = String(env.BLOB_CONTAINER_URL || '').replace(/\/+$/, '');
  const sas = String(env.BLOB_SAS || '').replace(/^\?/, '');
  return `${base}/${name.split('/').map(encodeURIComponent).join('/')}?${sas}`;
}

export async function putBlob(name, body, contentType) {
  const res = await fetch(blobUrl(name), {
    method: 'PUT',
    headers: { 'x-ms-blob-type': 'BlockBlob', 'Content-Type': contentType, 'x-ms-version': '2023-11-03' },
    body,
  });
  if (!res.ok) throw new Error(`Blob PUT ${name} HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
}
