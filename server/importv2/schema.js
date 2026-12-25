/**
 * Import v2 schema — new tables and additive columns.
 * Called once at the end of migrate() in server/db.js.
 * All operations are idempotent (CREATE IF NOT EXISTS, PRAGMA-guarded ALTER).
 */

function ensureColumn(db, table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (cols.includes(column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  return true;
}

export function ensureImportV2Schema(db) {
  // --- New tables ---

  db.exec(`
    CREATE TABLE IF NOT EXISTS store_rules (
      store_slug TEXT PRIMARY KEY,
      language TEXT NOT NULL DEFAULT 'en',
      size_system TEXT NOT NULL DEFAULT 'US',
      size_option_label TEXT NOT NULL DEFAULT 'Size',
      color_option_label TEXT NOT NULL DEFAULT 'Color',
      default_aspect TEXT NOT NULL DEFAULT '3:4',
      ready_threshold REAL NOT NULL DEFAULT 0.85,
      picks_per_week INTEGER NOT NULL DEFAULT 25,
      lifestyle_count INTEGER NOT NULL DEFAULT 1,
      return_note TEXT NOT NULL DEFAULT '',
      extra_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS import_groups (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL DEFAULT 'plugin',
      source_url TEXT NOT NULL DEFAULT '',
      offer_id TEXT NOT NULL DEFAULT '',
      settings_json TEXT NOT NULL DEFAULT '{}',
      images_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS import_doubts (
      id TEXT PRIMARY KEY,
      intake_job_id TEXT NOT NULL,
      store_slug TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT '',
      question TEXT NOT NULL DEFAULT '',
      options_json TEXT NOT NULL DEFAULT '[]',
      answer TEXT NOT NULL DEFAULT '',
      remember INTEGER NOT NULL DEFAULT 1,
      answered_by TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL,
      answered_at TEXT
    );

    CREATE TABLE IF NOT EXISTS edit_events (
      id TEXT PRIMARY KEY,
      intake_job_id TEXT NOT NULL DEFAULT '',
      store_slug TEXT NOT NULL DEFAULT '',
      field TEXT NOT NULL DEFAULT '',
      before TEXT NOT NULL DEFAULT '',
      after TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS import_registry (
      store_slug TEXT NOT NULL,
      url_key TEXT NOT NULL,
      source_url TEXT NOT NULL DEFAULT '',
      offer_id TEXT NOT NULL DEFAULT '',
      shopify_product_id TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (store_slug, url_key)
    );

    CREATE TABLE IF NOT EXISTS learn_rules (
      id TEXT PRIMARY KEY,
      store_slug TEXT NOT NULL DEFAULT '*',
      scope TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'rule',
      text TEXT NOT NULL DEFAULT '',
      before TEXT NOT NULL DEFAULT '',
      after TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'edit',
      hits INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS supplier_offers (
      offer_id TEXT PRIMARY KEY,
      supplier_url TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      title_en TEXT NOT NULL DEFAULT '',
      image_url TEXT NOT NULL DEFAULT '',
      price_cny REAL,
      sold INTEGER NOT NULL DEFAULT 0,
      season TEXT NOT NULL DEFAULT '',
      department TEXT NOT NULL DEFAULT '',
      first_seen TEXT NOT NULL,
      last_seen TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'new'
    );

    CREATE TABLE IF NOT EXISTS copy_versions (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL DEFAULT '',
      field TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      tone TEXT NOT NULL DEFAULT '',
      hint TEXT NOT NULL DEFAULT '',
      chosen INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tone_stats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store_slug TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      tone TEXT NOT NULL DEFAULT '',
      count INTEGER NOT NULL DEFAULT 0,
      UNIQUE(store_slug, category, tone)
    );

    CREATE TABLE IF NOT EXISTS prompt_versions (
      id TEXT PRIMARY KEY,
      category_path TEXT NOT NULL DEFAULT '',
      store_slug TEXT,
      body TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS example_listings (
      id TEXT PRIMARY KEY,
      store_slug TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      seo_title TEXT NOT NULL DEFAULT '',
      keyword_phrase TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS brand_pools (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store_slug TEXT NOT NULL,
      gender TEXT NOT NULL DEFAULT 'unisex',
      department TEXT NOT NULL DEFAULT '',
      names_json TEXT NOT NULL DEFAULT '[]',
      recent_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL DEFAULT '',
      UNIQUE(store_slug, gender, department)
    );

    CREATE TABLE IF NOT EXISTS category_shape_defaults (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL DEFAULT '',
      shape TEXT NOT NULL DEFAULT '1:1',
      UNIQUE(category)
    );

    CREATE TABLE IF NOT EXISTS learned_defaults (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store_slug TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT '',
      key TEXT NOT NULL DEFAULT '',
      value TEXT NOT NULL DEFAULT '',
      count INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT '',
      UNIQUE(store_slug, category, kind, key)
    );

    CREATE INDEX IF NOT EXISTS idx_import_doubts_job ON import_doubts(intake_job_id);
    CREATE INDEX IF NOT EXISTS idx_edit_events_job ON edit_events(intake_job_id);
    CREATE INDEX IF NOT EXISTS idx_learn_rules_store ON learn_rules(store_slug, scope, active);
    CREATE INDEX IF NOT EXISTS idx_supplier_offers_status ON supplier_offers(status);
    CREATE INDEX IF NOT EXISTS idx_copy_versions_job ON copy_versions(job_id, field);
    CREATE INDEX IF NOT EXISTS idx_example_listings_store ON example_listings(store_slug, category);

    CREATE TABLE IF NOT EXISTS brand_recent (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store_slug TEXT NOT NULL DEFAULT '',
      brand_name TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_brand_recent_store ON brand_recent(store_slug, created_at);

    CREATE TABLE IF NOT EXISTS source_galleries (
      listing_source_key TEXT PRIMARY KEY,
      gallery_json TEXT NOT NULL DEFAULT '{}',
      rev INTEGER NOT NULL DEFAULT 1,
      updated_by_job_id TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS source_size_charts (
      listing_source_key TEXT PRIMARY KEY,
      chart_html TEXT NOT NULL DEFAULT '',
      image_url TEXT NOT NULL DEFAULT '',
      updated_by_job_id TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    );
  `);

  // --- R77: shift_applied marker on shared size charts ---
  ensureColumn(db, 'source_size_charts', 'shift_applied', 'INTEGER');

  // --- Additive columns on intake_jobs (guarded by PRAGMA table_info) ---
  ensureColumn(db, 'intake_jobs', 'group_id', "TEXT DEFAULT ''");
  ensureColumn(db, 'intake_jobs', 'lane', "TEXT DEFAULT ''");
  ensureColumn(db, 'intake_jobs', 'confidence', 'REAL DEFAULT 0');
  ensureColumn(db, 'intake_jobs', 'flags_json', "TEXT DEFAULT '[]'");
  ensureColumn(db, 'intake_jobs', 'shopify_product_id', "TEXT DEFAULT ''");
  ensureColumn(db, 'intake_jobs', 'shopify_push_error', "TEXT DEFAULT ''");
  ensureColumn(db, 'intake_jobs', 'suggested_taxonomy_gid', "TEXT DEFAULT ''");
  // Job lists poll by store (newest first) and every store of one product is found by group.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_intake_store_created ON intake_jobs(store_slug, created_at);
    CREATE INDEX IF NOT EXISTS idx_intake_group ON intake_jobs(group_id);
  `);

  // --- Additive columns on store_rules ---
  ensureColumn(db, 'store_rules', 'auto_gmc_collection', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'store_rules', 'default_stock', 'INTEGER NOT NULL DEFAULT 300');
  ensureColumn(db, 'store_rules', 'default_channels', "TEXT NOT NULL DEFAULT 'Online Store, Point of Sale, Shop, Google & YouTube'");

  // --- Additive columns on intake_jobs (collections tracking) ---
  ensureColumn(db, 'intake_jobs', 'collections_added_json', "TEXT NOT NULL DEFAULT '[]'");

  // --- Push history: list of previous Shopify product IDs on re-push ---
  ensureColumn(db, 'intake_jobs', 'push_history_json', "TEXT NOT NULL DEFAULT '[]'");

  // --- R53: separate generated images from gallery in import_groups ---
  ensureColumn(db, 'import_groups', 'generated_images_json', "TEXT NOT NULL DEFAULT '[]'");

  // --- BOTTOM → BOTTOMS migration (real tables; merges when both exist) ---
  migrateBottomPaths(db);

  // --- Migrate existing brands rows into brand_pools ---
  try {
    const brands = db.prepare('SELECT store_slug, names_json FROM brands').all();
    const upsert = db.prepare(`
      INSERT OR IGNORE INTO brand_pools (store_slug, gender, department, names_json, updated_at)
      VALUES (?, 'unisex', '', ?, datetime('now'))
    `);
    for (const b of brands) {
      upsert.run(b.store_slug, b.names_json || '[]');
    }
  } catch { /* brands table may not exist yet */ }

  // --- A1: Move stuck doubt jobs (with 0 open doubts) to check ---
  try {
    db.exec(`
      UPDATE intake_jobs SET lane = 'check'
      WHERE lane = 'doubt'
        AND id NOT IN (
          SELECT intake_job_id FROM import_doubts WHERE status = 'open'
        )
    `);
  } catch { /* intake_jobs may not exist yet */ }
}

/**
 * Seed store_rules for the two Adler stores.
 * Called from seed() — idempotent INSERT OR IGNORE.
 */
export function seedStoreRules(db) {
  const stamp = new Date().toISOString();
  db.exec('BEGIN');
  try {
    const insert = db.prepare(`
      INSERT OR IGNORE INTO store_rules
        (store_slug, language, size_system, size_option_label, color_option_label,
         default_aspect, ready_threshold, picks_per_week, lifestyle_count, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run(
      'adler-house', 'en', 'US', 'Size', 'Color',
      '3:4', 0.85, 25, 1, stamp,
    );
    insert.run(
      'adler-bay', 'en-GB', 'UK', 'SIZE (UK)', 'Colour',
      '3:4', 0.85, 25, 1, stamp,
    );
    // Set auto_gmc_collection and size_option_label for adler-house (US store)
    // Only when the value is still the default — don't overwrite manual changes.
    db.prepare(`UPDATE store_rules SET auto_gmc_collection='GMC' WHERE store_slug='adler-house' AND auto_gmc_collection=''`).run();
    db.prepare(`UPDATE store_rules SET size_option_label='SIZE (US)' WHERE store_slug='adler-house' AND size_option_label='Size'`).run();

    // §2: Seed per-category default-shape table
    const shapeInsert = db.prepare(`INSERT OR IGNORE INTO category_shape_defaults (category, shape) VALUES (?, ?)`);
    shapeInsert.run('shoes', '1:1');
    shapeInsert.run('bags', '1:1');
    shapeInsert.run('accessories', '1:1');
    shapeInsert.run('clothing/bottoms', '4:5');
    shapeInsert.run('long dresses', '2:3');
    shapeInsert.run('coats', '2:3');

    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/**
 * Merge singular `X>BOTTOM` into `X>BOTTOMS` everywhere. Idempotent.
 * - image_categories.path is a PRIMARY KEY, so when both rows exist we merge:
 *   keep BOTTOMS, copy BOTTOM's base_prompt over only if BOTTOM was edited more recently,
 *   move BOTTOM's backgrounds, then delete the BOTTOM row.
 * - intake_jobs payload tags/product_type and learned_defaults.category are rewritten.
 */
export function migrateBottomPaths(db) {
  const exists = (t) => !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(t);
  const run = () => {
    if (exists('image_categories')) {
      const singles = db.prepare("SELECT * FROM image_categories WHERE path LIKE '%>BOTTOM'").all();
      for (const row of singles) {
        const plural = `${row.path}S`;
        const target = db.prepare('SELECT * FROM image_categories WHERE path = ?').get(plural);
        if (!target) {
          db.prepare('UPDATE image_categories SET path = ? WHERE path = ?').run(plural, row.path);
        } else {
          if (String(row.updated_at || '') > String(target.updated_at || '') && row.base_prompt) {
            db.prepare('UPDATE image_categories SET base_prompt = ?, updated_at = ? WHERE path = ?')
              .run(row.base_prompt, row.updated_at, plural);
          }
          db.prepare('DELETE FROM image_categories WHERE path = ?').run(row.path);
        }
      }
    }
    if (exists('image_backgrounds')) {
      db.prepare("UPDATE image_backgrounds SET category_path = category_path || 'S' WHERE category_path LIKE '%>BOTTOM'").run();
    }
    if (exists('intake_jobs')) {
      const rows = db.prepare(`SELECT id, payload_json FROM intake_jobs WHERE payload_json LIKE '%BOTTOM"%'`).all();
      const upd = db.prepare('UPDATE intake_jobs SET payload_json = ? WHERE id = ?');
      for (const r of rows) {
        const next = String(r.payload_json).replace(/>BOTTOM"/g, '>BOTTOMS"').replace(/"BOTTOM"/g, '"BOTTOMS"');
        if (next !== r.payload_json) upd.run(next, r.id);
      }
    }
    if (exists('learned_defaults')) {
      const rows = db.prepare("SELECT id, store_slug, category, kind, key FROM learned_defaults WHERE category LIKE '%>BOTTOM'").all();
      for (const r of rows) {
        const plural = `${r.category}S`;
        const clash = db.prepare('SELECT id FROM learned_defaults WHERE store_slug=? AND category=? AND kind=? AND key=?')
          .get(r.store_slug, plural, r.kind, r.key);
        if (clash) db.prepare('DELETE FROM learned_defaults WHERE id = ?').run(r.id);
        else db.prepare('UPDATE learned_defaults SET category = ? WHERE id = ?').run(plural, r.id);
      }
    }
  };
  const own = db.isTransaction !== true; // never nest inside a caller's transaction
  try {
    if (own) db.exec('BEGIN');
    run();
    if (own) db.exec('COMMIT');
  } catch {
    if (own) { try { db.exec('ROLLBACK'); } catch { /* no open tx */ } }
  }
}
