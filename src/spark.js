// Pure sparkline math (no React). Monotone cubic interpolation, no overshoot.

/** values → [{ i, x, y, v }] for numeric entries only. Flat series centred; y inverted. */
export function sparkPoints(values, w = 120, h = 36, pad = 3) {
  const list = Array.isArray(values) ? values : [];
  const n = list.length;
  const idx = [];
  for (let i = 0; i < n; i++) {
    const v = list[i];
    if (v != null && Number.isFinite(Number(v))) idx.push(i);
  }
  if (!idx.length) return [];
  const nums = idx.map((i) => Number(list[i]));
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const span = max - min;
  const inner = Math.max(0, h - pad * 2);
  const wInner = Math.max(0, w - pad * 2);
  return idx.map((i, k) => {
    const x = n > 1 ? pad + (i / (n - 1)) * wInner : w / 2;
    const y = span === 0 ? h / 2 : pad + (1 - (nums[k] - min) / span) * inner;
    return { i, x: round(x), y: round(y), v: nums[k] };
  });
}

const round = (n) => Math.round(n * 100) / 100;

/** points → SVG path (monotone cubic / Fritsch–Carlson). */
export function sparkPath(points) {
  const p = Array.isArray(points) ? points : [];
  if (!p.length) return '';
  if (p.length === 1) return `M${p[0].x} ${p[0].y}`;
  const n = p.length;
  const dx = []; const m = []; const t = new Array(n).fill(0);
  for (let i = 0; i < n - 1; i++) {
    dx[i] = p[i + 1].x - p[i].x || 1e-6;
    m[i] = (p[i + 1].y - p[i].y) / dx[i];
  }
  t[0] = m[0]; t[n - 1] = m[n - 2];
  for (let i = 1; i < n - 1; i++) t[i] = m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (m[i] === 0) { t[i] = 0; t[i + 1] = 0; continue; }
    const a = t[i] / m[i]; const b = t[i + 1] / m[i];
    const s = a * a + b * b;
    if (s > 9) { const k = 3 / Math.sqrt(s); t[i] = k * a * m[i]; t[i + 1] = k * b * m[i]; }
  }
  let d = `M${p[0].x} ${p[0].y}`;
  for (let i = 0; i < n - 1; i++) {
    const c1x = p[i].x + dx[i] / 3;
    const c2x = p[i + 1].x - dx[i] / 3;
    d += `C${round(c1x)} ${round(p[i].y + (t[i] * dx[i]) / 3)} ${round(c2x)} ${round(p[i + 1].y - (t[i + 1] * dx[i]) / 3)} ${p[i + 1].x} ${p[i + 1].y}`;
  }
  return d;
}
