// R107: import the old Google Sheets P&L — committed seed, pasted TSV (copy the
// tab in Google Sheets → paste), or a live read with the service account.
// Only hand-entered inputs are imported; formula columns are recomputed.
import { SEED_VERSION, SHEET_SEED } from './seed.js';

const MONTHS = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
const pad = (n) => String(n).padStart(2, '0');

export function parseMoney(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s || s.startsWith('#')) return null;
  const neg = /^-|^\(.*\)$/.test(s);
  const n = Number(s.replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(n) || !/[0-9]/.test(s)) return null;
  return neg ? -n : n;
}

/** 'DEC 26' → '2026-12' */
export function tabToMonth(tab) {
  const m = String(tab || '').trim().toUpperCase().match(/^([A-Z]{3})[A-Z]*\s+'?(\d{2,4})$/);
  if (!m || !MONTHS[m[1]]) return null;
  const y = m[2].length === 2 ? 2000 + Number(m[2]) : Number(m[2]);
  return `${y}-${pad(MONTHS[m[1]])}`;
}

function cellDate(text, month) {
  const m = String(text || '').trim().match(/^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})$/);
  if (!m) return null;
  const mon = MONTHS[m[1].toUpperCase()];
  if (!mon) return null;
  const [y, mm] = month.split('-').map(Number);
  // Weekly blocks can spill into the neighbouring month (Sep 28 in the Oct tab).
  let year = y;
  if (mm === 1 && mon === 12) year = y - 1;
  if (mm === 12 && mon === 1) year = y + 1;
  return `${year}-${pad(mon)}-${pad(Number(m[2]))}`;
}

/** Tab-separated text (copied from Google Sheets) → 2-D values. */
export function tsvToValues(text) {
  return String(text || '').replace(/\r/g, '').split('\n').map((line) => line.split('\t'));
}

const HEAD = {
  revenue: ['REVENUE'],
  refunds: ['REFUNDS'],
  gads_ads: ['GADS CAD', 'GOOGLE AD', 'GOOGLE ADS'],
  shop_rev: ['SHOP REV'],
  shop_ads: ['SHOP ADS'],
  topup: ['COGS TOP UP', 'BUCKY'],
  cpc_ads: ['CPC CAD'],
  action: ['ACTION'],
};

/**
 * Parse a month tab. Returns { month, fx, rows: [{date, revenue, ...}] }.
 * Daily rows win; the weekly grid fills days the daily table left blank.
 */
export function parseSheetValues(values, month) {
  const rows = new Map();
  const up = (c) => String(c ?? '').trim().toUpperCase();
  let fx = null;
  // FX: a label cell "CAD TO USD" / "CAD TO GBP" with the rate right below it.
  for (let i = 0; i < values.length && fx == null; i++) {
    const row = values[i] || [];
    for (let j = 0; j < row.length; j++) {
      if (/^CAD TO [A-Z]{3}$/.test(up(row[j]))) {
        const n = parseMoney(values[i + 1]?.[j]);
        if (n > 0 && n < 5) { fx = n; break; }
      }
    }
  }
  // Daily table.
  const hi = values.findIndex((r) => (r || []).map(up).includes('REVENUE') && up(r?.[1]) === 'DATE');
  if (hi >= 0) {
    const head = values[hi].map(up);
    const col = {};
    for (const [k, names] of Object.entries(HEAD)) col[k] = head.findIndex((h) => names.includes(h));
    for (let i = hi + 1; i < values.length; i++) {
      const r = values[i] || [];
      const date = cellDate(r[1], month);
      if (!date) { if (up(r[0]) && !/^(MON|TUE|TUES|WED|THU|THURS|FRI|SAT|SUN)$/.test(up(r[0]))) break; continue; }
      if (date.slice(0, 7) !== month) continue;
      const rec = { date };
      for (const k of Object.keys(HEAD)) {
        if (col[k] < 0) continue;
        rec[k] = k === 'action' ? String(r[col[k]] ?? '').trim() : parseMoney(r[col[k]]);
      }
      if (['revenue', 'refunds', 'gads_ads', 'shop_rev', 'shop_ads', 'topup'].some((k) => rec[k] != null) || rec.action) rows.set(date, rec);
    }
  }
  // Weekly grid: a row with "WEEK n", dates across, then REVENUE / ADS (CAD) / ACTION rows.
  for (let i = 0; i < values.length; i++) {
    const r = values[i] || [];
    const wcol = r.findIndex((c) => /^WEEK \d+$/.test(up(c)));
    if (wcol < 0) continue;
    const dates = [];
    for (let j = wcol + 1; j < wcol + 8; j++) dates.push([j, cellDate(r[j], month)]);
    for (let k = i + 1; k < Math.min(values.length, i + 7); k++) {
      const lab = up(values[k]?.[wcol]);
      const field = lab === 'REVENUE' ? 'revenue' : lab === 'ADS (CAD)' ? 'gads_ads' : lab === 'ACTION' ? 'action' : null;
      if (!field) { if (/^WEEK \d+$/.test(lab)) break; continue; }
      for (const [j, date] of dates) {
        if (!date || date.slice(0, 7) !== month) continue;
        const raw = values[k]?.[j];
        const val = field === 'action' ? String(raw ?? '').trim() : parseMoney(raw);
        if (val == null || val === '') continue;
        const rec = rows.get(date) || { date };
        if (rec[field] == null || rec[field] === '') rec[field] = val;
        rows.set(date, rec);
      }
    }
  }
  return { month, fx, rows: [...rows.values()].sort((a, b) => a.date.localeCompare(b.date)) };
}

/** "130>160" → budget change; anything else → note. */
export function parseAction(text) {
  const t = String(text || '').trim();
  const m = t.match(/^\$?(\d+(?:\.\d+)?)\s*>\s*\$?(\d+(?:\.\d+)?)$/);
  if (m) return { kind: 'budget', from_value: Number(m[1]), to_value: Number(m[2]), note: '' };
  if (/^paus/i.test(t)) return { kind: 'pause', note: t };
  if (/^restart/i.test(t)) return { kind: 'enable', note: t };
  return { kind: 'note', note: t };
}

/**
 * Replace one store/month of imported sheet data (inputs, top-ups, actions).
 * opts: { fx, topupShared, topupCurrency, source }
 */
export function writeImport(db, slug, month, rows, opts = {}) {
  const { fx = null, topupShared = false, topupCurrency = 'USD', source = 'sheet' } = opts;
  const now = new Date().toISOString();
  const like = `${month}%`;
  let cells = 0; let topups = 0; let actions = 0;
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM pnl_desk_import WHERE store_slug = ? AND date LIKE ? AND source = ?').run(slug, like, source);
    db.prepare('DELETE FROM pnl_cogs_topups WHERE store_slug = ? AND date LIKE ? AND source = ?').run(slug, like, source);
    db.prepare('DELETE FROM pnl_change_log WHERE store_slug = ? AND date LIKE ? AND source = ?').run(slug, like, source);
    const ins = db.prepare('INSERT OR REPLACE INTO pnl_desk_import (store_slug, date, field, value, text, source, imported_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const top = db.prepare('INSERT INTO pnl_cogs_topups (store_slug, date, amount, currency, shared, note, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const log = db.prepare(`INSERT INTO pnl_change_log (store_slug, date, channel, kind, campaign, from_value, to_value, note, author, source, changed_at, created_at)
      VALUES (?, ?, 'google', ?, '', ?, ?, ?, 'sheet', ?, ?, ?)`);
    for (const r of rows) {
      for (const k of ['revenue', 'refunds', 'gads_ads', 'shop_rev', 'shop_ads', 'cpc_ads']) {
        if (r[k] == null) continue;
        ins.run(slug, r.date, k, r[k], '', source, now); cells += 1;
      }
      if (fx != null && (r.gads_ads != null || r.revenue != null)) ins.run(slug, r.date, 'fx', fx, '', source, now);
      if (r.topup != null && r.topup > 0) { top.run(slug, r.date, r.topup, topupCurrency, topupShared ? 1 : 0, 'BuckyDrop top-up (sheet)', source, now); topups += 1; }
      if (r.action) {
        const a = parseAction(r.action);
        log.run(slug, r.date, a.kind, a.from_value ?? null, a.to_value ?? null, a.note, source, `${r.date}T12:00:00`, now); actions += 1;
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { store: slug, month, days: rows.length, cells, topups, actions };
}

function stateGet(db, key) { try { return db.prepare('SELECT value FROM pnl_desk_state WHERE key = ?').get(key)?.value ?? null; } catch { return null; } }
function stateSet(db, key, value) { db.prepare('INSERT OR REPLACE INTO pnl_desk_state (key, value, updated_at) VALUES (?, ?, ?)').run(key, value, new Date().toISOString()); }

/** Import the committed seed once (or again with force). Never throws. */
export function importSeed(db, { force = false, stores = null } = {}) {
  const key = `seed:${SEED_VERSION}`;
  if (!force && stateGet(db, key)) return { status: 'done_already' };
  const out = [];
  try {
    for (const [slug, seed] of Object.entries(SHEET_SEED)) {
      if (stores && !stores.includes(slug)) continue;
      const byMonth = new Map();
      for (const d of seed.days) {
        const m = d.date.slice(0, 7);
        if (!byMonth.has(m)) byMonth.set(m, []);
        byMonth.get(m).push(d);
      }
      for (const [month, rows] of byMonth) {
        out.push(writeImport(db, slug, month, rows, { fx: seed.fx[month] ?? null, topupShared: seed.topupShared.includes(month), topupCurrency: 'USD' }));
      }
    }
    stateSet(db, key, new Date().toISOString());
    return { status: 'ok', months: out };
  } catch (err) {
    return { status: 'error', error: String(err?.message || err).slice(0, 200) };
  }
}
