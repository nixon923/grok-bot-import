export function ensureJobRunsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS job_runs (
      job  TEXT PRIMARY KEY,
      last_run_at TEXT NOT NULL
    )
  `);
}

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
  if (!cols.includes('tags_json')) db.exec(`ALTER TABLE pick_items ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'`);
  if (!cols.includes('season_source')) db.exec(`ALTER TABLE pick_items ADD COLUMN season_source TEXT NOT NULL DEFAULT ''`);
  // R95: which shelf fill batch added this row ('' = legacy, 'more' = request more / overflow).
  if (!cols.includes('fill_batch')) db.exec(`ALTER TABLE pick_items ADD COLUMN fill_batch TEXT NOT NULL DEFAULT ''`);
  // Claude-fill: who put the row on the shelf ('' = desk/auto fill, 'claude' = MCP add_to_shelf).
  // R98: import v2 job created when the pick was imported from the shelf.
  if (!cols.includes('job_id')) db.exec(`ALTER TABLE pick_items ADD COLUMN job_id TEXT NOT NULL DEFAULT ''`);
  if (!cols.includes('added_by')) db.exec(`ALTER TABLE pick_items ADD COLUMN added_by TEXT NOT NULL DEFAULT ''`);
  // R95: one row per shelf fill (auto or manual) — drives the 3-day / 7-day refill rule.
  db.exec(`
    CREATE TABLE IF NOT EXISTS pick_shelf_fills (
      id INTEGER PRIMARY KEY,
      store_slug TEXT NOT NULL,
      filled_at TEXT NOT NULL,
      batch_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'auto',
      added INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_pick_shelf_fills_store ON pick_shelf_fills(store_slug, filled_at);
    -- R98: manual Ask for more / Refresh to full (never part of the R95 clock).
    CREATE TABLE IF NOT EXISTS pick_shelf_more (
      id INTEGER PRIMARY KEY,
      store_slug TEXT NOT NULL,
      filled_at TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'more',
      added INTEGER NOT NULL DEFAULT 0
    );
  `);
  // Backfill season_source for existing open items
  db.prepare(`
    UPDATE pick_items
    SET season_source =
      CASE
        WHEN source = 'spy' THEN COALESCE(
          (SELECT class_season_source FROM spy_products WHERE id = pick_items.source_id),
          CASE WHEN season IN ('winter', 'summer') THEN 'rule' ELSE '' END
        )
        WHEN season IN ('winter', 'summer') THEN 'rule'
        ELSE ''
      END
    WHERE season_source = '' AND status = 'open'
  `).run();
  // Partial unique index: an open shelf slot is unique per store+family.
  // Wrap in try/catch because existing duplicate data would prevent creation.
  try {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_pick_shelf_open ON pick_items(store_slug, family_key) WHERE status = 'open'`);
  } catch { /* existing data may have duplicates; INSERT OR IGNORE handles runtime conflicts */ }
}
