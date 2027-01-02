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
    -- Google spend by day on another clock than the Ads account's (hourly GAQL), one row
    -- per time zone. Only written when the zones differ.
    CREATE TABLE IF NOT EXISTS ads_clock_daily (
      store_slug TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'google',
      tz TEXT NOT NULL,
      date TEXT NOT NULL,
      spend_ads REAL NOT NULL DEFAULT 0,
      clicks INTEGER NOT NULL DEFAULT 0,
      ads_currency TEXT NOT NULL DEFAULT 'CAD',
      synced_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (store_slug, channel, tz, date)
    );
    -- Order ledger (R108): one row per Shopify order, synced incrementally by
    -- updated_at (usually one Admin call per refresh). Revenue, refunds, fees and
    -- per-order COGS for the P&L are computed from here in SQLite.
    CREATE TABLE IF NOT EXISTS pnl_orders (
      store_slug TEXT NOT NULL,
      order_id TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      name_key TEXT NOT NULL DEFAULT '',
      day TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '',
      channel TEXT NOT NULL DEFAULT 'online',
      net REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      tax REAL NOT NULL DEFAULT 0,
      cancelled_at TEXT NOT NULL DEFAULT '',
      fulfilled_at TEXT NOT NULL DEFAULT '',
      unit_cost REAL,
      cost_missing_value REAL NOT NULL DEFAULT 0,
      fees_real REAL,
      fx_fee_real INTEGER NOT NULL DEFAULT 0,
      gateway TEXT NOT NULL DEFAULT '',
      test INTEGER NOT NULL DEFAULT 0,
      synced_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (store_slug, order_id)
    );
    CREATE INDEX IF NOT EXISTS idx_pnl_orders_day ON pnl_orders(store_slug, day);
    CREATE INDEX IF NOT EXISTS idx_pnl_orders_name ON pnl_orders(store_slug, name_key);
    CREATE TABLE IF NOT EXISTS pnl_order_refunds (
      store_slug TEXT NOT NULL,
      refund_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      day TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (store_slug, refund_id)
    );
    CREATE INDEX IF NOT EXISTS idx_pnl_order_refunds_day ON pnl_order_refunds(store_slug, day);
    -- Fixed costs (R108): Shopify plan, apps, software, chargeback tools…
    -- Spread evenly over the days of each month they apply to.
    CREATE TABLE IF NOT EXISTS pnl_fixed_costs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store_slug TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'USD',
      cadence TEXT NOT NULL DEFAULT 'month',
      start_month TEXT NOT NULL DEFAULT '',
      end_month TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT ''
    );
  `);
  // R108: richer invoice lines (WinWin settlement list) — additive columns.
  const add = (table, col, type) => {
    try {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
      if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
    } catch { /* ignore */ }
  };
  add('pnl_cogs_invoice_lines', 'product_cost', 'REAL');
  add('pnl_cogs_invoice_lines', 'service_fee', 'REAL');
  add('pnl_cogs_invoice_lines', 'duty', 'REAL');
  add('pnl_cogs_invoice_lines', 'product', "TEXT NOT NULL DEFAULT ''");
  add('pnl_cogs_invoice_lines', 'qty', 'INTEGER');
  add('pnl_cogs_invoice_lines', 'shipped_on', "TEXT NOT NULL DEFAULT ''");
  add('pnl_cogs_invoices', 'store_label', "TEXT NOT NULL DEFAULT ''");
  // R109: local (presentment) currency per order, line items for per-product COGS,
  // fixed-cost categories + external ids (QuickBooks via Grok), price changes.
  add('pnl_orders', 'presentment', "TEXT NOT NULL DEFAULT ''");
  add('pnl_fixed_costs', 'category', "TEXT NOT NULL DEFAULT ''");
  add('pnl_fixed_costs', 'source', "TEXT NOT NULL DEFAULT 'desk'");
  add('pnl_fixed_costs', 'ext_id', "TEXT NOT NULL DEFAULT ''");
  add('pnl_fixed_costs', 'note', "TEXT NOT NULL DEFAULT ''");
  // R110: Canadian GST/HST and PST/QST collected per order (shop currency).
  add('pnl_orders', 'gst', 'REAL NOT NULL DEFAULT 0');
  add('pnl_orders', 'pst', 'REAL NOT NULL DEFAULT 0');
  // R113: Shopify fraud risk level ('' = not read yet), for the medium-risk outcomes box.
  add('pnl_orders', 'risk_level', "TEXT NOT NULL DEFAULT ''");
  db.exec(`
    CREATE TABLE IF NOT EXISTS pnl_order_lines (
      store_slug TEXT NOT NULL,
      order_id TEXT NOT NULL,
      idx INTEGER NOT NULL DEFAULT 0,
      product_id TEXT NOT NULL DEFAULT '',
      product_title TEXT NOT NULL DEFAULT '',
      variant_id TEXT NOT NULL DEFAULT '',
      variant_title TEXT NOT NULL DEFAULT '',
      inventory_item_id TEXT NOT NULL DEFAULT '',
      sku TEXT NOT NULL DEFAULT '',
      qty INTEGER NOT NULL DEFAULT 0,
      gross REAL NOT NULL DEFAULT 0,
      unit_cost REAL,
      PRIMARY KEY (store_slug, order_id, idx)
    );
    CREATE INDEX IF NOT EXISTS idx_pnl_order_lines_product ON pnl_order_lines(store_slug, product_id);
    CREATE TABLE IF NOT EXISTS pnl_price_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store_slug TEXT NOT NULL,
      product_id TEXT NOT NULL,
      product_title TEXT NOT NULL DEFAULT '',
      old_price REAL,
      new_price REAL,
      old_cost REAL,
      new_cost REAL,
      variants INTEGER NOT NULL DEFAULT 0,
      reason TEXT NOT NULL DEFAULT '',
      author TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT ''
    );
  `);
  // R111: variable costs that are not ad spend (chargeback.io alerts, AI credits, top-up
  // phone lines, samples…). kind: once (dated bill, amount × qty), per_order, per_refund,
  // pct (share of revenue + Shop). Each lands on its day and comes off profit.
  // Product catalog cache: status (ACTIVE / DRAFT / ARCHIVED), price now, unit cost now.
  db.exec(`
    CREATE TABLE IF NOT EXISTS pnl_variable_costs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store_slug TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'once',
      amount REAL NOT NULL DEFAULT 0,
      qty REAL NOT NULL DEFAULT 1,
      currency TEXT NOT NULL DEFAULT 'USD',
      date TEXT NOT NULL DEFAULT '',
      start_month TEXT NOT NULL DEFAULT '',
      end_month TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'desk',
      ext_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_pnl_variable_costs ON pnl_variable_costs(store_slug, date);
    CREATE TABLE IF NOT EXISTS pnl_products (
      store_slug TEXT NOT NULL,
      product_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      handle TEXT NOT NULL DEFAULT '',
      price_min REAL,
      price_max REAL,
      compare_at REAL,
      unit_cost REAL,
      variants INTEGER NOT NULL DEFAULT 0,
      inventory INTEGER,
      synced_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (store_slug, product_id)
    );
  `);
  // R115: product photo for the price check and the order rows.
  add('pnl_products', 'image', "TEXT NOT NULL DEFAULT ''");
  // R110 books bridge: Shopify Payments payouts (cash that lands in Airwallex),
  // Bank of Canada daily rates (the books are in CAD), and what is already in QuickBooks.
  db.exec(`
    CREATE TABLE IF NOT EXISTS pnl_payouts (
      store_slug TEXT NOT NULL,
      payout_id TEXT NOT NULL,
      issued_at TEXT NOT NULL DEFAULT '',
      day TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      direction TEXT NOT NULL DEFAULT 'DEPOSIT',
      currency TEXT NOT NULL DEFAULT '',
      net REAL NOT NULL DEFAULT 0,
      charges_gross REAL NOT NULL DEFAULT 0,
      charges_fee REAL NOT NULL DEFAULT 0,
      refunds_gross REAL NOT NULL DEFAULT 0,
      refunds_fee REAL NOT NULL DEFAULT 0,
      adjustments_gross REAL NOT NULL DEFAULT 0,
      adjustments_fee REAL NOT NULL DEFAULT 0,
      reserved_gross REAL NOT NULL DEFAULT 0,
      reserved_fee REAL NOT NULL DEFAULT 0,
      retried_gross REAL NOT NULL DEFAULT 0,
      advance_gross REAL NOT NULL DEFAULT 0,
      synced_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (store_slug, payout_id)
    );
    CREATE INDEX IF NOT EXISTS idx_pnl_payouts_day ON pnl_payouts(store_slug, day);
    CREATE TABLE IF NOT EXISTS pnl_fx_boc (
      date TEXT NOT NULL,
      currency TEXT NOT NULL,
      cad REAL NOT NULL,
      fetched_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (date, currency)
    );
    -- One row per thing booked in QuickBooks (journal entry, matched deposit).
    -- doc_number is the QuickBooks DocNumber, e.g. Y2-SALES-AH-2612. Never post the same one twice.
    CREATE TABLE IF NOT EXISTS pnl_books_posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_number TEXT NOT NULL,
      store_slug TEXT NOT NULL DEFAULT '',
      period TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'journal',
      qbo_id TEXT NOT NULL DEFAULT '',
      amount_cad REAL,
      ref TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      author TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT ''
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pnl_books_doc ON pnl_books_posts(doc_number, kind, ref);
    -- Shopify product status (ACTIVE / DRAFT / ARCHIVED) for products sold, so the
    -- COGS check only flags what is live. Refreshed with the desk Refresh.
    CREATE TABLE IF NOT EXISTS pnl_product_status (
      store_slug TEXT NOT NULL,
      product_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      checked_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (store_slug, product_id)
    );
  `);
}
