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

  // R70: new columns for schema_v2 shop day data
  try { db.exec(`ALTER TABLE metrics_shop_daily ADD COLUMN schema_v INTEGER DEFAULT 1`); } catch { /* already exists */ }
  try { db.exec(`ALTER TABLE metrics_shop_daily ADD COLUMN discounts REAL`); } catch { /* already exists */ }
  try { db.exec(`ALTER TABLE metrics_shop_daily ADD COLUMN shop_gross REAL`); } catch { /* already exists */ }
  try { db.exec(`ALTER TABLE metrics_shop_daily ADD COLUMN shop_refunds REAL`); } catch { /* already exists */ }
  try { db.exec(`ALTER TABLE metrics_shop_daily ADD COLUMN shop_orders INTEGER`); } catch { /* already exists */ }
  try { db.exec(`ALTER TABLE metrics_shop_daily ADD COLUMN refund_list_json TEXT`); } catch { /* already exists */ }
  try { db.exec(`ALTER TABLE metrics_shop_daily ADD COLUMN finalized INTEGER DEFAULT 0`); } catch { /* already exists */ }

  // R71: gross_sales_pre_discount (ShopifyQL gross_sales before discounts)
  try { db.exec(`ALTER TABLE metrics_shop_daily ADD COLUMN gross_sales_pre_discount REAL`); } catch { /* already exists */ }

  // R70: backfill state table
  db.exec(`
    CREATE TABLE IF NOT EXISTS metrics_backfill_state (
      key TEXT PRIMARY KEY,
      done_at TEXT,
      detail TEXT
    );
  `);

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

  // R71: dispute currency and order total for partial-chargeback detection
  try { db.exec(`ALTER TABLE store_disputes ADD COLUMN currency TEXT`); } catch { /* already exists */ }
  try { db.exec(`ALTER TABLE store_disputes ADD COLUMN order_total REAL`); } catch { /* already exists */ }
  try { db.exec(`ALTER TABLE store_disputes ADD COLUMN order_currency TEXT`); } catch { /* already exists */ }

  // R73: order total refunded amount (independent of query date range) for partial-chargeback offset
  try { db.exec(`ALTER TABLE store_disputes ADD COLUMN order_refunded_amount REAL`); } catch { /* already exists */ }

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

  // R68: pixel event columns for Meta/UTM/attribution
  addColumnIfMissing('tracking_pixel_events', 'fbp', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'fbc', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'fbclid', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'fbclid_at', "INTEGER DEFAULT 0");
  addColumnIfMissing('tracking_pixel_events', 'client_ip', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'client_user_agent', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'source_url', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'customer_id', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'first_touch_json', "TEXT NOT NULL DEFAULT '{}'");
  addColumnIfMissing('tracking_pixel_events', 'last_touch_json', "TEXT NOT NULL DEFAULT '{}'");

  // R68: tracking_config columns for attribution
  addColumnIfMissing('tracking_config', 'attribution_window_days', "INTEGER DEFAULT 7");
  addColumnIfMissing('tracking_config', 'google_upload_scope', "TEXT DEFAULT 'any_google_click'");

  // R57: tracking_config columns for cart_data + customer_type + merchant
  addColumnIfMissing('tracking_config', 'merchant_id', "TEXT DEFAULT ''");
  addColumnIfMissing('tracking_config', 'feed_country_code', "TEXT DEFAULT ''");
  addColumnIfMissing('tracking_config', 'feed_language_code', "TEXT DEFAULT 'en'");
  addColumnIfMissing('tracking_config', 'merchant_item_id_format', "TEXT DEFAULT 'shopify_{country}_{product_id}_{variant_id}'");
  addColumnIfMissing('tracking_config', 'send_cart_data', "INTEGER DEFAULT 1");
  addColumnIfMissing('tracking_config', 'send_customer_type', "INTEGER DEFAULT 1");

  // R68: Touchpoint log for attribution
  db.exec(`
    CREATE TABLE IF NOT EXISTS tracking_touchpoints (
      id INTEGER PRIMARY KEY,
      store_slug TEXT NOT NULL,
      client_id TEXT NOT NULL DEFAULT '',
      ts INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT 'visit',
      channel TEXT NOT NULL DEFAULT '',
      click_type TEXT NOT NULL DEFAULT '',
      click_id TEXT NOT NULL DEFAULT '',
      utm_source TEXT NOT NULL DEFAULT '',
      utm_medium TEXT NOT NULL DEFAULT '',
      utm_campaign TEXT NOT NULL DEFAULT '',
      utm_content TEXT NOT NULL DEFAULT '',
      utm_term TEXT NOT NULL DEFAULT '',
      utm_id TEXT NOT NULL DEFAULT '',
      referrer_host TEXT NOT NULL DEFAULT '',
      landing_path TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT ''
    );
  `);
  try { db.exec(`CREATE INDEX idx_touchpoints_client ON tracking_touchpoints(store_slug, client_id, ts)`); } catch { /* exists */ }
  try { db.exec(`CREATE UNIQUE INDEX idx_touchpoints_dedup ON tracking_touchpoints(store_slug, client_id, ts, click_id)`); } catch { /* exists */ }

  // R78: Funnel events (add-to-cart / initiate-checkout) from the pixel
  db.exec(`
    CREATE TABLE IF NOT EXISTS tracking_funnel_events (
      id INTEGER PRIMARY KEY,
      store_slug TEXT NOT NULL,
      client_id TEXT NOT NULL DEFAULT '',
      ts INTEGER NOT NULL DEFAULT 0,
      event TEXT NOT NULL,
      event_id TEXT NOT NULL DEFAULT '',
      channel TEXT NOT NULL DEFAULT '',
      click_type TEXT NOT NULL DEFAULT '',
      click_id TEXT NOT NULL DEFAULT '',
      utm_source TEXT NOT NULL DEFAULT '',
      utm_medium TEXT NOT NULL DEFAULT '',
      utm_campaign TEXT NOT NULL DEFAULT '',
      utm_content TEXT NOT NULL DEFAULT '',
      utm_term TEXT NOT NULL DEFAULT '',
      utm_id TEXT NOT NULL DEFAULT '',
      referrer_host TEXT NOT NULL DEFAULT '',
      landing_path TEXT NOT NULL DEFAULT '',
      product_id TEXT NOT NULL DEFAULT '',
      variant_id TEXT NOT NULL DEFAULT '',
      quantity INTEGER NOT NULL DEFAULT 0,
      value REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT ''
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_funnel_events_dedup ON tracking_funnel_events(store_slug, client_id, event, event_id);
    CREATE INDEX IF NOT EXISTS idx_funnel_events_ts ON tracking_funnel_events(store_slug, ts);
    CREATE INDEX IF NOT EXISTS idx_funnel_events_channel_ts ON tracking_funnel_events(store_slug, channel, ts);
  `);

  // R78: Daily funnel rollup (survives the 120-day raw prune)
  db.exec(`
    CREATE TABLE IF NOT EXISTS tracking_funnel_daily (
      store_slug TEXT NOT NULL,
      date TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT '',
      utm_campaign TEXT NOT NULL DEFAULT '',
      utm_term TEXT NOT NULL DEFAULT '',
      utm_content TEXT NOT NULL DEFAULT '',
      sessions INTEGER NOT NULL DEFAULT 0,
      atc INTEGER NOT NULL DEFAULT 0,
      ic INTEGER NOT NULL DEFAULT 0,
      atc_value REAL NOT NULL DEFAULT 0,
      ic_value REAL NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (store_slug, date, channel, utm_campaign, utm_term, utm_content)
    );
    CREATE INDEX IF NOT EXISTS idx_funnel_daily_date ON tracking_funnel_daily(store_slug, date);
  `);

  // R68: Identity graph for cross-device attribution
  db.exec(`
    CREATE TABLE IF NOT EXISTS tracking_identity (
      store_slug TEXT NOT NULL DEFAULT '',
      client_id TEXT NOT NULL DEFAULT '',
      customer_id TEXT NOT NULL DEFAULT '',
      email_hash TEXT NOT NULL DEFAULT '',
      phone_hash TEXT NOT NULL DEFAULT '',
      first_seen TEXT NOT NULL DEFAULT '',
      last_seen TEXT NOT NULL DEFAULT '',
      UNIQUE(store_slug, client_id, customer_id, email_hash, phone_hash)
    );
  `);
  try { db.exec(`CREATE INDEX idx_identity_customer ON tracking_identity(customer_id) WHERE customer_id != ''`); } catch { /* exists */ }
  try { db.exec(`CREATE INDEX idx_identity_email ON tracking_identity(email_hash) WHERE email_hash != ''`); } catch { /* exists */ }
  try { db.exec(`CREATE INDEX idx_identity_phone ON tracking_identity(phone_hash) WHERE phone_hash != ''`); } catch { /* exists */ }

  // R68: Order attribution (one row per order)
  db.exec(`
    CREATE TABLE IF NOT EXISTS tracking_order_attribution (
      store_slug TEXT NOT NULL,
      order_id TEXT NOT NULL,
      order_name TEXT NOT NULL DEFAULT '',
      order_ts INTEGER NOT NULL DEFAULT 0,
      source_name TEXT NOT NULL DEFAULT '',
      value REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT '',
      is_returning INTEGER NOT NULL DEFAULT 0,
      last_click_channel TEXT NOT NULL DEFAULT '',
      last_paid_channel TEXT NOT NULL DEFAULT '',
      last_paid_click_type TEXT NOT NULL DEFAULT '',
      last_paid_click_id TEXT NOT NULL DEFAULT '',
      last_paid_ts INTEGER NOT NULL DEFAULT 0,
      window_days INTEGER NOT NULL DEFAULT 7,
      path_json TEXT NOT NULL DEFAULT '[]',
      identity_json TEXT NOT NULL DEFAULT '{}',
      first_touch_json TEXT NOT NULL DEFAULT '{}',
      last_touch_json TEXT NOT NULL DEFAULT '{}',
      rule TEXT NOT NULL DEFAULT '',
      computed_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(store_slug, order_id)
    );
  `);

  // R78: winning campaign / ad set / ad per order
  addColumnIfMissing('tracking_order_attribution', 'attr_campaign', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_order_attribution', 'attr_adset', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_order_attribution', 'attr_ad', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_order_attribution', 'attr_v', 'INTEGER NOT NULL DEFAULT 0'); // 1 = attr_* computed (even if empty)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_order_attr_ts ON tracking_order_attribution(store_slug, order_ts)`);
  // R80: last-click + first-click campaign / ad set / ad (attr_v2 = 1 → computed)
  for (const col of ['last_click_campaign', 'last_click_adset', 'last_click_ad', 'first_click_channel',
    'first_click_campaign', 'first_click_adset', 'first_click_ad']) {
    addColumnIfMissing('tracking_order_attribution', col, "TEXT NOT NULL DEFAULT ''");
  }
  addColumnIfMissing('tracking_order_attribution', 'first_click_ts', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing('tracking_order_attribution', 'attr_v2', 'INTEGER NOT NULL DEFAULT 0');
  // R97: per-order install + consent signals ({ snippet, pixel, consent, sale_of_data })
  addColumnIfMissing('tracking_order_attribution', 'signals_json', "TEXT NOT NULL DEFAULT ''");
  // R113: how the campaign was found (url | order | click_log | history) + the order's own touches
  addColumnIfMissing('tracking_order_attribution', 'attr_match', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_order_attribution', 'order_touches_json', "TEXT NOT NULL DEFAULT '[]'");
  // R113: Google's click log (click_view): gclid → campaign / ad group. status: found | missing
  db.exec(`
    CREATE TABLE IF NOT EXISTS tracking_click_campaigns (
      store_slug TEXT NOT NULL,
      click_id TEXT NOT NULL,
      campaign_id TEXT NOT NULL DEFAULT '',
      adset_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'missing',
      tries INTEGER NOT NULL DEFAULT 0,
      checked_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (store_slug, click_id)
    );
    -- R113: live budget + status per campaign / ad set, as last read from the ad platform
    CREATE TABLE IF NOT EXISTS ads_entity_settings (
      store_slug TEXT NOT NULL,
      channel TEXT NOT NULL,
      level TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      parent_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      budget REAL,
      budget_kind TEXT NOT NULL DEFAULT '',
      shared INTEGER NOT NULL DEFAULT 0,
      target_roas REAL,
      currency TEXT NOT NULL DEFAULT '',
      synced_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (store_slug, channel, level, entity_id)
    );
  `);
  // R97: other ad platforms (TikTok, Microsoft, Pinterest, …) + US opt-out of sale (GPC)
  addColumnIfMissing('tracking_pixel_events', 'aux_click_type', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'aux_click_id', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'aux_click_ts', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing('tracking_pixel_events', 'consent_sale_of_data', "TEXT NOT NULL DEFAULT ''");
  // R100: the shopper's real cookie choice — granted | declined | unanswered ('' = unknown)
  // and where it came from (consent_event, consent_cookie, init, sale_of_data, cart_attr, legacy_pixel).
  addColumnIfMissing('tracking_pixel_events', 'consent_decision', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'consent_source', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_upload_queue', 'consent_decision', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_upload_queue', 'consent_source', "TEXT NOT NULL DEFAULT ''");
  // R100: UK/EEA orders with a click but no cookie answer: 'hold' | 'click_only' ('' = default click_only).
  addColumnIfMissing('tracking_config', 'unanswered_consent_mode', "TEXT NOT NULL DEFAULT ''");
  // R97: post-purchase survey
  addColumnIfMissing('tracking_config', 'survey_enabled', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing('tracking_config', 'survey_secret', "TEXT NOT NULL DEFAULT ''");
  db.exec(`
    CREATE TABLE IF NOT EXISTS tracking_survey_responses (
      store_slug TEXT NOT NULL,
      order_id TEXT NOT NULL,
      answer TEXT NOT NULL DEFAULT '',
      channel TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(store_slug, order_id)
    );
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_touchpoints_store_ts ON tracking_touchpoints(store_slug, ts)`);

  // R84: WeTracked / Triple Whale parity — additive only.
  // fallback_done = 1 once a click upload was converted to a hashed-only upload (never loops).
  addColumnIfMissing('tracking_upload_queue', 'fallback_done', 'INTEGER NOT NULL DEFAULT 0');
  // Weak evidence (bare google.com referrer, no click ID) counts only when Tony turns this on.
  addColumnIfMissing('tracking_config', 'allow_google_referrer_evidence', 'INTEGER NOT NULL DEFAULT 0');
  // Stable first-party visitor id (moar_vid) from the pixel / theme snippet.
  addColumnIfMissing('tracking_touchpoints', 'visitor_id', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_pixel_events', 'visitor_id', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('tracking_identity', 'visitor_id', "TEXT NOT NULL DEFAULT ''");
  try { db.exec(`CREATE INDEX idx_touchpoints_visitor ON tracking_touchpoints(store_slug, visitor_id) WHERE visitor_id != ''`); } catch { /* exists */ }
  try { db.exec(`CREATE INDEX idx_pixel_events_visitor ON tracking_pixel_events(store_slug, visitor_id) WHERE visitor_id != ''`); } catch { /* exists */ }
  try { db.exec(`CREATE INDEX idx_touchpoints_google_click ON tracking_touchpoints(store_slug, click_type, ts) WHERE click_id != ''`); } catch { /* exists */ }
  // Recon: per-day Google evidence / missed breakdown.
  addColumnIfMissing('tracking_recon_daily', 'with_evidence', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing('tracking_recon_daily', 'uploaded', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing('tracking_recon_daily', 'missed', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing('tracking_recon_daily', 'missed_json', "TEXT NOT NULL DEFAULT '[]'");

  // R68: Meta CAPI config per store
  db.exec(`
    CREATE TABLE IF NOT EXISTS tracking_meta_config (
      store_slug TEXT PRIMARY KEY,
      dataset_id TEXT NOT NULL DEFAULT '',
      test_event_code TEXT NOT NULL DEFAULT '',
      live INTEGER NOT NULL DEFAULT 0,
      last_test_ok_at TEXT NOT NULL DEFAULT '',
      live_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    );
  `);
  // R80: optional per-store ATC / IC forwarding to Meta CAPI (default OFF)
  addColumnIfMissing('tracking_meta_config', 'forward_atc', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing('tracking_meta_config', 'forward_ic', 'INTEGER NOT NULL DEFAULT 0');
  // R68: Meta CAPI event log
  db.exec(`
    CREATE TABLE IF NOT EXISTS tracking_meta_events (
      id INTEGER PRIMARY KEY,
      store_slug TEXT NOT NULL,
      order_id TEXT NOT NULL DEFAULT '',
      order_name TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'order',
      event_time INTEGER NOT NULL DEFAULT 0,
      value REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT '',
      user_data_json TEXT NOT NULL DEFAULT '{}',
      custom_data_json TEXT NOT NULL DEFAULT '{}',
      event_source_url TEXT NOT NULL DEFAULT '',
      fields_present TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'queued',
      retries INTEGER NOT NULL DEFAULT 0,
      next_retry_at TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '',
      events_received INTEGER,
      fbtrace_id TEXT NOT NULL DEFAULT '',
      sent_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    );
  `);
  try { db.exec(`CREATE UNIQUE INDEX idx_meta_events_order ON tracking_meta_events(store_slug, order_id) WHERE kind = 'order'`); } catch { /* exists */ }
  // R80: funnel rows reuse order_id to store the pixel event_id (Meta dedupe key)
  try { db.exec(`CREATE UNIQUE INDEX idx_meta_events_funnel ON tracking_meta_events(store_slug, kind, order_id) WHERE kind IN ('atc','ic')`); } catch { /* exists */ }
  try { db.exec(`CREATE INDEX idx_meta_events_status ON tracking_meta_events(store_slug, status, next_retry_at)`); } catch { /* exists */ }

  // R68: Meta daily spend cache
  db.exec(`
    CREATE TABLE IF NOT EXISTS metrics_meta_spend_daily (
      store_slug TEXT NOT NULL,
      date TEXT NOT NULL,
      spend REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT '',
      clicks INTEGER NOT NULL DEFAULT 0,
      impressions INTEGER NOT NULL DEFAULT 0,
      fetched_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(store_slug, date)
    );
  `);
  // R78: store-currency conversion of Meta account spend
  addColumnIfMissing('metrics_meta_spend_daily', 'spend_store', 'REAL');                     // spend converted to store currency (NULL = no FX rate yet)
  addColumnIfMissing('metrics_meta_spend_daily', 'store_currency', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('metrics_meta_spend_daily', 'fx_rate', 'REAL');                          // account currency -> store currency used
  // R97: what Meta itself reports (purchases + value), for the Meta-reported vs server check
  addColumnIfMissing('metrics_meta_spend_daily', 'reported_purchases', 'INTEGER');
  addColumnIfMissing('metrics_meta_spend_daily', 'reported_value', 'REAL');                   // account currency
  addColumnIfMissing('metrics_meta_spend_daily', 'reported_value_store', 'REAL');             // store currency (NULL = no FX)

  // R78: per-store job state (visibility for syncs / rollups / prunes)
  db.exec(`
    CREATE TABLE IF NOT EXISTS metrics_sync_state (
      store_slug TEXT NOT NULL,
      job TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '',
      rows INTEGER NOT NULL DEFAULT 0,
      ran_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (store_slug, job)
    );
  `);

  // R78: Meta + Google campaign / ad set / ad daily tables
  db.exec(`
    CREATE TABLE IF NOT EXISTS metrics_meta_entities_daily (
      store_slug TEXT NOT NULL,
      date TEXT NOT NULL,
      level TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      parent_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL DEFAULT '',
      spend REAL NOT NULL DEFAULT 0,
      clicks INTEGER NOT NULL DEFAULT 0,
      impressions INTEGER NOT NULL DEFAULT 0,
      platform_conv REAL NOT NULL DEFAULT 0,
      platform_value REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT '',
      spend_store REAL,
      store_currency TEXT NOT NULL DEFAULT '',
      platform_value_store REAL,
      updated_at TEXT NOT NULL DEFAULT ''
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_meta_entities_key ON metrics_meta_entities_daily(store_slug, date, level, entity_id);
    CREATE INDEX IF NOT EXISTS idx_meta_entities_lvl ON metrics_meta_entities_daily(store_slug, level, date);
    CREATE TABLE IF NOT EXISTS metrics_google_entities_daily (
      store_slug TEXT NOT NULL,
      date TEXT NOT NULL,
      level TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      parent_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL DEFAULT '',
      spend REAL NOT NULL DEFAULT 0,
      clicks INTEGER NOT NULL DEFAULT 0,
      impressions INTEGER NOT NULL DEFAULT 0,
      platform_conv REAL NOT NULL DEFAULT 0,
      platform_value REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT '',
      spend_store REAL,
      store_currency TEXT NOT NULL DEFAULT '',
      platform_value_store REAL,
      updated_at TEXT NOT NULL DEFAULT ''
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_google_entities_key ON metrics_google_entities_daily(store_slug, date, level, entity_id);
    CREATE INDEX IF NOT EXISTS idx_google_entities_lvl ON metrics_google_entities_daily(store_slug, level, date);
  `);

  // R92: one row per store per store-timezone day. Command Center, Attribution, the
  // phone widget and the MCP tool read ONLY this table (zero live API calls).
  db.exec(`
    CREATE TABLE IF NOT EXISTS metrics_daily_snapshot (
      store_slug TEXT NOT NULL,
      date TEXT NOT NULL,
      currency TEXT NOT NULL,
      orders INTEGER NOT NULL DEFAULT 0,
      online_orders INTEGER NOT NULL DEFAULT 0,
      shop_app_orders INTEGER NOT NULL DEFAULT 0,
      gross_sales REAL NOT NULL DEFAULT 0,
      discounts REAL NOT NULL DEFAULT 0,
      refunds REAL NOT NULL DEFAULT 0,
      chargebacks REAL NOT NULL DEFAULT 0,
      chargeback_fees REAL NOT NULL DEFAULT 0,
      net_revenue REAL NOT NULL DEFAULT 0,
      cogs REAL NOT NULL DEFAULT 0,
      cogs_is_estimate INTEGER NOT NULL DEFAULT 1,
      payment_fees REAL NOT NULL DEFAULT 0,
      fees_is_estimate INTEGER NOT NULL DEFAULT 1,
      mb_fee REAL NOT NULL DEFAULT 0,
      google_spend REAL NOT NULL DEFAULT 0,
      meta_spend REAL NOT NULL DEFAULT 0,
      net_profit REAL NOT NULL DEFAULT 0,
      usd_fx_rate REAL,
      google_server_value REAL NOT NULL DEFAULT 0,
      meta_server_value REAL NOT NULL DEFAULT 0,
      google_clicks INTEGER NOT NULL DEFAULT 0,
      google_impressions INTEGER NOT NULL DEFAULT 0,
      provisional INTEGER NOT NULL DEFAULT 0,
      synced_at TEXT NOT NULL,
      PRIMARY KEY (store_slug, date)
    );
    CREATE INDEX IF NOT EXISTS idx_metrics_daily_snapshot_slug_date ON metrics_daily_snapshot(store_slug, date);
  `);

  // R108: indexes for the hot lookups (order join by cart / phone, prune by date, queue by store).
  for (const sql of [
    `CREATE INDEX IF NOT EXISTS idx_pixel_events_cart ON tracking_pixel_events(store_slug, cart_id) WHERE cart_id != ''`,
    `CREATE INDEX IF NOT EXISTS idx_pixel_events_phone ON tracking_pixel_events(store_slug, hashed_phone) WHERE hashed_phone != ''`,
    `CREATE INDEX IF NOT EXISTS idx_pixel_events_received ON tracking_pixel_events(store_slug, received_at)`,
    `CREATE INDEX IF NOT EXISTS idx_tracking_queue_store_status ON tracking_upload_queue(store_slug, status, next_retry_at)`,
  ]) {
    try { db.exec(sql); } catch { /* column missing on a very old table: skipped */ }
  }

  // R108: Composio call meter (free plan ≈ 10k calls / month). One row per month + source.
  db.exec(`
    CREATE TABLE IF NOT EXISTS composio_call_log (
      month TEXT NOT NULL,
      source TEXT NOT NULL,
      calls INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (month, source)
    );
  `);

  // R108: Meta for UK/EEA orders with no cookie answer: 'send' (default, banner off) | 'hold'.
  addColumnIfMissing('tracking_meta_config', 'unanswered_mode', "TEXT NOT NULL DEFAULT ''");

  // R85: seed rows for every store that already exists (new stores call ensureTrackingForStore).
  ensureTrackingForAllStores(db);
}

// R85: additive, idempotent. Creates the tracking_config + tracking_meta_config rows for one
// store with safe defaults (disabled, not live). Never updates an existing row, except to fill
// an empty pixel_key.
export function ensureTrackingForStore(db, slug) {
  const key = String(slug || '').trim();
  if (!key) return false;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO tracking_config (store_slug, pixel_key, created_at, updated_at) VALUES (?, ?, ?, ?)`,
  ).run(key, randomBytes(32).toString('hex'), now, now);
  const row = db.prepare('SELECT pixel_key FROM tracking_config WHERE store_slug = ?').get(key);
  if (!row?.pixel_key) {
    db.prepare('UPDATE tracking_config SET pixel_key = ? WHERE store_slug = ?')
      .run(randomBytes(32).toString('hex'), key);
  }
  db.prepare(`INSERT OR IGNORE INTO tracking_meta_config (store_slug, updated_at) VALUES (?, ?)`).run(key, now);
  return true;
}

export function ensureTrackingForAllStores(db) {
  let slugs;
  try {
    slugs = db.prepare('SELECT slug FROM stores').all().map((r) => r.slug);
  } catch {
    // No `stores` table yet (standalone schema init, as in unit tests): keep the original
    // two seed rows so that path behaves exactly as before. Real databases always have stores.
    slugs = ['adler-house', 'adler-bay'];
  }
  for (const slug of slugs) ensureTrackingForStore(db, slug);
  return slugs.length;
}
