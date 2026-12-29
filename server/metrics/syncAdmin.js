// R78: Admin routes for the metrics sync (mounted on the admin `api` router).
//   POST /api/metrics/sync         { store?, from?, to?, jobs? }
//   GET  /api/metrics/sync-status  ?store=

import { runMetricsSyncForStore, listSyncStores, SYNC_JOBS, syncAllStoresRecent, lastDailySyncDate } from './syncJobs.js';
import { latestSyncedAt } from './snapshots.js';

export const REFRESH_COOLDOWN_MS = 60_000;
const lastRefresh = new WeakMap();
// R118: the refresh in flight (or the last one), so the button can poll instead of holding
// one long request open (a phone that sleeps or a dropped connection lost the answer).
const activeRefresh = new WeakMap();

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

  // R92/R101: the ONE refresh control, shared by Command Center and Attribution.
  // 60 s cooldown. All stores: today + yesterday — Meta, Google campaigns (2 Composio
  // calls per store; the campaign query also gives the snapshot's spend), snapshots.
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
      makeGraphql: deps.makeGraphql,
      makeGraphqlWithErrors: deps.makeGraphqlWithErrors,
      loadDisputesForStore: deps.loadDisputesForStore,
      ...(deps.snapshotDeps || {}),
    };
    const nowIso = typeof deps.nowIso === 'function' ? deps.nowIso() : (deps.nowIso || new Date().toISOString());
    const run = () => syncAllStoresRecent(db, {
      lookbackDays: 1, googleLevels: ['campaign'], meta: true, catchUp: false, parallel: true,
      slugs, nowIso, snapshotDeps,
      searchGaqlImpl: deps.searchGaqlImpl || deps.searchGaql,
      fetchImpl: deps.fetchImpl, fxFetchImpl: deps.fxFetchImpl, adsMock: deps.adsMock,
    });
    // Performance (product) data: yesterday + today so far, every store, side by side.
    // Yesterday is re-pulled because late conversions and orders still land on it; the
    // 7-day re-pull stays with the hourly product job. Resolves when every store is done.
    const productRefresh = () => {
      if (deps.skipProductTopUp) return Promise.resolve([]);
      if (!deps.productSync && (deps.adsMock || deps.fetchImpl || deps.searchGaql || deps.searchGaqlImpl || process.env.NODE_ENV === 'test')) return Promise.resolve([]);
      const load = deps.productSync ? Promise.resolve({ syncStore: deps.productSync }) : import('../ads/sync.js');
      return load.then(({ syncStore }) => {
        let accounts = [];
        try { accounts = db.prepare("SELECT store_slug, customer_id FROM ads_accounts WHERE enabled = 1 AND channel = 'google'").all(); } catch { accounts = []; }
        const todo = accounts.filter((a) => a.customer_id && (!slugs || slugs.includes(a.store_slug)));
        return Promise.all(todo.map((a) => syncStore(db, a.store_slug, { days: 2, includeToday: true, kind: 'refresh' })
          .then(() => ({ slug: a.store_slug, status: 'ok' }))
          .catch((err) => ({ slug: a.store_slug, status: 'error', reason: String(err?.message || err).slice(0, 200) }))));
      }).catch(() => []);
    };
    const job = { id: nowMs, started_at: new Date(nowMs).toISOString(), finished_at: null, status: 'running', error: '' };
    activeRefresh.set(db, job);
    const all = Promise.all([run(), productRefresh()])
      .then((out) => { job.status = 'done'; return out; })
      .catch((err) => {
        job.status = 'error';
        job.error = String(err?.message || err).slice(0, 200);
        console.warn(`[metrics-refresh] ${job.error}`);
        return [[], []];
      })
      .finally(() => { job.finished_at = new Date().toISOString(); });
    if (req.query?.wait === '1') {
      const [results, products] = await all;
      return res.json({ ok: true, status: 'refreshed', synced_at: latestSyncedAt(db, slugs), results, products });
    }
    return res.status(202).json({ ok: true, status: 'started', refresh_id: job.id, synced_at: latestSyncedAt(db, slugs) });
  }));

  // R101: DB-only status for the shared Refresh button.
  api.get('/metrics/refresh-status', wrap(async (req, res) => {
    const nowMs = typeof deps.nowMs === 'function' ? deps.nowMs() : Date.now();
    const state = lastRefresh.get(db);
    const last = state ? Math.max(0, ...state.values()) : 0;
    const left = last ? REFRESH_COOLDOWN_MS - (nowMs - last) : 0;
    res.json({
      synced_at: latestSyncedAt(db),
      daily_sync_date: lastDailySyncDate(db),
      retry_after_sec: left > 0 ? Math.ceil(left / 1000) : 0,
      refresh: activeRefresh.get(db) ? { ...activeRefresh.get(db), running: activeRefresh.get(db).status === 'running' } : null,
    });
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
