// The ONE reporting clock. Every report (Command Center, Attribution, Ads/ROAS, P&L,
// Pulse, widget, MCP) means a calendar day in REPORTING_TZ, for every store.
//
//   getReportingTz(db)   saved setting → REPORTING_TZ env → America/Vancouver
//   dayOf(ts, tz)        UTC timestamp → 'YYYY-MM-DD'
//   dayRange(date, tz)   'YYYY-MM-DD' → { startMs, endMs, start, end } in UTC (end exclusive)
//   clockFor(db, slug…)  the clock of one request: reporting (default) or 'store' time
//
// Store time exists only to reconcile one store with its Shopify admin.
// Zone rules come from the runtime's time zone data, never from a fixed offset.
import { getSetting, setSetting } from '../db.js';

export const DEFAULT_REPORTING_TZ = 'America/Vancouver';
export const REPORTING_TZ_KEY = 'reporting_tz';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

// Intl.DateTimeFormat is slow to build and fast to use: one per zone.
const formats = new Map();
function formatFor(tz) {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    formats.set(tz, f);
  }
  return f;
}

export function isValidTz(tz) {
  if (!tz || typeof tz !== 'string') return false;
  try { formatFor(tz); return true; } catch { return false; }
}

/** REPORTING_TZ from the environment when it is a real zone, else America/Vancouver. */
export function defaultReportingTz(env = process.env) {
  const v = String(env.REPORTING_TZ || '').trim();
  return isValidTz(v) ? v : DEFAULT_REPORTING_TZ;
}

/** The saved setting wins, then the environment, then America/Vancouver. */
export function getReportingTz(db) {
  let saved = '';
  try { saved = db ? String(getSetting(db, REPORTING_TZ_KEY) || '').trim() : ''; } catch { saved = ''; }
  return isValidTz(saved) ? saved : defaultReportingTz();
}

/** Save the reporting time zone ('' = back to the default). Throws on an unknown zone. */
export function setReportingTz(db, tz) {
  const v = String(tz ?? '').trim();
  if (v && !isValidTz(v)) {
    const err = new Error(`Unknown time zone: ${v.slice(0, 60)}`);
    err.status = 400;
    throw err;
  }
  setSetting(db, REPORTING_TZ_KEY, v);
  return getReportingTz(db);
}

function toMs(ts) {
  if (ts instanceof Date) return ts.getTime();
  if (typeof ts === 'number') return ts;
  return Date.parse(ts);
}

/** Wall clock of `ms` in `tz`, expressed as if it were UTC. */
function wallMs(ms, tz) {
  const p = {};
  for (const x of formatFor(tz).formatToParts(new Date(ms))) p[x.type] = x.value;
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
}

/** 'YYYY-MM-DD' of a UTC timestamp (ms, ISO text or Date) in `tz`. '' when it is not a time. */
export function dayOf(ts, tz = defaultReportingTz()) {
  const ms = toMs(ts);
  if (!Number.isFinite(ms)) return '';
  return new Date(wallMs(ms, tz)).toISOString().slice(0, 10);
}

/** Calendar day arithmetic (no zone involved). */
export function shiftDay(date, n) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/** UTC ms of the first instant of `date` in `tz` (also right when midnight does not exist). */
export function dayStart(date, tz = defaultReportingTz()) {
  const target = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(target)) return NaN;
  let ms = target - (wallMs(target, tz) - target);
  const again = target - (wallMs(ms, tz) - ms);
  if (again !== ms) {
    // The offset changes around midnight: keep the earlier instant that is already this day.
    ms = [Math.min(ms, again), Math.max(ms, again)].find((t) => wallMs(t, tz) >= target) ?? Math.max(ms, again);
  }
  return ms;
}

/** The first calendar day in `tz` that starts at or after an instant (a whole day, never part of one). */
export function firstFullDay(ts, tz = defaultReportingTz()) {
  const day = dayOf(ts, tz);
  const ms = typeof ts === 'number' ? ts : Date.parse(ts);
  return !day || dayStart(day, tz) >= ms ? day : shiftDay(day, 1);
}

const ranges = new Map();
/** One calendar day in `tz` as UTC: start inclusive, end exclusive. 23 or 25 h long on DST days. */
export function dayRange(date, tz = defaultReportingTz()) {
  if (!DATE_RE.test(String(date))) throw new Error('date must be YYYY-MM-DD');
  const key = `${tz}|${date}`;
  let r = ranges.get(key);
  if (!r) {
    const startMs = dayStart(date, tz);
    const endMs = dayStart(shiftDay(date, 1), tz);
    r = Object.freeze({ startMs, endMs, start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString() });
    if (ranges.size > 20_000) ranges.clear();
    ranges.set(key, r);
  }
  return r;
}

/** Inclusive calendar range [from, to] in `tz` as UTC: start inclusive, end exclusive. */
export function spanRange(from, to, tz = defaultReportingTz()) {
  const a = dayRange(from, tz);
  const b = dayRange(to, tz);
  return { startMs: a.startMs, endMs: b.endMs, start: a.start, end: b.end };
}

/** True when `date` is the same 23–25 hours in both zones. */
export function sameDay(date, tzA, tzB) {
  if (tzA === tzB) return true;
  const a = dayRange(date, tzA);
  const b = dayRange(date, tzB);
  return a.startMs === b.startMs && a.endMs === b.endMs;
}

/** True when every day of [from, to] is the same hours in both zones. */
export function sameDays(from, to, tzA, tzB) {
  if (tzA === tzB) return true;
  for (let d = from; d <= to; d = shiftDay(d, 1)) if (!sameDay(d, tzA, tzB)) return false;
  return true;
}

/** "Vancouver time" for America/Vancouver. */
export function tzLabel(tz) {
  const city = String(tz || '').split('/').pop().replace(/_/g, ' ');
  return `${city || 'UTC'} time`;
}

/** ?clock=store|reporting. Anything else is the reporting clock. */
export function clockMode(value) {
  return String(value || '').toLowerCase() === 'store' ? 'store' : 'reporting';
}

/** { mode, tz, label } for one store: the reporting zone, or the store's Shopify zone. */
export function clockFor(db, storeTz, mode = 'reporting') {
  const tz = mode === 'store' ? (isValidTz(storeTz) ? storeTz : 'UTC') : getReportingTz(db);
  return { mode, tz, label: mode === 'store' ? `Store time · ${tzLabel(tz).replace(/ time$/, '')}` : tzLabel(tz) };
}

/** Today in the reporting zone. */
export function reportingToday(db, now = Date.now()) {
  return dayOf(now, getReportingTz(db));
}
