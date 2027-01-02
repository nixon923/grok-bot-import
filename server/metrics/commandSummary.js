// R79 Command Center: all-stores summary built on buildStoreDays.
// Every date is a reporting day (server/lib/reportingDay.js), the same one for all stores.
// ?clock=store shows ONE store in its own Shopify time zone, to reconcile with Shopify admin.
import { getStores, getStoreConfig } from '../pnl/config.js';
import { dayInZone } from '../ads/shopify.js';
import { clockFor, clockMode, dayOf, getReportingTz, tzLabel } from '../lib/reportingDay.js';
import { fetchFxRates } from './sources.js';
import { buildStoreDays, dateAdd, dateRange, daysBetween } from './storeDays.js';
import { channelRollups, loadMetaSpend } from './channels.js';
import { readSnapshots, latestSyncedAt, sumSnapshotRows, addBlocks as addSnapshotBlocks } from './snapshots.js';

export const RANGE_PRESETS = ['today', 'yesterday', '3d', '7d', '14d', '30d', 'mtd'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const STALE_MS = 3 * 3600 * 1000;
const CACHE_MS = 20_000;

const r2 = (n) => (n == null ? null : Math.round(n * 100) / 100);
const r4 = (n) => (n == null ? null : Math.round(n * 10000) / 10000);
const MONEY = ['revenue_net', 'gross', 'refunds', 'chargebacks', 'chargeback_fees', 'cogs', 'fees', 'mb_fee', 'google_spend', 'meta_spend', 'profit'];

export class CommandQueryError extends Error {}

/** Validate query → { preset, from, to, stores:[cfg], nocache }. Throws CommandQueryError (400). */
export function parseCommandQuery(query = {}, db = null) {
  const { range, from, to, stores, nocache } = query;
  let preset = null;
  let cFrom = null;
  let cTo = null;
  if (from != null || to != null) {
    if (!from || !to) throw new CommandQueryError('from and to are both required');
    if (!DATE_RE.test(from) || !DATE_RE.test(to)) throw new CommandQueryError('from and to must be YYYY-MM-DD');
    if (from > to) throw new CommandQueryError('from must be <= to');
    if (daysBetween(from, to) > 62) throw new CommandQueryError('Date range exceeds 62 days');
    cFrom = from; cTo = to;
  } else {
    preset = range || 'today';
    if (!RANGE_PRESETS.includes(preset)) throw new CommandQueryError(`range must be one of ${RANGE_PRESETS.join(', ')}`);
  }
  let cfgs = getStores(db);
  if (stores) {
    const slugs = String(stores).split(',').map((s) => s.trim()).filter(Boolean);
    cfgs = slugs.map((slug) => {
      try { return getStoreConfig(slug, db); } catch { throw new CommandQueryError(`Unknown store: ${slug}`); }
    });
  }
  const clock = clockMode(query.clock);
  if (clock === 'store' && cfgs.length !== 1) throw new CommandQueryError('Store time shows one store at a time');
  return { preset, from: cFrom, to: cTo, stores: cfgs, clock, nocache: nocache === '1' || nocache === 'true' };
}

/** Resolve a preset/custom range for a store given its today. */
export function resolveRange(preset, from, to, today) {
  if (!preset) return { from, to };
  if (preset === 'today') return { from: today, to: today };
  if (preset === 'yesterday') { const y = dateAdd(today, -1); return { from: y, to: y }; }
  if (preset === 'mtd') return { from: `${today.slice(0, 7)}-01`, to: today };
  const n = Number(preset.slice(0, -1));
  return { from: dateAdd(today, -(n - 1)), to: today };
}

/** Flatten a computed day into plain numbers (store currency). */
export function toLite(day) {
  return {
    date: day.date,
    orders: day.shop?.orders ?? null,
    revenue_net: day.shop?.net_revenue ?? null,
    gross: day.shop?.gross ?? null,
    refunds: day.refunds_shopify ?? null,
    chargebacks: day.chargeback_revenue ?? 0,
    chargeback_fees: day.chargeback_fees ?? 0,
    cogs: day.cogs_est ?? null,
    fees: day.fees_est ?? null,
    mb_fee: day.mb_fee ?? null,
    google_spend: day.spend_store ?? null,
    meta_spend: day.meta_spend_store ?? null,
    profit: day.profit_est ?? null,
    google_server_value: day.server?.net_value ?? 0,
    meta_server_value: day.meta?.server_value ?? 0,
    provisional: !!day.provisional,
  };
}

/** Sum lite days; money × that day's USD rate when rateByDate is given. */
export function sumLite(liteDays, rateByDate = null) {
  const acc = { orders: 0 };
  for (const k of MONEY) acc[k] = 0;
  let profitMissing = 0;
  for (const d of liteDays) {
    const rate = rateByDate ? (rateByDate.get(d.date) ?? null) : 1;
    if (d.orders != null) acc.orders += d.orders;
    if (d.profit == null) profitMissing++;
    if (rate == null) continue;
    for (const k of MONEY) if (d[k] != null) acc[k] += d[k] * rate;
  }
  return finishBlock(acc, profitMissing);
}

function finishBlock(acc, profitMissing) {
  const revenue = acc.revenue_net;
  return {
    revenue_net: r2(revenue),
    orders: acc.orders,
    aov: acc.orders > 0 ? r2(revenue / acc.orders) : null,
    refunds: r2(acc.refunds),
    chargebacks: r2(acc.chargebacks),
    chargeback_fees: r2(acc.chargeback_fees),
    refunds_chargebacks: r2(acc.refunds + acc.chargebacks + acc.chargeback_fees),
    cogs: r2(acc.cogs),
    fees: r2(acc.fees),
    mb_fee: r2(acc.mb_fee),
    google_spend: r2(acc.google_spend),
    meta_spend: r2(acc.meta_spend),
    ad_cost: r2(acc.google_spend + acc.meta_spend),
    profit: r2(acc.profit),
    margin_pct: revenue > 0 ? r4(acc.profit / revenue) : null,
    profit_days_missing: profitMissing,
  };
}

/** Add already-built blocks (raw numbers) — used for All Stores. */
function addBlocks(blocks) {
  const acc = { orders: 0 };
  for (const k of MONEY) acc[k] = 0;
  let missing = 0;
  for (const b of blocks) {
    acc.orders += b.orders || 0;
    acc.revenue_net += b.revenue_net || 0;
    acc.refunds += b.refunds || 0;
    acc.chargebacks += b.chargebacks || 0;
    acc.chargeback_fees += b.chargeback_fees || 0;
    acc.cogs += b.cogs || 0;
    acc.fees += b.fees || 0;
    acc.mb_fee += b.mb_fee || 0;
    acc.google_spend += b.google_spend || 0;
    acc.meta_spend += b.meta_spend || 0;
    acc.profit += b.profit || 0;
    missing += b.profit_days_missing || 0;
  }
  return finishBlock(acc, missing);
}

const ratio = (value, spend) => (spend > 0 ? r4(value / spend) : null);

function momentumFor(lites, today, rateByDate) {
  const out = { google: {}, meta: {} };
  for (const [key, n] of [['d1', 1], ['d3', 3], ['d7', 7]]) {
    const from = dateAdd(today, -(n - 1));
    const win = lites.filter((d) => d.date >= from && d.date <= today);
    const sum = (field) => win.reduce((s, d) => {
      const rate = rateByDate ? (rateByDate.get(d.date) ?? 0) : 1;
      return s + (d[field] || 0) * rate;
    }, 0);
    for (const [ch, vf, sf] of [['google', 'google_server_value', 'google_spend'], ['meta', 'meta_server_value', 'meta_spend']]) {
      const value = r2(sum(vf));
      const spend = r2(sum(sf));
      out[ch][key] = { value, spend, roas: ratio(value, spend) };
    }
  }
  return out;
}

function nullMomentum() {
  return { d1: null, d3: null, d7: null };
}

function sumMomentum(list, ch) {
  const out = {};
  for (const key of ['d1', 'd3', 'd7']) {
    let value = 0; let spend = 0; let any = false;
    for (const m of list) {
      const w = m?.[ch]?.[key];
      if (!w) continue;
      any = true; value += w.value || 0; spend += w.spend || 0;
    }
    out[key] = any ? { value: r2(value), spend: r2(spend), roas: ratio(value, spend) } : null;
  }
  return out;
}

/** UTC ms at which `date` starts in `tz` (scan in 30 min steps; exact for whole/half-hour zones). */
export function dayStartMs(date, tz) {
  const base = new Date(`${date}T00:00:00Z`).getTime();
  const step = 30 * 60000;
  for (let t = base - 14 * 3600000; t <= base + 14 * 3600000; t += step) {
    if (dayInZone(new Date(t).toISOString(), tz) === date && dayInZone(new Date(t - step).toISOString(), tz) !== date) return t;
  }
  return base;
}

function loadFunnel(db, slug, tz, from, to, today, purchases, rolledUp = true) {
  const out = { sessions: 0, atc: 0, ic: 0, purchases: purchases || 0 };
  try {
    const pastTo = to < today ? to : dateAdd(today, -1);
    // The daily rollup is on the reporting clock; store time counts the raw visits.
    if (!rolledUp) {
      const a = dayStartMs(from, tz);
      const b = dayStartMs(dateAdd(to, 1), tz);
      out.sessions = db.prepare('SELECT COUNT(*) c FROM tracking_touchpoints WHERE store_slug = ? AND ts >= ? AND ts < ?').get(slug, a, b)?.c || 0;
      for (const e of db.prepare(
        `SELECT event, COUNT(*) c FROM tracking_funnel_events
         WHERE store_slug = ? AND ts >= ? AND ts < ? AND event IN ('atc','ic') GROUP BY event`,
      ).all(slug, a, b)) { if (e.event === 'atc') out.atc = e.c; else out.ic = e.c; }
      return out;
    }
    if (from <= pastTo) {
      const r = db.prepare(
        `SELECT SUM(sessions) s, SUM(atc) a, SUM(ic) i FROM tracking_funnel_daily
         WHERE store_slug = ? AND date BETWEEN ? AND ?`,
      ).get(slug, from, pastTo);
      out.sessions += r?.s || 0; out.atc += r?.a || 0; out.ic += r?.i || 0;
    }
    if (from <= today && today <= to) {
      const a = dayStartMs(today, tz);
      const b = dayStartMs(dateAdd(today, 1), tz);
      out.sessions += db.prepare(
        'SELECT COUNT(*) c FROM tracking_touchpoints WHERE store_slug = ? AND ts >= ? AND ts < ?',
      ).get(slug, a, b)?.c || 0;
      const ev = db.prepare(
        `SELECT event, COUNT(*) c FROM tracking_funnel_events
         WHERE store_slug = ? AND ts >= ? AND ts < ? AND event IN ('atc','ic') GROUP BY event`,
      ).all(slug, a, b);
      for (const e of ev) { if (e.event === 'atc') out.atc += e.c; else out.ic += e.c; }
    }
  } catch { /* tables missing — zeros */ }
  return out;
}

function loadSync(db, slug, nowIso) {
  let rows = [];
  try {
    rows = db.prepare('SELECT job, status, detail, ran_at FROM metrics_sync_state WHERE store_slug = ? ORDER BY job').all(slug);
  } catch { rows = []; }
  const jobs = rows.map((r) => ({ job: r.job, status: r.status, detail: r.detail ?? null, ran_at: r.ran_at ?? null }));
  const live = rows.filter((r) => r.status !== 'skipped' && r.ran_at);
  const newest = live.map((r) => r.ran_at).sort().pop() || null;
  let status = 'ok';
  if (!rows.length) status = 'never';
  else if (rows.some((r) => r.status === 'error')) status = 'error';
  else if (newest && new Date(nowIso).getTime() - new Date(newest).getTime() > STALE_MS) status = 'stale';
  return { status, last_ran_at: newest, jobs };
}

function channelsFor(db, slug, from, to, tz) {
  const zero = () => ({ orders: 0, revenue: 0 });
  const out = { google: zero(), meta: zero(), email: zero(), organic: zero(), direct: zero(), other: zero() };
  try {
    const lpc = channelRollups(db, slug, from, to, tz).last_paid_click;
    for (const ch of ['google', 'meta', 'email', 'organic', 'direct']) {
      out[ch] = { orders: lpc[ch]?.orders || 0, revenue: r2(lpc[ch]?.revenue || 0) };
    }
    out.other = {
      orders: (lpc.other?.orders || 0) + (lpc.shop_app?.orders || 0),
      revenue: r2((lpc.other?.revenue || 0) + (lpc.shop_app?.revenue || 0)),
    };
  } catch { /* none */ }
  return out;
}

const SERIES_MONEY = ['revenue_net', 'profit', 'google_spend', 'meta_spend', 'ad_cost'];

/** Per-day sparkline points (additive). `rateByDate` null → native. */
export function seriesPoints(lites, from, to, rateByDate = null) {
  const start = from < dateAdd(to, -6) ? from : dateAdd(to, -6);
  return lites
    .filter((d) => d.date >= start && d.date <= to)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    .map((d) => {
      const rate = rateByDate ? (rateByDate.get(d.date) ?? null) : 1;
      const base = {
        revenue_net: d.revenue_net,
        profit: d.profit,
        google_spend: d.google_spend,
        meta_spend: d.meta_spend,
        ad_cost: (d.google_spend || 0) + (d.meta_spend || 0),
      };
      const p = { date: d.date, orders: d.orders };
      for (const k of SERIES_MONEY) p[k] = base[k] == null || rate == null ? null : r2(base[k] * rate);
      return p;
    });
}

async function buildOneStore(db, cfg, q, deps, nowIso) {
  const slug = cfg.slug;
  const shopTz = cfg.timezone || 'UTC';
  const clock = clockFor(db, shopTz, q.clock);
  const today = dayOf(nowIso, clock.tz);
  const { from, to } = resolveRange(q.preset, q.from, q.to, today);
  const bsd = deps.buildStoreDays ?? buildStoreDays;
  const sd = await bsd(db, cfg, {
    from: from < dateAdd(today, -6) ? from : dateAdd(today, -6),
    to: to > today ? to : today,
    zeroFillAds: true,
    nocache: q.nocache,
    nowIso,
    clockTz: clock.tz,
    deps,
  });

  const lites = sd.days.map(toLite);
  const inRange = lites.filter((d) => d.date >= from && d.date <= to);
  const warnings = [];
  const addW = (w) => { if (!warnings.includes(w)) warnings.push(w); };
  for (const w of sd.warnings || []) {
    if (/^(fx_carry_forward|fx_missing|ads_timezone_note)/.test(w)) continue;
    addW(w);
  }
  if (sd.sourceStatus?.google_ads?.status === 'error') addW('google_ads_error');

  // USD
  let rates = new Map();
  try {
    rates = await fetchFxRates(db, cfg.currency, 'USD', sd.computeFrom, to > today ? to : today, {
      fetchImpl: deps.fxFetchImpl ?? deps.fetchImpl,
    });
  } catch { rates = new Map(); }
  const rateByDate = new Map();
  for (const [date, v] of rates) rateByDate.set(date, v.rate);
  if (cfg.currency === 'USD') for (const d of lites) rateByDate.set(d.date, 1);
  const needed = [...new Set([...dateRange(from, to), ...dateRange(dateAdd(today, -6), today)])];
  const usdOk = needed.every((d) => rateByDate.get(d) != null);
  if (!usdOk) addW('usd_fx_missing');

  const native = sumLite(inRange);
  const usd = usdOk ? sumLite(inRange, rateByDate) : null;

  const nativeMom = momentumFor(lites, today, null);
  const usdMom = usdOk ? momentumFor(lites, today, rateByDate) : null;
  const googleOk = sd.adsValid && sd.sourceStatus?.google_ads?.status === 'ok';
  if (!googleOk) {
    nativeMom.google = nullMomentum();
    if (usdMom) usdMom.google = nullMomentum();
  }

  const funnel = loadFunnel(db, slug, clock.tz, from, to, today, native.orders, clock.mode !== 'store');
  const sync = loadSync(db, slug, nowIso);
  if (sync.status === 'stale') addW('sync_stale');
  if (sync.status === 'error') addW('sync_error');

  let metaRows = [];
  try { metaRows = loadMetaSpend(db, slug, from, to); } catch { /* none */ }

  return {
    slug,
    name: storeName(db, slug),
    currency: cfg.currency,
    timezone: shopTz,
    clock,
    range: { from, to, today },
    totals: { native, usd },
    momentum: { native: nativeMom, usd: usdMom },
    series: { native: seriesPoints(lites, from, to), usd: usdOk ? seriesPoints(lites, from, to, rateByDate) : null },
    channels: channelsFor(db, slug, from, to, clock.tz),
    funnel,
    sync,
    ad_status: { google: googleOk ? 'ok' : 'unavailable', meta: metaRows.length ? 'ok' : 'no_data' },
    warnings,
  };
}

/** R92: snapshot row → lite day (store currency). */
function snapLite(r) {
  return {
    date: r.date,
    orders: r.orders,
    revenue_net: r.net_revenue,
    gross: r.gross_sales,
    refunds: r.refunds,
    chargebacks: r.chargebacks,
    chargeback_fees: r.chargeback_fees,
    cogs: r.cogs,
    fees: r.payment_fees,
    mb_fee: r.mb_fee,
    google_spend: r.google_spend,
    meta_spend: r.meta_spend,
    profit: r.net_profit,
    google_server_value: r.google_server_value,
    meta_server_value: r.meta_server_value,
    provisional: !!r.provisional,
  };
}

/** Read-only store build from metrics_daily_snapshot (zero external calls). */
function buildOneStoreFromSnapshots(db, cfg, q, nowIso) {
  const slug = cfg.slug;
  const clock = clockFor(db, cfg.timezone || 'UTC', q.clock);
  const { tz } = clock;
  const today = dayOf(nowIso, tz);
  const { from, to } = resolveRange(q.preset, q.from, q.to, today);
  const readFrom = from < dateAdd(today, -6) ? from : dateAdd(today, -6);
  const readTo = to > today ? to : today;
  const all = readSnapshots(db, slug, readFrom, readTo, clock.mode);
  const inRange = all.filter((r) => r.date >= from && r.date <= to);
  const lites = all.map(snapLite);
  const warnings = [];
  if (!all.length) warnings.push('snapshot_pending');

  const rateByDate = new Map(all.map((r) => [r.date, r.usd_fx_rate]));
  const usdRows = inRange;
  const usdOk = cfg.currency === 'USD' || usdRows.every((r) => r.usd_fx_rate > 0);
  if (!usdOk) warnings.push('usd_fx_missing');

  const native = sumSnapshotRows(inRange) || sumSnapshotRows([]);
  const usd = usdOk ? (sumSnapshotRows(inRange, { useUsd: true }) || sumSnapshotRows([])) : null;
  const usdMomOk = cfg.currency === 'USD' || all.every((r) => r.usd_fx_rate > 0);
  const nativeMom = momentumFor(lites, today, null);
  const usdMom = usdMomOk ? momentumFor(lites, today, rateByDate) : null;
  if (!all.length) {
    nativeMom.google = nullMomentum();
    if (usdMom) usdMom.google = nullMomentum();
  }

  const funnel = loadFunnel(db, slug, tz, from, to, today, native.orders, clock.mode !== 'store');
  const sync = loadSync(db, slug, nowIso);
  if (sync.status === 'stale') warnings.push('sync_stale');
  if (sync.status === 'error') warnings.push('sync_error');
  let metaRows = [];
  try { metaRows = loadMetaSpend(db, slug, from, to); } catch { /* none */ }

  return {
    slug,
    name: storeName(db, slug),
    currency: cfg.currency,
    timezone: cfg.timezone || 'UTC', // the store's own zone; the numbers use `clock`
    clock,
    range: { from, to, today },
    totals: { native, usd },
    momentum: { native: nativeMom, usd: usdMom },
    series: { native: seriesPoints(lites, from, to), usd: usdOk ? seriesPoints(lites, from, to, rateByDate) : null },
    channels: channelsFor(db, slug, from, to, tz),
    funnel,
    sync,
    synced_at: latestSyncedAt(db, [slug]),
    ad_status: { google: all.length ? 'ok' : 'unavailable', meta: metaRows.length ? 'ok' : 'no_data' },
    warnings,
  };
}

function storeName(db, slug) {
  try { return db.prepare('SELECT name FROM stores WHERE slug = ?').get(slug)?.name || slug; } catch { return slug; }
}

const caches = new WeakMap();

export async function buildCommandSummary(db, query = {}, deps = {}) {
  const q = parseCommandQuery(query, db);
  const key = [getReportingTz(db), q.clock, q.preset || '', q.from || '', q.to || '', q.stores.map((s) => s.slug).join(',')].join('|');
  let cache = caches.get(db);
  if (!cache) { cache = new Map(); caches.set(db, cache); }
  if (!q.nocache && typeof deps.buildStoreDays === 'function') {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  }

  const nowIso = typeof deps.nowIso === 'function' ? deps.nowIso() : (deps.nowIso || new Date().toISOString());
  // R92: strictly DB-backed unless a legacy test injects buildStoreDays.
  const legacy = typeof deps.buildStoreDays === 'function';
  const settled = await Promise.allSettled(q.stores.map(async (cfg) => (
    legacy ? buildOneStore(db, cfg, q, deps, nowIso) : buildOneStoreFromSnapshots(db, cfg, q, nowIso)
  )));
  const stores = [];
  const included = [];
  const excluded = [];
  const warnings = [];
  settled.forEach((s, i) => {
    const slug = q.stores[i].slug;
    if (s.status === 'rejected') {
      stores.push({ slug, error: String(s.reason?.message || s.reason) });
      excluded.push({ slug, reason: 'error' });
      return;
    }
    const st = s.value;
    stores.push(st);
    for (const w of st.warnings) { const m = `${slug}:${w}`; if (!warnings.includes(m)) warnings.push(m); }
    if (!st.totals.usd) { excluded.push({ slug, reason: 'usd_fx_missing' }); return; }
    included.push(st);
  });

  const usdBlocks = included.map((s) => s.totals.usd);
  const allTotals = legacy ? addBlocks(usdBlocks) : addSnapshotBlocks(usdBlocks);
  const mom = included.map((s) => s.momentum.usd);
  const funnelAll = { sessions: 0, atc: 0, ic: 0, purchases: 0 };
  for (const s of included) for (const k of Object.keys(funnelAll)) funnelAll[k] += s.funnel[k] || 0;

  const byDate = new Map();
  for (const s of included) {
    for (const p of s.series?.usd || []) {
      const a = byDate.get(p.date) || { date: p.date, orders: 0, revenue_net: 0, profit: null, google_spend: 0, meta_spend: 0, ad_cost: 0 };
      a.orders += p.orders || 0;
      for (const k of ['revenue_net', 'google_spend', 'meta_spend', 'ad_cost']) a[k] += p[k] || 0;
      if (p.profit != null) a.profit = (a.profit || 0) + p.profit;
      byDate.set(p.date, a);
    }
  }
  const allSeries = [...byDate.values()]
    .sort((a, b) => (a.date < b.date ? -1 : 1))
    .map((a) => ({ ...a, revenue_net: r2(a.revenue_net), profit: r2(a.profit), google_spend: r2(a.google_spend), meta_spend: r2(a.meta_spend), ad_cost: r2(a.ad_cost) }));

  const value = {
    generated_at: nowIso,
    synced_at: legacy ? null : latestSyncedAt(db, q.stores.map((c) => c.slug)),
    range: { preset: q.preset, ...(q.from ? { from: q.from, to: q.to } : {}) },
    clock: q.clock === 'store' ? clockFor(db, q.stores[0].timezone, 'store') : { mode: 'reporting', tz: getReportingTz(db), label: tzLabel(getReportingTz(db)) },
    warnings,
    all: {
      currency: 'USD',
      totals: allTotals,
      momentum: { google: sumMomentum(mom, 'google'), meta: sumMomentum(mom, 'meta') },
      funnel: funnelAll,
      stores_included: included.map((s) => s.slug),
      stores_excluded: excluded,
      series: { usd: allSeries },
    },
    stores,
  };
  if (legacy) cache.set(key, { at: Date.now(), value });
  return value;
}
