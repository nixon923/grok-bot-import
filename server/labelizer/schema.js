// Labelizer tables. Additive only: new tables, no changes to existing ones.
export function ensureLabelizerSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS label_settings (
      store TEXT PRIMARY KEY,
      target_roas REAL NOT NULL DEFAULT 3,
      breakeven_roas REAL NOT NULL DEFAULT 1,
      aov REAL NOT NULL DEFAULT 50,
      window_days INTEGER NOT NULL DEFAULT 30,
      new_days INTEGER NOT NULL DEFAULT 14,
      new_impr INTEGER NOT NULL DEFAULT 100,
      zombie_days INTEGER NOT NULL DEFAULT 30,
      sticky_days INTEGER NOT NULL DEFAULT 7,
      slot_map TEXT NOT NULL DEFAULT '{}',
      supplemental_ds_id TEXT NOT NULL DEFAULT '',
      primary_ds_id TEXT NOT NULL DEFAULT '',
      feed_label TEXT NOT NULL DEFAULT '',
      content_language TEXT NOT NULL DEFAULT '',
      daily_cap INTEGER NOT NULL DEFAULT 50,
      paused INTEGER NOT NULL DEFAULT 0,
      preflight TEXT NOT NULL DEFAULT '{}',
      merchant_id TEXT NOT NULL DEFAULT '',
      composio_connected_account_id TEXT NOT NULL DEFAULT '',
      composio_user_id TEXT NOT NULL DEFAULT '',
      rollout_day INTEGER NOT NULL DEFAULT 0,
      first_push_date TEXT NOT NULL DEFAULT '',
      last_push_date TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS parent_labels (
      store TEXT NOT NULL,
      product_id TEXT NOT NULL,
      season TEXT NOT NULL DEFAULT 'Evergreen',
      season_manual INTEGER NOT NULL DEFAULT 0,
      perf_label_agg TEXT NOT NULL DEFAULT '',
      perf_locked INTEGER NOT NULL DEFAULT 0,
      stats_agg TEXT NOT NULL DEFAULT '{}',
      title TEXT NOT NULL DEFAULT '',
      image_url TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (store, product_id)
    );

    CREATE TABLE IF NOT EXISTS item_labels (
      store TEXT NOT NULL,
      item_id TEXT NOT NULL,
      product_id TEXT NOT NULL DEFAULT '',
      variant_id TEXT NOT NULL DEFAULT '',
      season_override TEXT,
      perf_label TEXT NOT NULL DEFAULT '',
      perf_source TEXT NOT NULL DEFAULT 'own' CHECK (perf_source IN ('own', 'inherited', 'manual')),
      perf_locked INTEGER NOT NULL DEFAULT 0,
      downgrade_started_at TEXT NOT NULL DEFAULT '',
      pending_label TEXT NOT NULL DEFAULT '',
      pending_since TEXT NOT NULL DEFAULT '',
      stats TEXT NOT NULL DEFAULT '{}',
      gmc_labels TEXT NOT NULL DEFAULT '{}',
      first_seen_at TEXT NOT NULL DEFAULT '',
      synced_at TEXT NOT NULL DEFAULT '',
      pushed_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (store, item_id)
    );
    CREATE INDEX IF NOT EXISTS idx_item_labels_product ON item_labels(store, product_id);

    CREATE TABLE IF NOT EXISTS push_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store TEXT NOT NULL,
      item_id TEXT NOT NULL,
      field TEXT NOT NULL,
      old_value TEXT NOT NULL DEFAULT '',
      new_value TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'auto' CHECK (source IN ('auto', 'manual')),
      batch_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'pushed', 'verified', 'failed')),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_push_queue_store_status ON push_queue(store, status);
    CREATE INDEX IF NOT EXISTS idx_push_queue_item ON push_queue(store, item_id, status);

    CREATE TABLE IF NOT EXISTS label_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store TEXT NOT NULL,
      batch_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      field TEXT NOT NULL,
      old_value TEXT NOT NULL DEFAULT '',
      new_value TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'auto',
      pushed_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_label_changes_batch ON label_changes(store, batch_id);
    CREATE INDEX IF NOT EXISTS idx_label_changes_store_time ON label_changes(store, created_at);

    CREATE TABLE IF NOT EXISTS gmc_health (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store TEXT NOT NULL,
      checked_at TEXT NOT NULL,
      account_issues TEXT NOT NULL DEFAULT '[]',
      disapproved_count INTEGER NOT NULL DEFAULT 0,
      total_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_gmc_health_store ON gmc_health(store, checked_at);
  `);

  // Migration: add first_seen_at if missing
  try { db.exec(`ALTER TABLE item_labels ADD COLUMN first_seen_at TEXT NOT NULL DEFAULT ''`); } catch { /* already exists */ }

  const existing = db
    .prepare(`SELECT store FROM label_settings WHERE store = 'adler-bay'`)
    .get();
  if (!existing) {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO label_settings (store, updated_at) VALUES ('adler-bay', ?)`,
    ).run(now);
  }
}
