// R78: Admin routes for the metrics sync (mounted on the admin `api` router).
//   POST /api/metrics/sync         { store?, from?, to?, jobs? }
//   GET  /api/metrics/sync-status  ?store=

import { runMetricsSyncForStore, listSyncStores, SYNC_JOBS } from './syncJobs.js';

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
