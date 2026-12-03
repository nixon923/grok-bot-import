// Tracking schema: Google Ads server-side conversion upload tables.
// Additive only — new tables, no changes to existing ones.
import { randomBytes } from 'node:crypto';

export function ensureTrackingSchema(db) {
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
