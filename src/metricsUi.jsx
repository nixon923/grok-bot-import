// Shared pieces for the metrics pages (Command Center, Attribution): the range bar and
// the ROAS chip. Styles live in metrics.css.
import { DatePill } from './ui.jsx';
import './metrics.css';

export const RANGES = [['today', 'Today'], ['yesterday', 'Yesterday'], ['3d', '3D'], ['7d', '7D'], ['14d', '14D'], ['30d', '30D'], ['mtd', 'MTD'], ['custom', 'Custom']];
export const RANGE_IDS = RANGES.map(([id]) => id);
const QUICK = ['today', 'yesterday', '7d', '30d', 'mtd'];
const QUICK_LABEL = { today: 'Today', yesterday: 'Yesterday', '7d': '7D', '30d': '30D', mtd: 'MTD' };
const MORE = RANGES.filter(([id]) => !QUICK.includes(id));

/** One tap for the common ranges; 3D, 14D and Custom sit behind "More". */
export function RangeBar({ value, onChange, custom }) {
  return (
    <div className="mx-range">
      <div className="mx-seg" role="radiogroup" aria-label="Date range">
        {QUICK.map((id) => (
          <button key={id} type="button" role="radio" aria-checked={value === id} className={value === id ? 'on' : ''} onClick={() => onChange(id)}>
            {QUICK_LABEL[id]}
          </button>
        ))}
      </div>
      <DatePill className="mx-more" value={value} presets={MORE} onChange={onChange} custom={custom} placeholder="More" />
    </div>
  );
}

// Rule-book bands: ≥2.5 scale · 1.9–2.5 hold · 1.5–1.9 trim zone · <1.5 below break-even.
export function roasBand(v) {
  if (v == null) return 'mut';
  if (v >= 2.5) return 'pos';
  if (v >= 1.9) return '';
  if (v >= 1.5) return 'warn';
  return 'neg';
}
// POAS: profit before ads ÷ ad spend. 1.00 = break-even.
export function poasBand(v) {
  if (v == null) return 'mut';
  if (v >= 1.3) return 'pos';
  if (v >= 1) return '';
  return 'neg';
}
/** ROAS / POAS as a tinted chip. `band` returns pos · '' · warn · neg · mut. */
export function Chip({ value, band, digits = 2, suffix = '' }) {
  const tone = band(value);
  return <span className={`mx-chip ${tone || 'mid'}`}>{value == null ? '—' : `${Number(value).toFixed(digits)}${suffix}`}</span>;
}

/** The reports' clock, by the date picker: "Vancouver time". `clock` comes with every payload. */
export function ClockLabel({ clock }) {
  const label = clock?.label || 'Vancouver time';
  return <span className={`mx-clock${clock?.mode === 'store' ? ' store' : ''}`} title={clock?.mode === 'store' ? `One store on its own Shopify days (${clock.tz}), to match Shopify admin` : `Every store uses the same day: ${clock?.tz || 'America/Vancouver'}. Change it in Settings.`}>{label}</span>;
}

/** Off by default. On = one store in its own Shopify time zone, only to match Shopify admin. */
export function StoreTime({ on, onChange }) {
  return <button type="button" className={`mx-store-time${on ? ' on' : ''}`} aria-pressed={on} title="One store on its own Shopify days, to match Shopify admin" onClick={() => onChange(!on)}>Store time</button>;
}

// Last answer per query, so a page paints at once and then refreshes in the background.
// Only reused the same reporting day, on the same clock, and for a few hours, so "Today" never shows another day.
const mem = new Map();
const PREFIX = 'mx.cache.';
const MAX_AGE = 6 * 3600_000;
const TZ_KEY = 'mx.tz';
let reportTz = 'America/Vancouver';
try { reportTz = localStorage.getItem(TZ_KEY) || reportTz; } catch { /* private mode */ }
/** Remember the reporting zone the server answered with (part of every cache key). */
function noteClock(v) {
  const tz = v?.clock?.mode === 'reporting' ? v.clock.tz : '';
  if (!tz || tz === reportTz) return;
  reportTz = tz;
  try { localStorage.setItem(TZ_KEY, tz); } catch { /* private mode */ }
}
/** Today (YYYY-MM-DD) on the reporting clock. */
export function reportDay() {
  try { return new Date().toLocaleDateString('en-CA', { timeZone: reportTz }); } catch { return new Date().toLocaleDateString('en-CA'); }
}
export function cacheGet(key) {
  let e = mem.get(key);
  if (!e) {
    try { e = JSON.parse(localStorage.getItem(PREFIX + key) || 'null'); } catch { e = null; }
  }
  if (!e || e.tz !== reportTz || e.day !== reportDay() || Date.now() - e.at > MAX_AGE) return null;
  mem.set(key, e);
  return e.v;
}
export function cachePut(key, value) {
  noteClock(value);
  const e = { at: Date.now(), tz: reportTz, day: reportDay(), v: value };
  mem.set(key, e);
  try {
    const text = JSON.stringify(e);
    if (text.length < 400_000) localStorage.setItem(PREFIX + key, text);
  } catch { /* quota or private mode: memory only */ }
}
