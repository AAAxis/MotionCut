import React from 'react';
import {
  AbsoluteFill, Audio, Easing, Sequence, interpolate, spring, staticFile,
  useCurrentFrame, useVideoConfig,
} from 'remotion';

export const WIDTH = 1080;
export const HEIGHT = 1920;
export const FPS = 30;

// Colour palettes the planner picks from by name.
export const PALETTES = {
  violet: { bg1: '#0F0B2E', bg2: '#2A1B6B', accent: '#8B5CF6', accent2: '#22D3EE', text: '#FFFFFF', muted: '#C4B5FD', card: 'rgba(255,255,255,0.08)' },
  ocean: { bg1: '#04152B', bg2: '#0B3B66', accent: '#38BDF8', accent2: '#34D399', text: '#FFFFFF', muted: '#BAE6FD', card: 'rgba(255,255,255,0.08)' },
  sunset: { bg1: '#2B0A1E', bg2: '#7A1F3D', accent: '#FB7185', accent2: '#FBBF24', text: '#FFFFFF', muted: '#FECDD3', card: 'rgba(255,255,255,0.09)' },
  forest: { bg1: '#04201A', bg2: '#0F4D3A', accent: '#34D399', accent2: '#A3E635', text: '#FFFFFF', muted: '#BBF7D0', card: 'rgba(255,255,255,0.08)' },
  mono: { bg1: '#0A0A0A', bg2: '#262626', accent: '#FAFAFA', accent2: '#A3A3A3', text: '#FFFFFF', muted: '#D4D4D4', card: 'rgba(255,255,255,0.07)' },
  light: { bg1: '#F8FAFC', bg2: '#E0E7FF', accent: '#4F46E5', accent2: '#EC4899', text: '#0F172A', muted: '#475569', card: 'rgba(15,23,42,0.06)' },
  citrus: { bg1: '#1C1400', bg2: '#5C3D00', accent: '#FACC15', accent2: '#FB923C', text: '#FFFFFF', muted: '#FEF08A', card: 'rgba(255,255,255,0.08)' },
};

const FONT = '"Noto Sans", "Noto Sans CJK SC", "Noto Sans Arabic", "Noto Sans Hebrew", "Noto Sans Devanagari", "Noto Sans Thai", "Noto Color Emoji", system-ui, sans-serif';
const EMOJI_FONT = '"Noto Color Emoji", "Apple Color Emoji", sans-serif';

const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' };

function useEnter(delay = 0, damping = 14) {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  return spring({ frame: frame - delay, fps, config: { damping, mass: 0.8 } });
}

// Font size that keeps a line of text inside the frame.
function fitSize(text, max, min, perChar) {
  const len = String(text || '').length;
  return Math.max(min, Math.min(max, Math.round(max - Math.max(0, len - 12) * perChar)));
}

const isRtl = (text) => /[֐-ࣿ]/.test(String(text || ''));

// ── Background: slow gradient drift with floating glows ─────────────
const Background = ({ p }) => {
  const frame = useCurrentFrame();
  const angle = 160 + Math.sin(frame / 90) * 20;
  const blobs = [
    { x: 0.2, y: 0.2, r: 520, c: p.accent, s: 70 },
    { x: 0.85, y: 0.55, r: 620, c: p.accent2, s: 95 },
    { x: 0.35, y: 0.9, r: 480, c: p.accent, s: 120 },
  ];
  return (
    <AbsoluteFill style={{ background: `linear-gradient(${angle}deg, ${p.bg1}, ${p.bg2})`, overflow: 'hidden' }}>
      {blobs.map((b, i) => (
        <div
          key={i}
          style={{
            position: 'absolute',
            width: b.r,
            height: b.r,
            borderRadius: '50%',
            left: b.x * WIDTH - b.r / 2 + Math.sin(frame / b.s + i) * 60,
            top: b.y * HEIGHT - b.r / 2 + Math.cos(frame / b.s + i * 2) * 80,
            background: b.c,
            opacity: 0.28,
            filter: 'blur(120px)',
          }}
        />
      ))}
    </AbsoluteFill>
  );
};

// Fades a scene in and out at its edges.
const SceneFrame = ({ duration, children }) => {
  const frame = useCurrentFrame();
  const fadeIn = interpolate(frame, [0, 8], [0, 1], clamp);
  const fadeOut = interpolate(frame, [duration - 8, duration], [1, 0], clamp);
  const lift = interpolate(frame, [duration - 8, duration], [0, -40], clamp);
  return (
    <AbsoluteFill
      style={{
        opacity: Math.min(fadeIn, fadeOut),
        transform: `translateY(${lift}px)`,
        padding: '180px 90px',
        justifyContent: 'center',
        alignItems: 'center',
        fontFamily: FONT,
      }}
    >
      {children}
    </AbsoluteFill>
  );
};

const Emoji = ({ char, size = 220, delay = 0 }) => {
  const frame = useCurrentFrame();
  const enter = useEnter(delay, 9);
  if (!char) return null;
  const bob = Math.sin((frame - delay) / 12) * 10;
  return (
    <div style={{
      fontFamily: EMOJI_FONT,
      fontSize: size,
      lineHeight: 1.1,
      transform: `scale(${enter}) translateY(${bob}px) rotate(${interpolate(enter, [0, 1], [-20, 0])}deg)`,
      marginBottom: 40,
    }}>
      {char}
    </div>
  );
};

// Words rise in one after another; `highlight` words get the accent colour.
const Words = ({ text, size, color, accent, highlight = [], delay = 0, weight = 800, stagger = 3 }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const marks = highlight.map((w) => String(w).toLowerCase());
  return (
    <div style={{
      display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: `0 ${size * 0.28}px`,
      fontSize: size, fontWeight: weight, lineHeight: 1.12, color, textAlign: 'center',
      direction: isRtl(text) ? 'rtl' : 'ltr', letterSpacing: -0.5,
    }}>
      {words.map((w, i) => {
        const s = spring({ frame: frame - delay - i * stagger, fps, config: { damping: 15 } });
        const hit = marks.includes(w.toLowerCase().replace(/[^\p{L}\p{N}%$€£+]/gu, ''));
        return (
          <span key={i} style={{
            display: 'inline-block',
            opacity: s,
            transform: `translateY(${(1 - s) * 50}px)`,
            color: hit ? accent : color,
          }}>
            {w}
          </span>
        );
      })}
    </div>
  );
};

const Sub = ({ text, p, delay = 14, size = 46 }) => {
  const s = useEnter(delay);
  if (!text) return null;
  return (
    <div style={{
      marginTop: 36, fontSize: size, fontWeight: 500, color: p.muted, textAlign: 'center',
      opacity: s, transform: `translateY(${(1 - s) * 30}px)`, lineHeight: 1.3,
      direction: isRtl(text) ? 'rtl' : 'ltr',
    }}>
      {text}
    </div>
  );
};

const Heading = ({ text, p }) => (
  <div style={{ marginBottom: 60, width: '100%' }}>
    <Words text={text} size={fitSize(text, 84, 56, 1.4)} color={p.text} accent={p.accent} />
  </div>
);

// ── Scenes ───────────────────────────────────────────────────────────
const TitleScene = ({ s, p }) => (
  <>
    <Emoji char={s.emoji} />
    <Words text={s.title} size={fitSize(s.title, 112, 64, 2)} color={p.text} accent={p.accent} highlight={s.highlight} delay={4} />
    <Sub text={s.subtitle} p={p} />
  </>
);

const BigTextScene = ({ s, p }) => (
  <>
    <Emoji char={s.emoji} size={180} />
    <Words text={s.title} size={fitSize(s.title, 120, 62, 1.8)} color={p.text} accent={p.accent} highlight={s.highlight} stagger={4} />
  </>
);

const ListScene = ({ s, p, numbered }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const items = (s.items || []).slice(0, 4);
  return (
    <>
      <Heading text={s.heading} p={p} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 34, width: '100%' }}>
        {items.map((item, i) => {
          const e = spring({ frame: frame - 10 - i * 9, fps, config: { damping: 14 } });
          const label = typeof item === 'string' ? item : item.text;
          const icon = typeof item === 'string' ? null : item.emoji;
          return (
            <div key={i} style={{
              display: 'flex', alignItems: 'center', gap: 34, padding: '34px 40px',
              borderRadius: 36, background: p.card, border: `2px solid ${p.accent}33`,
              opacity: e, transform: `translateX(${(1 - e) * (i % 2 ? 160 : -160)}px)`,
              direction: isRtl(label) ? 'rtl' : 'ltr',
            }}>
              <div style={{
                minWidth: 92, height: 92, borderRadius: 28, display: 'flex', alignItems: 'center', justifyContent: 'center',
                background: numbered ? p.accent : 'transparent', color: p.bg1, fontWeight: 900, fontSize: 50,
                fontFamily: icon ? EMOJI_FONT : FONT,
              }}>
                {icon ? <span style={{ fontSize: 64 }}>{icon}</span> : numbered ? i + 1 : <span style={{ color: p.accent, fontSize: 64 }}>✓</span>}
              </div>
              <div style={{ fontSize: fitSize(label, 54, 38, 0.8), fontWeight: 700, color: p.text, lineHeight: 1.2 }}>{label}</div>
            </div>
          );
        })}
      </div>
    </>
  );
};

function splitNumber(value) {
  const m = String(value || '').match(/^(\D*)([\d.,]+)(.*)$/);
  if (!m) return null;
  const num = Number(m[2].replace(/,/g, ''));
  if (!Number.isFinite(num)) return null;
  return { prefix: m[1], num, suffix: m[3], decimals: (m[2].split('.')[1] || '').length, grouped: m[2].includes(',') };
}

const StatScene = ({ s, p }) => {
  const frame = useCurrentFrame();
  const parts = splitNumber(s.value);
  const t = interpolate(frame, [6, 40], [0, 1], { ...clamp, easing: Easing.out(Easing.cubic) });
  let shown = s.value;
  if (parts) {
    const n = parts.num * t;
    const fixed = n.toFixed(parts.decimals);
    shown = parts.prefix + (parts.grouped ? Number(fixed).toLocaleString('en-US', { minimumFractionDigits: parts.decimals }) : fixed) + parts.suffix;
  }
  const pct = parts && parts.suffix.trim().startsWith('%') ? Math.min(100, parts.num) : null;
  const R = 300;
  const C = 2 * Math.PI * R;
  const pop = useEnter(0, 10);
  return (
    <>
      <div style={{ position: 'relative', width: 2 * R + 60, height: 2 * R + 60, display: 'flex', alignItems: 'center', justifyContent: 'center', transform: `scale(${pop})` }}>
        <svg width={2 * R + 60} height={2 * R + 60} style={{ position: 'absolute', transform: 'rotate(-90deg)' }}>
          <circle cx={R + 30} cy={R + 30} r={R} stroke={p.card} strokeWidth={34} fill="none" />
          <circle
            cx={R + 30} cy={R + 30} r={R} stroke={p.accent} strokeWidth={34} fill="none" strokeLinecap="round"
            strokeDasharray={C} strokeDashoffset={C * (1 - (pct ?? 100) / 100 * t)}
          />
        </svg>
        <div style={{ textAlign: 'center' }}>
          {s.emoji ? <div style={{ fontFamily: EMOJI_FONT, fontSize: 110 }}>{s.emoji}</div> : null}
          <div style={{ fontSize: fitSize(shown, 170, 90, 9), fontWeight: 900, color: p.text, letterSpacing: -2 }}>{shown}</div>
        </div>
      </div>
      <Sub text={s.label} p={p} size={56} delay={18} />
    </>
  );
};

const CompareScene = ({ s, p }) => {
  const sides = [s.left || {}, s.right || {}];
  const vs = useEnter(16, 8);
  return (
    <>
      {s.heading ? <Heading text={s.heading} p={p} /> : null}
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: '100%', gap: 0 }}>
        {sides.map((side, i) => <CompareCard key={i} side={side} p={p} i={i} />).reduce((acc, card, i) => (
          i === 0 ? [card] : [...acc, (
            <div key="vs" style={{
              margin: '-30px 0', zIndex: 2, width: 150, height: 150, borderRadius: 75, background: p.accent2,
              color: p.bg1, fontWeight: 900, fontSize: 56, display: 'flex', alignItems: 'center', justifyContent: 'center',
              transform: `scale(${vs}) rotate(${(1 - vs) * 90}deg)`,
            }}>VS</div>
          ), card]
        ), [])}
      </div>
    </>
  );
};

const CompareCard = ({ side, p, i }) => {
  const e = useEnter(4 + i * 8);
  const good = i === 1;
  return (
    <div style={{
      width: '100%', padding: '56px 48px', borderRadius: 44, display: 'flex', alignItems: 'center', gap: 40,
      background: good ? `${p.accent}33` : p.card, border: `3px solid ${good ? p.accent : 'transparent'}`,
      opacity: e, transform: `translateY(${(1 - e) * (i ? 120 : -120)}px)`,
      direction: isRtl(side.label) ? 'rtl' : 'ltr',
    }}>
      <div style={{ fontFamily: EMOJI_FONT, fontSize: 130 }}>{side.emoji || (good ? '✅' : '❌')}</div>
      <div>
        <div style={{ fontSize: fitSize(side.label, 64, 42, 1), fontWeight: 800, color: p.text }}>{side.label}</div>
        {side.detail ? <div style={{ fontSize: 40, color: p.muted, marginTop: 10 }}>{side.detail}</div> : null}
      </div>
    </div>
  );
};

const ChartScene = ({ s, p }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const bars = (s.bars || []).slice(0, 5).map((b) => ({ label: String(b.label || ''), value: Number(b.value) || 0 }));
  const max = Math.max(1, ...bars.map((b) => b.value));
  return (
    <>
      <Heading text={s.heading} p={p} />
      <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'center', gap: 36, height: 900, width: '100%' }}>
        {bars.map((b, i) => {
          const g = spring({ frame: frame - 8 - i * 6, fps, config: { damping: 18, overshootClamping: true } });
          const h = (b.value / max) * 720 * g;
          return (
            <div key={i} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-end', height: '100%' }}>
              <div style={{ fontSize: 44, fontWeight: 800, color: p.text, opacity: g, marginBottom: 14 }}>{(g >= 0.999 ? b.value : Math.round(b.value * g)).toLocaleString('en-US')}</div>
              <div style={{
                width: '100%', height: h, borderRadius: '28px 28px 8px 8px',
                background: i === bars.length - 1 ? `linear-gradient(${p.accent2}, ${p.accent})` : p.card,
                border: `2px solid ${p.accent}55`,
              }} />
              <div style={{ fontSize: 36, color: p.muted, marginTop: 18, textAlign: 'center', fontWeight: 600 }}>{b.label}</div>
            </div>
          );
        })}
      </div>
    </>
  );
};

const CtaScene = ({ s, p }) => {
  const frame = useCurrentFrame();
  const pulse = 1 + Math.sin(frame / 6) * 0.03;
  const e = useEnter(20, 10);
  return (
    <>
      <Emoji char={s.emoji} size={200} />
      <Words text={s.title} size={fitSize(s.title, 104, 62, 1.8)} color={p.text} accent={p.accent} highlight={s.highlight} delay={4} />
      {s.subtitle ? (
        <div style={{
          marginTop: 70, padding: '34px 70px', borderRadius: 999, background: p.accent, color: p.bg1,
          fontSize: fitSize(s.subtitle, 52, 36, 0.8), fontWeight: 800, textAlign: 'center',
          transform: `scale(${e * pulse})`, boxShadow: `0 20px 80px ${p.accent}88`,
        }}>
          {s.subtitle}
        </div>
      ) : null}
    </>
  );
};

const SCENES = {
  title: TitleScene,
  bigtext: BigTextScene,
  bullets: (props) => <ListScene {...props} numbered={false} />,
  steps: (props) => <ListScene {...props} numbered />,
  stat: StatScene,
  compare: CompareScene,
  chart: ChartScene,
  cta: CtaScene,
};

// Thin progress segments at the top, one per scene.
const Progress = ({ plan, p }) => {
  const frame = useCurrentFrame();
  return (
    <div style={{ position: 'absolute', top: 90, left: 90, right: 90, display: 'flex', gap: 14 }}>
      {plan.scenes.map((s, i) => {
        const fill = interpolate(frame, [s.from, s.from + s.frames], [0, 1], clamp);
        return (
          <div key={i} style={{ flex: 1, height: 10, borderRadius: 5, background: p.card, overflow: 'hidden' }}>
            <div style={{ width: `${fill * 100}%`, height: '100%', background: p.accent }} />
          </div>
        );
      })}
    </div>
  );
};

// plan: { seconds, palette, scenes: [{ type, ..., from, frames, audio?, audioRate? }] }
// `from`/`frames` are filled in by the server (see server/plan.mjs layoutScenes).
export const Explainer = ({ plan }) => {
  const p = PALETTES[plan.palette] || PALETTES.violet;
  const scenes = plan.scenes[0]?.frames ? plan.scenes : layoutEvenly(plan);
  const laid = { ...plan, scenes };
  return (
    <AbsoluteFill style={{ fontFamily: FONT }}>
      <Background p={p} />
      {scenes.map((s, i) => {
        const Scene = SCENES[s.type] || BigTextScene;
        return (
          <Sequence key={i} from={s.from} durationInFrames={s.frames} name={`${i}-${s.type}`}>
            <SceneFrame duration={s.frames}>
              <Scene s={s} p={p} />
            </SceneFrame>
            {s.audio ? <Audio src={staticFile(s.audio)} playbackRate={s.audioRate || 1} /> : null}
          </Sequence>
        );
      })}
      {scenes.length > 1 ? <Progress plan={laid} p={p} /> : null}
    </AbsoluteFill>
  );
};

function layoutEvenly(plan) {
  const total = Math.round((plan.seconds || 8) * FPS);
  const n = plan.scenes.length || 1;
  let from = 0;
  return plan.scenes.map((s, i) => {
    const frames = i === n - 1 ? total - from : Math.round(total / n);
    const out = { ...s, from, frames };
    from += frames;
    return out;
  });
}
