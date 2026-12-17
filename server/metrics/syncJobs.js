// R78: Hourly metrics sync — Meta spend, Meta entities, Google entities.
// One failing store or job never stops the others and never throws out of a tick.

import { getToken, redactToken } from '../meta/routes.js';
import { getStores } from '../pnl/config.js';
import { dayInZone } from '../ads/shopify.js';
import { fetchMetaSpend, resolveMetaAdAccount } from './channels.js';
import { getStoreInfo, writeSyncState, syncMetaEntities, syncGoogleEntities, chunkRange } from './entities.js';
import { rollupFunnelDaily } from '../tracking/funnelMaintenance.js';
import { refreshRecentSnapshots, refreshDailySnapshots, backfillDailySnapshots, SNAPSHOT_START } from './snapshots.js';

export const SYNC_JOBS = ['meta_spend', 'meta_entities', 'google_entities', 'funnel_rollup', 'daily_snapshot'];
const DEFAULT_JOBS = ['meta_spend', 'meta_entities', 'google_entities'];
const shortErr = (err) => redactToken(String(err?.message || err || 'error')).slice(0, 200);

function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Yesterday (store tz) .. max(today store tz, today UTC). */
export function defaultSyncWindow(db, slug, now = new Date()) {
  const { timezone } = getStoreInfo(db, slug);
  const todayStore = dayInZone(now.toISOString(), timezone);
  const todayUtc = now.toISOString().slice(0, 10);
  return { from: addDays(todayStore, -1), to: todayStore > todayUtc ? todayStore : todayUtc };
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
    const skipped = result.reason === 'no_token' || result.reason === 'no_ad_account';
    writeSyncState(db, slug, 'meta_spend', { status: skipped ? 'skipped' : 'error', detail: result.reason || '' });
    if (!skipped) console.warn(`[metrics-sync] ${slug} meta_spend: ${shortErr(result.reason)}`);
  }
  return result;
}

/** One-time 30-day Meta catch-up (spend + entities, 7-day chunks). */
export async function runMetaBackfill30(db, slug, { fetchImpl, fxFetchImpl, now = new Date() } = {}) {
  const done = db.prepare("SELECT status FROM metrics_sync_state WHERE store_slug = ? AND job = 'meta_backfill30'").get(slug);
  if (done?.status === 'ok') return { status: 'done_already' };
  if (!getToken(slug) || !resolveMetaAdAccount(db, slug)) return { status: 'skipped' };
  const { to } = defaultSyncWindow(db, slug, now);
  const from = addDays(to, -30);
  let rows = 0;
  const errors = [];
  for (const [since, until] of chunkRange(from, to, 7)) {
    const spend = await fetchMetaSpend(db, slug, since, until, { fetchImpl, fxFetchImpl });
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

export function startMetricsSyncScheduler(db) {
  if (process.env.NODE_ENV === 'test') return { stop() {} };
  if ((process.env.METRICS_SYNC_CRON || '').trim() === '0') return { stop() {} };
  let running = false;
  let fastRunning = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      await runMetricsSyncTick(db);
      // 7-day snapshot refresh rides the hourly tick.
      await refreshRecentSnapshots(db, { lookbackDays: 6 });
    } catch (err) {
      console.warn(`[metrics-sync] tick failed: ${shortErr(err)}`);
    } finally {
      running = false;
    }
  }
  // R92: every 15 min refresh today + yesterday (1 GAQL query per store).
  async function fast() {
    if (fastRunning || running) return;
    fastRunning = true;
    try {
      await refreshRecentSnapshots(db, { lookbackDays: 1 });
    } catch (err) {
      console.warn(`[metrics-sync] snapshot refresh failed: ${shortErr(err)}`);
    } finally {
      fastRunning = false;
    }
  }
  const boot = setTimeout(tick, 45_000);
  boot.unref?.();
  const bootFast = setTimeout(fast, 30_000);
  bootFast.unref?.();
  const bootBackfill = setTimeout(() => {
    backfillDailySnapshots(db).catch((err) => console.warn(`[metrics-sync] snapshot backfill failed: ${shortErr(err)}`));
  }, 60_000);
  bootBackfill.unref?.();
  const timer = setInterval(tick, 60 * 60 * 1000);
  timer.unref?.();
  const fastTimer = setInterval(fast, 15 * 60 * 1000);
  fastTimer.unref?.();
  return {
    stop() {
      clearTimeout(boot);
      clearTimeout(bootFast);
      clearTimeout(bootBackfill);
      clearInterval(timer);
      clearInterval(fastTimer);
    },
  };
}
