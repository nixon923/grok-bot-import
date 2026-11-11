export function ensurePicksSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pick_weeks (
      week TEXT NOT NULL,
      store_slug TEXT NOT NULL,
      overflow INTEGER NOT NULL DEFAULT 0,
      scorer_version INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (week, store_slug)
    );

    CREATE TABLE IF NOT EXISTS pick_items (
      id INTEGER PRIMARY KEY,
      week TEXT NOT NULL,
      store_slug TEXT NOT NULL,
      source TEXT NOT NULL,
      source_id INTEGER NOT NULL,
      family_key TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      image_url TEXT NOT NULL DEFAULT '',
      product_url TEXT NOT NULL DEFAULT '',
      cost_cny REAL,
      list_price TEXT NOT NULL DEFAULT '',
      list_currency TEXT NOT NULL DEFAULT '',
      score INTEGER NOT NULL DEFAULT 0,
      reasons_json TEXT NOT NULL DEFAULT '[]',
      season TEXT NOT NULL DEFAULT '',
      department TEXT NOT NULL DEFAULT '',
      rank INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open',
      candidate_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      UNIQUE (week, store_slug, source, source_id)
    );

    CREATE TABLE IF NOT EXISTS pick_skips (
      store_slug TEXT NOT NULL,
      family_key TEXT NOT NULL,
      source TEXT NOT NULL,
      source_id INTEGER NOT NULL,
      skipped_at TEXT NOT NULL,
      PRIMARY KEY (store_slug, family_key)
    );

    CREATE INDEX IF NOT EXISTS idx_pick_items_week ON pick_items(week, store_slug, status);
  `);
  const cols = db.prepare('PRAGMA table_info(pick_items)').all().map((col) => col.name);
  if (!cols.includes('list_price')) db.exec(`ALTER TABLE pick_items ADD COLUMN list_price TEXT NOT NULL DEFAULT ''`);
  if (!cols.includes('list_currency')) db.exec(`ALTER TABLE pick_items ADD COLUMN list_currency TEXT NOT NULL DEFAULT ''`);
}
