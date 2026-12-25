// Live Pulse (R-pulse): a fun, full-screen live sales board.
// Data comes only from what the desk already has — Shopify orders/paid webhooks and the
// daily metric snapshots. No Composio, no Shopify API calls, no AI.
import { listStores } from '../db.js';
import { TO_USD } from '../spy/fx.js';
import { getStoreConfig } from '../pnl/config.js';
import { startOfDayMs } from '../metrics/shopDay.js';
import { centroid } from './geo.js';
import { knownOrders, missingFromSnapshot, orderKey, shopReadAt } from '../metrics/liveOrders.js';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
export const PULSE_WINDOWS = ['today', '24h', '48h'];
export const PULSE_CURRENCIES = ['USD', 'EUR', 'GBP'];

export function ensurePulseSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pulse_orders (
      store_slug TEXT NOT NULL,
      order_id TEXT NOT NULL,
      order_name TEXT NOT NULL DEFAULT '',
      order_ts INTEGER NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT '',
      country_code TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL DEFAULT '',
      lat REAL,
      lng REAL,
      item TEXT NOT NULL DEFAULT '',
      items INTEGER NOT NULL DEFAULT 0,
      received_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (store_slug, order_id)
    );
    CREATE INDEX IF NOT EXISTS idx_pulse_orders_ts ON pulse_orders(order_ts);
  `);
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Pure: the few fields Pulse needs from a Shopify orders/paid webhook body. Null for test / empty orders. */
export function pulseOrderFromPayload(payload) {
  if (!payload || typeof payload !== 'object' || !payload.id || payload.test) return null;
  const addr = payload.shipping_address || payload.billing_address || payload.customer?.default_address || {};
  const ts = Date.parse(payload.processed_at || payload.created_at || '') || Date.now();
  const lines = Array.isArray(payload.line_items) ? payload.line_items : [];
  const total = num(payload.current_total_price) ?? num(payload.total_price) ?? 0;
  let lat = num(addr.latitude);
  let lng = num(addr.longitude);
  const cc = String(addr.country_code || '').toUpperCase().slice(0, 2);
  if (lat == null || lng == null || (lat === 0 && lng === 0)) {
    const c = centroid(cc);
    lat = c ? c[0] : null;
    lng = c ? c[1] : null;
  }
  return {
    order_id: String(payload.id),
    order_name: String(payload.name || ''),
    order_ts: ts,
    total: Math.round(total * 100) / 100,
    currency: String(payload.currency || '').toUpperCase(),
    country_code: cc,
    city: String(addr.city || '').slice(0, 80),
    lat,
    lng,
    item: String(lines[0]?.title || '').slice(0, 120),
    items: lines.reduce((t, l) => t + (Number(l?.quantity) || 0), 0),
  };
}

/** Store one paid order (from the existing tracking webhook). Never throws. */
export function recordPulseOrder(db, slug, payload, nowIso = new Date().toISOString()) {
  try {
    const o = pulseOrderFromPayload(payload);
    if (!o) return false;
    ensurePulseSchema(db);
    db.prepare(
      `INSERT OR REPLACE INTO pulse_orders
        (store_slug, order_id, order_name, order_ts, total, currency, country_code, city, lat, lng, item, items, received_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(slug, o.order_id, o.order_name, o.order_ts, o.total, o.currency, o.country_code, o.city, o.lat, o.lng, o.item, o.items, nowIso);
    return true;
  } catch (err) {
    console.error('[pulse] record failed:', err?.message || err);
    return false;
  }
}

export function removePulseOrder(db, slug, orderId) {
  try { db.prepare('DELETE FROM pulse_orders WHERE store_slug = ? AND order_id = ?').run(slug, String(orderId)); } catch { /* table may not exist yet */ }
}

/** Convert an amount between currencies through USD (live 30-day ECB rates for GBP/EUR). */
export function convert(amount, from, to) {
  const a = Number(amount) || 0;
  const f = String(from || 'USD').toUpperCase();
  const t = String(to || 'USD').toUpperCase();
  if (f === t) return a;
  return (a * (TO_USD[f] ?? 1)) / (TO_USD[t] ?? 1);
}

function validTz(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch { return 'UTC'; }
}

function localDate(ms, tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

function shiftDate(date, days) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** [from, to) of the current and previous window, plus the span the chart's x axis covers. */
export function pulseRange(window, nowMs, tz) {
  if (window === 'today') {
    const today = localDate(nowMs, tz);
    const from = startOfDayMs(today, tz);
    const end = startOfDayMs(shiftDate(today, 1), tz);
    const prevFrom = startOfDayMs(shiftDate(today, -1), tz);
    return { from, to: nowMs, axisEnd: end, prevFrom, prevTo: from, label: 'today', prevLabel: 'yesterday' };
  }
  const span = window === '48h' ? 2 * DAY : DAY;
  return { from: nowMs - span, to: nowMs, axisEnd: nowMs, prevFrom: nowMs - 2 * span, prevTo: nowMs - span, label: `last ${window === '48h' ? '48' : '24'} hours`, prevLabel: `the ${window === '48h' ? '48' : '24'} hours before` };
}

function tableExists(db, name) {
  try { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name); } catch { return false; }
}

/**
 * Paid orders in [from, to), newest first: Pulse rows (with location) plus every other
 * order we hold (tracking, P&L ledger) that Pulse never saw. Each order once.
 */
export function readOrders(db, from, to, slugs) {
  const list = slugs.length ? slugs : ['__none__'];
  const marks = list.map(() => '?').join(',');
  const out = [];
  const seen = new Set();
  if (tableExists(db, 'pulse_orders')) {
    for (const r of db.prepare(
      `SELECT * FROM pulse_orders WHERE order_ts >= ? AND order_ts < ? AND store_slug IN (${marks}) ORDER BY order_ts DESC`,
    ).all(from, to, ...list)) {
      seen.add(`${r.store_slug}|${orderKey(r.order_id)}`);
      out.push(r);
    }
  }
  for (const slug of slugs) {
    for (const o of knownOrders(db, slug, from, to)) {
      if (seen.has(`${slug}|${o.id}`)) continue;
      seen.add(`${slug}|${o.id}`);
      out.push({ store_slug: slug, order_id: o.id, order_name: o.name || '', order_ts: o.ts, total: o.value, currency: o.currency, country_code: '', city: '', lat: null, lng: null, item: '', items: 0 });
    }
  }
  return out.sort((a, b) => b.order_ts - a.order_ts);
}

/** Cumulative revenue at `points` evenly spaced steps from `start` over `span` ms (stops at `stopAt`). */
export function cumulative(orders, start, span, points, stopAt, value) {
  const sorted = [...orders].sort((a, b) => a.order_ts - b.order_ts);
  const out = [];
  let i = 0;
  let sum = 0;
  for (let k = 0; k <= points; k++) {
    const t = start + (span * k) / points;
    if (t > stopAt + span / points) break;
    const until = Math.min(t, stopAt);
    while (i < sorted.length && sorted[i].order_ts <= until) sum += value(sorted[i++]);
    out.push([Math.round(((t - start) / span) * 1000) / 1000, Math.round(sum * 100) / 100]);
  }
  return out;
}

/** Ad spend in the window: each store-day's Google + Meta spend × the share of that day inside the window. */
function adSpend(db, stores, from, to, nowMs, cur) {
  if (!tableExists(db, 'metrics_daily_snapshot')) return { total: 0, google: 0, meta: 0, checked_at: null };
  let google = 0;
  let meta = 0;
  let checked = null;
  for (const s of stores) {
    for (let d = localDate(from, s.tz); d <= localDate(to - 1, s.tz); d = shiftDate(d, 1)) {
      const row = db.prepare('SELECT google_spend, meta_spend, currency, synced_at FROM metrics_daily_snapshot WHERE store_slug = ? AND date = ?').get(s.slug, d);
      if (!row) continue;
      const a = startOfDayMs(d, s.tz);
      const b = startOfDayMs(shiftDate(d, 1), s.tz);
      // Today's spend is "so far", so it counts against the elapsed part of the day.
      const dayEnd = Math.min(b, nowMs);
      const overlap = Math.max(0, Math.min(to, dayEnd) - Math.max(from, a));
      const share = dayEnd > a ? Math.min(1, overlap / (dayEnd - a)) : 0;
      const ccy = row.currency || s.currency;
      google += convert(row.google_spend || 0, ccy, cur) * share;
      meta += convert(row.meta_spend || 0, ccy, cur) * share;
      if (!checked || row.synced_at > checked) checked = row.synced_at;
    }
  }
  const r2 = (n) => Math.round(n * 100) / 100;
  return { total: r2(google + meta), google: r2(google), meta: r2(meta), checked_at: checked };
}

/**
 * All revenue, every channel (email, Meta, Google, direct, …): Shopify's own daily sales
 * (the snapshot Command Center uses) plus the paid orders it has not counted yet
 * (liveOrders.js: placed after the Shopify read, or not yet in Shopify's day count).
 * A store-day with no snapshot uses the orders we hold. A day only partly inside the
 * window (viewer and store in different time zones, "yesterday at this time") counts the
 * actual orders inside it, and the matching share of the day's sales.
 */
export function allRevenue(db, stores, from, to, nowMs, cur) {
  const hasSnap = tableExists(db, 'metrics_daily_snapshot');
  let revenue = 0;
  let count = 0;
  for (const s of stores) {
    const val = (o) => convert(o.value, o.currency || s.currency, cur);
    for (let d = localDate(from, s.tz); d <= localDate(to - 1, s.tz); d = shiftDate(d, 1)) {
      const a = startOfDayMs(d, s.tz);
      const b = startOfDayMs(shiftDate(d, 1), s.tz);
      const dayEnd = Math.min(b, nowMs);
      const lo = Math.max(from, a);
      const hi = Math.min(to, dayEnd);
      if (hi <= lo) continue;
      const known = knownOrders(db, s.slug, a, dayEnd);
      const inWin = known.filter((o) => o.ts >= lo && o.ts < hi);
      const row = hasSnap ? db.prepare('SELECT net_revenue, orders, currency, synced_at FROM metrics_daily_snapshot WHERE store_slug = ? AND date = ?').get(s.slug, d) : null;
      if (!row) {
        revenue += inWin.reduce((t, o) => t + val(o), 0);
        count += inWin.length;
        continue;
      }
      const readMs = Date.parse(shopReadAt(db, s.slug, d, row.synced_at) || '');
      const extra = missingFromSnapshot(known, row.orders, Number.isFinite(readMs) ? readMs : 0);
      const dayRev = convert(row.net_revenue || 0, row.currency || s.currency, cur) + extra.reduce((t, o) => t + val(o), 0);
      const dayOrders = (row.orders || 0) + extra.length;
      if (lo <= a && hi >= dayEnd) {
        revenue += dayRev;
        count += dayOrders;
        continue;
      }
      const knownRev = known.reduce((t, o) => t + val(o), 0);
      if (known.length && known.length >= dayOrders && knownRev > 0) {
        // We hold every order of the day: count the real ones inside the window.
        count += inWin.length;
        revenue += dayRev * (inWin.reduce((t, o) => t + val(o), 0) / knownRev);
      } else {
        const share = dayEnd > a ? Math.min(1, (hi - lo) / (dayEnd - a)) : 0;
        revenue += dayRev * share;
        count += Math.max(inWin.length, dayOrders * share);
      }
    }
  }
  return { revenue: Math.round(revenue * 100) / 100, orders: Math.round(count) };
}

/** Rescale a cumulative series so it ends on `total` (shape from order timing). */
function scaleTo(series, total) {
  const end = series.length ? series[series.length - 1][1] : 0;
  if (!(end > 0) || !(total > 0)) return series;
  const k = total / end;
  return series.map(([x, y]) => [x, Math.round(y * k * 100) / 100]);
}

function visitorsNow(db, slugs, nowMs) {
  const since = nowMs - 5 * 60_000;
  const ids = new Set();
  const marks = slugs.map(() => '?').join(',') || "''";
  for (const t of ['tracking_touchpoints', 'tracking_funnel_events']) {
    if (!tableExists(db, t)) continue;
    try {
      for (const r of db.prepare(`SELECT DISTINCT client_id FROM ${t} WHERE ts >= ? AND client_id != '' AND store_slug IN (${marks})`).all(since, ...slugs)) ids.add(r.client_id);
    } catch { /* column drift */ }
  }
  return ids.size;
}

function storeList(db) {
  return listStores(db).map((s) => {
    let cfg = {};
    try { cfg = getStoreConfig(s.slug, db) || {}; } catch { /* default */ }
    return { slug: s.slug, name: s.name || s.slug, currency: (cfg.currency || s.currency || 'USD').toUpperCase(), tz: cfg.timezone || 'UTC' };
  });
}

export function buildPulse(db, query = {}, { nowMs = Date.now() } = {}) {
  ensurePulseSchema(db);
  const window = PULSE_WINDOWS.includes(query.window) ? query.window : 'today';
  const cur = PULSE_CURRENCIES.includes(String(query.currency || '').toUpperCase()) ? String(query.currency).toUpperCase() : 'USD';
  const tz = validTz(String(query.tz || 'UTC'));
  const all = storeList(db);
  const stores = query.store && query.store !== 'all' ? all.filter((s) => s.slug === query.store) : all;
  const slugs = stores.map((s) => s.slug);
  const range = pulseRange(window, nowMs, tz);
  const value = (o) => convert(o.total, o.currency || stores.find((s) => s.slug === o.store_slug)?.currency, cur);
  const names = Object.fromEntries(all.map((s) => [s.slug, s.name]));

  const now = readOrders(db, range.from, range.to, slugs);
  const prev = readOrders(db, range.prevFrom, range.prevTo, slugs);
  const elapsed = range.to - range.from;
  const cur0 = allRevenue(db, stores, range.from, range.to, nowMs, cur);
  const prev0 = allRevenue(db, stores, range.prevFrom, range.prevTo, nowMs, cur);
  // "At this point" for today: yesterday up to the same clock time.
  const prevPoint = allRevenue(db, stores, range.prevFrom, range.prevFrom + elapsed, nowMs, cur);
  const revenue = cur0.revenue;
  const prevTotal = prev0.revenue;
  const prevAtPoint = prevPoint.revenue;
  const spend = adSpend(db, stores, range.from, range.to, nowMs, cur);
  const axisSpan = range.axisEnd - range.from;
  const r2 = (n) => Math.round(n * 100) / 100;

  return {
    generated_at: new Date(nowMs).toISOString(),
    window,
    currency: cur,
    tz,
    label: range.label,
    prev_label: range.prevLabel,
    scope: query.store && query.store !== 'all' ? names[query.store] || query.store : 'All companies',
    stores: all.map(({ slug, name, currency }) => ({ slug, name, currency })),
    revenue: r2(revenue),
    orders: cur0.orders,
    aov: cur0.orders ? r2(revenue / cur0.orders) : 0,
    revenue_basis: 'all_channels',
    ad_spend: spend,
    roas: spend.total > 0 ? Math.round((revenue / spend.total) * 100) / 100 : null,
    visitors_now: visitorsNow(db, slugs, nowMs),
    pace: {
      prev_total: r2(prevTotal),
      prev_at_point: r2(prevAtPoint),
      pct: prevAtPoint > 0 ? Math.round(((revenue - prevAtPoint) / prevAtPoint) * 1000) / 10 : null,
      progress: axisSpan > 0 ? Math.min(1, elapsed / axisSpan) : 1,
      axis: { from: new Date(range.from).toISOString(), to: new Date(range.axisEnd).toISOString() },
      now: scaleTo(cumulative(now, range.from, axisSpan, 48, range.to, value), revenue),
      prev: scaleTo(cumulative(prev, range.prevFrom, axisSpan, 48, range.prevFrom + axisSpan, value), prevTotal),
    },
    feed: now.slice(0, 40).map((o) => ({
      id: `${o.store_slug}:${o.order_id}`,
      store: names[o.store_slug] || o.store_slug,
      store_slug: o.store_slug,
      name: o.order_name,
      at: new Date(o.order_ts).toISOString(),
      amount: r2(value(o)),
      native: { amount: o.total, currency: o.currency },
      item: o.item || '',
      city: o.city || '',
      country: o.country_code || '',
      lat: o.lat,
      lng: o.lng,
    })),
    points: now.filter((o) => o.lat != null && o.lng != null).slice(0, 600).map((o) => [o.lat, o.lng, r2(value(o))]),
    notices: notices(db, all, nowMs),
  };
}

/** Short warnings for the bottom strip. */
function notices(db, stores, nowMs) {
  const out = [];
  try {
    if (tableExists(db, 'tracking_webhooks')) {
      for (const s of stores) {
        const t = db.prepare("SELECT MAX(received_at) t FROM tracking_webhooks WHERE store_slug = ? AND topic = 'orders/paid'").get(s.slug)?.t;
        if (!t) out.push({ sev: 'warn', text: `${s.name}: no order webhooks yet — connect tracking in Store Settings` });
        else if (nowMs - Date.parse(t) > 2 * DAY) out.push({ sev: 'warn', text: `${s.name}: no orders received in 2 days` });
      }
    }
  } catch { /* ignore */ }
  try {
    if (tableExists(db, 'metrics_daily_snapshot')) {
      const t = db.prepare('SELECT MAX(synced_at) t FROM metrics_daily_snapshot').get()?.t;
      if (t && nowMs - Date.parse(t) > 3 * HOUR) out.push({ sev: 'info', text: `Ad spend last synced ${Math.round((nowMs - Date.parse(t)) / HOUR)}h ago` });
    }
  } catch { /* ignore */ }
  return out.slice(0, 4);
}

export function mountPulse(api, db) {
  try { ensurePulseSchema(db); } catch { /* read-only test dbs */ }
  api.get('/pulse', (req, res) => {
    try {
      res.json(buildPulse(db, req.query));
    } catch (err) {
      res.status(500).json({ error: String(err?.message || err).slice(0, 200) });
    }
  });
}
