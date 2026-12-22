// PNL Desk (R107): the in-app replacement for the per-store Google Sheets P&L.
// Live numbers come from metrics_daily_snapshot (no Composio on read). These
// tables hold what the snapshot cannot: imported sheet history, manual cells,
// supplier invoices (exact COGS), legacy top-ups, the ad change log, and Google
// spend re-bucketed into the shop's own day.
export function ensurePnlDeskSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pnl_desk_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS pnl_desk_settings (
      store_slug TEXT PRIMARY KEY,
      json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL DEFAULT ''
    );
    -- Imported sheet history. One row per store/day/field (source 'sheet').
    CREATE TABLE IF NOT EXISTS pnl_desk_import (
      store_slug TEXT NOT NULL,
      date TEXT NOT NULL,
      field TEXT NOT NULL,
      value REAL,
      text TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'sheet',
      imported_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (store_slug, date, field)
    );
    -- Manual cells typed in the desk. Always win over live and imported values.
    CREATE TABLE IF NOT EXISTS pnl_desk_overrides (
      store_slug TEXT NOT NULL,
      date TEXT NOT NULL,
      field TEXT NOT NULL,
      value REAL,
      note TEXT NOT NULL DEFAULT '',
      author TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (store_slug, date, field)
    );
    -- Supplier invoices (exact COGS). period_from..period_to = order days the invoice covers.
    CREATE TABLE IF NOT EXISTS pnl_cogs_invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store_slug TEXT NOT NULL,
      ref TEXT NOT NULL DEFAULT '',
      supplier TEXT NOT NULL DEFAULT '',
      currency TEXT NOT NULL DEFAULT 'USD',
      invoice_date TEXT NOT NULL DEFAULT '',
      period_from TEXT NOT NULL DEFAULT '',
      period_to TEXT NOT NULL DEFAULT '',
      total REAL NOT NULL DEFAULT 0,
      fx_to_store REAL,
      file_name TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'desk',
      created_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS pnl_cogs_invoice_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id INTEGER NOT NULL,
      store_slug TEXT NOT NULL,
      order_name TEXT NOT NULL DEFAULT '',
      order_date TEXT NOT NULL DEFAULT '',
      date_source TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL DEFAULT 0,
      amount_store REAL NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_pnl_inv_lines ON pnl_cogs_invoice_lines(store_slug, order_date);
    -- Legacy BuckyDrop prepaid top-ups (spread over the month as one COGS %).
    -- shared=1: one pool paid for several stores, split by revenue that month.
    CREATE TABLE IF NOT EXISTS pnl_cogs_topups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store_slug TEXT NOT NULL,
      date TEXT NOT NULL,
      amount REAL NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      shared INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'desk',
      created_at TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_pnl_topups ON pnl_cogs_topups(store_slug, date);
    -- Ad change log: budgets, bids, pauses, restarts, notes. Google auto rows come from change_event.
    CREATE TABLE IF NOT EXISTS pnl_change_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store_slug TEXT NOT NULL,
      date TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'google',
      kind TEXT NOT NULL DEFAULT 'budget',
      campaign TEXT NOT NULL DEFAULT '',
      from_value REAL,
      to_value REAL,
      note TEXT NOT NULL DEFAULT '',
      author TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'desk',
      ext_id TEXT NOT NULL DEFAULT '',
      changed_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_pnl_change_log ON pnl_change_log(store_slug, date);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pnl_change_ext ON pnl_change_log(store_slug, ext_id) WHERE ext_id != '';
    -- Google spend re-bucketed from the Ads account day into the shop's day (hourly GAQL).
    CREATE TABLE IF NOT EXISTS pnl_ads_shopday (
      store_slug TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'google',
      date TEXT NOT NULL,
      spend_ads REAL NOT NULL DEFAULT 0,
      clicks INTEGER NOT NULL DEFAULT 0,
      ads_currency TEXT NOT NULL DEFAULT 'CAD',
      complete INTEGER NOT NULL DEFAULT 1,
      synced_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (store_slug, channel, date)
    );
  `);
}
