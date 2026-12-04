// P&L daily run + cell-write audit tables.
export function ensurePnlSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pnl_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store TEXT NOT NULL,
      date TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('live','dry')),
      status TEXT NOT NULL CHECK (status IN ('ok','error','skipped')),
      row_json TEXT NOT NULL DEFAULT '{}',
      recap_text TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '',
      started_at TEXT NOT NULL DEFAULT '',
      finished_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS pnl_writes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL,
      tab TEXT NOT NULL,
      cell TEXT NOT NULL,
      old_val TEXT NOT NULL DEFAULT '',
      new_val TEXT NOT NULL DEFAULT ''
    );
  `);
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_pnl_runs_live_ok ON pnl_runs(store, date) WHERE mode='live' AND status='ok'`,
  );
}
