// P&L daily run + cell-write audit tables.
import { ensurePnlDeskSchema } from './desk/schema.js';
import { importSeed } from './desk/importer.js';

const SNAPSHOT_COLS = [
  ['online_gross', 'REAL'], ['online_refunds', 'REAL'], ['shop_app_gross', 'REAL'], ['shop_app_refunds', 'REAL'],
  ['google_spend_ads', 'REAL'], ['ads_fx_rate', 'REAL'],
];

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
    CREATE TABLE IF NOT EXISTS store_pnl_settings (
      store_slug TEXT PRIMARY KEY,
      sheet_id TEXT, sheet_title TEXT,
      meta_ad_account_id TEXT NOT NULL DEFAULT '',
      cogs_pct_fallback REAL NOT NULL DEFAULT 0.33,
      mb_fee_pct REAL NOT NULL DEFAULT 0,
      cad_to_store_fx_fallback REAL,
      payout_fx_fee_pct REAL NOT NULL DEFAULT 0.015,
      payout_currency TEXT NOT NULL DEFAULT '',
      fee_pct REAL NOT NULL DEFAULT 0.035,
      fee_fixed REAL NOT NULL DEFAULT 0.21,
      dispute_fee REAL NOT NULL DEFAULT 15,
      updated_at TEXT NOT NULL DEFAULT ''
    );
  `);
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_pnl_runs_live_ok ON pnl_runs(store, date) WHERE mode='live' AND status='ok'`,
  );
  ensurePnlDeskSchema(db);
  // R107: snapshot columns the PNL desk reads (channel split, raw Ads spend + FX).
  try {
    const cols = db.prepare('PRAGMA table_info(metrics_daily_snapshot)').all().map((c) => c.name);
    if (cols.length) {
      for (const [name, type] of SNAPSHOT_COLS) {
        if (!cols.includes(name)) db.exec(`ALTER TABLE metrics_daily_snapshot ADD COLUMN ${name} ${type}`);
      }
    }
  } catch { /* table missing in isolated tests */ }
  // R107: the old Google Sheets history, once (re-import from the desk any time).
  importSeed(db);
}
