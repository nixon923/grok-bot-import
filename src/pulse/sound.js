// Cash-register "cha-ching", made with Web Audio (no sound files to ship).
let ctx = null;

function audio() {
  if (typeof window === 'undefined') return null;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!ctx) ctx = new AC();
  return ctx;
}

/** Call from a click/tap: browsers only allow sound after a user gesture. */
export async function unlockSound() {
  const c = audio();
  if (!c) return false;
  try { if (c.state !== 'running') await c.resume(); } catch { /* ignore */ }
  return c.state === 'running';
}

export function soundReady() {
  return Boolean(ctx && ctx.state === 'running');
}

function bell(c, t, freq, gain, dur) {
  // A bright bell: base partial plus inharmonic overtones, fast attack, long ring.
  for (const [mult, g] of [[1, 1], [2.76, 0.45], [5.4, 0.25], [8.9, 0.12]]) {
    const o = c.createOscillator();
    const v = c.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(freq * mult, t);
    v.gain.setValueAtTime(0.0001, t);
    v.gain.exponentialRampToValueAtTime(gain * g, t + 0.006);
    v.gain.exponentialRampToValueAtTime(0.0001, t + dur / mult ** 0.4);
    o.connect(v).connect(c.destination);
    o.start(t);
    o.stop(t + dur + 0.05);
  }
}

function clack(c, t) {
  // Short noise burst = the drawer / lever.
  const len = Math.floor(c.sampleRate * 0.05);
  const buf = c.createBuffer(1, len, c.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 3;
  const src = c.createBufferSource();
  const f = c.createBiquadFilter();
  const v = c.createGain();
  f.type = 'bandpass';
  f.frequency.value = 2400;
  v.gain.value = 0.35;
  src.buffer = buf;
  src.connect(f).connect(v).connect(c.destination);
  src.start(t);
}

function coins(c, t) {
  for (let i = 0; i < 7; i++) bell(c, t + i * 0.035 + Math.random() * 0.02, 2600 + Math.random() * 1800, 0.05, 0.25);
}

/** "Cha" (lever) + "ching" (two bells) + a few coins. Bigger orders ring a little longer. */
export function playChaChing({ volume = 0.6, big = false } = {}) {
  const c = audio();
  if (!c || c.state !== 'running') return false;
  const t = c.currentTime + 0.02;
  const master = Math.max(0, Math.min(1, volume));
  clack(c, t);
  bell(c, t + 0.09, 1568, 0.35 * master, 1.1); // G6
  bell(c, t + 0.2, 2093, 0.42 * master, big ? 2.2 : 1.5); // C7
  coins(c, t + 0.22);
  return true;
}

/** A rising arpeggio for milestones. */
export function playFanfare(volume = 0.6) {
  const c = audio();
  if (!c || c.state !== 'running') return false;
  const t = c.currentTime + 0.02;
  [1047, 1319, 1568, 2093].forEach((f, i) => bell(c, t + i * 0.12, f, 0.3 * volume, 1.4));
  return true;
}
