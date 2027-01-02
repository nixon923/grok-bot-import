// R78: Metrics sync jobs — Meta spend, Meta entities, Google entities.
// R101: scheduled once a day (early morning Vancouver); see startMetricsSyncScheduler.
// One failing store or job never stops the others and never throws out of a tick.

import { getToken, redactToken } from '../meta/routes.js';
import { metaAccess, META_NOT_CONNECTED } from '../meta/access.js';
import { syncGoogleSettings, syncMetaSettings } from '../ads/campaignSettings.js';
import { syncClickCampaigns } from '../tracking/clickCampaigns.js';
import { backfillMissingCampaigns, rollupFunnelDaily } from '../tracking/funnelMaintenance.js';
import { getStores, getStoreConfig } from '../pnl/config.js';
import { dayInZone, makeGraphql } from '../ads/shopify.js';
import { getStore } from '../db.js';
import { syncProductCatalog } from '../pnl/desk/products.js';
import { fetchMetaSpend, resolveMetaAdAccount } from './channels.js';
import { getStoreInfo, writeSyncState, syncMetaEntities, syncGoogleEntities, chunkRange } from './entities.js';
import { refreshDailySnapshots, backfillDailySnapshots, snapshotClockStale, SNAPSHOT_START } from './snapshots.js';
import { ensureSavedDays } from '../pnl/desk/clock.js';
import { refreshAdsShopDays, syncGoogleChanges } from '../pnl/desk/googleSync.js';
import { syncLedger } from '../pnl/desk/ledger.js';
import { syncPayouts } from '../pnl/desk/payouts.js';
import { ensureBocRates } from '../pnl/desk/bocfx.js';
import { adsMockEnabled } from '../ads/mock.js';
import { rebuildShopSales } from '../ads/sync.js';
import { dayOf, getReportingTz } from '../lib/reportingDay.js';

export const SYNC_JOBS = ['meta_spend', 'meta_entities', 'google_entities', 'funnel_rollup', 'daily_snapshot'];
const DEFAULT_JOBS = ['meta_spend', 'meta_entities', 'google_entities'];
const shortErr = (err) => redactToken(String(err?.message || err || 'error')).slice(0, 200);

function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Yesterday .. today, wide enough for the reporting clock, the Ads account's day and UTC. */
export function defaultSyncWindow(db, slug, now = new Date()) {
  const { timezone } = getStoreInfo(db, slug);
  const iso = now.toISOString();
  const local = [dayInZone(iso, timezone), dayOf(iso, getReportingTz(db))].sort();
  const todayUtc = iso.slice(0, 10);
  return { from: addDays(local[0], -1), to: local[1] > todayUtc ? local[1] : todayUtc };
}

export async function runMetaSpendSync(db, slug, { from, to, fetchImpl, fxFetchImpl } = {}) {
  let result;
  try {
    result = await fetchMetaSpend(db, slug, from, to, { fetchImpl, fxFetchImpl });
  } catch (err) {
    result = { status: 'unavailable', reason: shortErr(err) };
  }
  if (result.status === 'ok') {
    const detail = result.fx_missing_days ? `fx_missing_days=${result.fx_missing_days}` : '';
    writeSyncState(db, slug, 'meta_spend', { status: 'ok', detail, rows: result.rows || 0 });
  } else {
    const skipped = result.reason === 'no_token' || result.reason === 'no_ad_account' || result.reason === META_NOT_CONNECTED;
    writeSyncState(db, slug, 'meta_spend', { status: skipped ? 'skipped' : 'error', detail: result.reason || '' });
    if (!skipped) console.warn(`[metrics-sync] ${slug} meta_spend: ${shortErr(result.reason)}`);
  }
  return result;
}

/** One-time 30-day Meta catch-up (spend + entities, 7-day chunks). */
export async function runMetaBackfill30(db, slug, { fetchImpl, fxFetchImpl, now = new Date() } = {}) {
  const done = db.prepare("SELECT status FROM metrics_sync_state WHERE store_slug = ? AND job = 'meta_backfill30'").get(slug);
  if (done?.status === 'ok') return { status: 'done_already' };
  if (!metaAccess(slug) || !resolveMetaAdAccount(db, slug)) return { status: 'skipped' };
  const { to } = defaultSyncWindow(db, slug, now);
  const from = addDays(to, -30);
  let rows = 0;
  const errors = [];
  for (const [since, until] of chunkRange(from, to, 7)) {
    const spend = await fetchMetaSpend(db, slug, since, until, { fetchImpl, fxFetchImpl });
    if (spend.reason === META_NOT_CONNECTED) return { status: 'skipped' };
    if (spend.status !== 'ok') { errors.push(`spend ${since}: ${spend.reason}`); break; }
    rows += spend.rows || 0;
    const ent = await syncMetaEntities(db, slug, since, until, { fetchImpl, fxFetchImpl });
    rows += ent.rows || 0;
    if (ent.status === 'error') errors.push(`entities ${since}: ${ent.reason || 'error'}`);
  }
  const status = errors.length ? 'error' : 'ok';
  writeSyncState(db, slug, 'meta_backfill30', { status, detail: errors.join('; ') || `${from}..${to}`, rows });
  return { status, rows, from, to, errors };
}

/** R92: one-time Google entities history backfill (Nov 1 → today), 31-day chunks. */
export async function runGoogleEntitiesBackfill(db, slug, { searchGaqlImpl, fetchImpl, fxFetchImpl, adsMock, now = new Date(), from = SNAPSHOT_START } = {}) {
  const done = db.prepare("SELECT status FROM metrics_sync_state WHERE store_slug = ? AND job = 'google_entities_backfill'").get(slug);
  if (done?.status === 'ok') return { status: 'done_already' };
  const { to } = defaultSyncWindow(db, slug, now);
  const res = await syncGoogleEntities(db, slug, from, to, { searchGaqlImpl, fetchImpl, fxFetchImpl, adsMock });
  if (res.status === 'skipped') return { status: 'skipped', reason: res.reason };
  const ok = res.ok !== false && res.status !== 'error';
  writeSyncState(db, slug, 'google_entities_backfill', {
    status: ok ? 'ok' : 'error', detail: ok ? `${from}..${to}` : String(res.reason || 'error').slice(0, 200), rows: res.rows || 0,
  });
  return { status: ok ? 'ok' : 'error', rows: res.rows || 0, from, to };
}

export async function runMetricsSyncForStore(db, slug, opts = {}) {
  const {
    jobs = DEFAULT_JOBS, fetchImpl, fxFetchImpl, searchGaqlImpl, adsMock, catchUp = true,
  } = opts;
  let { from, to } = opts;
  const results = {};
  try {
    if (!from || !to) ({ from, to } = defaultSyncWindow(db, slug));
  } catch (err) {
    return { slug, results: { window: { ok: false, status: 'error', reason: shortErr(err) } } };
  }

  if (catchUp && (jobs.includes('meta_spend') || jobs.includes('meta_entities'))) {
    try {
      const bf = await runMetaBackfill30(db, slug, { fetchImpl, fxFetchImpl });
      if (bf.status !== 'done_already' && bf.status !== 'skipped') results.meta_backfill30 = bf;
    } catch (err) {
      results.meta_backfill30 = { status: 'error', reason: shortErr(err) };
    }
  }

  if (catchUp && jobs.includes('google_entities')) {
    try {
      const gb = await runGoogleEntitiesBackfill(db, slug, { searchGaqlImpl, fetchImpl, fxFetchImpl, adsMock });
      if (gb.status !== 'done_already' && gb.status !== 'skipped') results.google_entities_backfill = gb;
    } catch (err) {
      results.google_entities_backfill = { status: 'error', reason: shortErr(err) };
    }
  }

  for (const job of jobs) {
    try {
      if (job === 'daily_snapshot') {
        results[job] = await refreshDailySnapshots(db, slug, {
          from, to: to > from ? to : from,
          deps: { searchGaql: searchGaqlImpl, fetchImpl, fxFetchImpl, ...(opts.snapshotDeps || {}) },
        });
        writeSyncState(db, slug, 'daily_snapshot', { status: 'ok', detail: `${results[job].google}`, rows: results[job].rows });
      } else if (job === 'meta_spend') {
        results[job] = await runMetaSpendSync(db, slug, { from, to, fetchImpl, fxFetchImpl });
      } else if (job === 'meta_entities') {
        results[job] = await syncMetaEntities(db, slug, from, to, { fetchImpl, fxFetchImpl });
      } else if (job === 'google_entities') {
        results[job] = await syncGoogleEntities(db, slug, from, to, { fetchImpl, fxFetchImpl, searchGaqlImpl, adsMock });
      } else if (job === 'funnel_rollup') {
        results[job] = { ok: true, status: 'ok', ...rollupFunnelDaily(db, slug, from, to) };
      } else {
        results[job] = { ok: false, status: 'error', reason: 'unknown_job' };
      }
    } catch (err) {
      const reason = shortErr(err);
      results[job] = { ok: false, status: 'error', reason };
      writeSyncState(db, slug, job, { status: 'error', detail: reason });
      console.warn(`[metrics-sync] ${slug} ${job}: ${reason}`);
    }
  }
  return { slug, from, to, results };
}

export function listSyncStores(db) {
  const slugs = new Set(getStores(db).map((s) => s.slug));
  try {
    for (const r of db.prepare("SELECT store_slug FROM meta_launch_settings WHERE ad_account_id != ''").all()) slugs.add(r.store_slug);
  } catch { /* table missing */ }
  try {
    for (const r of db.prepare("SELECT store_slug FROM ads_accounts WHERE enabled = 1 AND customer_id != ''").all()) slugs.add(r.store_slug);
  } catch { /* table missing */ }
  return [...slugs].filter(Boolean);
}

export async function runMetricsSyncTick(db, opts = {}) {
  const out = [];
  let stores = [];
  try { stores = listSyncStores(db); } catch { stores = []; }
  for (const slug of stores) {
    try {
      out.push(await runMetricsSyncForStore(db, slug, opts));
    } catch (err) {
      out.push({ slug, error: shortErr(err) });
    }
  }
  return out;
}

// ── R101: once-a-day sync + the shared Refresh ──────────────────────────────
// Command Center / Attribution read only saved rows. The only writers are:
//   • the daily sync (early morning Vancouver): last 7 days + today, all stores,
//     Meta spend/entities, Google campaign + ad group + ad entities, snapshots;
//   • the Refresh button (60 s cooldown): today + yesterday, campaign level.
// Google: the campaign spend query doubles as the snapshot's account spend, so a
// store costs 2 Composio calls per level (spend + purchases) and nothing more.

export const DAILY_SYNC_KEY = 'metrics_daily_sync';
export const DAILY_SYNC_TZ = 'America/Vancouver';
const GOOGLE_ALL_LEVELS = ['campaign', 'adset', 'ad'];

/**
 * Google range the snapshot writer will ask for, on both clocks (reporting day and store day):
 * (today − lookback, capped at −8) − 8 .. today.
 */
function snapshotGoogleRange(today, storeToday, lookbackDays, adsToday) {
  const first = today < storeToday ? today : storeToday;
  const from = addDays(today, -lookbackDays);
  const computeFrom = from <= addDays(first, -8) ? from : addDays(first, -8);
  return { from: addDays(computeFrom, -8), to: [today, storeToday, adsToday].sort().pop() };
}

/**
 * One store: Meta (spend + entities), Google entities, then snapshots for
 * [today − lookbackDays .. today]. Never throws.
 */
export async function syncStoreRecent(db, slug, opts = {}) {
  const {
    lookbackDays = 1, googleLevels = ['campaign'], meta = true, catchUp = false,
    fetchImpl, fxFetchImpl, searchGaqlImpl, adsMock, snapshotDeps = {},
  } = opts;
  const nowIso = opts.nowIso || new Date().toISOString();
  const now = new Date(nowIso);
  const results = {};
  let win;
  try {
    win = defaultSyncWindow(db, slug, now);
  } catch (err) {
    return { slug, results: { window: { ok: false, status: 'error', reason: shortErr(err) } } };
  }
  const metaFrom = addDays(win.to, -lookbackDays);

  if (catchUp) {
    try {
      const bf = await runMetaBackfill30(db, slug, { fetchImpl, fxFetchImpl, now });
      if (bf.status !== 'done_already' && bf.status !== 'skipped') results.meta_backfill30 = bf;
    } catch (err) { results.meta_backfill30 = { status: 'error', reason: shortErr(err) }; }
    try {
      const gb = await runGoogleEntitiesBackfill(db, slug, { searchGaqlImpl, fetchImpl, fxFetchImpl, adsMock, now });
      if (gb.status !== 'done_already' && gb.status !== 'skipped') results.google_entities_backfill = gb;
    } catch (err) { results.google_entities_backfill = { status: 'error', reason: shortErr(err) }; }
  }

  if (meta) {
    try { results.meta_spend = await runMetaSpendSync(db, slug, { from: metaFrom, to: win.to, fetchImpl, fxFetchImpl }); }
    catch (err) { results.meta_spend = { ok: false, status: 'error', reason: shortErr(err) }; }
    if (results.meta_spend.reason !== META_NOT_CONNECTED) {
      // Through Composio a Refresh reads campaigns only (like Google); the daily job reads every level.
      const levels = catchUp || getToken(slug) ? null : ['campaign'];
      try { results.meta_entities = await syncMetaEntities(db, slug, metaFrom, win.to, { fetchImpl, fxFetchImpl, levels }); }
      catch (err) { results.meta_entities = { ok: false, status: 'error', reason: shortErr(err) }; }
      if (opts.adSettings !== false) results.meta_settings = await syncMetaSettings(db, slug, { fetchImpl, nowIso });
    }
  }

  let storeCfg = null;
  try { storeCfg = getStoreConfig(slug, db); } catch { storeCfg = null; }
  const today = storeCfg ? dayOf(nowIso, getReportingTz(db)) : win.to; // the reporting day
  const storeToday = storeCfg ? dayInZone(nowIso, storeCfg.timezone || 'UTC') : win.to;
  const gRange = snapshotGoogleRange(today, storeToday, lookbackDays, win.to);

  let googleDaily = null;
  if (googleLevels.length) {
    try {
      const g = await syncGoogleEntities(db, slug, gRange.from, gRange.to, {
        fetchImpl, fxFetchImpl, searchGaqlImpl, adsMock, levels: googleLevels,
      });
      googleDaily = g.dailySpend || null;
      const { dailySpend, ...rest } = g;
      results.google_entities = rest;
    } catch (err) {
      results.google_entities = { ok: false, status: 'error', reason: shortErr(err) };
    }
  }

  // R113: current budgets + status, then Google's click log for purchases with no campaign.
  if (googleLevels.length && opts.adSettings !== false) {
    results.google_settings = await syncGoogleSettings(db, slug, { searchGaqlImpl, fetchImpl, adsMock, nowIso });
    results.click_campaigns = await syncClickCampaigns(db, slug, { searchGaqlImpl, fetchImpl, adsMock, nowIso, maxDays: catchUp ? 10 : 2 });
    try { backfillMissingCampaigns(db, slug); } catch { /* runs hourly too */ }
  }

  // R107 PNL desk: Google spend by hour, moved onto any clock the Ads account does not keep
  // (the store's own day for "Store time"), and, once a day, budget/status changes.
  // R108 P&L order ledger: incremental Shopify read (usually one call) so every refresh keeps the P&L exact.
  if (storeCfg && !(adsMock ?? adsMockEnabled()) && opts.pnlDesk !== false && opts.ledger !== false) {
    try {
      const r = await (opts.syncLedgerImpl || syncLedger)(db, slug, { fetchImpl, nowIso });
      if (r.status !== 'skipped') results.pnl_ledger = r;
    } catch (err) { results.pnl_ledger = { ok: false, status: 'error', reason: shortErr(err) }; }
    // R111: product status / price / unit cost for the P&L product check (≤ every 30 min).
    try {
      const store = opts.syncCatalogImpl ? null : getStore(db, slug);
      const r = opts.syncCatalogImpl
        ? await opts.syncCatalogImpl(db, slug, { nowIso })
        : (store?.shopify_domain && !opts.syncLedgerImpl ? await syncProductCatalog(db, slug, { graphql: makeGraphql(db, store, { fetchImpl }), nowIso }) : { status: 'skipped' });
      if (r.status === 'ok') results.pnl_catalog = r;
    } catch (err) { results.pnl_catalog = { ok: false, status: 'error', reason: shortErr(err) }; }
    // R110 books bridge: payouts (one call) and, once a day, Bank of Canada rates.
    try {
      const r = await (opts.syncPayoutsImpl || syncPayouts)(db, slug, { fetchImpl, nowIso });
      if (r.status !== 'skipped') results.pnl_payouts = r;
    } catch (err) { results.pnl_payouts = { ok: false, status: 'error', reason: shortErr(err) }; }
    try { results.pnl_boc = await (opts.ensureBocImpl || ensureBocRates)(db, { fetchImpl, today: String(nowIso).slice(0, 10) }); }
    catch (err) { results.pnl_boc = { ok: false, status: 'error', reason: shortErr(err) }; }
  }
  if (storeCfg && googleLevels.length && !(adsMock ?? adsMockEnabled()) && opts.pnlDesk !== false) {
    try {
      const r = await refreshAdsShopDays(db, slug, addDays(today, -lookbackDays - 1), today, { searchGaqlImpl, fetchImpl, nowIso });
      if (r.status !== 'skipped') results.pnl_ads_shopday = r;
    } catch (err) { results.pnl_ads_shopday = { ok: false, status: 'error', reason: shortErr(err) }; }
    if (catchUp) {
      try { results.pnl_changes = await syncGoogleChanges(db, slug, addDays(today, -7), today, { searchGaqlImpl, fetchImpl }); }
      catch (err) { results.pnl_changes = { ok: false, status: 'error', reason: shortErr(err) }; }
    }
  }

  if (storeCfg) {
    // Shopify is read live for today/yesterday on every sync (Admin API, no Composio), so
    // Refresh shows orders placed since the last read. Tests and mocks inject their own.
    const injected = adsMock ?? adsMockEnabled() ? true : Boolean(fetchImpl || searchGaqlImpl || process.env.NODE_TEST_CONTEXT);
    const shopifyDeps = !injected && !snapshotDeps.makeGraphql ? await liveShopifyDeps() : {};
    try {
      results.daily_snapshot = await refreshDailySnapshots(db, slug, {
        from: addDays(today, -lookbackDays), to: today, nowIso,
        deps: {
          searchGaql: searchGaqlImpl, fetchImpl, fxFetchImpl, ...shopifyDeps, ...snapshotDeps, shopMaxAgeMs: 60_000,
          ...(googleDaily ? { googleDaily } : {}),
        },
      });
      writeSyncState(db, slug, 'daily_snapshot', { status: 'ok', detail: `${results.daily_snapshot.google}`, rows: results.daily_snapshot.rows });
    } catch (err) {
      const reason = shortErr(err);
      results.daily_snapshot = { ok: false, status: 'error', reason };
      writeSyncState(db, slug, 'daily_snapshot', { status: 'error', detail: reason });
    }
  }
  return { slug, results };
}

async function liveShopifyDeps() {
  try {
    const { makeGraphql, makeGraphqlWithErrors } = await import('../ads/shopify.js');
    return { makeGraphql, makeGraphqlWithErrors };
  } catch { return {}; }
}

/** Every store (one after another, or side by side with `parallel`); one failing store never stops the rest. */
export async function syncAllStoresRecent(db, opts = {}) {
  const out = [];
  let stores = [];
  try {
    const set = new Set(listSyncStores(db));
    for (const s of getStores(db)) set.add(s.slug);
    stores = opts.slugs?.length ? opts.slugs : [...set].filter(Boolean);
  } catch { stores = opts.slugs || []; }
  const one = async (slug) => {
    try { return await syncStoreRecent(db, slug, opts); }
    catch (err) { return { slug, error: shortErr(err) }; }
  };
  // The on-demand Refresh pulls stores side by side (each store's own steps stay in order),
  // so it takes about as long as the slowest store instead of all of them added up.
  if (opts.parallel) return Promise.all(stores.map(one));
  for (const slug of stores) out.push(await one(slug));
  return out;
}

/** The once-a-day job: 7 days back + today, every Google level, one-time catch-ups. */
export function runDailyMetricsSync(db, opts = {}) {
  return syncAllStoresRecent(db, { lookbackDays: 7, googleLevels: GOOGLE_ALL_LEVELS, meta: true, catchUp: true, ...opts });
}

export function vancouverClock(nowIso) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: DAILY_SYNC_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(nowIso)).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

export function lastDailySyncDate(db) {
  try { return db.prepare('SELECT detail FROM metrics_backfill_state WHERE key = ?').get(DAILY_SYNC_KEY)?.detail || null; }
  catch { return null; }
}

/** True once per Vancouver day, at or after `hour` local. */
export function dailySyncDue(db, nowIso = new Date().toISOString(), hour = 4) {
  const clock = vancouverClock(nowIso);
  if (clock.hour < hour) return false;
  return lastDailySyncDate(db) !== clock.date;
}

export function markDailySync(db, nowIso = new Date().toISOString()) {
  try {
    db.prepare('INSERT OR REPLACE INTO metrics_backfill_state (key, done_at, detail) VALUES (?, ?, ?)')
      .run(DAILY_SYNC_KEY, nowIso, vancouverClock(nowIso).date);
  } catch { /* best effort */ }
}

/** Run the daily job if it is due. Marks the day first so a crash never loops on Composio. */
export async function maybeRunDailySync(db, { nowIso = new Date().toISOString(), hour = 4, ...opts } = {}) {
  if (!dailySyncDue(db, nowIso, hour)) return { status: 'not_due' };
  markDailySync(db, nowIso);
  const results = await runDailyMetricsSync(db, { nowIso, ...opts });
  return { status: 'ran', results };
}

let rebuilding = null;
/**
 * Put the saved history on the current reporting clock: orders and refunds from their exact
 * times, then the daily snapshots and the visit rollup. Does nothing when it already is.
 * Runs at boot and after the reporting time zone changes. One at a time.
 */
export function rebuildReportingHistory(db, opts = {}) {
  const run = async () => {
    const days = ensureSavedDays(db);
    const moved = snapshotClockStale(db);
    // Product sales (Performance) re-read per store; each store remembers the clock it is on.
    const sales = {};
    if (!process.env.NODE_TEST_CONTEXT || opts.salesGraphql) {
      for (const slug of listSyncStores(db)) sales[slug] = await rebuildShopSales(db, slug, { graphql: opts.salesGraphql, ...(opts.nowIso ? { nowIso: opts.nowIso } : {}) });
    }
    const deps = opts.deps || {};
    const snapshots = await backfillDailySnapshots(db, { deps, ...(opts.nowIso ? { nowIso: opts.nowIso } : {}) });
    if (moved && snapshots.status === 'ok') {
      const today = dayOf(opts.nowIso || Date.now(), getReportingTz(db));
      for (const slug of listSyncStores(db)) {
        try {
          // Only days whose raw visits are all still here (the prune keeps 120 days).
          const first = db.prepare(`SELECT MIN(ts) t FROM (SELECT MIN(ts) ts FROM tracking_touchpoints WHERE store_slug = ? UNION ALL SELECT MIN(ts) FROM tracking_funnel_events WHERE store_slug = ?)`).get(slug, slug)?.t;
          if (!first) continue;
          const from = [addDays(dayOf(Number(first), getReportingTz(db)), 1), addDays(today, -100)].sort().pop();
          if (from <= today) rollupFunnelDaily(db, slug, from, today);
        } catch { /* the hourly rollup keeps recent days right */ }
      }
    }
    return { days, snapshots, sales };
  };
  const next = (rebuilding || Promise.resolve()).catch(() => {}).then(run);
  rebuilding = next;
  next.catch(() => {}).finally(() => { if (rebuilding === next) rebuilding = null; });
  return next;
}

export function startMetricsSyncScheduler(db) {
  if (process.env.NODE_ENV === 'test') return { stop() {} };
  if ((process.env.METRICS_SYNC_CRON || '').trim() === '0') return { stop() {} };
  const hourEnv = Number.parseInt(process.env.METRICS_DAILY_HOUR || '', 10);
  const hour = Number.isFinite(hourEnv) && hourEnv >= 0 && hourEnv <= 23 ? hourEnv : 4;
  let running = false;
  async function check() {
    if (running) return;
    running = true;
    try {
      await maybeRunDailySync(db, { hour, nowIso: new Date().toISOString() });
    } catch (err) {
      console.warn(`[metrics-sync] daily sync failed: ${shortErr(err)}`);
    } finally {
      running = false;
    }
  }
  // Orders, refunds and changes on the reporting clock right away (SQLite only).
  const days = ensureSavedDays(db);
  if (days.status === 'error') console.warn(`[metrics-sync] reporting days: ${days.reason}`);
  // Checks are local (SQLite only); Composio is called at most once per Vancouver day.
  const boot = setTimeout(check, 45_000);
  boot.unref?.();
  const bootBackfill = setTimeout(() => {
    rebuildReportingHistory(db).catch((err) => console.warn(`[metrics-sync] snapshot backfill failed: ${shortErr(err)}`));
  }, 60_000);
  bootBackfill.unref?.();
  const timer = setInterval(check, 10 * 60 * 1000);
  timer.unref?.();
  return {
    stop() {
      clearTimeout(boot);
      clearTimeout(bootBackfill);
      clearInterval(timer);
    },
  };
}
