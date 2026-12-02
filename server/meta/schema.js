// Meta Launch schema. Additive only: new tables, no changes to existing ones.

export function ensureMetaSchema(db) {
  db.exec(`
    -- Per-store settings: ad account, page, pixel, copy defaults.
    -- Token lives in env only — never stored here.
    CREATE TABLE IF NOT EXISTS meta_launch_settings (
      store_slug TEXT PRIMARY KEY,
      ad_account_id TEXT NOT NULL DEFAULT '',
      page_id TEXT NOT NULL DEFAULT '',
      pixel_id TEXT NOT NULL DEFAULT '',
      instagram_actor_id TEXT NOT NULL DEFAULT '',
      default_country TEXT NOT NULL DEFAULT '',
      default_budget_minor INTEGER NOT NULL DEFAULT 9000,
      default_primary_text TEXT NOT NULL DEFAULT '',
      default_headline TEXT NOT NULL DEFAULT '',
      default_description TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    );

    -- One row per launch attempt.
    -- plan_json stores the original inputs so the server can re-build the plan.
    -- status: planned | running | done | partial | failed
    CREATE TABLE IF NOT EXISTS meta_launches (
      id TEXT PRIMARY KEY,
      store_slug TEXT NOT NULL,
      shopify_product_id TEXT NOT NULL,
      plan_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'planned',
      campaign_id TEXT NOT NULL DEFAULT '',
      adset_ids_json TEXT NOT NULL DEFAULT '[]',
      creative_ids_json TEXT NOT NULL DEFAULT '[]',
      ad_ids_json TEXT NOT NULL DEFAULT '[]',
      error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_meta_launches_product
      ON meta_launches(store_slug, shopify_product_id, created_at);

    -- Image hash cache: avoid re-uploading the same image URL to the same ad account.
    CREATE TABLE IF NOT EXISTS meta_image_cache (
      ad_account_id TEXT NOT NULL,
      image_url TEXT NOT NULL,
      image_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (ad_account_id, image_url)
    );
  `);
}
