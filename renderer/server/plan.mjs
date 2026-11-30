// Turns a user prompt into a scene plan for the Explainer composition.
import { azureChatJson } from './azure.mjs';

export const FPS = 30;
const TYPES = ['title', 'bigtext', 'bullets', 'steps', 'stat', 'compare', 'chart', 'cta'];
export const PALETTES = ['violet', 'ocean', 'sunset', 'forest', 'mono', 'light', 'citrus'];

// The planner picks the same palette almost every time, so rotate by job id instead.
export function paletteFor(jobId) {
  let h = 0;
  for (const ch of String(jobId)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTES[h % PALETTES.length];
}
const VOICES = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'nova', 'onyx', 'sage', 'shimmer', 'verse'];

function sceneRange(seconds) {
  if (seconds <= 4) return [1, 1];
  if (seconds <= 8) return [2, 3];
  return [3, 4];
}

function systemPrompt() {
  return `You turn a short video request into an animated explainer video plan (motion graphics: kinetic text, emoji, icons, numbers, charts).
No camera footage exists: describe everything with on-screen text, emoji and simple graphics.
If the request describes a live-action scene (people, cars, places), retell it as a punchy animated story or explainer about that idea, using emoji for the characters and objects.
Return only JSON:
{
  "voice": one of ${JSON.stringify(VOICES)},
  "voiceStyle": "one short sentence on tone for the narrator",
  "scenes": [ scene, ... ]
}
Scene types and their fields (every scene also has "voiceover": the narrator line spoken during it):
- {"type":"title","emoji":"🚀","title":"3-7 words","subtitle":"optional, <= 8 words","highlight":["one or two words of title to colour"]}
- {"type":"bigtext","emoji":"optional","title":"<= 9 words, the key message","highlight":["words"]}
- {"type":"bullets","heading":"<= 5 words","items":[{"emoji":"✅","text":"<= 5 words"}]}  (2-4 items)
- {"type":"steps","heading":"<= 5 words","items":["<= 5 words"]}  (2-4 items)
- {"type":"stat","value":"e.g. 73% or 2x or $9.99 or 180+","label":"<= 7 words","emoji":"optional"}
- {"type":"compare","heading":"optional","left":{"emoji":"","label":"<= 4 words","detail":"optional <= 5 words"},"right":{...}}  (right is the better / new option)
- {"type":"chart","heading":"<= 5 words","bars":[{"label":"<= 2 words","value":number}]}  (3-5 bars, last bar is the hero)
- {"type":"cta","emoji":"","title":"<= 6 words","subtitle":"button text <= 4 words"}
Rules:
- Write all on-screen text and voiceover in the language of the request.
- Never invent product, brand, app or company names; if the request names none, say "your app", "your business" etc.
- Use only facts given in the request; do not invent statistics. Use stat or chart only when the request gives the numbers or they are common knowledge.
- Each voiceover line is short and natural; never just read the on-screen text word for word.
- Vary scene types. Start strong. Emoji must be single emoji characters.`;
}

export async function planVideo({ prompt, seconds }) {
  const [minScenes, maxScenes] = sceneRange(seconds);
  const words = Math.round(seconds * 2.2);
  const user = `Video length: ${seconds} seconds, vertical 9:16.
Use ${minScenes === maxScenes ? `exactly ${minScenes} scene` : `${minScenes}-${maxScenes} scenes`}.
Narration is spoken at about 2.5 words per second, so all voiceover lines together must be at most ${words} words
(about ${Math.max(3, Math.floor(words / maxScenes))} words per scene). Short lines are better than rushed ones.
Request:
${String(prompt).slice(0, 4000)}`;
  let raw;
  try {
    raw = await azureChatJson({ system: systemPrompt(), user });
  } catch (e) {
    console.error('[plan] planner failed, using fallback', e.message);
    raw = null;
  }
  return normalizePlan(raw, { prompt, seconds, maxScenes });
}

// Rewrites voiceover lines shorter when the narration overran the video.
// `targets[i]` is the word budget for scene i. Returns the new lines (or the old ones on error).
export async function shortenVoiceovers(lines, targets) {
  try {
    const out = await azureChatJson({
      system: 'You shorten narration lines for a video. Keep the meaning and the language of each line. Return only JSON: {"lines": ["..."]} with the same number of lines.',
      user: JSON.stringify({ lines: lines.map((text, i) => ({ text, maxWords: targets[i] })) }),
      maxTokens: 1200,
    });
    if (Array.isArray(out.lines) && out.lines.length === lines.length) return out.lines.map((l, i) => str(l, 220) || lines[i]);
  } catch (e) {
    console.error('[plan] shorten failed', e.message);
  }
  return lines;
}

const str = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const emoji = (v) => {
  const s = String(v ?? '').trim();
  // Keep the first grapheme only.
  const seg = typeof Intl.Segmenter === 'function' ? [...new Intl.Segmenter().segment(s)][0]?.segment : s.slice(0, 2);
  return seg && /\p{Extended_Pictographic}/u.test(seg) ? seg : '';
};

function normalizeScene(s) {
  const type = TYPES.includes(s?.type) ? s.type : 'bigtext';
  const out = { type, voiceover: str(s.voiceover, 220) };
  const highlight = Array.isArray(s.highlight) ? s.highlight.slice(0, 3).map((w) => str(w, 30)) : [];
  switch (type) {
    case 'title':
    case 'bigtext':
      Object.assign(out, { emoji: emoji(s.emoji), title: str(s.title, 80) || '…', subtitle: str(s.subtitle, 80), highlight });
      break;
    case 'bullets':
      Object.assign(out, {
        heading: str(s.heading, 50),
        items: (Array.isArray(s.items) ? s.items : []).slice(0, 4)
          .map((i) => ({ emoji: emoji(i?.emoji), text: str(typeof i === 'string' ? i : i?.text, 50) }))
          .filter((i) => i.text),
      });
      break;
    case 'steps':
      Object.assign(out, {
        heading: str(s.heading, 50),
        items: (Array.isArray(s.items) ? s.items : []).slice(0, 4).map((i) => str(typeof i === 'string' ? i : i?.text, 50)).filter(Boolean),
      });
      break;
    case 'stat':
      Object.assign(out, { value: str(s.value, 12) || '1', label: str(s.label, 60), emoji: emoji(s.emoji) });
      break;
    case 'compare': {
      const side = (x) => ({ emoji: emoji(x?.emoji), label: str(x?.label, 40), detail: str(x?.detail, 50) });
      Object.assign(out, { heading: str(s.heading, 50), left: side(s.left), right: side(s.right) });
      break;
    }
    case 'chart':
      Object.assign(out, {
        heading: str(s.heading, 50),
        bars: (Array.isArray(s.bars) ? s.bars : []).slice(0, 5)
          .map((b) => ({ label: str(b?.label, 16), value: Math.max(0, Number(b?.value) || 0) }))
          .filter((b) => b.label),
      });
      break;
    case 'cta':
      Object.assign(out, { emoji: emoji(s.emoji), title: str(s.title, 60) || '…', subtitle: str(s.subtitle, 40), highlight });
      break;
  }
  // Lists and charts with nothing in them fall back to a text scene.
  if ((type === 'bullets' || type === 'steps') && out.items.length < 2) return { type: 'bigtext', title: out.heading || '…', voiceover: out.voiceover, emoji: '', highlight: [] };
  if (type === 'chart' && out.bars.length < 2) return { type: 'bigtext', title: out.heading || '…', voiceover: out.voiceover, emoji: '', highlight: [] };
  return out;
}

export function normalizePlan(raw, { prompt, seconds, maxScenes }) {
  let scenes = Array.isArray(raw?.scenes) ? raw.scenes.slice(0, maxScenes).map(normalizeScene) : [];
  if (!scenes.length) {
    scenes = [{ type: 'bigtext', emoji: '✨', title: str(prompt, 70) || 'MotionCut', highlight: [], voiceover: '' }];
  }
  return {
    seconds,
    palette: PALETTES.includes(raw?.palette) ? raw.palette : 'violet',
    voice: VOICES.includes(raw?.voice) ? raw.voice : 'alloy',
    voiceStyle: str(raw?.voiceStyle, 160),
    scenes,
  };
}

// Splits the video into scene slots sized by their narration, and sets a
// playback rate for narration that would overrun its slot.
export function layoutScenes(plan, audioSeconds) {
  const total = Math.round(plan.seconds * FPS);
  const n = plan.scenes.length;
  const weights = plan.scenes.map((_, i) => Math.max(audioSeconds[i] || 0, 1.4) + 0.4);
  const sum = weights.reduce((a, b) => a + b, 0);
  let from = 0;
  const scenes = plan.scenes.map((s, i) => {
    const frames = i === n - 1 ? total - from : Math.max(FPS, Math.round((weights[i] / sum) * total));
    const slot = frames / FPS;
    const spoken = audioSeconds[i] || 0;
    const audioRate = spoken > slot * 0.95 ? Math.min(1.35, spoken / (slot * 0.92)) : 1;
    const out = { ...s, from, frames, audioRate: Number(audioRate.toFixed(3)) };
    from += frames;
    return out;
  });
  return { ...plan, scenes };
}
