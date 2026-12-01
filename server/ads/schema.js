// Ads performance dashboard tables. Additive only: new tables, no changes to existing ones.
export function ensureAdsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ads_accounts (
      store_slug TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'google',
      customer_id TEXT NOT NULL DEFAULT '',
      composio_connected_account_id TEXT NOT NULL DEFAULT '',
      composio_user_id TEXT NOT NULL DEFAULT '',
      login_customer_id TEXT NOT NULL DEFAULT '',
      ads_currency TEXT NOT NULL DEFAULT '',
      ads_time_zone TEXT NOT NULL DEFAULT '',
      exclude_label_index INTEGER NOT NULL DEFAULT 4,
      exclude_label_value TEXT NOT NULL DEFAULT 'exclude',
      roas_red_below REAL NOT NULL DEFAULT 1.5,
      roas_green_from REAL NOT NULL DEFAULT 3,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_synced_at TEXT NOT NULL DEFAULT '',
      last_synced_through TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (store_slug, channel)
    );

    CREATE TABLE IF NOT EXISTS ads_daily (
      store_slug TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'google', date TEXT NOT NULL,
      item_id TEXT NOT NULL, product_id TEXT NOT NULL DEFAULT '', variant_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      impressions INTEGER NOT NULL DEFAULT 0, clicks INTEGER NOT NULL DEFAULT 0,
      cost_micros INTEGER NOT NULL DEFAULT 0, conversions REAL NOT NULL DEFAULT 0,
      conversions_value REAL NOT NULL DEFAULT 0, currency TEXT NOT NULL,
      fetched_at TEXT NOT NULL,
      PRIMARY KEY (store_slug, channel, date, item_id)
    );
    CREATE INDEX IF NOT EXISTS idx_ads_daily_product ON ads_daily(store_slug, product_id, date);

    CREATE TABLE IF NOT EXISTS ads_shop_daily (
      store_slug TEXT NOT NULL, date TEXT NOT NULL, product_id TEXT NOT NULL, variant_id TEXT NOT NULL DEFAULT '',
      qty INTEGER NOT NULL DEFAULT 0, revenue REAL NOT NULL DEFAULT 0,
      refund_qty INTEGER NOT NULL DEFAULT 0, refunds REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL, fetched_at TEXT NOT NULL,
      PRIMARY KEY (store_slug, date, product_id, variant_id)
    );

    CREATE TABLE IF NOT EXISTS ads_products (
      store_slug TEXT NOT NULL, product_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '', handle TEXT NOT NULL DEFAULT '', image_url TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '', product_type TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '[]',
      published_at TEXT NOT NULL DEFAULT '', price_min REAL, price_max REAL, compare_min REAL, compare_max REAL,
      variant_count INTEGER NOT NULL DEFAULT 0, excluded INTEGER NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
      PRIMARY KEY (store_slug, product_id)
    );

    CREATE TABLE IF NOT EXISTS fx_daily (
      date TEXT NOT NULL, base TEXT NOT NULL, quote TEXT NOT NULL,
      rate REAL NOT NULL, rate_date TEXT NOT NULL, source TEXT NOT NULL, fetched_at TEXT NOT NULL,
      PRIMARY KEY (date, base, quote)
    );

    CREATE TABLE IF NOT EXISTS ads_sync_runs (
      id INTEGER PRIMARY KEY, store_slug TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'google',
      kind TEXT NOT NULL,
      started_at TEXT NOT NULL, finished_at TEXT, status TEXT NOT NULL,
      days TEXT NOT NULL DEFAULT '', rows_ads INTEGER NOT NULL DEFAULT 0, rows_shop INTEGER NOT NULL DEFAULT 0,
      composio_calls INTEGER NOT NULL DEFAULT 0, detail TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS ads_saved_filters (
      id INTEGER PRIMARY KEY, store_slug TEXT NOT NULL DEFAULT '', name TEXT NOT NULL,
      filters_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ads_actions (
      id INTEGER PRIMARY KEY, store_slug TEXT NOT NULL, product_id TEXT NOT NULL,
      action TEXT NOT NULL,
      dry_run INTEGER NOT NULL DEFAULT 0, ok INTEGER NOT NULL DEFAULT 0, detail TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);

  // Migration: add composio_googleads_account for per-store account switching.
  try {
    db.exec(`ALTER TABLE ads_accounts ADD COLUMN composio_googleads_account TEXT NOT NULL DEFAULT ''`);
  } catch { /* column already exists */ }

  const seeded = db
    .prepare(`SELECT COUNT(*) AS n FROM ads_accounts WHERE store_slug = 'adler-house'`)
    .get();
  if (!seeded.n) {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO ads_accounts (store_slug, channel, customer_id, ads_currency, composio_googleads_account, created_at, updated_at)
       VALUES ('adler-house', 'google', '5957841942', 'CAD', 'googleads_coft-refall', ?, ?)`,
    ).run(now, now);
  }

  // If a known store already has a row but no Composio login saved, fill the
  // per-store default. Adler Bay must not fall back to the House login.
  const defaults = {
    'adler-house': 'googleads_coft-refall',
    'adler-bay': 'googleads_chest-damped',
  };
  const nowFill = new Date().toISOString();
  for (const [slug, account] of Object.entries(defaults)) {
    const row = db.prepare(`SELECT composio_googleads_account FROM ads_accounts WHERE store_slug = ? AND channel = 'google'`).get(slug);
    if (row && !String(row.composio_googleads_account || '').trim()) {
      db.prepare(`UPDATE ads_accounts SET composio_googleads_account = ?, updated_at = ? WHERE store_slug = ? AND channel = 'google'`)
        .run(account, nowFill, slug);
    }
  }
}
