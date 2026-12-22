import { SPY_WATCHLIST } from './watchlist.js';
import { normalizeDomain } from './parse.js';
import { CLASSIFIER_VERSION, classifyListing } from './signals.js';

export function ensureSpySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS spy_stores (
      id INTEGER PRIMARY KEY,
      domain TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL DEFAULT '',
      cohort TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      market TEXT NOT NULL DEFAULT '',
      trustpilot_reviews INTEGER,
      own_slug TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      health TEXT NOT NULL DEFAULT '',
      health_detail TEXT NOT NULL DEFAULT '',
      best_sellers TEXT NOT NULL DEFAULT '',
      last_fetch_at TEXT,
      last_duration_ms INTEGER,
      last_request_count INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS spy_products (
      id INTEGER PRIMARY KEY,
      store_id INTEGER NOT NULL,
      handle TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      product_url TEXT NOT NULL DEFAULT '',
      price TEXT NOT NULL DEFAULT '',
      compare_at_price TEXT NOT NULL DEFAULT '',
      vendor TEXT NOT NULL DEFAULT '',
      product_type TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      created_at_shop TEXT NOT NULL DEFAULT '',
      published_at TEXT NOT NULL DEFAULT '',
      image_url TEXT NOT NULL DEFAULT '',
      image_filename TEXT NOT NULL DEFAULT '',
      title_signature TEXT NOT NULL DEFAULT '',
      thumb_token TEXT NOT NULL DEFAULT '',
      season TEXT NOT NULL DEFAULT 'all',
      audience TEXT NOT NULL DEFAULT 'general',
      category_path TEXT NOT NULL DEFAULT '',
      available INTEGER NOT NULL DEFAULT 1,
      starred INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'new',
      first_seen_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (store_id, handle)
    );

    CREATE TABLE IF NOT EXISTS spy_runs (
      id INTEGER PRIMARY KEY,
      store_id INTEGER NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      health TEXT NOT NULL DEFAULT '',
      best_sellers TEXT NOT NULL DEFAULT '',
      request_count INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS spy_ranks (
      id INTEGER PRIMARY KEY,
      run_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      list TEXT NOT NULL,
      rank INTEGER,
      UNIQUE (run_id, product_id, list)
    );

    CREATE TABLE IF NOT EXISTS spy_signals (
      id INTEGER PRIMARY KEY,
      product_id INTEGER NOT NULL,
      store_id INTEGER NOT NULL,
      run_id INTEGER,
      kind TEXT NOT NULL,
      score INTEGER NOT NULL DEFAULT 0,
      detail TEXT NOT NULL DEFAULT '',
      detected_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_spy_products_store ON spy_products(store_id, status);
    CREATE INDEX IF NOT EXISTS idx_spy_signals_detected ON spy_signals(detected_at, kind);
    CREATE INDEX IF NOT EXISTS idx_spy_ranks_run ON spy_ranks(run_id, list, rank);
    CREATE INDEX IF NOT EXISTS idx_spy_products_image ON spy_products(image_filename);
    CREATE INDEX IF NOT EXISTS idx_spy_products_sig ON spy_products(title_signature);

    CREATE TABLE IF NOT EXISTS spy_suppliers (
      id INTEGER PRIMARY KEY,
      shop_url TEXT NOT NULL UNIQUE,
      host TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS spy_finds (
      id INTEGER PRIMARY KEY,
      supplier_id INTEGER NOT NULL,
      offer_url TEXT NOT NULL UNIQUE,
      image_url TEXT NOT NULL DEFAULT '',
      price_cny REAL,
      title TEXT NOT NULL DEFAULT '',
      season TEXT NOT NULL DEFAULT 'evergreen',
      department TEXT NOT NULL DEFAULT 'misc',
      confidence TEXT NOT NULL DEFAULT 'low',
      supplier_ref TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'new',
      candidate_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_spy_finds_supplier ON spy_finds(supplier_id, created_at);
  `);
  ensureColumn(db, 'spy_stores', 'currency', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn(db, 'spy_stores', 'baseline_at', 'TEXT');
  ensureColumn(db, 'spy_stores', 'catalog_fetches', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'spy_stores', 'trustpilot_score', 'REAL');
  ensureColumn(db, 'spy_stores', 'category_manual', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'spy_stores', 'last_attempt_at', 'TEXT');
  ensureColumn(db, 'spy_products', 'class_season', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn(db, 'spy_products', 'class_department', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn(db, 'spy_products', 'class_confidence', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn(db, 'spy_products', 'class_version', `INTEGER NOT NULL DEFAULT 0`);
  ensureColumn(db, 'spy_products', 'class_manual', `INTEGER NOT NULL DEFAULT 0`);
  ensureColumn(db, 'spy_products', 'class_season_source', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn(db, 'spy_suppliers', 'category', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn(db, 'spy_finds', 'sort_source', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn(db, 'spy_finds', 'sales_30d', 'REAL');
  ensureColumn(db, 'spy_finds', 'variant_map_json', `TEXT NOT NULL DEFAULT '{}'`);
  ensureColumn(db, 'spy_finds', 'variant_stock_json', `TEXT NOT NULL DEFAULT '[]'`);
  ensureColumn(db, 'spy_finds', 'size_chart_image_url', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn(db, 'spy_finds', 'size_table_json', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn(db, 'spy_finds', 'sizing_ok', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'spy_finds', 'sizing_note', `TEXT NOT NULL DEFAULT ''`);
  ensureColumn(db, 'spy_finds', 'min_order', 'INTEGER');
  ensureColumn(db, 'spy_finds', 'ship_hours', 'INTEGER');
  ensureColumn(db, 'spy_finds', 'tokens_used', 'INTEGER');
  ensureColumn(db, 'spy_finds', 'notes', `TEXT NOT NULL DEFAULT ''`);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_spy_products_class ON spy_products(class_season, class_department, status);
    CREATE INDEX IF NOT EXISTS idx_spy_products_created ON spy_products(created_at_shop);
    CREATE INDEX IF NOT EXISTS idx_spy_ranks_product ON spy_ranks(product_id, list, rank);
    -- R107: Spy home over ~500 stores (per-store thumb / last-ok lookups).
    CREATE INDEX IF NOT EXISTS idx_spy_products_store_seen ON spy_products(store_id, first_seen_at);
    CREATE INDEX IF NOT EXISTS idx_spy_runs_store ON spy_runs(store_id, health, finished_at);
    CREATE INDEX IF NOT EXISTS idx_spy_signals_store ON spy_signals(store_id, detected_at);
  `);
}

function ensureColumn(db, table, column, definition) {
  const names = db.prepare(`PRAGMA table_info(${table})`).all().map((col) => col.name);
  if (!names.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

export function backfillSpyClasses(db) {
  const pending = db.prepare(
    `SELECT p.id, p.title, p.product_type, p.tags_json, s.category AS store_category
     FROM spy_products p
     JOIN spy_stores s ON s.id = p.store_id
     WHERE p.class_manual = 0 AND COALESCE(p.class_version, 0) < ?`,
  ).all(CLASSIFIER_VERSION);
  if (!pending.length) return 0;
  const update = db.prepare(
    `UPDATE spy_products
     SET class_season = ?, class_department = ?, class_confidence = ?, class_version = ?,
         season = ?, audience = ?, category_path = ?, class_season_source = ?
     WHERE id = ? AND class_manual = 0`,
  );
  db.exec('BEGIN');
  try {
    for (const row of pending) {
      let tags = [];
      try { tags = JSON.parse(row.tags_json || '[]'); } catch { tags = []; }
      const listing = classifyListing({
        title: row.title,
        productType: row.product_type,
        tags,
        storeCategory: row.store_category,
      });
      update.run(
        listing.season,
        listing.department,
        listing.confidence,
        listing.version,
        listing.legacy_season,
        listing.audience,
        listing.category_path,
        listing.season_hit ? 'rule' : '',
        row.id,
      );
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return pending.length;
}

export function seedSpyWatchlist(db, { getSetting, setSetting, now }) {
  if (getSetting(db, 'spy_watchlist') === 'seeded') return 0;
  const stamp = now();
  let added = 0;
  const notProduction = new Set(['allbirds.com', 'kith.com', 'parachutehome.com']);
  for (const row of SPY_WATCHLIST) {
    let domain;
    try { domain = normalizeDomain(row.domain); } catch { continue; }
    if (notProduction.has(domain)) continue;
    const info = db.prepare(
      `INSERT OR IGNORE INTO spy_stores (
        domain, name, cohort, category, market, trustpilot_reviews, own_slug, enabled,
        health, health_detail, best_sellers, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, '', 1, '', '', '', ?, ?)`,
    ).run(
      domain,
      row.name,
      row.cohort,
      row.category,
      row.market,
      row.trustpilot_reviews,
      stamp,
      stamp,
    );
    added += info.changes;
  }
  setSetting(db, 'spy_watchlist', 'seeded');
  return added;
}
