import { SPY_WATCHLIST } from './watchlist.js';
import { normalizeDomain } from './parse.js';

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
  `);
}

export function seedSpyWatchlist(db, { getSetting, setSetting, now }) {
  if (getSetting(db, 'spy_watchlist') === 'seeded') return 0;
  const stamp = now();
  let added = 0;
  for (const row of SPY_WATCHLIST) {
    let domain;
    try { domain = normalizeDomain(row.domain); } catch { continue; }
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
