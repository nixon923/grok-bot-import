// Schema additions for the true-profit layer.
// Called from index.js; idempotent (CREATE IF NOT EXISTS).

export function ensureTrueSchema(db) {
  db.exec(`
    -- Unit cost snapshot: price on first run, never repriced
    CREATE TABLE IF NOT EXISTS pnl_variant_costs (
      store       TEXT NOT NULL,
      variant_id  TEXT NOT NULL,
      unit_cost   REAL NOT NULL,
      currency    TEXT NOT NULL DEFAULT 'USD',
      source      TEXT NOT NULL DEFAULT 'live',
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (store, variant_id)
    );

    -- BoC FX rate cache (keyed by date + pair)
    CREATE TABLE IF NOT EXISTS pnl_fx (
      date       TEXT NOT NULL,
      pair       TEXT NOT NULL,
      rate       REAL NOT NULL,
      source     TEXT NOT NULL DEFAULT 'boc_valet',
      fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (date, pair)
    );

    -- True-profit run results (separate from pnl_runs to avoid schema coupling)
    CREATE TABLE IF NOT EXISTS pnl_true_runs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      store       TEXT NOT NULL,
      date        TEXT NOT NULL,
      mode        TEXT NOT NULL CHECK (mode IN ('live', 'dry')),
      status      TEXT NOT NULL CHECK (status IN ('ok', 'error', 'skipped')),
      row_json    TEXT NOT NULL DEFAULT '{}',
      recap_text  TEXT NOT NULL DEFAULT '',
      error       TEXT NOT NULL DEFAULT '',
      started_at  TEXT NOT NULL DEFAULT '',
      finished_at TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_pnl_true_runs_store_date
      ON pnl_true_runs(store, date);
  `);
}
