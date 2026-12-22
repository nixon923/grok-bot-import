// R107 PNL desk — DB loader. Reads only SQLite (snapshots, imports, overrides,
// invoices, top-ups, change log). Never calls Composio, Google, Shopify or Meta.
import { getStoreConfig, getStores } from '../config.js';
import { getAccount } from '../../ads/sync.js';
import { dayInZone } from '../../ads/shopify.js';
import { readSnapshots, latestSyncedAt } from '../../metrics/snapshots.js';
import { getSettings } from './settings.js';
import { addDays, buildMonth, monthDays, resolveDay, weekRange } from './grid.js';

const GBP_USD_FALLBACK = 1.27;

function tableOk(db, name) {
  try { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)); } catch { return false; }
}

export function storeMeta(db, slug) {
  const cfg = getStoreConfig(slug, db);
  let account = null;
  try { account = getAccount(db, slug); } catch { account = null; }
  let name = slug;
  try { name = db.prepare('SELECT name FROM stores WHERE slug = ?').get(slug)?.name || slug; } catch { /* seed-only */ }
  return {
    slug,
    name,
    currency: cfg.currency,
    shop_tz: cfg.timezone || 'UTC',
    ads_tz: account?.ads_time_zone || null,
    ads_currency: account?.ads_currency || 'CAD',
    ads_account: account?.customer_id ? String(account.customer_id) : null,
  };
}

export function listDeskStores(db) {
  return getStores(db).map((s) => {
    try { return storeMeta(db, s.slug); } catch { return null; }
  }).filter(Boolean);
}

/** Change-log entries → short sheet-style ACTION text ("130>160"). */
export function actionText(e) {
  const fmt = (n) => (Number.isInteger(Number(n)) ? String(Number(n)) : Number(n).toFixed(2));
  const camp = e.campaign ? `${e.campaign}: ` : '';
  if (e.kind === 'budget' && e.from_value != null && e.to_value != null) return `${camp}${fmt(e.from_value)}>${fmt(e.to_value)}`;
  if (e.kind === 'troas' && e.to_value != null) return `${camp}tROAS ${e.from_value != null ? `${fmt(e.from_value)}>` : ''}${fmt(e.to_value)}`;
  if (e.kind === 'pause') return `${camp}${e.source === 'sheet' && e.note ? e.note : 'PAUSED'}`;
  if (e.kind === 'enable') return `${camp}${e.source === 'sheet' && e.note ? e.note : 'ON'}`;
  return `${camp}${e.note || e.kind}`.trim();
}

function rowsBy(db, sql, args, key = 'date') {
  const out = new Map();
  try {
    for (const r of db.prepare(sql).all(...args)) {
      const k = r[key];
      if (!out.has(k)) out.set(k, []);
      out.get(k).push(r);
    }
  } catch { /* table missing */ }
  return out;
}

/** USD per 1 unit of store currency for a month (avg of snapshot rates, else fx_daily, else fallback). */
function usdPerStore(db, slug, currency, month) {
  if (currency === 'USD') return 1;
  try {
    const r = db.prepare(`SELECT AVG(usd_fx_rate) r FROM metrics_daily_snapshot WHERE store_slug = ? AND date LIKE ? AND usd_fx_rate > 0`).get(slug, `${month}%`);
    if (r?.r > 0) return r.r;
  } catch { /* none */ }
  try {
    const r = db.prepare(`SELECT AVG(rate) r FROM fx_daily WHERE base = ? AND quote = 'USD' AND date LIKE ?`).get(currency, `${month}%`);
    if (r?.r > 0) return r.r;
  } catch { /* none */ }
  return currency === 'GBP' ? GBP_USD_FALLBACK : 1;
}

/** Load raw inputs per date (no top-up %, filled later). */
function loadInputs(db, slug, from, to, settings) {
  const meta = storeMeta(db, slug);
  const inputs = new Map();
  const get = (d) => { if (!inputs.has(d)) inputs.set(d, { manual: {}, actions: [] }); return inputs.get(d); };

  for (const s of readSnapshots(db, slug, from, to)) get(s.date).live = s;
  for (const [d, rows] of rowsBy(db, 'SELECT date, field, value, text FROM pnl_desk_import WHERE store_slug = ? AND date BETWEEN ? AND ?', [slug, from, to])) {
    const sheet = {};
    for (const r of rows) {
      if (r.field === 'fx') get(d).sheetFx = r.value;
      else sheet[r.field] = r.value;
    }
    if (Object.keys(sheet).length) get(d).sheet = sheet;
  }
  for (const [d, rows] of rowsBy(db, 'SELECT date, field, value FROM pnl_desk_overrides WHERE store_slug = ? AND date BETWEEN ? AND ?', [slug, from, to])) {
    for (const r of rows) get(d).manual[r.field] = r.value;
  }
  try {
    for (const r of db.prepare(`SELECT date, spend_ads, clicks FROM pnl_ads_shopday WHERE store_slug = ? AND channel = 'google' AND date BETWEEN ? AND ? AND complete = 1`).all(slug, from, to)) {
      get(r.date).adsShop = r;
    }
  } catch { /* none */ }
  for (const [d, rows] of rowsBy(db, 'SELECT * FROM pnl_change_log WHERE store_slug = ? AND date BETWEEN ? AND ? ORDER BY changed_at, id', [slug, from, to])) {
    get(d).actions = rows.map(actionText);
  }

  // Invoices: coverage by period (or by line dates when no period) + exact COGS per order day.
  const invoices = tableOk(db, 'pnl_cogs_invoices') ? db.prepare('SELECT * FROM pnl_cogs_invoices WHERE store_slug = ?').all(slug) : [];
  const lineByDay = new Map();
  const lineDays = new Map();
  if (invoices.length) {
    for (const l of db.prepare("SELECT invoice_id, order_date, amount_store FROM pnl_cogs_invoice_lines WHERE store_slug = ? AND order_date != ''").all(slug)) {
      lineByDay.set(l.order_date, (lineByDay.get(l.order_date) || 0) + Number(l.amount_store || 0));
      if (!lineDays.has(l.invoice_id)) lineDays.set(l.invoice_id, new Set());
      lineDays.get(l.invoice_id).add(l.order_date);
    }
  }
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const covered = invoices.some((inv) => (inv.period_from && inv.period_to
      ? d >= inv.period_from && d <= inv.period_to
      : lineDays.get(inv.id)?.has(d)));
    if (covered) get(d).invoice = { covered: true, cogs: Math.round((lineByDay.get(d) || 0) * 100) / 100 };
  }
  return { inputs, meta };
}

/** Month gross (Revenue + Shop) in store currency, without COGS. */
function monthGross(db, slug, month) {
  const days = monthDays(month);
  const settings = getSettings(db, slug);
  const { inputs } = loadInputs(db, slug, days[0], days[days.length - 1], settings);
  let s = 0;
  for (const d of days) {
    const r = resolveDay(d, inputs.get(d) || {}, settings);
    s += (Number(r.v.revenue) || 0) + (Number(r.v.shop_rev) || 0);
  }
  return s;
}

/**
 * COGS % from legacy top-ups for each month touched. Own top-ups count fully;
 * 'shared' top-ups of any store in the same pool are split by USD gross share.
 * Returns Map(month → { pct, amount_store, share, topups: [...] }).
 */
export function topupMonthPct(db, slug, months, settings, meta) {
  const out = new Map();
  if (!tableOk(db, 'pnl_cogs_topups')) return out;
  const pool = settings.topup_pool || '';
  const poolStores = pool
    ? listDeskStores(db).map((s) => s.slug).filter((s) => getSettings(db, s).topup_pool === pool)
    : [slug];
  if (!poolStores.includes(slug)) poolStores.push(slug);
  for (const month of months) {
    const rows = db.prepare(`SELECT * FROM pnl_cogs_topups WHERE date LIKE ? AND store_slug IN (${poolStores.map(() => '?').join(',')})`).all(`${month}%`, ...poolStores);
    const own = rows.filter((r) => r.store_slug === slug && !r.shared);
    const shared = rows.filter((r) => r.shared);
    if (!own.length && !shared.length) continue;
    const rate = usdPerStore(db, slug, meta.currency, month); // USD per store unit
    const toStore = (amt, cur) => (cur === meta.currency ? amt : cur === 'USD' ? amt / rate : amt);
    let amount = own.reduce((s, r) => s + toStore(Number(r.amount), r.currency), 0);
    let share = null;
    const gross = monthGross(db, slug, month);
    if (shared.length) {
      let totalUsd = 0; let mineUsd = 0;
      for (const s of poolStores) {
        const m = storeMeta(db, s);
        const g = s === slug ? gross : monthGross(db, s, month);
        const usd = g * usdPerStore(db, s, m.currency, month);
        totalUsd += usd;
        if (s === slug) mineUsd = usd;
      }
      share = totalUsd > 0 ? mineUsd / totalUsd : 0;
      const sharedUsd = shared.reduce((s, r) => s + (r.currency === 'USD' ? Number(r.amount) : Number(r.amount) * usdPerStore(db, r.store_slug, r.currency, month)), 0);
      amount += (sharedUsd * share) / rate;
    }
    if (gross > 0) out.set(month, { pct: amount / gross, amount_store: Math.round(amount * 100) / 100, share, gross: Math.round(gross * 100) / 100 });
  }
  return out;
}

/** The full month payload for the desk. */
export function buildDeskMonth(db, slug, month, { nowIso = new Date().toISOString() } = {}) {
  const settings = getSettings(db, slug);
  const { from, to } = weekRange(month);
  const { inputs, meta } = loadInputs(db, slug, from, to, settings);
  const months = [...new Set([from.slice(0, 7), month, to.slice(0, 7)])];
  const topups = topupMonthPct(db, slug, months, settings, meta);
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const t = topups.get(d.slice(0, 7));
    if (!t) continue;
    if (settings.invoice_start && d >= settings.invoice_start) continue;
    const inp = inputs.get(d) || { manual: {}, actions: [] };
    inp.topupPct = t.pct;
    inputs.set(d, inp);
  }
  const today = dayInZone(nowIso, meta.shop_tz);
  const out = buildMonth({ month, settings, inputs, today });
  return {
    store: meta,
    settings,
    today,
    topup: topups.get(month) || null,
    synced_at: latestSyncedAt(db, [slug]),
    ...out,
  };
}

/** Months that have any data for a store (for the month picker). */
export function deskMonths(db, slug) {
  const set = new Set();
  const add = (sql) => { try { for (const r of db.prepare(sql).all(slug)) if (r.m) set.add(r.m); } catch { /* none */ } };
  add('SELECT DISTINCT substr(date, 1, 7) m FROM metrics_daily_snapshot WHERE store_slug = ?');
  add('SELECT DISTINCT substr(date, 1, 7) m FROM pnl_desk_import WHERE store_slug = ?');
  add('SELECT DISTINCT substr(date, 1, 7) m FROM pnl_desk_overrides WHERE store_slug = ?');
  return [...set].sort().reverse();
}
