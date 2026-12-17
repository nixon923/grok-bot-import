// R78: Admin routes for the metrics sync (mounted on the admin `api` router).
//   POST /api/metrics/sync         { store?, from?, to?, jobs? }
//   GET  /api/metrics/sync-status  ?store=

import { runMetricsSyncForStore, listSyncStores, SYNC_JOBS } from './syncJobs.js';
import { refreshRecentSnapshots, latestSyncedAt } from './snapshots.js';

export const REFRESH_COOLDOWN_MS = 60_000;
const lastRefresh = new WeakMap();

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 31;

function validDate(d) {
  if (!DATE_RE.test(String(d || ''))) return false;
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
}

const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    res.status(500).json({ error: String(err?.message || err).slice(0, 200) });
  }
};

const STATUS_TABLES = [
  { table: 'metrics_meta_spend_daily', col: 'fetched_at' },
  { table: 'metrics_meta_entities_daily', col: 'updated_at' },
  { table: 'metrics_google_entities_daily', col: 'updated_at' },
  { table: 'tracking_funnel_events', col: 'created_at' },
  { table: 'tracking_funnel_daily', col: 'updated_at' },
];

export function mountMetricsSyncAdmin(api, db, deps = {}) {
  api.post('/metrics/sync', wrap(async (req, res) => {
    const { store, from, to, jobs } = req.body || {};
    if ((from && !to) || (!from && to)) return res.status(400).json({ error: 'Give both from and to, or neither.' });
    if (from || to) {
      if (!validDate(from) || !validDate(to)) return res.status(400).json({ error: 'Dates must be YYYY-MM-DD.' });
      if (from > to) return res.status(400).json({ error: 'from must be on or before to.' });
      const days = Math.round((new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86_400_000) + 1;
      if (days > MAX_DAYS) return res.status(400).json({ error: `At most ${MAX_DAYS} days per call.` });
    }
    let jobList;
    if (jobs != null) {
      if (!Array.isArray(jobs) || !jobs.length || jobs.some((j) => !SYNC_JOBS.includes(j))) {
        return res.status(400).json({ error: `jobs must be a subset of ${SYNC_JOBS.join(', ')}.` });
      }
      jobList = [...new Set(jobs)];
    }
    if (store != null && (typeof store !== 'string' || !store.trim())) {
      return res.status(400).json({ error: 'store must be a slug.' });
    }
    const slugs = store ? [store.trim()] : listSyncStores(db);
    const results = [];
    for (const slug of slugs) {
      try {
        results.push(await runMetricsSyncForStore(db, slug, {
          from, to, ...(jobList ? { jobs: jobList } : {}), ...deps,
        }));
      } catch (err) {
        results.push({ slug, error: String(err?.message || err).slice(0, 200) });
      }
    }
    res.json({ results });
  }));

  // R92: the ONE refresh control. 60 s cooldown; refreshes today + yesterday snapshots.
  api.post('/metrics/refresh', wrap(async (req, res) => {
    const store = String(req.body?.store || req.query?.store || '').trim();
    const key = store || '*';
    const nowMs = typeof deps.nowMs === 'function' ? deps.nowMs() : Date.now();
    let state = lastRefresh.get(db);
    if (!state) { state = new Map(); lastRefresh.set(db, state); }
    const slugs = store ? [store] : null;
    const last = store ? Math.max(state.get(key) || 0, state.get('*') || 0) : Math.max(0, ...state.values());
    if (last && nowMs - last < REFRESH_COOLDOWN_MS) {
      return res.json({
        ok: true, status: 'cooldown',
        retry_after_sec: Math.max(1, Math.ceil((REFRESH_COOLDOWN_MS - (nowMs - last)) / 1000)),
        synced_at: latestSyncedAt(db, slugs),
      });
    }
    state.set(key, nowMs);
    const snapshotDeps = {
      searchGaql: deps.searchGaqlImpl || deps.searchGaql,
      fetchImpl: deps.fetchImpl,
      fxFetchImpl: deps.fxFetchImpl,
      makeGraphql: deps.makeGraphql,
      makeGraphqlWithErrors: deps.makeGraphqlWithErrors,
      loadDisputesForStore: deps.loadDisputesForStore,
      ...(deps.snapshotDeps || {}),
    };
    const nowIso = typeof deps.nowIso === 'function' ? deps.nowIso() : (deps.nowIso || new Date().toISOString());
    const run = () => refreshRecentSnapshots(db, { lookbackDays: 1, deps: snapshotDeps, slugs, nowIso });
    if (req.query?.wait === '1') {
      const results = await run();
      return res.json({ ok: true, status: 'refreshed', synced_at: latestSyncedAt(db, slugs), results });
    }
    run().catch((err) => console.warn(`[metrics-refresh] ${String(err?.message || err).slice(0, 200)}`));
    return res.status(202).json({ ok: true, status: 'started', synced_at: latestSyncedAt(db, slugs) });
  }));

  api.get('/metrics/sync-status', wrap(async (req, res) => {
    const store = String(req.query?.store || '').trim();
    const state = store
      ? db.prepare('SELECT * FROM metrics_sync_state WHERE store_slug = ? ORDER BY job').all(store)
      : db.prepare('SELECT * FROM metrics_sync_state ORDER BY store_slug, job').all();
    const tables = {};
    for (const { table, col } of STATUS_TABLES) {
      try {
        const row = store
          ? db.prepare(`SELECT COUNT(*) AS n, MAX(${col}) AS last FROM ${table} WHERE store_slug = ?`).get(store)
          : db.prepare(`SELECT COUNT(*) AS n, MAX(${col}) AS last FROM ${table}`).get();
        tables[table] = { count: Number(row?.n || 0), last: row?.last || null };
      } catch {
        tables[table] = { count: 0, last: null };
      }
    }
    res.json({ store: store || null, state, tables });
  }));
}
