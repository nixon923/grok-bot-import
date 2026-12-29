// Store Kit tables. Approval: one brand row per store being built; pages and
// tasks hang off it. Studio images hang off a connected Shopify store.
// Prompts and snippets are shared.

export function ensureKitSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS kit_brands (
      id           TEXT PRIMARY KEY,
      name         TEXT NOT NULL,
      countries    TEXT NOT NULL DEFAULT '["US"]',
      store_slug   TEXT NOT NULL DEFAULT '',
      facts_json   TEXT NOT NULL DEFAULT '{}',
      created_at   TEXT NOT NULL,
      updated_at   TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS kit_docs (
      brand_id     TEXT NOT NULL,
      key          TEXT NOT NULL,
      html         TEXT NOT NULL DEFAULT '',
      status       TEXT NOT NULL DEFAULT 'empty',
      source       TEXT NOT NULL DEFAULT '',
      task_id      TEXT NOT NULL DEFAULT '',
      error        TEXT NOT NULL DEFAULT '',
      params_json  TEXT NOT NULL DEFAULT '{}',
      updated_at   TEXT NOT NULL,
      PRIMARY KEY (brand_id, key)
    );

    CREATE TABLE IF NOT EXISTS kit_tasks (
      id           TEXT PRIMARY KEY,
      brand_id     TEXT NOT NULL,
      keys_json    TEXT NOT NULL DEFAULT '[]',
      mode         TEXT NOT NULL DEFAULT 'session',
      status       TEXT NOT NULL DEFAULT 'pending',
      note         TEXT NOT NULL DEFAULT '',
      requested_at TEXT NOT NULL,
      claimed_at   TEXT,
      finished_at  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_kit_tasks_status ON kit_tasks(status, requested_at);

    CREATE TABLE IF NOT EXISTS kit_prompts (
      id           TEXT PRIMARY KEY,
      body         TEXT NOT NULL,
      updated_at   TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS kit_images (
      id           TEXT PRIMARY KEY,
      brand_id     TEXT NOT NULL,
      kind         TEXT NOT NULL,
      preset       TEXT NOT NULL,
      product_json TEXT NOT NULL DEFAULT '{}',
      country      TEXT NOT NULL DEFAULT '',
      prompt       TEXT NOT NULL DEFAULT '',
      aspect       TEXT NOT NULL DEFAULT '4:5',
      status       TEXT NOT NULL DEFAULT 'queued',
      token        TEXT NOT NULL DEFAULT '',
      width        INTEGER NOT NULL DEFAULT 0,
      height       INTEGER NOT NULL DEFAULT 0,
      error        TEXT NOT NULL DEFAULT '',
      credits      REAL,
      mock         INTEGER NOT NULL DEFAULT 0,
      created_at   TEXT NOT NULL,
      finished_at  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_kit_images_brand ON kit_images(brand_id, kind, created_at);

    CREATE TABLE IF NOT EXISTS kit_snippets (
      id           TEXT PRIMARY KEY,
      name         TEXT NOT NULL,
      category     TEXT NOT NULL DEFAULT 'Other',
      description  TEXT NOT NULL DEFAULT '',
      code         TEXT NOT NULL DEFAULT '',
      builtin      INTEGER NOT NULL DEFAULT 0,
      position     INTEGER NOT NULL DEFAULT 0,
      created_at   TEXT NOT NULL,
      updated_at   TEXT NOT NULL
    );
  `);
  // Studio works on a connected Shopify store, not on a kit brand.
  const cols = db.prepare('PRAGMA table_info(kit_images)').all().map((c) => c.name);
  if (!cols.includes('store_slug')) db.exec("ALTER TABLE kit_images ADD COLUMN store_slug TEXT NOT NULL DEFAULT ''");
  db.exec('CREATE INDEX IF NOT EXISTS idx_kit_images_store ON kit_images(store_slug, kind, created_at)');
}
