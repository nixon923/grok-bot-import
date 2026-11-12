export function ensureIntakeSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS plugin_tokens (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      revoked_at TEXT
    );

    CREATE TABLE IF NOT EXISTS intake_jobs (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      url_key TEXT NOT NULL,
      store_slug TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'bot',
      stage TEXT NOT NULL DEFAULT 'queued',
      title TEXT NOT NULL DEFAULT '',
      image_url TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      error TEXT NOT NULL DEFAULT '',
      tokens_used INTEGER NOT NULL DEFAULT 0,
      stage_ms_json TEXT NOT NULL DEFAULT '{}',
      actor_id TEXT NOT NULL DEFAULT '',
      candidate_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT,
      UNIQUE (url_key, store_slug)
    );

    CREATE TABLE IF NOT EXISTS spy_folders (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      parent_id INTEGER,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_intake_stage ON intake_jobs(stage, updated_at);
  `);
  const cols = db.prepare('PRAGMA table_info(spy_stores)').all().map((col) => col.name);
  if (!cols.includes('folder_id')) db.exec('ALTER TABLE spy_stores ADD COLUMN folder_id INTEGER');
  if (!cols.includes('folder_manual')) db.exec('ALTER TABLE spy_stores ADD COLUMN folder_manual INTEGER NOT NULL DEFAULT 0');
  const storeCols = db.prepare('PRAGMA table_info(stores)').all().map((col) => col.name);
  if (!storeCols.includes('auto_approve')) db.exec('ALTER TABLE stores ADD COLUMN auto_approve INTEGER NOT NULL DEFAULT 0');
  if (!storeCols.includes('generate_images')) db.exec('ALTER TABLE stores ADD COLUMN generate_images INTEGER NOT NULL DEFAULT 0');
  if (!storeCols.includes('background_key')) db.exec(`ALTER TABLE stores ADD COLUMN background_key TEXT NOT NULL DEFAULT ''`);
  if (!storeCols.includes('intake_copy_n')) db.exec('ALTER TABLE stores ADD COLUMN intake_copy_n INTEGER NOT NULL DEFAULT 1');
  if (!storeCols.includes('generated_image_count')) db.exec('ALTER TABLE stores ADD COLUMN generated_image_count INTEGER NOT NULL DEFAULT 2');
  if (!storeCols.includes('photo_qa')) db.exec('ALTER TABLE stores ADD COLUMN photo_qa INTEGER NOT NULL DEFAULT 0');
}
