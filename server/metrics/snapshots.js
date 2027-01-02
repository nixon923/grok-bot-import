// R92: DB-backed daily snapshots. One row per store per REPORTING day (one clock for every
// store, server/lib/reportingDay.js) in `metrics_daily_snapshot`. A store whose Shopify days
// differ also gets its own days in `metrics_daily_snapshot_store` ("Store time"). Writers run in the background scheduler (or the 60 s
// cooldown-guarded refresh route). Readers (Command Center, Attribution, widget, MCP)
// never call Composio / Google Ads / Shopify.
import { getStoreConfig, getStores } from '../pnl/config.js';
import { getAccount } from '../ads/sync.js';
import { searchGaql } from '../ads/composio.js';
import { dayOf, getReportingTz, sameDay, sameDays } from '../lib/reportingDay.js';
import { fetchFxRates } from './sources.js';
import { buildStoreDays, dateAdd, dateRange } from './storeDays.js';

export const SNAPSHOT_START = '2026-11-01';
export const SNAPSHOT_BACKFILL_KEY = 'daily_snapshot_v1';
// detail = the reporting time zone the saved history was built on.
export const SNAPSHOT_CLOCK_KEY = 'daily_snapshot_clock';
const DISPUTE_CACHE_MS = 30 * 60 * 1000;
const FALLBACK_GBP_PER_USD = 0.79;

const r2 = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);
const r4 = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10000) / 10000);
const cents = (n) => Math.round((Number(n) || 0) * 100);
const num = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);

// ── Google: ONE GAQL query per store ─────────────────────────────────────────

/** Daily spend/clicks/impressions in the Ads account currency (CAD). Exactly 1 query. */
export async function fetchGoogleDailySpendSingleQuery(account, from, to, opts = {}) {
  const impl = opts.searchGaqlImpl || searchGaql;
  const q = 'SELECT segments.date, metrics.cost_micros, metrics.clicks, metrics.impressions '
    + `FROM customer WHERE segments.date BETWEEN '${from}' AND '${to}'`;
  const rows = await impl(q, account, opts.fetchImpl || fetch);
  const spendByDay = new Map();
  for (const row of rows || []) {
    const seg = row.segments || {};
    const met = row.metrics || {};
    const date = String(seg.date || seg.segments_date || '');
    if (!date) continue;
    const cur = spendByDay.get(date) || { spend_cad: 0, clicks: 0, impressions: 0 };
    cur.spend_cad += (Number(met.costMicros ?? met.cost_micros ?? 0) || 0) / 1e6;
    cur.clicks += Number(met.clicks ?? 0) || 0;
    cur.impressions += Number(met.impressions ?? 0) || 0;
    spendByDay.set(date, cur);
  }
  for (const [d, v] of spendByDay) spendByDay.set(d, { ...v, spend_cad: Math.round(v.spend_cad * 100) / 100 });
  return {
    spendByDay,
    purchasesByDay: new Map(),
    purchasesByPurchaseDateByDay: new Map(),
    warnings: [],
    queryCount: 1,
  };
}

// ── Disputes: refresh at most every 30 min ───────────────────────────────────

async function disputesWithLongCache(db, slug, deps, realLoader) {
  try {
    const cutoff = new Date(Date.now() - DISPUTE_CACHE_MS).toISOString();
    const rows = db.prepare(
      `SELECT dispute_id, order_name, status, type, amount, fee, initiated_at, evidence_due_by, finalized_on,
              amounts_available, currency, order_total, order_currency, order_refunded_amount
       FROM store_disputes WHERE store_slug = ? AND fetched_at > ?`,
    ).all(slug, cutoff);
    if (rows.length) {
      const real = rows.filter((r) => r.dispute_id !== '_cache_empty_');
      const available = real[0]?.amounts_available === 1;
      return {
        list: real.map((r) => ({ ...r, partial: r.order_total != null && r.amount != null && r.amount < r.order_total - 0.005 })),
        amounts_available: available,
        amounts_source: available ? 'shopify_payments_disputes' : 'unavailable',
        missing_scope: !available,
        from_cache: true,
        count: real.length,
      };
    }
  } catch { /* fall through to the real loader */ }
  return realLoader(db, slug, deps);
}

// ── FX ───────────────────────────────────────────────────────────────────────

async function usdRates(db, cfg, from, to, deps) {
  const out = new Map();
  if (cfg.currency === 'USD') {
    for (const d of dateRange(from, to)) out.set(d, 1);
    return out;
  }
  try {
    const m = await fetchFxRates(db, cfg.currency, 'USD', dateAdd(from, -7), to, { fetchImpl: deps.fxFetchImpl ?? deps.fetchImpl });
    let last = null;
    for (const d of dateRange(dateAdd(from, -7), to)) {
      const r = m.get(d)?.rate;
      if (r > 0) last = r;
      if (d >= from && last != null) out.set(d, last);
    }
  } catch { /* leave empty → usd_fx_rate null */ }
  return out;
}

// ── Row math (pure) ──────────────────────────────────────────────────────────

/**
 * Turn raw components (store currency) into a penny-reconciling snapshot row.
 * net_revenue = gross − discounts − refunds − chargebacks
 * net_profit  = net_revenue − cogs − payment_fees − google − meta − mb_fee − chargeback_fees
 */
export function reconcile(c) {
  const g = cents(c.gross_sales); const d = cents(c.discounts); const r = cents(c.refunds); const cb = cents(c.chargebacks);
  const net = g - d - r - cb;
  const cogs = cents(c.cogs); const fees = cents(c.payment_fees); const gs = cents(c.google_spend);
  const ms = cents(c.meta_spend); const mb = cents(c.mb_fee); const cbf = cents(c.chargeback_fees);
  return {
    gross_sales: g / 100, discounts: d / 100, refunds: r / 100, chargebacks: cb / 100,
    net_revenue: net / 100, cogs: cogs / 100, payment_fees: fees / 100, google_spend: gs / 100,
    meta_spend: ms / 100, mb_fee: mb / 100, chargeback_fees: cbf / 100,
    net_profit: (net - cogs - fees - gs - ms - mb - cbf) / 100,
  };
}

/** Fixed per-order fee is quoted in USD; convert it to the store currency. */
export function fixedFeeInStoreCurrency(feeFixedUsd, currency, usdRate) {
  if (currency === 'USD') return feeFixedUsd;
  if (usdRate > 0) return feeFixedUsd / usdRate;
  if (currency === 'GBP') return feeFixedUsd * FALLBACK_GBP_PER_USD;
  return feeFixedUsd;
}

function entitySpendByDate(db, slug, from, to) {
  const out = new Map();
  try {
    for (const r of db.prepare(
      `SELECT date, SUM(COALESCE(spend_store, CASE WHEN currency = store_currency OR currency = '' THEN spend END)) s
       FROM metrics_google_entities_daily WHERE store_slug = ? AND level = 'campaign' AND date BETWEEN ? AND ?
       GROUP BY date`,
    ).all(slug, from, to)) if (r.s != null) out.set(r.date, r.s);
  } catch { /* no entities */ }
  return out;
}

function buildRow(cfg, day, usdRate, prior, entitySpend, gaqlOk, nowIso, tz) {
  const shop = day.shop || {};
  const online = shop.online || null;
  const app = shop.shop_app || null;
  const hasShop = shop.gross != null || online != null;
  const grossPost = num(online?.gross_sales ?? shop.gross);
  const discounts = num(online?.discounts);
  const appGross = num(app?.gross);
  const onlineOrders = num(online?.orders ?? shop.orders);
  const appOrders = num(app?.orders);
  const orders = onlineOrders + appOrders;
  const refunds = num(day.refunds_shopify) + num(app?.refunds);
  const chargebacks = num(day.chargeback_revenue);
  const chargebackFees = num(day.chargeback_fees);

  const gross = grossPost + discounts + appGross;
  const netRev = r2(gross - discounts - refunds - chargebacks) ?? 0;

  const tp = day.true_profit;
  const realCogs = tp?.available && tp.row?.netCogs != null;
  const realFees = tp?.available && tp.row?.spFees != null;
  const cogs = realCogs ? num(tp.row.netCogs) : netRev * (cfg.cogsPctFallback ?? 0.33);
  let fees;
  if (realFees) {
    fees = num(tp.row.spFees) + num(tp.row.ppFees) + num(tp.row.tpFee);
  } else {
    const fixed = fixedFeeInStoreCurrency(cfg.feeFixed ?? 0.21, cfg.currency, usdRate);
    fees = netRev * (cfg.feePct ?? 0.035) + orders * fixed + gross * (cfg.payoutFxFeePct ?? 0);
  }

  // Spend is already on this row's clock (buildStoreDays), the same one as the sales.
  let google;
  if (gaqlOk && day.spend_store != null) google = day.spend_store;
  else if (entitySpend.has(day.date)) google = entitySpend.get(day.date);
  else google = prior?.google_spend ?? 0;
  const meta = num(day.meta_spend_store);
  const mb = google * (cfg.mbFeePct ?? 0);

  const rec = reconcile({
    gross_sales: gross, discounts, refunds, chargebacks, cogs, payment_fees: fees,
    google_spend: google, meta_spend: meta, mb_fee: mb, chargeback_fees: chargebackFees,
  });
  return {
    store_slug: cfg.slug,
    date: day.date,
    currency: cfg.currency,
    orders,
    online_orders: onlineOrders,
    shop_app_orders: appOrders,
    ...rec,
    cogs_is_estimate: realCogs ? 0 : 1,
    fees_is_estimate: realFees ? 0 : 1,
    usd_fx_rate: usdRate ?? null,
    google_server_value: r2(num(day.server?.net_value)) ?? 0,
    meta_server_value: r2(num(day.meta?.server_value)) ?? 0,
    google_clicks: Math.round(num(day.ads?.clicks)),
    google_impressions: Math.round(num(day.ads?.impressions)),
    // R107 (PNL desk): channel split + raw Ads-currency spend and its FX rate.
    online_gross: r2(grossPost) ?? 0,
    online_refunds: r2(num(day.refunds_shopify)) ?? 0,
    shop_app_gross: r2(appGross) ?? 0,
    shop_app_refunds: r2(num(app?.refunds)) ?? 0,
    google_spend_ads: gaqlOk && day.ads?.spend_cad != null ? r2(num(day.ads.spend_cad)) : null,
    ads_fx_rate: day.fx?.rate ?? null,
    provisional: day.provisional || !hasShop ? 1 : 0,
    synced_at: nowIso,
    tz,
    shop_read_at: shop.fetched_at ?? null,
  };
}

const COLS = [
  'store_slug', 'date', 'currency', 'orders', 'online_orders', 'shop_app_orders', 'gross_sales', 'discounts', 'refunds',
  'chargebacks', 'chargeback_fees', 'net_revenue', 'cogs', 'cogs_is_estimate', 'payment_fees', 'fees_is_estimate', 'mb_fee',
  'google_spend', 'meta_spend', 'net_profit', 'usd_fx_rate', 'google_server_value', 'meta_server_value', 'google_clicks',
  'google_impressions', 'provisional', 'synced_at',
  'online_gross', 'online_refunds', 'shop_app_gross', 'shop_app_refunds', 'google_spend_ads', 'ads_fx_rate',
  'tz', 'shop_read_at',
];

const TABLES = { reporting: 'metrics_daily_snapshot', store: 'metrics_daily_snapshot_store' };
const tableFor = (mode) => TABLES[mode] || TABLES.reporting;

export function upsertSnapshot(db, row, mode = 'reporting') {
  db.prepare(
    `INSERT OR REPLACE INTO ${tableFor(mode)} (${COLS.join(',')}) VALUES (${COLS.map(() => '?').join(',')})`,
  ).run(...COLS.map((c) => row[c] ?? (c === 'tz' ? '' : null)));
}

// ── Writer ───────────────────────────────────────────────────────────────────

/**
 * Recompute and upsert snapshot rows for the reporting days [from, to], plus the same dates
 * in the store's own time zone when its days differ ("Store time"). Background use only.
 * deps: { searchGaql, fetchImpl, fxFetchImpl, makeGraphql, makeGraphqlWithErrors, loadDisputesForStore, buildStoreDays }
 */
export async function refreshDailySnapshots(db, slug, { from, to, deps = {}, nowIso = new Date().toISOString() } = {}) {
  const cfg = getStoreConfig(slug, db);
  const account = getAccount(db, slug);
  const reportTz = getReportingTz(db);
  const shopTz = cfg.timezone || 'UTC';
  // Store time first: its run refreshes Shopify's own day totals, the reporting run's last resort.
  const passes = [{ mode: 'reporting', tz: reportTz, from, to }];
  const storeToday = dayOf(nowIso, shopTz);
  const storeTo = to >= dayOf(nowIso, reportTz) || to > storeToday ? storeToday : to;
  if (from <= storeTo && !sameDays(from, storeTo, shopTz, reportTz)) passes.unshift({ mode: 'store', tz: shopTz, from, to: storeTo });
  const gaqlFrom = passes.map((p) => dateAdd(p.from <= dateAdd(p.to, -8) ? p.from : dateAdd(p.to, -8), -8)).sort()[0];
  const gaqlTo = passes.map((p) => p.to).sort().pop();
  let gaqlOk = false;
  let gaqlCalls = 0;
  let fetched = null; // one Google read serves both clocks
  // R101: reuse the account's daily spend from this run's campaign query when it covers the range.
  const pre = deps.googleDaily;
  const gaql = async (acct, f, t) => {
    if (pre?.spendByDay && pre.from <= f && pre.to >= t && String(pre.accountCurrency || 'CAD') === String(acct?.ads_currency || 'CAD')) {
      const spendByDay = new Map();
      for (const [d, v] of pre.spendByDay) if (d >= f && d <= t) spendByDay.set(d, v);
      gaqlOk = true;
      return { spendByDay, purchasesByDay: new Map(), purchasesByPurchaseDateByDay: new Map(), warnings: [], queryCount: 0 };
    }
    if (!fetched) {
      gaqlCalls += 1;
      fetched = fetchGoogleDailySpendSingleQuery(acct, gaqlFrom < f ? gaqlFrom : f, gaqlTo > t ? gaqlTo : t, { searchGaqlImpl: deps.searchGaql, fetchImpl: deps.fetchImpl });
    }
    const out = await fetched;
    gaqlOk = true;
    return out;
  };
  const sourceLoader = deps.loadDisputesForStore ?? (await import('./sources.js')).loadDisputesForStore;
  const bsd = deps.buildStoreDays ?? buildStoreDays;
  const build = (pass) => bsd(db, cfg, {
    from: pass.from, to: pass.to, zeroFillAds: true, nowIso, clockTz: pass.tz,
    deps: {
      ...deps,
      fetchGaql: gaql,
      loadDisputesForStore: (d, s, dd) => disputesWithLongCache(d, s, dd, sourceLoader),
    },
  });
  const rates = await usdRates(db, cfg, from, gaqlTo, deps);
  const entity = entitySpendByDate(db, slug, from, gaqlTo);

  let written = 0;
  let adsOk = false;
  for (const pass of passes) {
    const table = tableFor(pass.mode);
    const sd = await build(pass);
    const prior = new Map();
    try {
      for (const r of db.prepare(`SELECT date, google_spend FROM ${table} WHERE store_slug = ? AND date BETWEEN ? AND ?`).all(slug, pass.from, pass.to)) prior.set(r.date, r);
    } catch { /* none */ }
    adsOk = gaqlOk && sd.adsValid;
    db.exec('BEGIN');
    try {
      for (const day of sd.days) {
        if (day.date < pass.from || day.date > pass.to) continue;
        upsertSnapshot(db, buildRow(cfg, day, rates.get(day.date) ?? null, prior.get(day.date), entity, adsOk, nowIso, pass.tz), pass.mode);
        if (pass.mode === 'reporting') written += 1;
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return { slug, from, to, rows: written, gaql_calls: gaqlCalls, google: adsOk ? 'ok' : (account ? 'fallback' : 'no_account') };
}

export function snapshotStoreSlugs(db) {
  return getStores(db).map((s) => s.slug);
}

/** Refresh [reporting today − lookback .. today] for every store; one failing store never stops the rest. */
export async function refreshRecentSnapshots(db, { lookbackDays = 1, deps = {}, nowIso = new Date().toISOString(), slugs = null } = {}) {
  const out = [];
  const today = dayOf(nowIso, getReportingTz(db));
  for (const slug of slugs || snapshotStoreSlugs(db)) {
    try {
      out.push(await refreshDailySnapshots(db, slug, { from: dateAdd(today, -lookbackDays), to: today, deps, nowIso }));
    } catch (err) {
      out.push({ slug, error: String(err?.message || err).slice(0, 200) });
    }
  }
  return out;
}

/** Ads account in another zone than the reports: move its spend onto the reporting days first. */
async function hourlySpendFor(db, slug, from, to, tz, deps, nowIso) {
  const account = getAccount(db, slug);
  if (!account?.ads_time_zone || sameDays(from, to, tz, account.ads_time_zone)) return;
  const { refreshAdsShopDays } = await import('../pnl/desk/googleSync.js');
  await refreshAdsShopDays(db, slug, from, to, { searchGaqlImpl: deps.searchGaql, fetchImpl: deps.fetchImpl, nowIso });
}

function marker(db, key) {
  return db.prepare('SELECT detail FROM metrics_backfill_state WHERE key = ?').get(key) || null;
}

/** True when the saved history was built on another clock than today's reporting time zone. */
export function snapshotClockStale(db) {
  try { return marker(db, SNAPSHOT_CLOCK_KEY)?.detail !== getReportingTz(db); } catch { return false; }
}

/**
 * Idempotent backfill (metrics_backfill_state 'daily_snapshot_v1'). Runs once, and again
 * when the reporting time zone changes: every saved day must be on the same clock. Never throws.
 */
export async function backfillDailySnapshots(db, { deps = {}, nowIso = new Date().toISOString(), from = SNAPSHOT_START, force = false } = {}) {
  try {
    const tz = getReportingTz(db);
    if (!force && marker(db, SNAPSHOT_BACKFILL_KEY) && !snapshotClockStale(db)) return { status: 'done_already' };
    let failed = 0; let rows = 0;
    for (const slug of snapshotStoreSlugs(db)) {
      try {
        const today = dayOf(nowIso, tz);
        for (let start = from; start <= today; start = dateAdd(start, 31)) {
          const end = dateAdd(start, 30) < today ? dateAdd(start, 30) : today;
          await hourlySpendFor(db, slug, start, end, tz, deps, nowIso);
          const res = await refreshDailySnapshots(db, slug, { from: start, to: end, deps, nowIso });
          rows += res.rows;
        }
      } catch { failed += 1; }
    }
    if (!failed) {
      db.prepare('INSERT OR REPLACE INTO metrics_backfill_state (key, done_at, detail) VALUES (?, ?, ?)')
        .run(SNAPSHOT_BACKFILL_KEY, nowIso, `rows=${rows}`);
      db.prepare('INSERT OR REPLACE INTO metrics_backfill_state (key, done_at, detail) VALUES (?, ?, ?)')
        .run(SNAPSHOT_CLOCK_KEY, nowIso, tz);
    }
    return { status: failed ? 'partial' : 'ok', rows, failed };
  } catch (err) {
    return { status: 'error', reason: String(err?.message || err).slice(0, 200) };
  }
}

// ── Readers (pure SQLite) ────────────────────────────────────────────────────

/** mode 'store' = the store's own Shopify days (days that are the same on both clocks come from the main table). */
export function readSnapshots(db, slug, from, to, mode = 'reporting') {
  const read = (m) => {
    try {
      return db.prepare(`SELECT * FROM ${tableFor(m)} WHERE store_slug = ? AND date BETWEEN ? AND ? ORDER BY date`).all(slug, from, to);
    } catch { return []; }
  };
  if (mode !== 'store') return read('reporting');
  const own = read('store');
  let shopTz = 'UTC';
  try { shopTz = getStoreConfig(slug, db).timezone || 'UTC'; } catch { /* default */ }
  const byDate = new Map(own.map((r) => [r.date, r]));
  for (const r of read('reporting')) {
    if (sameDay(r.date, shopTz, r.tz || shopTz) && (!byDate.has(r.date) || byDate.get(r.date).synced_at < r.synced_at)) byDate.set(r.date, r);
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

export function latestSyncedAt(db, slugs = null) {
  try {
    const list = slugs && slugs.length ? slugs : null;
    const row = list
      ? db.prepare(`SELECT MAX(synced_at) s FROM metrics_daily_snapshot WHERE store_slug IN (${list.map(() => '?').join(',')})`).get(...list)
      : db.prepare('SELECT MAX(synced_at) s FROM metrics_daily_snapshot').get();
    return row?.s || null;
  } catch { return null; }
}

// ── Aggregation (shared by summary, widget and MCP) ──────────────────────────

const COMPONENTS = ['gross_sales', 'discounts', 'refunds', 'chargebacks', 'cogs', 'payment_fees', 'google_spend', 'meta_spend', 'mb_fee', 'chargeback_fees'];

/** Sum component totals into one block; net_revenue / net_profit derived from the ROUNDED parts. */
export function blockFromComponents(t, extra = {}) {
  const rec = reconcile(t);
  const adCost = r2(rec.google_spend + rec.meta_spend);
  const orders = t.orders || 0;
  return {
    gross: rec.gross_sales,
    discounts: rec.discounts,
    refunds: rec.refunds,
    chargebacks: rec.chargebacks,
    chargeback_fees: rec.chargeback_fees,
    revenue_net: rec.net_revenue,
    orders,
    online_orders: t.online_orders || 0,
    shop_app_orders: t.shop_app_orders || 0,
    aov: orders > 0 ? r2(rec.net_revenue / orders) : null,
    refunds_chargebacks: r2(rec.refunds + rec.chargebacks + rec.chargeback_fees),
    cogs: rec.cogs,
    fees: rec.payment_fees,
    mb_fee: rec.mb_fee,
    google_spend: rec.google_spend,
    meta_spend: rec.meta_spend,
    ad_cost: adCost,
    profit: rec.net_profit,
    margin_pct: rec.net_revenue > 0 ? r4(rec.net_profit / rec.net_revenue) : null,
    mer: adCost > 0 ? r4(rec.net_revenue / adCost) : null,
    google_server_value: r2(t.google_server_value || 0),
    google_server_roas: rec.google_spend > 0 ? r4((t.google_server_value || 0) / rec.google_spend) : null,
    cogs_is_estimate: !!t.cogs_is_estimate,
    fees_is_estimate: !!t.fees_is_estimate,
    profit_days_missing: 0,
    ...extra,
  };
}

/** Sum snapshot rows. useUsd → each money field × that day's usd_fx_rate (null if a rate is missing). */
export function sumSnapshotRows(rows, { useUsd = false } = {}) {
  const t = { orders: 0, online_orders: 0, shop_app_orders: 0, google_server_value: 0, cogs_is_estimate: 0, fees_is_estimate: 0 };
  for (const k of COMPONENTS) t[k] = 0;
  for (const r of rows) {
    const rate = useUsd ? r.usd_fx_rate : 1;
    if (rate == null || !(rate > 0)) return null;
    t.orders += r.orders || 0;
    t.online_orders += r.online_orders || 0;
    t.shop_app_orders += r.shop_app_orders || 0;
    for (const k of COMPONENTS) t[k] += (r[k] || 0) * rate;
    t.google_server_value += (r.google_server_value || 0) * rate;
    if (r.cogs_is_estimate) t.cogs_is_estimate = 1;
    if (r.fees_is_estimate) t.fees_is_estimate = 1;
  }
  return blockFromComponents(t);
}

/** Add finished blocks (USD) for All Stores. */
export function addBlocks(blocks) {
  const t = { orders: 0, online_orders: 0, shop_app_orders: 0, google_server_value: 0, cogs_is_estimate: 0, fees_is_estimate: 0 };
  for (const k of COMPONENTS) t[k] = 0;
  const map = { gross_sales: 'gross', discounts: 'discounts', refunds: 'refunds', chargebacks: 'chargebacks', cogs: 'cogs', payment_fees: 'fees', google_spend: 'google_spend', meta_spend: 'meta_spend', mb_fee: 'mb_fee', chargeback_fees: 'chargeback_fees' };
  for (const b of blocks) {
    t.orders += b.orders || 0;
    t.online_orders += b.online_orders || 0;
    t.shop_app_orders += b.shop_app_orders || 0;
    for (const [k, f] of Object.entries(map)) t[k] += b[f] || 0;
    t.google_server_value += b.google_server_value || 0;
    if (b.cogs_is_estimate) t.cogs_is_estimate = 1;
    if (b.fees_is_estimate) t.fees_is_estimate = 1;
  }
  return blockFromComponents(t);
}

// ── Widget / MCP payloads ────────────────────────────────────────────────────

function presetRange(preset, today) {
  if (preset === 'yesterday') { const y = dateAdd(today, -1); return { from: y, to: y }; }
  if (preset === 'mtd') return { from: `${today.slice(0, 7)}-01`, to: today };
  if (preset === '7d') return { from: dateAdd(today, -6), to: today };
  if (preset === '30d') return { from: dateAdd(today, -29), to: today };
  return { from: today, to: today };
}

function storeName(db, slug) {
  try { return db.prepare('SELECT name FROM stores WHERE slug = ?').get(slug)?.name || slug; } catch { return slug; }
}

function compact(b, withMargin) {
  if (!b) return null;
  const out = {
    revenue_usd: b.revenue_net,
    orders: b.orders,
    ad_spend_usd: b.ad_cost,
    net_profit_usd: b.profit,
  };
  if (withMargin) out.margin_pct = b.margin_pct ?? 0;
  out.mer = b.ad_cost > 0 ? r2(b.revenue_net / b.ad_cost) : 0;
  out.google_roas = b.google_server_roas != null ? r2(b.google_server_roas) : 0;
  return out;
}

/** USD blocks per store for a preset. */
export function usdRangeBlocks(db, preset, { store = null, nowIso = new Date().toISOString() } = {}) {
  const stores = [];
  const { from, to } = presetRange(preset, dayOf(nowIso, getReportingTz(db)));
  for (const cfg of getStores(db)) {
    if (store && cfg.slug !== store) continue;
    const rows = readSnapshots(db, cfg.slug, from, to);
    const block = sumSnapshotRows(rows, { useUsd: true }) || sumSnapshotRows([], { useUsd: true });
    stores.push({ slug: cfg.slug, name: storeName(db, cfg.slug), currency: cfg.currency, block, active: rows.length > 0 && (block.orders > 0 || block.ad_cost > 0) });
  }
  return stores;
}

/** The <2 KB phone-widget payload. */
export function buildWidgetPayload(db, { activeOnly = false, nowIso = new Date().toISOString() } = {}) {
  const today = usdRangeBlocks(db, 'today', { nowIso });
  const mtd = usdRangeBlocks(db, 'mtd', { nowIso });
  const mtdBySlug = new Map(mtd.map((s) => [s.slug, s]));
  const stores = today
    .filter((s) => !activeOnly || s.active || mtdBySlug.get(s.slug)?.active)
    .map((s) => ({
      slug: s.slug,
      name: s.name,
      currency: s.currency,
      today: compact(s.block, false),
      mtd: compact(mtdBySlug.get(s.slug)?.block, false),
    }));
  return {
    synced_at: latestSyncedAt(db),
    currency: 'USD',
    today: compact(addBlocks(today.map((s) => s.block)), true),
    mtd: compact(addBlocks(mtd.map((s) => s.block)), true),
    stores,
  };
}

/** Compact range summary for the MCP tool (range other than 'widget'). */
export function buildRangeSummary(db, range, { store = null, nowIso = new Date().toISOString() } = {}) {
  const per = usdRangeBlocks(db, range, { store, nowIso });
  return {
    synced_at: latestSyncedAt(db, store ? [store] : null),
    range,
    reporting_tz: getReportingTz(db),
    currency: 'USD',
    total: compact(addBlocks(per.map((s) => s.block)), true),
    stores: per.map((s) => ({ slug: s.slug, name: s.name, currency: s.currency, ...compact(s.block, true) })),
  };
}
