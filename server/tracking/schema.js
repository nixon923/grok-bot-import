// Tracking schema: Google Ads server-side conversion upload tables.
// Additive only — new tables, no changes to existing ones.
export function ensureTrackingSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tracking_config (
      store_slug TEXT PRIMARY KEY,
      ads_customer_id TEXT NOT NULL DEFAULT '',
      conversion_action_id TEXT NOT NULL DEFAULT '',
      value_mode TEXT NOT NULL DEFAULT 'net_sales',
      enabled INTEGER NOT NULL DEFAULT 0,
      live INTEGER NOT NULL DEFAULT 0,
      kill_switch INTEGER NOT NULL DEFAULT 0,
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

    -- Upload queue. One row per (store, order, event_type).
    -- event_type: conversion | retraction | restatement
    -- status:     no_click_id | queued | validated | uploaded | accepted | rejected | retrying | expired
    CREATE TABLE IF NOT EXISTS tracking_upload_queue (
      id INTEGER PRIMARY KEY,
      store_slug TEXT NOT NULL,
      order_id TEXT NOT NULL,
      order_name TEXT NOT NULL DEFAULT '',
      event_type TEXT NOT NULL DEFAULT 'conversion',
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
      updated_at TEXT NOT NULL,
      UNIQUE(store_slug, order_id, event_type)
    );
    CREATE INDEX IF NOT EXISTS idx_tracking_queue_status ON tracking_upload_queue(status, next_retry_at);
    CREATE INDEX IF NOT EXISTS idx_tracking_queue_store ON tracking_upload_queue(store_slug, created_at);

    -- Pixel backup events (Phase 2). Created now so the table exists for joins.
    CREATE TABLE IF NOT EXISTS tracking_pixel_events (
      id INTEGER PRIMARY KEY,
      store_slug TEXT NOT NULL,
      order_id TEXT NOT NULL,
      click_ids_json TEXT NOT NULL DEFAULT '{}',
      hashed_email TEXT NOT NULL DEFAULT '',
      hashed_phone TEXT NOT NULL DEFAULT '',
      received_at TEXT NOT NULL,
      joined_at TEXT NOT NULL DEFAULT '',
      UNIQUE(store_slug, order_id)
    );

    -- Cached Phase 0 discovery results, one row per store.
    CREATE TABLE IF NOT EXISTS tracking_discovery_cache (
      store_slug TEXT PRIMARY KEY,
      report_json TEXT NOT NULL DEFAULT '',
      ran_at TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT ''
    );
  `);

  // Seed per-store rows so the UI can show config without an insert dance.
  for (const slug of ['adler-house', 'adler-bay']) {
    const existing = db.prepare('SELECT 1 FROM tracking_config WHERE store_slug = ?').get(slug);
    if (!existing) {
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO tracking_config (store_slug, created_at, updated_at) VALUES (?, ?, ?)`,
      ).run(slug, now, now);
    }
  }
}
