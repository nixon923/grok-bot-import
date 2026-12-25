// R110 Bank of Canada rates. The company's books are in CAD and use the Bank of
// Canada monthly average (and the month-end rate to revalue USD balances), so
// the books bridge converts with these, not the ECB rates the desk uses for
// display. Valet API, one call per day at most; stored in pnl_fx_boc.
// Missing rates fall back to the ECB month average, and the answer says so.
import { fxRate } from './fx.js';

const VALET = 'https://www.bankofcanada.ca/valet/observations';
export const BOC_CURRENCIES = ['USD', 'GBP', 'EUR', 'CNY', 'AUD'];
export const BOC_START = '2025-08-01';

/** Pure: Valet JSON → [{ date, currency, cad }]. */
export function parseValet(json) {
  const out = [];
  for (const o of json?.observations || []) {
    for (const [k, v] of Object.entries(o)) {
      const mm = /^FX([A-Z]{3})CAD$/.exec(k);
      const rate = parseFloat(v?.v);
      if (mm && o.d && Number.isFinite(rate) && rate > 0) out.push({ date: o.d, currency: mm[1], cad: rate });
    }
  }
  return out;
}

function stateGet(db) {
  try { const r = db.prepare("SELECT value FROM pnl_desk_state WHERE key = 'boc:last'").get(); return r?.value || ''; } catch { return ''; }
}

// Stores refresh side by side: one Bank of Canada read serves them all.
const inflight = new WeakMap();

/**
 * Fill pnl_fx_boc through `to` (default today). Skips when already fetched today
 * unless force. opts: { fetchImpl, today, force }. Returns { status, rows }.
 */
export function ensureBocRates(db, opts = {}) {
  const today = opts.today || new Date().toISOString().slice(0, 10);
  if (!opts.force && stateGet(db) === today) return Promise.resolve({ status: 'fresh', rows: 0 });
  const key = `${today}|${opts.force ? 1 : 0}`;
  let run = inflight.get(db)?.[key];
  if (run) return run;
  run = readBocRates(db, { ...opts, today }).finally(() => { delete inflight.get(db)?.[key]; });
  inflight.set(db, { ...(inflight.get(db) || {}), [key]: run });
  return run;
}

async function readBocRates(db, { fetchImpl = fetch, today, force = false } = {}) {
  let start = BOC_START;
  try {
    const r = db.prepare('SELECT MAX(date) d FROM pnl_fx_boc').get();
    if (r?.d) { const d = new Date(`${r.d}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - 7); start = d.toISOString().slice(0, 10); }
  } catch { /* first run */ }
  const series = BOC_CURRENCIES.map((c) => `FX${c}CAD`).join(',');
  const res = await fetchImpl(`${VALET}/${series}/json?start_date=${start}&end_date=${today}`);
  if (!res.ok) throw new Error(`Bank of Canada returned ${res.status}`);
  const rows = parseValet(await res.json());
  const now = new Date().toISOString();
  const up = db.prepare('INSERT OR REPLACE INTO pnl_fx_boc (date, currency, cad, fetched_at) VALUES (?, ?, ?, ?)');
  db.exec('BEGIN');
  try { for (const r of rows) up.run(r.date, r.currency, r.cad, now); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
  db.prepare("INSERT OR REPLACE INTO pnl_desk_state (key, value, updated_at) VALUES ('boc:last', ?, ?)").run(today, now);
  return { status: 'ok', rows: rows.length };
}

const r6 = (n) => Math.round(n * 1e6) / 1e6;

/**
 * CAD per 1 unit of `currency` for a month (YYYY-MM): the Bank of Canada monthly
 * average of daily rates. Returns { rate, source: 'boc' | 'ecb_fallback', days }.
 */
export function cadRateMonth(db, currency, month) {
  const cur = String(currency || '').toUpperCase();
  if (cur === 'CAD') return { rate: 1, source: 'boc', days: 0 };
  try {
    const r = db.prepare('SELECT AVG(cad) a, COUNT(*) n FROM pnl_fx_boc WHERE currency = ? AND date LIKE ?').get(cur, `${month}%`);
    if (r?.a > 0) return { rate: r6(r.a), source: 'boc', days: r.n };
  } catch { /* no table */ }
  return { rate: r6(fxRate(db, cur, 'CAD', month)), source: 'ecb_fallback', days: 0 };
}

/** CAD per 1 unit on a day: that day's BoC rate, or the latest one before it (weekends, holidays). */
export function cadRateOn(db, currency, date) {
  const cur = String(currency || '').toUpperCase();
  if (cur === 'CAD') return { rate: 1, source: 'boc', date };
  try {
    const r = db.prepare('SELECT date, cad FROM pnl_fx_boc WHERE currency = ? AND date <= ? ORDER BY date DESC LIMIT 1').get(cur, date);
    if (r?.cad > 0) return { rate: r.cad, source: 'boc', date: r.date };
  } catch { /* no table */ }
  return { rate: r6(fxRate(db, cur, 'CAD', date.slice(0, 7))), source: 'ecb_fallback', date };
}
