// P&L API routes. Mounted under /api (admin-authed) by server/app.js.
import { runDay } from './run.js';
import { getStores } from './config.js';
import { runTrueDay, isTrueEnabled, getTrueRow } from './true/index.js';
import { mountPnlDesk } from './desk/routes.js';

function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
}

export function mountPnl(api, db, deps = {}) {
  mountPnlDesk(api, db, deps);
  /**
   * POST /api/pnl/run
   * Body: { store, date, dryRun?, rebuildTab? }
   * Runs the P&L for the given store+date.
   */
  api.post(
    '/pnl/run',
    asyncRoute(async (req, res) => {
      const { store, date, dryRun = true, rebuildTab = false } = req.body || {};

      if (!store || typeof store !== 'string') {
        return res.status(400).json({ error: 'store is required' });
      }
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
      }

      try {
        const result = await runDay(db, store, date, {
          dryRun: Boolean(dryRun),
          rebuildTab: Boolean(rebuildTab),
        });
        return res.json({
          ok: true,
          runId: result.runId,
          dryRun: Boolean(dryRun),
          skipped: result.skipped || false,
          recap: result.recapText,
          row: result.row,
        });
      } catch (err) {
        return res.status(500).json({ error: err.message || String(err) });
      }
    }),
  );

  /**
   * GET /api/pnl/runs?store=&limit=
   * Returns the last N runs (default 20).
   */
  api.get('/pnl/runs', (req, res) => {
    const store = req.query.store || null;
    const limit = Math.min(parseInt(req.query.limit ?? 20, 10) || 20, 200);

    let rows;
    if (store) {
      rows = db
        .prepare(
          `SELECT id, store, date, mode, status, recap_text, error, started_at, finished_at
           FROM pnl_runs WHERE store = ? ORDER BY id DESC LIMIT ?`,
        )
        .all(store, limit);
    } else {
      rows = db
        .prepare(
          `SELECT id, store, date, mode, status, recap_text, error, started_at, finished_at
           FROM pnl_runs ORDER BY id DESC LIMIT ?`,
        )
        .all(limit);
    }

    res.json({ runs: rows });
  });

  /**
   * GET /api/pnl/runs/:id
   * Returns full run details including row_json.
   */
  api.get('/pnl/runs/:id', (req, res) => {
    const run = db
      .prepare(`SELECT * FROM pnl_runs WHERE id = ?`)
      .get(req.params.id);
    if (!run) return res.status(404).json({ error: 'Run not found' });

    let row = {};
    try {
      row = JSON.parse(run.row_json || '{}');
    } catch { /* ignore */ }

    const writes = db
      .prepare(`SELECT * FROM pnl_writes WHERE run_id = ? ORDER BY id`)
      .all(run.id);

    res.json({ run: { ...run, row }, writes });
  });

  /**
   * GET /api/pnl/stores
   * Returns configured PNL stores.
   */
  api.get('/pnl/stores', (_req, res) => {
    const stores = getStores(db).map(({ slug, currency, timezone, sheetId }) => ({
      slug,
      currency,
      timezone,
      sheetConfigured: Boolean(sheetId),
    }));
    res.json({ stores });
  });

  /**
   * POST /api/pnl/true/run
   * Body: { store, date, dryRun?, fxMode? }
   * Run true-profit P&L for a store+date.
   * Requires PNL_TRUE_ENABLED=true.
   */
  api.post(
    '/pnl/true/run',
    asyncRoute(async (req, res) => {
      const { store, date, dryRun = true, fxMode } = req.body || {};

      if (!store || typeof store !== 'string') {
        return res.status(400).json({ error: 'store is required' });
      }
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
      }
      if (!isTrueEnabled()) {
        return res.status(503).json({
          error: 'PNL_TRUE_ENABLED is not set; set it to "true" to enable true-profit runs',
        });
      }

      try {
        const result = await runTrueDay(db, store, date, {
          dryRun: Boolean(dryRun),
          fxMode,
          _bypass_gate: true, // gate already checked above
        });
        return res.json({
          ok: true,
          dryRun: Boolean(dryRun),
          runId: result.runId,
          recap: result.recapText,
          trueRow: result.trueRow,
        });
      } catch (err) {
        return res.status(500).json({ error: err.message || String(err) });
      }
    }),
  );

  /**
   * GET /api/pnl/daily?store=&from=&to=
   * Returns daily true-profit rows for a date range.
   */
  api.get('/pnl/daily', (req, res) => {
    const { store, from, to } = req.query;
    if (!store) return res.status(400).json({ error: 'store is required' });
    if (!from || !to) return res.status(400).json({ error: 'from and to are required' });

    // pnl_true_runs is created by the pnl-true layer; return empty array if table missing
    const tableExists = db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='pnl_true_runs'`,
    ).get();
    if (!tableExists) {
      return res.json({ store, from, to, rows: [] });
    }

    const rows = db
      .prepare(
        `SELECT date, row_json FROM pnl_true_runs
         WHERE store = ? AND date >= ? AND date <= ? AND status = 'ok'
         ORDER BY date`,
      )
      .all(store, from, to);

    res.json({
      store,
      from,
      to,
      rows: rows.map((r) => {
        try { return { date: r.date, ...JSON.parse(r.row_json) }; }
        catch { return { date: r.date }; }
      }),
    });
  });
}
