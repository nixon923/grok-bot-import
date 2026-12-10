// Tracking schema: Google Ads server-side conversion upload tables.
// Additive only — new tables, no changes to existing ones.
import { randomBytes } from 'node:crypto';

// Detect whether tracking_pixel_events was created with the old table-level
// UNIQUE(store_slug, order_id) constraint (no WHERE clause).  SQLite creates an
// autoindex for every table-level UNIQUE; that autoindex is the signal.
// If the SQL text also contains the clause, that is an additional check.
function needsPixelEventsMigration(db) {
  const tblRow = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='tracking_pixel_events'"
  ).get();
  if (!tblRow) return false; // table not created yet

  // Any autoindex on this table = old table-level UNIQUE(store_slug, order_id).
  // (tracking_pixel_events only ever had one table-level constraint.)
  const autoIdx = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='index' AND tbl_name='tracking_pixel_events' AND name LIKE 'sqlite_autoindex_%'"
  ).get();
  if (autoIdx) return true;

  // Fallback: check CREATE TABLE SQL text
  return /UNIQUE\s*\(\s*store_slug\s*,\s*order_id\s*\)/i.test(String(tblRow.sql || ''));
}

// Rebuild tracking_pixel_events without the old table-level unique.
// Copies every existing row; recreates partial indexes afterward.
// Called only when needsPixelEventsMigration() is true.
function migratePixelEventsTable(db) {
  // Discover which columns actually exist in the old table so the INSERT
  // only references real columns (safe across different upgrade paths).
  const existingCols = new Set(
    db.prepare('PRAGMA table_info(tracking_pixel_events)').all().map(c => c.name)
  );

  db.exec(`CREATE TABLE tracking_pixel_events_new (
    id INTEGER PRIMARY KEY,
    store_slug TEXT NOT NULL,
    order_id TEXT NOT NULL DEFAULT '',
    click_ids_json TEXT NOT NULL DEFAULT '{}',
    hashed_email TEXT NOT NULL DEFAULT '',
    hashed_phone TEXT NOT NULL DEFAULT '',
    received_at TEXT NOT NULL DEFAULT '',
    joined_at TEXT NOT NULL DEFAULT '',
    checkout_token TEXT NOT NULL DEFAULT '',
    click_id_type TEXT NOT NULL DEFAULT '',
    click_id TEXT NOT NULL DEFAULT '',
    utm_json TEXT NOT NULL DEFAULT '{}',
    user_agent TEXT NOT NULL DEFAULT '',
    consent_ad_user_data TEXT NOT NULL DEFAULT '',
    consent_ad_personalization TEXT NOT NULL DEFAULT '',
    client_id TEXT NOT NULL DEFAULT '',
    click_ts TEXT NOT NULL DEFAULT '',
    first_click_id TEXT NOT NULL DEFAULT '',
    first_click_type TEXT NOT NULL DEFAULT '',
    first_click_ts TEXT NOT NULL DEFAULT '',
    landing_params TEXT NOT NULL DEFAULT '',
    referrer_host TEXT NOT NULL DEFAULT '',
    cart_id TEXT NOT NULL DEFAULT '',
    consent_marketing TEXT NOT NULL DEFAULT '',
    consent_analytics TEXT NOT NULL DEFAULT '',
    cookie_seen TEXT NOT NULL DEFAULT '',
    page_url_has_click INTEGER DEFAULT 0
  )`);

  const newCols = new Set(['id','store_slug','order_id','click_ids_json','hashed_email',
    'hashed_phone','received_at','joined_at','checkout_token','click_id_type','click_id',
    'utm_json','user_agent','consent_ad_user_data','consent_ad_personalization','client_id',
    'click_ts','first_click_id','first_click_type','first_click_ts','landing_params',
    'referrer_host','cart_id','consent_marketing','consent_analytics','cookie_seen',
    'page_url_has_click']);

  const copyCols = [...existingCols].filter(c => newCols.has(c));
  if (copyCols.length) {
    const colList = copyCols.join(', ');
    db.exec(`INSERT INTO tracking_pixel_events_new (${colList}) SELECT ${colList} FROM tracking_pixel_events`);
  }

  db.exec('DROP TABLE tracking_pixel_events');
  db.exec('ALTER TABLE tracking_pixel_events_new RENAME TO tracking_pixel_events');
}

export function ensureTrackingSchema(db) {
  // Repair old table-level unique before the CREATE TABLE IF NOT EXISTS runs.
  if (needsPixelEventsMigration(db)) migratePixelEventsTable(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS tracking_config (
      store_slug TEXT PRIMARY KEY,
      ads_customer_id TEXT NOT NULL DEFAULT '',
      conversion_action_id TEXT NOT NULL DEFAULT '',
      conversion_action_created_at TEXT NOT NULL DEFAULT '',
      value_mode TEXT NOT NULL DEFAULT 'net_sales',
      enabled INTEGER NOT NULL DEFAULT 0,
      live INTEGER NOT NULL DEFAULT 0,
      kill_switch INTEGER NOT NULL DEFAULT 0,
      pixel_key TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- Dedup received webhooks by (store, topic, shopify_webhook_id).
    CREATE TABLE IF NOT EXISTS tracking_webhooks (
      id INTEGER PRIMARY KEY,
      store_slug TEXT NOT NULL,
      topic TEXT NOT NULL,
      shopify_webhook_id TEXT NOT NULL DEFAULT '',
      order_id TEXT NOT NULL DEFAULT '',
      received_at TEXT NOT NULL,
      processed INTEGER NOT NULL DEFAULT 0,
      UNIQUE(store_slug, topic, shopify_webhook_id)
    );

    -- Upload queue. One row per (store, order) for conversions;
    -- multiple rows per order for refund adjustments (keyed by refund_id).
    -- event_type: conversion | retraction | restatement
    -- status:     no_click_id | queued | validated | uploaded | accepted | rejected | retrying | expired
    CREATE TABLE IF NOT EXISTS tracking_upload_queue (
      id INTEGER PRIMARY KEY,
      store_slug TEXT NOT NULL,
      order_id TEXT NOT NULL,
      order_name TEXT NOT NULL DEFAULT '',
      event_type TEXT NOT NULL DEFAULT 'conversion',
      refund_id TEXT NOT NULL DEFAULT '',
      click_id_type TEXT NOT NULL DEFAULT '',
      click_id TEXT NOT NULL DEFAULT '',
      click_source TEXT NOT NULL DEFAULT '',
      conversion_time TEXT NOT NULL DEFAULT '',
      value REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT '',
      consent_ad_user_data TEXT NOT NULL DEFAULT 'UNSPECIFIED',
      consent_ad_personalization TEXT NOT NULL DEFAULT 'UNSPECIFIED',
      user_data_hash_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'queued',
      retries INTEGER NOT NULL DEFAULT 0,
      next_retry_at TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '',
      google_response TEXT NOT NULL DEFAULT '',
      webhook_id INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tracking_queue_status ON tracking_upload_queue(status, next_retry_at);
    CREATE INDEX IF NOT EXISTS idx_tracking_queue_store ON tracking_upload_queue(store_slug, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tracking_queue_conversion ON tracking_upload_queue(store_slug, order_id) WHERE event_type = 'conversion';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tracking_queue_refund ON tracking_upload_queue(store_slug, refund_id, event_type) WHERE refund_id != '';

    -- Pixel backup events (Phase 2). Created now so the table exists for joins.
    CREATE TABLE IF NOT EXISTS tracking_pixel_events (
      id INTEGER PRIMARY KEY,
      store_slug TEXT NOT NULL,
      order_id TEXT NOT NULL DEFAULT '',
      click_ids_json TEXT NOT NULL DEFAULT '{}',
      hashed_email TEXT NOT NULL DEFAULT '',
      hashed_phone TEXT NOT NULL DEFAULT '',
      received_at TEXT NOT NULL,
      joined_at TEXT NOT NULL DEFAULT '',
      checkout_token TEXT NOT NULL DEFAULT '',
      click_id_type TEXT NOT NULL DEFAULT '',
      click_id TEXT NOT NULL DEFAULT '',
      utm_json TEXT NOT NULL DEFAULT '{}',
      user_agent TEXT NOT NULL DEFAULT '',
      consent_ad_user_data TEXT NOT NULL DEFAULT '',
      consent_ad_personalization TEXT NOT NULL DEFAULT ''
    );

    -- Cached Phase 0 discovery results, one row per store.
    CREATE TABLE IF NOT EXISTS tracking_discovery_cache (
      store_slug TEXT PRIMARY KEY,
      report_json TEXT NOT NULL DEFAULT '',
      ran_at TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT ''
    );
  `);

  // Add new columns to existing tables if they don't exist (migration-safe).
  const addColumnIfMissing = (table, column, definition) => {
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    } catch {
      // Column already exists — ignore.
    }
  };

  addColumnIfMissing('tracking_config', 'conversion_action_created_at', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_config', 'pixel_key', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_config', 'upload_without_consent', "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing('tracking_config', 'hashed_only_fallback', "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing('tracking_upload_queue', 'refund_id', "TEXT NOT NULL DEFAULT ''");

  // R52: click capture columns
  addColumnIfMissing('tracking_upload_queue', 'click_ts', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_upload_queue', 'capture_sources', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_upload_queue', 'first_click_id', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_upload_queue', 'first_click_ts', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_upload_queue', 'consent_basis', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_upload_queue', 'order_created_at', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_upload_queue', 'paid_likely', "INTEGER DEFAULT 0");
  addColumnIfMissing('tracking_upload_queue', 'recheck_until', "TEXT NOT NULL DEFAULT ''");

  // Phase 2 pixel event columns (additive migration).
  addColumnIfMissing('tracking_pixel_events', 'checkout_token', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'click_id_type', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'click_id', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'utm_json', "TEXT NOT NULL DEFAULT '{}'");
  addColumnIfMissing('tracking_pixel_events', 'user_agent', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'consent_ad_user_data', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'consent_ad_personalization', "TEXT NOT NULL DEFAULT ''");

  // R52: pixel event columns for richer capture
  addColumnIfMissing('tracking_pixel_events', 'client_id', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'click_ts', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'first_click_id', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'first_click_type', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'first_click_ts', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'landing_params', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'referrer_host', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'cart_id', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'consent_marketing', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'consent_analytics', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'cookie_seen', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'page_url_has_click', "INTEGER DEFAULT 0");

  // Unique index on (store_slug, checkout_token) for idempotent upserts.
  // Only when token is non-empty to avoid collisions on empty.
  try { db.exec(`CREATE UNIQUE INDEX idx_pixel_events_checkout ON tracking_pixel_events(store_slug, checkout_token) WHERE checkout_token != ''`); } catch { /* already exists */ }
  // Also keep the original order_id uniqueness for existing rows.
  try { db.exec(`CREATE UNIQUE INDEX idx_pixel_events_order ON tracking_pixel_events(store_slug, order_id) WHERE order_id != ''`); } catch { /* already exists */ }

  // R52: non-unique indexes for client_id and hashed_email lookups
  try { db.exec(`CREATE INDEX idx_pixel_events_client ON tracking_pixel_events(store_slug, client_id, click_ts) WHERE client_id != ''`); } catch { /* already exists */ }
  try { db.exec(`CREATE INDEX idx_pixel_events_email ON tracking_pixel_events(store_slug, hashed_email) WHERE hashed_email != ''`); } catch { /* already exists */ }

  // Migration: drop old UNIQUE(store_slug, order_id, event_type) and create new partial indexes.
  // SQLite doesn't support DROP CONSTRAINT, so we create the new indexes and let the old
  // constraint be on the CREATE TABLE which is IF NOT EXISTS (won't re-run on existing DB).
  try { db.exec(`CREATE UNIQUE INDEX idx_tracking_queue_conversion ON tracking_upload_queue(store_slug, order_id) WHERE event_type = 'conversion'`); } catch { /* already exists */ }
  try { db.exec(`CREATE UNIQUE INDEX idx_tracking_queue_refund ON tracking_upload_queue(store_slug, refund_id, event_type) WHERE refund_id != ''`); } catch { /* already exists */ }

  // R57: metrics_shop_daily cache for live Shopify reads
  db.exec(`
    CREATE TABLE IF NOT EXISTS metrics_shop_daily (
      store_slug TEXT NOT NULL,
      date TEXT NOT NULL,
      online_net REAL,
      returns REAL,
      orders INTEGER,
      source TEXT NOT NULL DEFAULT '',
      fetched_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(store_slug, date)
    );
  `);

  // R67: add online_gross and shop_provisional columns (migration-safe)
  try { db.exec(`ALTER TABLE metrics_shop_daily ADD COLUMN online_gross REAL`); } catch { /* already exists */ }
  try { db.exec(`ALTER TABLE metrics_shop_daily ADD COLUMN shop_provisional INTEGER NOT NULL DEFAULT 0`); } catch { /* already exists */ }

  // R67: store_disputes — chargebacks/disputes per store
  db.exec(`
    CREATE TABLE IF NOT EXISTS store_disputes (
      store_slug TEXT NOT NULL,
      dispute_id TEXT NOT NULL,
      order_name TEXT,
      status TEXT,
      type TEXT,
      amount REAL,
      fee REAL,
      initiated_at TEXT,
      evidence_due_by TEXT,
      finalized_on TEXT,
      amounts_available INTEGER NOT NULL DEFAULT 0,
      fetched_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(store_slug, dispute_id)
    );
  `);

  // R57: tracking_refund_log — refunds/cancels for server ROAS
  db.exec(`
    CREATE TABLE IF NOT EXISTS tracking_refund_log (
      store_slug TEXT NOT NULL,
      order_id TEXT NOT NULL,
      refund_id TEXT NOT NULL,
      refunded_at TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT 'refund',
      PRIMARY KEY(store_slug, order_id, refund_id)
    );
  `);

  // R57: tracking_recon_daily — daily reconciliation results
  db.exec(`
    CREATE TABLE IF NOT EXISTS tracking_recon_daily (
      store_slug TEXT NOT NULL,
      date TEXT NOT NULL,
      shopify_orders INTEGER NOT NULL DEFAULT 0,
      tracker_orders INTEGER NOT NULL DEFAULT 0,
      missing_from_tracker INTEGER NOT NULL DEFAULT 0,
      missing_order_names_json TEXT NOT NULL DEFAULT '[]',
      with_click INTEGER NOT NULL DEFAULT 0,
      paid_likely INTEGER NOT NULL DEFAULT 0,
      paid_likely_with_click INTEGER NOT NULL DEFAULT 0,
      capture_pct REAL,
      accepted INTEGER NOT NULL DEFAULT 0,
      uploaded_pending INTEGER NOT NULL DEFAULT 0,
      rejected INTEGER NOT NULL DEFAULT 0,
      no_consent INTEGER NOT NULL DEFAULT 0,
      no_click_id INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'ok',
      error TEXT NOT NULL DEFAULT '',
      refunds_synced_through TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(store_slug, date)
    );
  `);

  // R57: queue columns for cart_data + customer_type
  addColumnIfMissing('tracking_upload_queue', 'cart_json', "TEXT DEFAULT ''");
  addColumnIfMissing('tracking_upload_queue', 'new_customer', "INTEGER");

  // R57: tracking_config columns for cart_data + customer_type + merchant
  addColumnIfMissing('tracking_config', 'merchant_id', "TEXT DEFAULT ''");
  addColumnIfMissing('tracking_config', 'feed_country_code', "TEXT DEFAULT ''");
  addColumnIfMissing('tracking_config', 'feed_language_code', "TEXT DEFAULT 'en'");
  addColumnIfMissing('tracking_config', 'merchant_item_id_format', "TEXT DEFAULT 'shopify_{country}_{product_id}_{variant_id}'");
  addColumnIfMissing('tracking_config', 'send_cart_data', "INTEGER DEFAULT 1");
  addColumnIfMissing('tracking_config', 'send_customer_type', "INTEGER DEFAULT 1");

  // Seed per-store rows so the UI can show config without an insert dance.
  for (const slug of ['adler-house', 'adler-bay']) {
    const existing = db.prepare('SELECT 1 FROM tracking_config WHERE store_slug = ?').get(slug);
    if (!existing) {
      const now = new Date().toISOString();
      const pixelKey = randomBytes(32).toString('hex');
      db.prepare(
        `INSERT INTO tracking_config (store_slug, pixel_key, created_at, updated_at) VALUES (?, ?, ?, ?)`,
      ).run(slug, pixelKey, now, now);
    } else {
      // Ensure pixel_key is set for existing rows.
      const row = db.prepare('SELECT pixel_key FROM tracking_config WHERE store_slug = ?').get(slug);
      if (!row?.pixel_key) {
        db.prepare('UPDATE tracking_config SET pixel_key = ? WHERE store_slug = ?')
          .run(randomBytes(32).toString('hex'), slug);
      }
    }
  }
}
