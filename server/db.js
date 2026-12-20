import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ADLER_CONTEXTS,
  LEGACY_SEED_NAMES,
  blankContext,
  flattenBrandNames,
  normalizeContexts,
  sameNameList,
} from './brandProfiles.js';
import { decrypt, decryptAppSecret, encrypt, encryptAppSecret, initCrypto } from './crypto.js';
import { EXAMPLE_CANDIDATES } from './examples.js';
import { defaultBrand, MARKETS } from './markets.js';
import { pickRandomName, resolveNamePool } from './names.js';
import {
  COPY_PROMPT_DEFAULTS,
  LISTING_ALL_IN_ONE_SYSTEM_PROMPT,
  LISTING_ALL_IN_ONE_USER_PROMPT,
  SEO_TITLE_SIMPLE_SYSTEM_PROMPT,
  SEO_TITLE_SIMPLE_USER_PROMPT,
} from './pipelinePrompts.js';
import {
  SEO_TITLE_SIMPLE_SYSTEM_PROMPT_LEGACY,
  SEO_TITLE_SIMPLE_USER_PROMPT_LEGACY,
} from './seoPromptLegacy.js';
import {
  LISTING_ALL_IN_ONE_SYSTEM_PROMPT_LEGACY,
  LISTING_ALL_IN_ONE_USER_PROMPT_LEGACY,
  LISTING_ALL_IN_ONE_SYSTEM_PROMPT_S14,
  LISTING_ALL_IN_ONE_USER_PROMPT_S14,
} from './listingPromptLegacy.js';
import {
  upgradeListingPromptPair,
  upgradeSeoPromptPair,
} from './copyPromptUpgrades.js';
import { priceFor, beroasFor, equivalentCogsPct, quoteOffer } from './pricing.js';
import { seedImageLibrary } from './promptLibrary.js';
import { backfillSpyClasses, ensureSpySchema, seedSpyWatchlist } from './spy/schema.js';
import { migrateSpyR96 } from './spy/competitors.js';
import { ensureJobRunsSchema, ensurePicksSchema } from './picks/schema.js';
import { ensureIntakeSchema } from './intake/schema.js';
import { ensureAdsSchema } from './ads/schema.js';
import { ensureCsSchema } from './cs/schema.js';
import { ensureImportV2Schema, seedStoreRules } from './importv2/schema.js';
import { ensureTrackingSchema, ensureTrackingForAllStores } from './tracking/schema.js';
import { ensureAllStoreFeatures } from './storeFeatures.js';
import { ensureLabelizerSchema } from './labelizer/schema.js';
import { ensureLookupSchema } from './lookup/schema.js';
import { ensureMetaSchema } from './meta/schema.js';
import { ensurePnlSchema } from './pnl/schema.js';

const SEED_STORES = [
  {
    slug: 'adler-house',
    name: 'Adler House',
    niche: 'Fashion, with some home',
    market: 'US',
    brand: {
      names: flattenBrandNames(ADLER_CONTEXTS),
      contexts: ADLER_CONTEXTS,
      title_rules:
        'Lead with the product, not the brand. Title case, never all caps. 80 characters maximum. US spelling (sweater, pants, sneakers, gray, fall). Keep a material or a silhouette when the source title has one.',
      description_tone:
        'Warm, precise, quietly confident. Short sentences. Speak to someone dressing for a real winter or setting a table, not chasing a drop. Name the cloth, the season, and how the piece sits on the body or in the room.',
      seo_pattern: '{title} | {brand}',
      category: 'Apparel',
      aspect_ratio: '1:1',
      variant_sort: 'Size: XS,S,M,L,XL,XXL,One Size; Color: as listed',
    },
  },
  {
    slug: 'adler-bay',
    name: 'Adler Bay',
    niche: 'Fashion, with some home',
    market: 'UK',
    brand: {
      names: flattenBrandNames(ADLER_CONTEXTS),
      contexts: ADLER_CONTEXTS,
      title_rules:
        'Lead with the product, not the brand. Title case, never all caps. 80 characters maximum. British spelling and vocabulary: jumper, trousers, trainers, autumn, colour, grey. Do not use sweater, pants, sneakers, or fall.',
      description_tone:
        'Calm and specific. British English. Short sentences. Talk about cloth, the season, and how it is worn. No hype and no Americanisms.',
      seo_pattern: '{title} | {brand}',
      category: 'Apparel',
      aspect_ratio: '1:1',
      variant_sort: 'Size: XS,S,M,L,XL,XXL,One Size; Color: as listed; Colour: as listed',
    },
  },
];

const SEED_PROMPTS = [
  {
    id: 'p_square_photo',
    store_slug: null,
    kind: 'image',
    name: 'Square product photo',
    tags: ['image', 'hero'],
    body: 'Square catalog photograph on a warm off-white ground. The product only: no person, no text, no logo, no props that change the scale. Soft daylight. Keep the supplier silhouette and color. Use the aspect ratio on the candidate.',
  },
];

// Unedited copy/seo rows from the first desk. Left in SQLite, hidden from Prompts.
const RETIRED_COPY_PROMPTS = [
  {
    id: 'p_catalog_description',
    body: 'Write the product description in the shop language. Two short paragraphs and a list of three concrete details drawn only from the keyword, variants, and notes. Do not invent waterproofing, materials, or origins that are not in the source. No emojis. No prices. No welcome-to-our-store lines.',
  },
  {
    id: 'p_search_title',
    body: 'Choose a title that follows the brand title rules. Then write an SEO title from the SEO pattern and a meta description of 150 characters or fewer in the shop language. Match the market vocabulary exactly.',
  },
  {
    id: 'p_adler_house_spelling',
    body: 'Shop: Adler House, United States, English. Use sweater, pants, sneakers, color, gray, and fall. This is a fashion shop that also sells some home goods. Home pieces should sound like objects for a room, not apparel.',
  },
  {
    id: 'p_adler_bay_spelling',
    body: 'Shop: Adler Bay, United Kingdom, British English. Use jumper, trousers, trainers, colour, grey, and autumn. Never write sweater, pants, sneakers, color, gray, or fall. Same niche as Adler House: fashion, with some home.',
  },
];

function now() {
  return new Date().toISOString();
}

function plain(row) {
  if (!row) return null;
  return { ...row };
}

function all(db, sql, ...params) {
  return db.prepare(sql).all(...params).map((row) => ({ ...row }));
}

function get(db, sql, ...params) {
  return plain(db.prepare(sql).get(...params));
}

function run(db, sql, ...params) {
  return db.prepare(sql).run(...params);
}

export function openDatabase(options = {}) {
  const dataDir = options.dataDir
    ? path.resolve(options.dataDir)
    : process.env.DATA_DIR
      ? path.resolve(process.env.DATA_DIR)
      : path.join(process.cwd(), 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  initCrypto(dataDir);
  const db = new DatabaseSync(path.join(dataDir, 'moar.sqlite'));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 4000');
  migrate(db);
  seed(db);
  ensureTrackingForAllStores(db);
  ensureAllStoreFeatures(db); // R86: every store gets its per-store rows (INSERT OR IGNORE)
  return db;
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS stores (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      niche TEXT NOT NULL DEFAULT '',
      market TEXT NOT NULL,
      language TEXT NOT NULL,
      currency TEXT NOT NULL,
      currency_symbol TEXT NOT NULL,
      shopify_domain TEXT NOT NULL DEFAULT '',
      access_token_enc TEXT NOT NULL DEFAULT '',
      shipping_local REAL NOT NULL DEFAULT 0,
      duty_pct REAL NOT NULL DEFAULT 0,
      vat_pct REAL NOT NULL DEFAULT 0,
      cny_per_currency REAL NOT NULL DEFAULT 7.2,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS brands (
      store_slug TEXT PRIMARY KEY REFERENCES stores(slug),
      names_json TEXT NOT NULL,
      title_rules TEXT NOT NULL,
      description_tone TEXT NOT NULL,
      seo_pattern TEXT NOT NULL,
      category TEXT NOT NULL,
      aspect_ratio TEXT NOT NULL,
      variant_sort TEXT NOT NULL,
      contexts_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS prompts (
      id TEXT PRIMARY KEY,
      store_slug TEXT,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      body TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS candidates (
      id TEXT PRIMARY KEY,
      store_slug TEXT NOT NULL REFERENCES stores(slug),
      supplier_url TEXT NOT NULL,
      supplier_image_url TEXT NOT NULL DEFAULT '',
      cost_cny REAL NOT NULL DEFAULT 0,
      cost_currency TEXT NOT NULL DEFAULT 'CNY',
      keyword_title TEXT NOT NULL,
      variant_map_json TEXT NOT NULL DEFAULT '{}',
      size_chart_url TEXT NOT NULL DEFAULT '',
      aspect_ratio TEXT NOT NULL DEFAULT '',
      margin_pct REAL NOT NULL DEFAULT 55,
      keyword_volume INTEGER,
      trend_score REAL,
      notes TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('candidate','approved','rejected','generating','published','failed')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      candidate_id TEXT NOT NULL REFERENCES candidates(id),
      store_slug TEXT NOT NULL REFERENCES stores(slug),
      status TEXT NOT NULL CHECK (status IN ('queued','running','published','failed')),
      logs_json TEXT NOT NULL DEFAULT '[]',
      result_json TEXT,
      shopify_product_id TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS copy_prompts (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      system_prompt TEXT NOT NULL,
      user_prompt TEXT NOT NULL,
      user_edited INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value_enc TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS supplier_cache (
      url TEXT PRIMARY KEY,
      fetched_at TEXT NOT NULL,
      ok INTEGER NOT NULL,
      status_code INTEGER,
      error TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      image_url TEXT NOT NULL DEFAULT '',
      price_cny REAL,
      excerpt TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS image_categories (
      path TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      base_prompt TEXT NOT NULL,
      placeholder INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS image_backgrounds (
      id TEXT PRIMARY KEY,
      category_path TEXT NOT NULL,
      name TEXT NOT NULL,
      body TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS brand_prompt_overrides (
      id TEXT PRIMARY KEY,
      store_slug TEXT NOT NULL,
      brand_name TEXT NOT NULL DEFAULT '',
      category_path TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('backgrounds', 'full')),
      backgrounds_json TEXT NOT NULL DEFAULT '[]',
      full_prompt TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      UNIQUE (store_slug, brand_name, category_path)
    );

    CREATE TABLE IF NOT EXISTS vision_cache (
      sha256 TEXT NOT NULL,
      model_key TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (sha256, model_key)
    );

    CREATE INDEX IF NOT EXISTS idx_candidates_store_status ON candidates(store_slug, status);
    CREATE INDEX IF NOT EXISTS idx_jobs_candidate ON jobs(candidate_id, created_at);
  `);
  collapseDuplicateCandidates(db);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_candidates_store_url ON candidates(store_slug, supplier_url)');
  ensureColumn(db, 'brands', 'contexts_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'stores', 'payment_fee_pct', 'REAL NOT NULL DEFAULT 2.9');
  ensureColumn(db, 'stores', 'payment_fee_fixed', 'REAL NOT NULL DEFAULT 0.3');
  ensureColumn(db, 'stores', 'platform_fee_pct', 'REAL NOT NULL DEFAULT 0');
  ensureColumn(db, 'stores', 'inventory_qty', 'INTEGER NOT NULL DEFAULT 300');
  ensureColumn(db, 'stores', 'last_brand_name', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'candidates', 'competitor_url', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'candidates', 'competitor_price', 'REAL');
  ensureColumn(db, 'candidates', 'category_path', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'candidates', 'week_tag', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'candidates', 'generate_images', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'candidates', 'background_key', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'candidates', 'variant_stock_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'candidates', 'example', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'candidates', 'supplier_images_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'candidates', 'pick_tags_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'candidates', 'image_status', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'candidates', 'curation_json', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'candidates', 'generation_json', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'candidates', 'copy_options_json', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'candidates', 'size_table_json', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'stores', 'listing_image_cap', 'INTEGER NOT NULL DEFAULT 7');
  ensureColumn(db, 'stores', 'copy_candidates', 'INTEGER NOT NULL DEFAULT 3');
  const addedCogs = ensureColumn(db, 'stores', 'cogs_target_pct', 'REAL NOT NULL DEFAULT 0');
  ensureColumn(db, 'stores', 'launch_cogs_pct', 'REAL');
  ensureColumn(db, 'stores', 'launch_until', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'stores', 'price_ending', "TEXT NOT NULL DEFAULT 'none'");
  ensureColumn(db, 'stores', 'price_floor', 'REAL NOT NULL DEFAULT 0');
  ensureColumn(db, 'stores', 'compare_at_multiplier', 'REAL NOT NULL DEFAULT 0');
  ensureColumn(db, 'stores', 'fx_updated_at', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'stores', 'pick_quota', 'INTEGER NOT NULL DEFAULT 100');
  ensureColumn(db, 'stores', 'pick_lead_weeks', 'INTEGER NOT NULL DEFAULT 12');
  ensureColumn(db, 'stores', 'pick_departments', `TEXT NOT NULL DEFAULT '["women","men","home","misc"]'`);
  ensureColumn(db, 'stores', 'pick_daily_new', 'INTEGER NOT NULL DEFAULT 30');
  ensureColumn(db, 'stores', 'pick_finds_max', 'INTEGER NOT NULL DEFAULT 5');
  // R98: AI Picks suggestion categories (womens_fashion, mens_fashion, home_kitchen, general).
  ensureColumn(db, 'stores', 'pick_categories', `TEXT NOT NULL DEFAULT '["general"]'`);
  ensureColumn(db, 'stores', 'shopify_client_id_enc', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'stores', 'shopify_client_secret_enc', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'stores', 'shopify_token_cache_enc', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'stores', 'shopify_token_expires_at', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'stores', 'shopify_scopes', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'stores', 'feed_domain', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'copy_prompts', 'user_edited', 'INTEGER NOT NULL DEFAULT 0');
  void addedCogs;
  db.exec('CREATE INDEX IF NOT EXISTS idx_candidates_week ON candidates(store_slug, week_tag)');
  ensureSpySchema(db);
  ensurePicksSchema(db);
  ensureJobRunsSchema(db);
  ensureIntakeSchema(db);
  ensureAdsSchema(db);
  ensureCsSchema(db);
  ensureImportV2Schema(db);
  ensureTrackingSchema(db);
  ensureLabelizerSchema(db);
  ensureLookupSchema(db);
  ensureMetaSchema(db);
  ensurePnlSchema(db);
  ensureColumn(db, 'stores', 'daily_import_cap', 'INTEGER NOT NULL DEFAULT 30');
  ensureColumn(db, 'pick_items', 'accepted_at', "TEXT NOT NULL DEFAULT ''");
  // R50 — ready check / active cap settings
  ensureColumn(db, 'stores', 'ready_max_cogs_pct', 'REAL NOT NULL DEFAULT 45');
  ensureColumn(db, 'stores', 'daily_active_cap', 'INTEGER NOT NULL DEFAULT 20');
  // R50 — push_log: audit trail for every MCP and desk push
  db.exec(`CREATE TABLE IF NOT EXISTS push_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL DEFAULT '',
    store_slug TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL DEFAULT 'draft',
    actor TEXT NOT NULL DEFAULT 'user',
    status TEXT NOT NULL DEFAULT 'started',
    shopify_product_id TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT ''
  )`);
  // R50 — import_log: shared daily import count across shelf, clone, and chat imports
  db.exec(`CREATE TABLE IF NOT EXISTS import_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_slug TEXT NOT NULL DEFAULT '',
    ref TEXT NOT NULL DEFAULT '',
    job_id TEXT NOT NULL DEFAULT '',
    actor TEXT NOT NULL DEFAULT 'mcp',
    created_at TEXT NOT NULL DEFAULT ''
  )`);
}

function ensureColumn(db, table, column, definition) {
  const cols = all(db, `PRAGMA table_info(${table})`).map((col) => col.name);
  if (cols.includes(column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  return true;
}

function collapseDuplicateCandidates(db) {
  const rows = all(db, 'SELECT id, store_slug, supplier_url, created_at FROM candidates ORDER BY created_at ASC, id ASC');
  const seen = new Set();
  for (const row of rows) {
    const key = `${row.store_slug}\n${row.supplier_url}`;
    if (!seen.has(key)) {
      seen.add(key);
      continue;
    }
    run(db, 'DELETE FROM jobs WHERE candidate_id = ?', row.id);
    run(db, 'DELETE FROM candidates WHERE id = ?', row.id);
  }
}

function seed(db) {
  const stamp = now();
  db.exec('BEGIN');
  try {
    for (const entry of SEED_STORES) {
      const economics = MARKETS[entry.market];
      const inserted = run(
        db,
        `INSERT OR IGNORE INTO stores (
          slug, name, niche, market, language, currency, currency_symbol,
          shopify_domain, access_token_enc, shipping_local, duty_pct, vat_pct,
          cny_per_currency, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?, ?, ?, ?)`,
        entry.slug,
        entry.name,
        entry.niche,
        entry.market,
        economics.language,
        economics.currency,
        economics.currency_symbol,
        economics.shipping_local,
        economics.duty_pct,
        economics.vat_pct,
        economics.cny_per_currency,
        stamp,
        stamp,
      );
      if (inserted.changes) run(db, 'UPDATE stores SET generate_images = 1 WHERE slug = ?', entry.slug);
      const brand = { ...defaultBrand({ name: entry.name, market: entry.market }), ...entry.brand };
      const contexts = normalizeContexts(brand.contexts);
      const names = contexts.length ? flattenBrandNames(contexts) : brand.names;
      run(
        db,
        `INSERT OR IGNORE INTO brands (
          store_slug, names_json, title_rules, description_tone, seo_pattern,
          category, aspect_ratio, variant_sort, contexts_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        entry.slug,
        JSON.stringify(names),
        brand.title_rules,
        brand.description_tone,
        brand.seo_pattern,
        brand.category,
        brand.aspect_ratio,
        brand.variant_sort,
        JSON.stringify(contexts.length ? contexts : [blankContext(names)]),
        stamp,
      );
    }
    for (const prompt of SEED_PROMPTS) {
      run(
        db,
        `INSERT OR IGNORE INTO prompts (
          id, store_slug, kind, name, tags_json, body, active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        prompt.id,
        prompt.store_slug,
        prompt.kind,
        prompt.name,
        JSON.stringify(prompt.tags),
        prompt.body,
        stamp,
        stamp,
      );
    }
    for (const prompt of COPY_PROMPT_DEFAULTS) {
      run(
        db,
        `INSERT OR IGNORE INTO copy_prompts (id, label, system_prompt, user_prompt, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        prompt.id,
        prompt.label,
        prompt.system_prompt,
        prompt.user_prompt,
        stamp,
      );
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  upgradeLegacyBrands(db);
  retireLegacyCopyPrompts(db);
  migrateSeoCopyPromptS12(db);
  migrateListingCopyPromptS14(db);
  migrateCopyPromptAppendS15(db);
  migrateListingCopyPromptR77(db);
  ensureBotKey(db);
  failInterrupted(db);
  seedImageLibrary(db);
  seedExamples(db);
  seedSpyWatchlist(db, { getSetting, setSetting, now });
  backfillSpyClasses(db);
  migrateSpyR96(db, { getSetting, setSetting });
  backfillOpenPickDepartments(db);
  clearStaleCogsTarget(db);
  seedFeedDomains(db);
  seedStoreRules(db);
}

// After backfillSpyClasses re-classifies spy_products, sync the new department/season
// onto any open shelf rows that came from spy. Manual-class rows already have correct
// class_department/class_season in spy_products, so this is safe for all versions.
function backfillOpenPickDepartments(db) {
  try {
    db.exec(`
      UPDATE pick_items
      SET department = (
            SELECT sp.class_department FROM spy_products sp WHERE sp.id = pick_items.source_id
          ),
          season = (
            SELECT sp.class_season FROM spy_products sp WHERE sp.id = pick_items.source_id
          )
      WHERE pick_items.status = 'open'
        AND pick_items.source = 'spy'
        AND EXISTS (SELECT 1 FROM spy_products sp WHERE sp.id = pick_items.source_id AND COALESCE(sp.class_department, '') != '')
    `);
  } catch { /* table may not exist yet on first boot */ }
}

// Public storefront for My Feeds when a shop has no Admin connection yet.
// Adler Bay's storefront is adlerbay.com (products.json is public).
function seedFeedDomains(db) {
  if (getSetting(db, 'migration_feed_domains_v1') === 'done') return;
  run(db, "UPDATE stores SET feed_domain = 'adlerbay.com' WHERE slug = 'adler-bay' AND feed_domain = '' AND shopify_domain = ''");
  setSetting(db, 'migration_feed_domains_v1', 'done');
}

// The old default stored 45% (or 37.5% with 20% VAT): the 55% margin rule
// converted to COGS %. That overrode charm pricing. 0 means auto (null).
function clearStaleCogsTarget(db) {
  if (getSetting(db, 'migration_cogs_target_null') === 'done') return;
  for (const row of all(db, 'SELECT slug, vat_pct, cogs_target_pct FROM stores')) {
    const pct = Number(row.cogs_target_pct);
    const stale = Math.abs(pct - 45) < 0.01 || Math.abs(pct - equivalentCogsPct({ marginPct: 55, vatPct: row.vat_pct })) < 0.01;
    if (stale) run(db, 'UPDATE stores SET cogs_target_pct = 0 WHERE slug = ?', row.slug);
  }
  setSetting(db, 'migration_cogs_target_null', 'done');
}

function upgradeLegacyBrands(db) {
  const rows = all(db, 'SELECT store_slug, names_json, contexts_json FROM brands');
  const stamp = now();
  for (const row of rows) {
    const parsed = parseJson(row.contexts_json, []);
    if (Array.isArray(parsed) && parsed.some((ctx) => (ctx?.brandNames || ctx?.names || []).length)) continue;
    const names = parseJson(row.names_json, []);
    const legacy = LEGACY_SEED_NAMES[row.store_slug];
    const next = legacy && sameNameList(names, legacy)
      ? ADLER_CONTEXTS
      : [blankContext(names.length ? names : [row.store_slug])];
    run(
      db,
      `UPDATE brands SET names_json = ?, contexts_json = ?, updated_at = ? WHERE store_slug = ?`,
      JSON.stringify(flattenBrandNames(next)),
      JSON.stringify(next),
      stamp,
      row.store_slug,
    );
  }
}

function retireLegacyCopyPrompts(db) {
  const stamp = now();
  for (const prompt of RETIRED_COPY_PROMPTS) {
    const row = get(db, 'SELECT kind, body FROM prompts WHERE id = ?', prompt.id);
    if (!row || row.kind === 'image' || row.body !== prompt.body) continue;
    run(db, `UPDATE prompts SET kind = 'retired', active = 0, updated_at = ? WHERE id = ?`, stamp, prompt.id);
  }
}

/** Upgrade DB copy_prompts.seo when still the pre-S12 code default; leave customized/user-edited prompts. */
function migrateSeoCopyPromptS12(db) {
  if (getSetting(db, 'migration_seo_prompt_s12') === 'done') return;
  const row = get(db, 'SELECT system_prompt, user_prompt, user_edited FROM copy_prompts WHERE id = ?', 'seo');
  const stamp = now();
  if (!row) {
    setSetting(db, 'migration_seo_prompt_s12', 'done');
    return;
  }
  if (row.user_edited) {
    console.log('[db] copy_prompts seo left unchanged (user_edited flag set)');
    setSetting(db, 'migration_seo_prompt_s12', 'done');
    return;
  }
  const legacyOk = row.system_prompt === SEO_TITLE_SIMPLE_SYSTEM_PROMPT_LEGACY
    && row.user_prompt === SEO_TITLE_SIMPLE_USER_PROMPT_LEGACY;
  const alreadyNew = row.system_prompt === SEO_TITLE_SIMPLE_SYSTEM_PROMPT
    && row.user_prompt === SEO_TITLE_SIMPLE_USER_PROMPT;
  if (legacyOk) {
    run(
      db,
      'UPDATE copy_prompts SET system_prompt = ?, user_prompt = ?, updated_at = ? WHERE id = ? AND user_edited = 0',
      SEO_TITLE_SIMPLE_SYSTEM_PROMPT,
      SEO_TITLE_SIMPLE_USER_PROMPT,
      stamp,
      'seo',
    );
    console.log('[db] migrated copy_prompts seo to S12 default');
  } else if (!alreadyNew) {
    const up = upgradeSeoPromptPair(row.system_prompt, row.user_prompt);
  if (up.system_prompt !== row.system_prompt || up.user_prompt !== row.user_prompt) {
    run(
      db,
      'UPDATE copy_prompts SET system_prompt = ?, user_prompt = ?, updated_at = ? WHERE id = ?',
      up.system_prompt,
      up.user_prompt,
      stamp,
      'seo',
    );
    console.log('[db] appended S12 buyer keywords to customized seo prompt');
  } else {
    console.log('[db] copy_prompts seo left unchanged (custom Prompts tab edit)');
  }
  }
  setSetting(db, 'migration_seo_prompt_s12', 'done');
}

/** Upgrade copy_prompts.listing when still the pre-S14 code default; leave customized/user-edited prompts. */
function migrateListingCopyPromptS14(db) {
  if (getSetting(db, 'migration_listing_prompt_s14') === 'done') return;
  const row = get(db, 'SELECT system_prompt, user_prompt, user_edited FROM copy_prompts WHERE id = ?', 'listing');
  const stamp = now();
  if (!row) {
    setSetting(db, 'migration_listing_prompt_s14', 'done');
    return;
  }
  if (row.user_edited) {
    // R77: still strip gmc and add R77 block for user-edited rows
    const up = upgradeListingPromptPair(row.system_prompt, row.user_prompt);
    if (up.system_prompt !== row.system_prompt || up.user_prompt !== row.user_prompt) {
      run(db, 'UPDATE copy_prompts SET system_prompt = ?, user_prompt = ?, updated_at = ? WHERE id = ?',
        up.system_prompt, up.user_prompt, stamp, 'listing');
      console.log('[db] S14→R77: upgraded user-edited listing prompt');
    }
    setSetting(db, 'migration_listing_prompt_s14', 'done');
    return;
  }
  const legacyOk = row.system_prompt === LISTING_ALL_IN_ONE_SYSTEM_PROMPT_LEGACY
    && row.user_prompt === LISTING_ALL_IN_ONE_USER_PROMPT_LEGACY;
  const alreadyNew = row.system_prompt === LISTING_ALL_IN_ONE_SYSTEM_PROMPT
    && row.user_prompt === LISTING_ALL_IN_ONE_USER_PROMPT;
  if (legacyOk) {
    // Write the R77 defaults directly (skips S14 intermediate)
    run(
      db,
      'UPDATE copy_prompts SET system_prompt = ?, user_prompt = ?, updated_at = ? WHERE id = ? AND user_edited = 0',
      LISTING_ALL_IN_ONE_SYSTEM_PROMPT,
      LISTING_ALL_IN_ONE_USER_PROMPT,
      stamp,
      'listing',
    );
    console.log('[db] migrated copy_prompts listing to R77 default (from pre-S14)');
  } else if (!alreadyNew) {
    const up = upgradeListingPromptPair(row.system_prompt, row.user_prompt);
    if (up.system_prompt !== row.system_prompt || up.user_prompt !== row.user_prompt) {
      run(
        db,
        'UPDATE copy_prompts SET system_prompt = ?, user_prompt = ?, updated_at = ? WHERE id = ?',
        up.system_prompt,
        up.user_prompt,
        stamp,
        'listing',
      );
      console.log('[db] R77 upgraded customized listing prompt');
    } else {
      console.log('[db] copy_prompts listing left unchanged (custom Prompts tab edit)');
    }
  }
  setSetting(db, 'migration_listing_prompt_s14', 'done');
}

/** One-shot append S12/R77 blocks to customized prompts (after earlier migrations). */
function migrateCopyPromptAppendS15(db) {
  if (getSetting(db, 'migration_copy_prompt_append_s15') === 'done') return;
  const stamp = now();
  for (const id of ['seo', 'listing']) {
    const row = get(db, 'SELECT system_prompt, user_prompt FROM copy_prompts WHERE id = ?', id);
    if (!row) continue;
    const up = id === 'seo'
      ? upgradeSeoPromptPair(row.system_prompt, row.user_prompt)
      : upgradeListingPromptPair(row.system_prompt, row.user_prompt);
    if (up.system_prompt === row.system_prompt && up.user_prompt === row.user_prompt) continue;
    run(
      db,
      'UPDATE copy_prompts SET system_prompt = ?, user_prompt = ?, updated_at = ? WHERE id = ?',
      up.system_prompt,
      up.user_prompt,
      stamp,
      id,
    );
    console.log(`[db] S15/R77 appended rules to customized copy_prompts.${id}`);
  }
  setSetting(db, 'migration_copy_prompt_append_s15', 'done');
}

/** R77: one-shot migration — strip gmc blocks, write R77 defaults or upgrade customized prompts. */
function migrateListingCopyPromptR77(db) {
  if (getSetting(db, 'migration_listing_prompt_r77') === 'done') return;
  const row = get(db, 'SELECT system_prompt, user_prompt, user_edited FROM copy_prompts WHERE id = ?', 'listing');
  const stamp = now();
  if (!row) {
    setSetting(db, 'migration_listing_prompt_r77', 'done');
    return;
  }
  const isS14Default = row.system_prompt === LISTING_ALL_IN_ONE_SYSTEM_PROMPT_S14
    && row.user_prompt === LISTING_ALL_IN_ONE_USER_PROMPT_S14;
  const isLegacyDefault = row.system_prompt === LISTING_ALL_IN_ONE_SYSTEM_PROMPT_LEGACY
    && row.user_prompt === LISTING_ALL_IN_ONE_USER_PROMPT_LEGACY;
  const isR77Default = row.system_prompt === LISTING_ALL_IN_ONE_SYSTEM_PROMPT
    && row.user_prompt === LISTING_ALL_IN_ONE_USER_PROMPT;
  if (isR77Default) {
    setSetting(db, 'migration_listing_prompt_r77', 'done');
    return;
  }
  if (!row.user_edited && (isS14Default || isLegacyDefault)) {
    // Unmodified — overwrite with the new R77 defaults
    run(
      db,
      'UPDATE copy_prompts SET system_prompt = ?, user_prompt = ?, updated_at = ? WHERE id = ? AND user_edited = 0',
      LISTING_ALL_IN_ONE_SYSTEM_PROMPT,
      LISTING_ALL_IN_ONE_USER_PROMPT,
      stamp,
      'listing',
    );
    console.log('[db] migrated copy_prompts listing to R77 default');
  } else {
    // User-edited or otherwise customized — upgrade in place
    const up = upgradeListingPromptPair(row.system_prompt, row.user_prompt);
    if (up.system_prompt !== row.system_prompt || up.user_prompt !== row.user_prompt) {
      run(
        db,
        'UPDATE copy_prompts SET system_prompt = ?, user_prompt = ?, updated_at = ? WHERE id = ?',
        up.system_prompt,
        up.user_prompt,
        stamp,
        'listing',
      );
      console.log('[db] R77 upgraded customized listing prompt (gmc removed, R77 spec appended)');
    } else {
      console.log('[db] copy_prompts listing left unchanged (already R77 compatible)');
    }
  }
  setSetting(db, 'migration_listing_prompt_r77', 'done');
}

/** v2 pipeline: desk copy_prompts + R77 upgrade + spy default. */
export function loadCopyPromptsForV2(db) {
  const { listing, seo } = readCopyPrompts(db);
  const listingUp = upgradeListingPromptPair(listing.system_prompt, listing.user_prompt);
  const seoUp = upgradeSeoPromptPair(seo.system_prompt, seo.user_prompt);
  const spy = COPY_PROMPT_DEFAULTS.find((row) => row.id === 'spy_listing');
  return {
    listing: { system_prompt: listingUp.system_prompt, user_prompt: listingUp.user_prompt },
    seo: { system_prompt: seoUp.system_prompt, user_prompt: seoUp.user_prompt },
    spy_listing: spy ? { system_prompt: spy.system_prompt, user_prompt: spy.user_prompt } : undefined,
  };
}

function parseJson(text, fallback) {
  try {
    const value = JSON.parse(text || '');
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function ensureBotKey(db) {
  if ((process.env.BOT_API_KEY || '').trim()) return;
  if (getSetting(db, 'bot_api_key')) return;
  setSetting(db, 'bot_api_key', randomBytes(24).toString('hex'));
}

function failInterrupted(db) {
  const jobs = all(db, `SELECT id, candidate_id FROM jobs WHERE status IN ('queued', 'running')`);
  const stamp = now();
  for (const job of jobs) {
    const logs = JSON.parse(get(db, 'SELECT logs_json FROM jobs WHERE id = ?', job.id).logs_json || '[]');
    logs.push({
      t: stamp,
      level: 'error',
      message: 'Server restarted before this job finished. Run generate again.',
    });
    run(
      db,
      `UPDATE jobs SET status = 'failed', error = ?, logs_json = ?, updated_at = ? WHERE id = ?`,
      'Server restarted before this job finished. Run generate again.',
      JSON.stringify(logs),
      stamp,
      job.id,
    );
    const candidate = get(db, 'SELECT status FROM candidates WHERE id = ?', job.candidate_id);
    if (candidate?.status === 'generating') {
      run(db, `UPDATE candidates SET status = 'failed', updated_at = ? WHERE id = ?`, stamp, job.candidate_id);
    }
  }
}

export function getSetting(db, key) {
  const row = get(db, 'SELECT value_enc FROM settings WHERE key = ?', key);
  if (!row) return '';
  return decrypt(row.value_enc);
}

export function setSetting(db, key, value) {
  if (value == null || value === '') {
    run(db, 'DELETE FROM settings WHERE key = ?', key);
    return;
  }
  run(
    db,
    `INSERT INTO settings (key, value_enc, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_enc = excluded.value_enc, updated_at = excluded.updated_at`,
    key,
    encrypt(String(value)),
    now(),
  );
}

function hydrateStore(row) {
  if (!row) return null;
  return {
    slug: row.slug,
    name: row.name,
    niche: row.niche,
    market: row.market,
    language: row.language,
    currency: row.currency,
    currency_symbol: row.currency_symbol,
    shopify_domain: row.shopify_domain,
    access_token: decrypt(row.access_token_enc),
    shopify_client_id: decryptAppSecret(row.shopify_client_id_enc),
    shopify_client_secret: decryptAppSecret(row.shopify_client_secret_enc),
    shopify_scopes: row.shopify_scopes || '',
    feed_domain: row.feed_domain || '',
    shipping_local: row.shipping_local,
    duty_pct: row.duty_pct,
    vat_pct: row.vat_pct,
    cny_per_currency: row.cny_per_currency,
    payment_fee_pct: row.payment_fee_pct,
    payment_fee_fixed: row.payment_fee_fixed,
    platform_fee_pct: row.platform_fee_pct,
    inventory_qty: row.inventory_qty,
    listing_image_cap: row.listing_image_cap ?? 7,
    copy_candidates: row.copy_candidates ?? 3,
    cogs_target_pct: Number(row.cogs_target_pct) > 0 ? row.cogs_target_pct : null,
    launch_cogs_pct: row.launch_cogs_pct,
    launch_until: row.launch_until || '',
    price_ending: row.price_ending || 'none',
    price_floor: row.price_floor || 0,
    compare_at_multiplier: row.compare_at_multiplier || 0,
    fx_updated_at: row.fx_updated_at || '',
    pick_quota: row.pick_quota || 100,
    pick_lead_weeks: row.pick_lead_weeks ?? 12,
    pick_daily_new: row.pick_daily_new ?? 30,
    pick_finds_max: row.pick_finds_max ?? 5,
    pick_departments: parseJson(row.pick_departments, ['women', 'men', 'home', 'misc']),
    pick_categories: parseJson(row.pick_categories, ['general']),
    auto_approve: Boolean(row.auto_approve),
    generate_images: Boolean(row.generate_images),
    background_key: row.background_key || '',
    intake_copy_n: row.intake_copy_n ?? 1,
    generated_image_count: row.generated_image_count ?? 2,
    photo_qa: Boolean(row.photo_qa),
    daily_import_cap: row.daily_import_cap ?? 30,
    ready_max_cogs_pct: row.ready_max_cogs_pct ?? 45,
    daily_active_cap: row.daily_active_cap ?? 20,
    last_brand_name: row.last_brand_name || '',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function toPublicStore(store) {
  return {
    slug: store.slug,
    name: store.name,
    niche: store.niche,
    market: store.market,
    language: store.language,
    currency: store.currency,
    currency_symbol: store.currency_symbol,
    shopify_domain: store.shopify_domain,
    shop_domain: store.shopify_domain,
    shopify_connected: Boolean(store.shopify_domain && ((store.shopify_client_id && store.shopify_client_secret) || store.access_token)),
    access_token_set: Boolean(store.access_token),
    shopify_client_id_set: Boolean(store.shopify_client_id),
    shopify_client_secret_set: Boolean(store.shopify_client_secret),
    shipping_local: store.shipping_local,
    duty_pct: store.duty_pct,
    vat_pct: store.vat_pct,
    cny_per_currency: store.cny_per_currency,
    payment_fee_pct: store.payment_fee_pct,
    payment_fee_fixed: store.payment_fee_fixed,
    platform_fee_pct: store.platform_fee_pct,
    inventory_qty: store.inventory_qty ?? 300,
    listing_image_cap: store.listing_image_cap ?? 7,
    copy_candidates: store.copy_candidates ?? 3,
    cogs_target_pct: store.cogs_target_pct,
    launch_cogs_pct: store.launch_cogs_pct,
    launch_until: store.launch_until || '',
    launch_active: activeLaunch(store),
    price_ending: store.price_ending || 'none',
    price_floor: store.price_floor || 0,
    compare_at_multiplier: store.compare_at_multiplier || 0,
    fx_updated_at: store.fx_updated_at || '',
    pick_quota: store.pick_quota || 100,
    pick_lead_weeks: store.pick_lead_weeks ?? 12,
    pick_departments: store.pick_departments || ['women', 'men', 'home', 'misc'],
    pick_categories: store.pick_categories || ['general'],
    auto_approve: Boolean(store.auto_approve),
    generate_images: Boolean(store.generate_images),
    background_key: store.background_key || '',
    intake_copy_n: store.intake_copy_n ?? 1,
    generated_image_count: store.generated_image_count ?? 2,
    photo_qa: Boolean(store.photo_qa),
  };
}

function activeLaunch(store) {
  const until = String(store.launch_until || '').slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  return Boolean(store.launch_cogs_pct) && /^\d{4}-\d{2}-\d{2}$/.test(until) && until >= today;
}

export function listStores(db) {
  return all(db, 'SELECT * FROM stores ORDER BY name COLLATE NOCASE').map(hydrateStore);
}

export function getStore(db, slug) {
  return hydrateStore(get(db, 'SELECT * FROM stores WHERE slug = ?', slug));
}

export function getStoreByShopifyDomain(db, domain) {
  const host = String(domain || '').trim();
  if (!host) return null;
  const row = get(db, 'SELECT slug FROM stores WHERE shopify_domain = ?', host);
  return row ? getStore(db, row.slug) : null;
}

export function createStore(db, { slug, name, market }) {
  const economics = MARKETS[market];
  const stamp = now();
  const brand = defaultBrand({ name, market });
  db.exec('BEGIN');
  try {
    run(
      db,
      `INSERT INTO stores (
        slug, name, niche, market, language, currency, currency_symbol,
        shopify_domain, access_token_enc, shipping_local, duty_pct, vat_pct,
        cny_per_currency, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?, ?, ?, ?)`,
      slug,
      name,
      'Fashion, with some home',
      market,
      economics.language,
      economics.currency,
      economics.currency_symbol,
      economics.shipping_local,
      economics.duty_pct,
      economics.vat_pct,
      economics.cny_per_currency,
      stamp,
      stamp,
    );
    run(
      db,
      'UPDATE stores SET cogs_target_pct = ?, fx_updated_at = ?, generate_images = 1 WHERE slug = ?',
      0,
      stamp.slice(0, 10),
      slug,
    );
    saveBrand(db, slug, brand, stamp);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return getStore(db, slug);
}

export function updateStore(db, slug, patch) {
  const current = getStore(db, slug);
  if (!current) return null;
  const next = {
    name: patch.name ?? current.name,
    niche: patch.niche ?? current.niche,
    market: patch.market ?? current.market,
    language: patch.language ?? current.language,
    currency: patch.currency ?? current.currency,
    currency_symbol: patch.currency_symbol ?? current.currency_symbol,
    shopify_domain: patch.shopify_domain ?? current.shopify_domain,
    shipping_local: patch.shipping_local ?? current.shipping_local,
    duty_pct: patch.duty_pct ?? current.duty_pct,
    vat_pct: patch.vat_pct ?? current.vat_pct,
    cny_per_currency: patch.cny_per_currency ?? current.cny_per_currency,
    payment_fee_pct: patch.payment_fee_pct ?? current.payment_fee_pct,
    payment_fee_fixed: patch.payment_fee_fixed ?? current.payment_fee_fixed,
    platform_fee_pct: patch.platform_fee_pct ?? current.platform_fee_pct,
    inventory_qty: patch.inventory_qty ?? current.inventory_qty,
    listing_image_cap: patch.listing_image_cap ?? current.listing_image_cap,
    copy_candidates: patch.copy_candidates ?? current.copy_candidates,
    cogs_target_pct: patch.cogs_target_pct ?? current.cogs_target_pct,
    launch_cogs_pct: patch.launch_cogs_pct === undefined ? current.launch_cogs_pct : patch.launch_cogs_pct,
    launch_until: patch.launch_until ?? current.launch_until,
    price_ending: patch.price_ending ?? current.price_ending,
    price_floor: patch.price_floor ?? current.price_floor,
    compare_at_multiplier: patch.compare_at_multiplier ?? current.compare_at_multiplier,
    pick_quota: patch.pick_quota ?? current.pick_quota,
    pick_lead_weeks: patch.pick_lead_weeks ?? current.pick_lead_weeks,
    pick_daily_new: patch.pick_daily_new != null ? Math.round(Number(patch.pick_daily_new)) : (current.pick_daily_new ?? 30),
    pick_finds_max: patch.pick_finds_max != null ? Math.round(Number(patch.pick_finds_max)) : (current.pick_finds_max ?? 5),
    pick_departments: patch.pick_departments ?? current.pick_departments,
    pick_categories: patch.pick_categories ?? current.pick_categories,
    daily_import_cap: patch.daily_import_cap != null ? Math.round(Number(patch.daily_import_cap)) : (current.daily_import_cap ?? 30),
    ready_max_cogs_pct: patch.ready_max_cogs_pct != null ? Number(patch.ready_max_cogs_pct) : (current.ready_max_cogs_pct ?? 45),
    daily_active_cap: patch.daily_active_cap != null ? Math.round(Number(patch.daily_active_cap)) : (current.daily_active_cap ?? 20),
    auto_approve: patch.auto_approve == null ? current.auto_approve : Boolean(patch.auto_approve),
    generate_images: patch.generate_images == null ? current.generate_images : Boolean(patch.generate_images),
    background_key: patch.background_key == null ? current.background_key : String(patch.background_key || '').slice(0, 80),
    intake_copy_n: patch.intake_copy_n == null ? current.intake_copy_n : patch.intake_copy_n,
    generated_image_count: patch.generated_image_count == null ? current.generated_image_count : patch.generated_image_count,
    photo_qa: patch.photo_qa == null ? current.photo_qa : Boolean(patch.photo_qa),
    access_token: current.access_token,
  };
  const fxChanged = patch.cny_per_currency != null && Number(patch.cny_per_currency) !== Number(current.cny_per_currency);
  if (typeof patch.access_token === 'string' && patch.access_token.trim()) {
    next.access_token = patch.access_token.trim();
  }
  if (patch.clear_access_token) next.access_token = '';
  const clientId = patch.clear_shopify_client
    ? ''
    : (patch.shopify_client_id != null ? String(patch.shopify_client_id).trim() : null);
  const clientSecret = patch.clear_shopify_client
    ? ''
    : (patch.shopify_client_secret != null ? String(patch.shopify_client_secret).trim() : null);
  const clientIdEnc = clientId == null ? null : encryptAppSecret(clientId);
  const clientSecretEnc = clientSecret == null ? null : encryptAppSecret(clientSecret);
  const credsChanged = clientId != null || clientSecret != null || (patch.shopify_domain != null && patch.shopify_domain !== current.shopify_domain);
  run(
    db,
    `UPDATE stores SET
      name = ?, niche = ?, market = ?, language = ?, currency = ?, currency_symbol = ?,
      shopify_domain = ?, access_token_enc = ?, shipping_local = ?, duty_pct = ?, vat_pct = ?,
      cny_per_currency = ?, payment_fee_pct = ?, payment_fee_fixed = ?, platform_fee_pct = ?,
      inventory_qty = ?, listing_image_cap = ?, copy_candidates = ?, updated_at = ?
     WHERE slug = ?`,
    next.name,
    next.niche,
    next.market,
    next.language,
    next.currency,
    next.currency_symbol,
    next.shopify_domain,
    encrypt(next.access_token),
    Number(next.shipping_local),
    Number(next.duty_pct),
    Number(next.vat_pct),
    Number(next.cny_per_currency),
    Number(next.payment_fee_pct),
    Number(next.payment_fee_fixed),
    Number(next.platform_fee_pct),
    Math.round(Number(next.inventory_qty)),
    Math.round(Number(next.listing_image_cap) || 7),
    Math.round(Number(next.copy_candidates) || 3),
    now(),
    slug,
  );
  run(
    db,
    'UPDATE stores SET auto_approve = ?, generate_images = ?, background_key = ?, photo_qa = ? WHERE slug = ?',
    next.auto_approve ? 1 : 0,
    next.generate_images ? 1 : 0,
    next.background_key || '',
    next.photo_qa ? 1 : 0,
    slug,
  );
  run(
    db,
    'UPDATE stores SET intake_copy_n = ?, generated_image_count = ? WHERE slug = ?',
    Math.max(1, Math.min(5, Math.round(Number(next.intake_copy_n) || 1))),
    Math.max(1, Math.min(4, Math.round(Number(next.generated_image_count) || 2))),
    slug,
  );
  if (clientIdEnc != null || clientSecretEnc != null || credsChanged) {
    run(
      db,
      `UPDATE stores SET
        shopify_client_id_enc = COALESCE(?, shopify_client_id_enc),
        shopify_client_secret_enc = COALESCE(?, shopify_client_secret_enc),
        shopify_token_cache_enc = CASE WHEN ? = 1 THEN '' ELSE shopify_token_cache_enc END,
        shopify_token_expires_at = CASE WHEN ? = 1 THEN '' ELSE shopify_token_expires_at END,
        shopify_scopes = CASE WHEN ? = 1 THEN '' ELSE shopify_scopes END
       WHERE slug = ?`,
      clientIdEnc,
      clientSecretEnc,
      credsChanged ? 1 : 0,
      credsChanged ? 1 : 0,
      credsChanged ? 1 : 0,
      slug,
    );
  }
  run(
    db,
    `UPDATE stores SET
      cogs_target_pct = ?, launch_cogs_pct = ?, launch_until = ?, price_ending = ?, price_floor = ?,
      compare_at_multiplier = ?, pick_quota = ?, pick_lead_weeks = ?, pick_daily_new = ?, pick_finds_max = ?,
      pick_departments = ?, pick_categories = ?, daily_import_cap = ?, ready_max_cogs_pct = ?, daily_active_cap = ?,
      fx_updated_at = CASE WHEN ? = 1 THEN ? ELSE fx_updated_at END
     WHERE slug = ?`,
    Number(next.cogs_target_pct) || 0,
    next.launch_cogs_pct == null || next.launch_cogs_pct === '' ? null : Number(next.launch_cogs_pct),
    String(next.launch_until || ''),
    next.price_ending || 'none',
    Number(next.price_floor) || 0,
    Number(next.compare_at_multiplier) || 0,
    Math.round(Number(next.pick_quota) || 100),
    Math.round(Number(next.pick_lead_weeks ?? 12)),
    Math.max(0, Math.min(500, next.pick_daily_new ?? 30)),
    Math.max(0, Math.min(2000, next.pick_finds_max ?? 5)),
    JSON.stringify(next.pick_departments || ['women', 'men', 'home', 'misc']),
    JSON.stringify(next.pick_categories?.length ? next.pick_categories : ['general']),
    Math.max(1, Math.min(200, next.daily_import_cap || 30)),
    Math.max(5, Math.min(90, Number(next.ready_max_cogs_pct) || 45)),
    Math.max(0, Math.min(200, Math.round(Number(next.daily_active_cap) ?? 20))),
    fxChanged ? 1 : 0,
    new Date().toISOString().slice(0, 10),
    slug,
  );
  return getStore(db, slug);
}

function hydrateBrand(row) {
  if (!row) return null;
  const storedNames = parseJson(row.names_json, []);
  let contexts = normalizeContexts(parseJson(row.contexts_json, []));
  if (!contexts.length && storedNames.length) contexts = [blankContext(storedNames)];
  return {
    store: row.store_slug,
    names: contexts.length ? flattenBrandNames(contexts) : storedNames,
    contexts,
    title_rules: row.title_rules,
    description_tone: row.description_tone,
    seo_pattern: row.seo_pattern,
    category: row.category,
    aspect_ratio: row.aspect_ratio,
    variant_sort: row.variant_sort,
    updated_at: row.updated_at,
    persisted: true,
  };
}

export function getBrand(db, slug) {
  return hydrateBrand(get(db, 'SELECT * FROM brands WHERE store_slug = ?', slug));
}

export function readBrand(db, store) {
  return getBrand(db, store.slug) || { ...defaultBrand(store), store: store.slug, persisted: false, updated_at: null };
}

function saveBrand(db, slug, brand, stamp = now()) {
  const contexts = normalizeContexts(brand.contexts);
  const names = contexts.length
    ? flattenBrandNames(contexts)
    : (brand.names || []).map((name) => String(name).trim()).filter(Boolean);
  const stored = contexts.length ? contexts : [blankContext(names)];
  run(
    db,
    `INSERT INTO brands (
      store_slug, names_json, title_rules, description_tone, seo_pattern,
      category, aspect_ratio, variant_sort, contexts_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(store_slug) DO UPDATE SET
      names_json = excluded.names_json,
      title_rules = excluded.title_rules,
      description_tone = excluded.description_tone,
      seo_pattern = excluded.seo_pattern,
      category = excluded.category,
      aspect_ratio = excluded.aspect_ratio,
      variant_sort = excluded.variant_sort,
      contexts_json = excluded.contexts_json,
      updated_at = excluded.updated_at`,
    slug,
    JSON.stringify(names),
    brand.title_rules || '',
    brand.description_tone || '',
    brand.seo_pattern || '{title} | {brand}',
    brand.category || 'Apparel',
    brand.aspect_ratio || '1:1',
    brand.variant_sort || '',
    JSON.stringify(stored),
    stamp,
  );
}

export function updateBrand(db, slug, brand) {
  if (!getStore(db, slug)) return null;
  const contexts = normalizeContexts(brand.contexts);
  const names = contexts.length
    ? flattenBrandNames(contexts)
    : (brand.names || []).map((name) => String(name).trim()).filter(Boolean);
  if (!names.length) throw new Error('Add at least one brand name.');
  saveBrand(db, slug, { ...brand, names, contexts: contexts.length ? contexts : [blankContext(names)] });
  return getBrand(db, slug);
}

export function readCopyPrompts(db) {
  const rows = all(db, 'SELECT * FROM copy_prompts');
  const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
  const pack = (id) => {
    const fallback = COPY_PROMPT_DEFAULTS.find((row) => row.id === id);
    const saved = byId[id];
    if (!saved) return { ...fallback, user_edited: false, updated_at: null };
    return {
      id: saved.id,
      label: saved.label || fallback.label,
      system_prompt: saved.system_prompt,
      user_prompt: saved.user_prompt,
      user_edited: Boolean(saved.user_edited),
      updated_at: saved.updated_at,
    };
  };
  return { listing: pack('listing'), seo: pack('seo') };
}

export function updateCopyPrompts(db, patch) {
  const stamp = now();
  for (const id of ['listing', 'seo']) {
    const next = patch?.[id];
    if (!next) continue;
    const system = String(next.system_prompt || '').trim();
    const user = String(next.user_prompt || '').trim();
    const fallback = COPY_PROMPT_DEFAULTS.find((row) => row.id === id);
    if (!system || !user) throw new Error(`${fallback.label} needs both a system prompt and a user prompt.`);
    if (system.length > 200000 || user.length > 200000) throw new Error(`${fallback.label} prompt is too long.`);
    run(
      db,
      `INSERT INTO copy_prompts (id, label, system_prompt, user_prompt, user_edited, updated_at)
       VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT(id) DO UPDATE SET
         label = excluded.label,
         system_prompt = excluded.system_prompt,
         user_prompt = excluded.user_prompt,
         user_edited = 1,
         updated_at = excluded.updated_at`,
      id,
      String(next.label || fallback.label).slice(0, 40),
      system,
      user,
      stamp,
    );
  }
  return readCopyPrompts(db);
}

export function restoreCopyPrompt(db, id) {
  const fallback = COPY_PROMPT_DEFAULTS.find((row) => row.id === id);
  if (!fallback) throw new Error('Unknown copy prompt.');
  const stamp = now();
  run(
    db,
    `INSERT INTO copy_prompts (id, label, system_prompt, user_prompt, user_edited, updated_at)
     VALUES (?, ?, ?, ?, 0, ?)
     ON CONFLICT(id) DO UPDATE SET
       label = excluded.label,
       system_prompt = excluded.system_prompt,
       user_prompt = excluded.user_prompt,
       user_edited = 0,
       updated_at = excluded.updated_at`,
    id,
    fallback.label,
    fallback.system_prompt,
    fallback.user_prompt,
    stamp,
  );
  return readCopyPrompts(db);
}

function hydratePrompt(row) {
  if (!row) return null;
  return {
    id: row.id,
    store: row.store_slug,
    kind: row.kind,
    name: row.name,
    tags: JSON.parse(row.tags_json || '[]'),
    body: row.body,
    active: Boolean(row.active),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function listPrompts(db) {
  return all(db, 'SELECT * FROM prompts ORDER BY kind, name COLLATE NOCASE').map(hydratePrompt);
}

export function getPrompt(db, id) {
  return hydratePrompt(get(db, 'SELECT * FROM prompts WHERE id = ?', id));
}

export function listActivePrompts(db, storeSlug) {
  return all(
    db,
    `SELECT * FROM prompts
     WHERE active = 1 AND (store_slug IS NULL OR store_slug = ?)
     ORDER BY kind, name COLLATE NOCASE`,
    storeSlug,
  ).map(hydratePrompt);
}

export function createPrompt(db, prompt) {
  const id = prompt.id || `p_${randomId()}`;
  const stamp = now();
  run(
    db,
    `INSERT INTO prompts (id, store_slug, kind, name, tags_json, body, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    prompt.store || null,
    prompt.kind,
    prompt.name,
    JSON.stringify(prompt.tags || []),
    prompt.body,
    prompt.active === false ? 0 : 1,
    stamp,
    stamp,
  );
  return getPrompt(db, id);
}

export function updatePrompt(db, id, prompt) {
  if (!getPrompt(db, id)) return null;
  run(
    db,
    `UPDATE prompts SET store_slug = ?, kind = ?, name = ?, tags_json = ?, body = ?, active = ?, updated_at = ?
     WHERE id = ?`,
    prompt.store || null,
    prompt.kind,
    prompt.name,
    JSON.stringify(prompt.tags || []),
    prompt.body,
    prompt.active === false ? 0 : 1,
    now(),
    id,
  );
  return getPrompt(db, id);
}

export function deletePrompt(db, id) {
  const info = run(db, 'DELETE FROM prompts WHERE id = ?', id);
  return info.changes > 0;
}

function hydrateCandidate(row) {
  return {
    id: row.id,
    store_slug: row.store_slug,
    supplier_url: row.supplier_url,
    supplier_image_url: row.supplier_image_url,
    cost_cny: row.cost_cny,
    cost_currency: row.cost_currency,
    keyword_title: row.keyword_title,
    variant_map: JSON.parse(row.variant_map_json || '{}'),
    size_chart_url: row.size_chart_url,
    aspect_ratio: row.aspect_ratio,
    margin_pct: row.margin_pct,
    keyword_volume: row.keyword_volume,
    trend_score: row.trend_score,
    notes: row.notes,
    category: row.category,
    competitor_url: row.competitor_url || '',
    competitor_price: row.competitor_price,
    category_path: row.category_path || '',
    week_tag: row.week_tag || '',
    generate_images: Boolean(row.generate_images),
    background_key: row.background_key || '',
    variant_stock: parseJson(row.variant_stock_json, []),
    example: Boolean(row.example),
    supplier_images: parseJson(row.supplier_images_json, []),
    image_status: row.image_status || '',
    curation: parseJson(row.curation_json, null),
    generation: parseJson(row.generation_json, null),
    copy_options: parseJson(row.copy_options_json, null),
    size_table: parseJson(row.size_table_json, null),
    pick_tags: parseJson(row.pick_tags_json, []),
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function toPublicCandidate(candidate, store, latestJob) {
  const pricing = store ? priceFor(candidate, store) : null;
  return {
    id: candidate.id,
    status: candidate.status,
    store: candidate.store_slug,
    store_name: store?.name || candidate.store_slug,
    market: store?.market || null,
    language: store?.language || null,
    niche: store?.niche || '',
    shopify_connected: Boolean(store?.shopify_domain && ((store?.shopify_client_id && store?.shopify_client_secret) || store?.access_token)),
    supplier_url: candidate.supplier_url,
    supplier_image_url: candidate.supplier_image_url,
    cost_cny: candidate.cost_cny,
    currency: candidate.cost_currency,
    store_currency: store?.currency || null,
    currency_symbol: store?.currency_symbol || '',
    keyword_title: candidate.keyword_title,
    variant_map: candidate.variant_map,
    size_chart_url: candidate.size_chart_url,
    aspect_ratio: candidate.aspect_ratio,
    margin_pct: candidate.margin_pct,
    keyword_volume: candidate.keyword_volume,
    trend_score: candidate.trend_score,
    notes: candidate.notes,
    category: candidate.category,
    competitor_url: candidate.competitor_url || '',
    competitor_price: candidate.competitor_price,
    category_path: candidate.category_path || '',
    week_tag: candidate.week_tag || '',
    generate_images: Boolean(candidate.generate_images),
    background_key: candidate.background_key || '',
    variant_stock: candidate.variant_stock || [],
    example: Boolean(candidate.example),
    supplier_images: candidate.supplier_images || [],
    image_status: candidate.image_status || '',
    curation: candidate.curation || null,
    generation: candidate.generation || null,
    copy_options: candidate.copy_options || null,
    pricing,
    beroas: pricing ? beroasFor({ price: pricing.retail, cogs: pricing.landed, store }) : null,
    suggested_price: store ? quoteOffer(candidate.cost_cny, store).price : null,
    created_at: candidate.created_at,
    updated_at: candidate.updated_at,
    latest_job: latestJob ? toPublicJob(latestJob) : null,
  };
}

export function findCandidateBySupplier(db, storeSlug, supplierUrl) {
  const row = get(db, 'SELECT * FROM candidates WHERE store_slug = ? AND supplier_url = ?', storeSlug, supplierUrl);
  return row ? hydrateCandidate(row) : null;
}

export function putCandidate(db, input) {
  const existing = findCandidateBySupplier(db, input.store, input.supplier_url);
  if (existing) return { candidate: existing, created: false };
  try {
    return { candidate: createCandidate(db, input), created: true };
  } catch (error) {
    if (/UNIQUE constraint failed/.test(String(error.message))) {
      const again = findCandidateBySupplier(db, input.store, input.supplier_url);
      if (again) return { candidate: again, created: false };
    }
    throw error;
  }
}

export function getSupplierCache(db, url) {
  const row = get(db, 'SELECT * FROM supplier_cache WHERE url = ?', url);
  if (!row) return null;
  return {
    url: row.url,
    fetched_at: row.fetched_at,
    ok: Boolean(row.ok),
    status_code: row.status_code,
    error: row.error,
    title: row.title,
    image_url: row.image_url,
    price_cny: row.price_cny,
    excerpt: row.excerpt,
  };
}

export function saveSupplierCache(db, row) {
  run(
    db,
    `INSERT INTO supplier_cache (
      url, fetched_at, ok, status_code, error, title, image_url, price_cny, excerpt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(url) DO UPDATE SET
      fetched_at = excluded.fetched_at,
      ok = excluded.ok,
      status_code = excluded.status_code,
      error = excluded.error,
      title = excluded.title,
      image_url = excluded.image_url,
      price_cny = excluded.price_cny,
      excerpt = excluded.excerpt`,
    row.url,
    now(),
    row.ok ? 1 : 0,
    row.status_code || null,
    row.error || '',
    row.title || '',
    row.image_url || '',
    row.price_cny == null ? null : row.price_cny,
    row.excerpt || '',
  );
}

export function createCandidate(db, input) {
  const id = input.id || `c_${randomId()}`;
  const stamp = now();
  run(
    db,
    `INSERT INTO candidates (
      id, store_slug, supplier_url, supplier_image_url, cost_cny, cost_currency,
      keyword_title, variant_map_json, size_chart_url, aspect_ratio, margin_pct,
      keyword_volume, trend_score, notes, category, competitor_url, competitor_price,
      category_path, week_tag, generate_images, background_key, variant_stock_json,
      example, pick_tags_json, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'candidate', ?, ?)`,
    id,
    input.store,
    input.supplier_url,
    input.supplier_image_url || '',
    input.cost_cny,
    input.cost_currency || 'CNY',
    input.keyword_title,
    JSON.stringify(input.variant_map || {}),
    input.size_chart_url || '',
    input.aspect_ratio || '',
    input.margin_pct,
    input.keyword_volume ?? null,
    input.trend_score ?? null,
    input.notes || '',
    input.category || '',
    input.competitor_url || '',
    input.competitor_price ?? null,
    input.category_path || '',
    input.week_tag || '',
    input.generate_images ? 1 : 0,
    input.background_key || '',
    JSON.stringify(input.variant_stock || []),
    input.example ? 1 : 0,
    JSON.stringify(Array.isArray(input.pick_tags) ? input.pick_tags : []),
    stamp,
    stamp,
  );
  if (Array.isArray(input.supplier_images) && input.supplier_images.length) {
    run(db, 'UPDATE candidates SET supplier_images_json = ? WHERE id = ?', JSON.stringify(input.supplier_images), id);
  }
  return getCandidate(db, id);
}

export function getCandidate(db, id) {
  const row = get(db, 'SELECT * FROM candidates WHERE id = ?', id);
  return row ? hydrateCandidate(row) : null;
}

export function saveCandidateWork(db, id, work) {
  const current = getCandidate(db, id);
  if (!current) return null;
  run(
    db,
    `UPDATE candidates SET image_status = ?, curation_json = ?, generation_json = ?, copy_options_json = ?, updated_at = ? WHERE id = ?`,
    work.image_status ?? current.image_status ?? '',
    JSON.stringify(work.curation === undefined ? current.curation : work.curation),
    JSON.stringify(work.generation === undefined ? current.generation : work.generation),
    JSON.stringify(work.copy_options === undefined ? current.copy_options : work.copy_options),
    now(),
    id,
  );
  return getCandidate(db, id);
}

export function getVisionCache(db, hash, modelKey) {
  const row = get(db, 'SELECT result_json FROM vision_cache WHERE sha256 = ? AND model_key = ?', hash, modelKey);
  if (!row) return null;
  return parseJson(row.result_json, null);
}

export function saveVisionCache(db, hash, modelKey, result) {
  run(
    db,
    `INSERT INTO vision_cache (sha256, model_key, result_json, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(sha256, model_key) DO UPDATE SET result_json = excluded.result_json, created_at = excluded.created_at`,
    hash,
    modelKey,
    JSON.stringify(result),
    now(),
  );
}

export function listCandidates(db, { status, store, week, categoryPath } = {}) {
  const where = [];
  const params = [];
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  if (store) {
    where.push('store_slug = ?');
    params.push(store);
  }
  if (week) {
    where.push('week_tag = ?');
    params.push(week);
  }
  if (categoryPath) {
    where.push('category_path = ?');
    params.push(categoryPath);
  }
  const sql = `SELECT * FROM candidates ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT 500`;
  return all(db, sql, ...params).map(hydrateCandidate);
}

function scopeWhere(store, week, categoryPath) {
  const where = [];
  const params = [];
  if (store) {
    where.push('store_slug = ?');
    params.push(store);
  }
  if (week) {
    where.push('week_tag = ?');
    params.push(week);
  }
  if (categoryPath) {
    where.push('category_path = ?');
    params.push(categoryPath);
  }
  return { where, params };
}

export function candidateCounts(db, store, extra = {}) {
  const { where, params } = scopeWhere(store, extra.week, extra.categoryPath);
  let sql = 'SELECT status, COUNT(*) AS n FROM candidates';
  if (where.length) sql += ` WHERE ${where.join(' AND ')}`;
  sql += ' GROUP BY status';
  const counts = { all: 0 };
  for (const row of all(db, sql, ...params)) {
    counts[row.status] = row.n;
    counts.all += row.n;
  }
  return counts;
}

export function candidateFacets(db, store) {
  const { where, params } = scopeWhere(store);
  const weekSql = `SELECT DISTINCT week_tag AS value FROM candidates WHERE week_tag != ''${where.length ? ` AND ${where.join(' AND ')}` : ''} ORDER BY value DESC`;
  const categorySql = `SELECT DISTINCT category_path AS value FROM candidates WHERE category_path != ''${where.length ? ` AND ${where.join(' AND ')}` : ''} ORDER BY value`;
  return {
    weeks: all(db, weekSql, ...params).map((row) => row.value),
    categories: all(db, categorySql, ...params).map((row) => row.value),
  };
}

export function setCandidateStatus(db, id, status) {
  run(db, 'UPDATE candidates SET status = ?, updated_at = ? WHERE id = ?', status, now(), id);
  return getCandidate(db, id);
}

export function updateCandidateReview(db, id, patch) {
  const current = getCandidate(db, id);
  if (!current) return null;
  const generate = patch.generate_images == null ? current.generate_images : Boolean(patch.generate_images);
  const background = patch.background_key == null ? current.background_key : String(patch.background_key || '').slice(0, 80);
  let aspect = patch.aspect_ratio == null ? current.aspect_ratio : String(patch.aspect_ratio || '').trim();
  if (aspect && !/^\d{1,2}:\d{1,2}$/.test(aspect)) throw new Error('aspect_ratio must look like 1:1.');
  run(
    db,
    `UPDATE candidates SET generate_images = ?, background_key = ?, aspect_ratio = ?, updated_at = ? WHERE id = ?`,
    generate ? 1 : 0,
    background,
    aspect,
    now(),
    id,
  );
  if (patch.import_decision === 'yes' || patch.import_decision === 'no') {
    const next = patch.import_decision === 'yes' ? 'approved' : 'rejected';
    const allowed = next === 'approved'
      ? ['candidate', 'rejected', 'approved', 'failed']
      : ['candidate', 'approved', 'rejected', 'failed'];
    if (!allowed.includes(current.status)) {
      throw new Error(`Cannot ${next === 'approved' ? 'approve' : 'reject'} a candidate that is ${current.status}.`);
    }
    if (current.status !== next) setCandidateStatus(db, id, next);
  }
  return getCandidate(db, id);
}

export function takeProductName(db, store, brand, candidate) {
  const pool = resolveNamePool(brand, candidate);
  const name = pickRandomName(pool.names, { lastName: store.last_brand_name || '' });
  if (name) {
    run(db, 'UPDATE stores SET last_brand_name = ?, updated_at = ? WHERE slug = ?', name, now(), store.slug);
    store.last_brand_name = name;
  }
  return { name, contextKey: pool.contextKey, pool: pool.names };
}

function seedExamples(db) {
  if (getSetting(db, 'example_picks') === 'removed') return;
  const stamp = now();
  for (const example of EXAMPLE_CANDIDATES) {
    const exists = get(db, 'SELECT id FROM candidates WHERE id = ?', example.id);
    if (exists) continue;
    run(
      db,
      `INSERT OR IGNORE INTO candidates (
        id, store_slug, supplier_url, supplier_image_url, cost_cny, cost_currency,
        keyword_title, variant_map_json, size_chart_url, aspect_ratio, margin_pct,
        keyword_volume, trend_score, notes, category, competitor_url, competitor_price,
        category_path, week_tag, generate_images, background_key, variant_stock_json,
        example, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'CNY', ?, ?, '', ?, 55, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'candidate', ?, ?)`,
      example.id,
      example.store,
      example.supplier_url,
      example.supplier_image_url,
      example.cost_cny,
      example.keyword_title,
      JSON.stringify(example.variant_map || {}),
      example.aspect_ratio || '1:1',
      'EXAMPLE — sample pick, not a real supplier. Safe to remove from Picks.',
      example.category || '',
      example.competitor_url || '',
      example.competitor_price,
      example.category_path || '',
      example.week_tag || '',
      example.generate_images ? 1 : 0,
      example.background_key || '',
      JSON.stringify(example.variant_stock || []),
      stamp,
      stamp,
    );
  }
  setSetting(db, 'example_picks', 'seeded');
}

export function removeExamples(db) {
  const rows = all(db, 'SELECT id FROM candidates WHERE example = 1');
  for (const row of rows) {
    run(db, 'DELETE FROM jobs WHERE candidate_id = ?', row.id);
    run(db, 'DELETE FROM candidates WHERE id = ?', row.id);
  }
  setSetting(db, 'example_picks', 'removed');
  return rows.length;
}

function hydrateJob(row) {
  if (!row) return null;
  return {
    id: row.id,
    candidate_id: row.candidate_id,
    store_slug: row.store_slug,
    status: row.status,
    logs: JSON.parse(row.logs_json || '[]'),
    result: row.result_json ? JSON.parse(row.result_json) : null,
    shopify_product_id: row.shopify_product_id,
    error: row.error,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function toPublicJob(job) {
  return {
    id: job.id,
    candidate_id: job.candidate_id,
    store: job.store_slug,
    status: job.status,
    logs: job.logs,
    result: job.result,
    shopify_product_id: job.shopify_product_id,
    error: job.error,
    created_at: job.created_at,
    updated_at: job.updated_at,
  };
}

export function createJob(db, candidate) {
  const id = `j_${randomId()}`;
  const stamp = now();
  run(
    db,
    `INSERT INTO jobs (
      id, candidate_id, store_slug, status, logs_json, result_json, shopify_product_id, error, created_at, updated_at
    ) VALUES (?, ?, ?, 'queued', '[]', NULL, NULL, NULL, ?, ?)`,
    id,
    candidate.id,
    candidate.store_slug,
    stamp,
    stamp,
  );
  return getJob(db, id);
}

export function getJob(db, id) {
  return hydrateJob(get(db, 'SELECT * FROM jobs WHERE id = ?', id));
}

export function latestJob(db, candidateId) {
  return hydrateJob(
    get(db, 'SELECT * FROM jobs WHERE candidate_id = ? ORDER BY created_at DESC LIMIT 1', candidateId),
  );
}

export function activeJob(db, candidateId) {
  return hydrateJob(
    get(
      db,
      `SELECT * FROM jobs WHERE candidate_id = ? AND status IN ('queued', 'running') ORDER BY created_at DESC LIMIT 1`,
      candidateId,
    ),
  );
}

export function appendJobLog(db, id, message, level = 'info') {
  const job = getJob(db, id);
  if (!job) return null;
  const logs = job.logs.concat({ t: now(), level, message });
  run(db, 'UPDATE jobs SET logs_json = ?, updated_at = ? WHERE id = ?', JSON.stringify(logs), now(), id);
  return logs;
}

export function patchJob(db, id, patch) {
  const job = getJob(db, id);
  if (!job) return null;
  const status = patch.status ?? job.status;
  const error = patch.error === undefined ? job.error : patch.error;
  const result = patch.result === undefined ? job.result : patch.result;
  const shopifyId = patch.shopify_product_id === undefined ? job.shopify_product_id : patch.shopify_product_id;
  run(
    db,
    `UPDATE jobs SET status = ?, error = ?, result_json = ?, shopify_product_id = ?, updated_at = ? WHERE id = ?`,
    status,
    error,
    result ? JSON.stringify(result) : null,
    shopifyId,
    now(),
    id,
  );
  return getJob(db, id);
}

function randomId() {
  return randomBytes(6).toString('hex');
}
