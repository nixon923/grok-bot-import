/**
 * Lookup feature schema: product_link_index + FTS5 virtual table.
 * FTS5 is used for fast prefix search; falls back to LIKE if unavailable.
 */

export function ensureLookupSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS product_link_index (
      store_slug         TEXT NOT NULL,
      shopify_product_id TEXT NOT NULL,
      handle             TEXT NOT NULL DEFAULT '',
      title              TEXT NOT NULL DEFAULT '',
      status             TEXT NOT NULL DEFAULT '',
      image_url          TEXT NOT NULL DEFAULT '',
      vendor             TEXT NOT NULL DEFAULT '',
      supplier_url       TEXT NOT NULL DEFAULT '',
      offer_id           TEXT NOT NULL DEFAULT '',
      source_url         TEXT NOT NULL DEFAULT '',
      skus               TEXT NOT NULL DEFAULT '',
      shopify_updated_at TEXT NOT NULL DEFAULT '',
      indexed_at         TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (store_slug, shopify_product_id)
    );
    CREATE INDEX IF NOT EXISTS idx_pli_store        ON product_link_index(store_slug);
    CREATE INDEX IF NOT EXISTS idx_pli_offer        ON product_link_index(offer_id) WHERE offer_id != '';
    CREATE INDEX IF NOT EXISTS idx_pli_handle       ON product_link_index(store_slug, handle);
    CREATE INDEX IF NOT EXISTS idx_pli_updated      ON product_link_index(store_slug, shopify_updated_at);

    -- Auto-detected metafield namespace.key per store (old software used different keys)
    CREATE TABLE IF NOT EXISTS lookup_detected_mf (
      store_slug    TEXT PRIMARY KEY,
      namespace_key TEXT NOT NULL DEFAULT '',
      updated_at    TEXT NOT NULL DEFAULT ''
    );

    -- Sync state per store
    CREATE TABLE IF NOT EXISTS lookup_sync_state (
      store_slug       TEXT PRIMARY KEY,
      last_sync_at     TEXT NOT NULL DEFAULT '',
      product_count    INTEGER NOT NULL DEFAULT 0,
      with_link_count  INTEGER NOT NULL DEFAULT 0,
      sync_error       TEXT NOT NULL DEFAULT '',
      updated_at       TEXT NOT NULL DEFAULT ''
    );
  `);

  // Try FTS5 — may not be compiled in on some Node builds
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS product_link_fts USING fts5(
        title,
        handle,
        skus,
        offer_id,
        content='product_link_index',
        content_rowid='rowid'
      );
    `);

    // Triggers to keep FTS in sync with the content table.
    // SQLite fires AFTER DELETE + AFTER INSERT on INSERT OR REPLACE.
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS pli_fts_insert AFTER INSERT ON product_link_index BEGIN
        INSERT INTO product_link_fts(rowid, title, handle, skus, offer_id)
        VALUES (new.rowid, new.title, new.handle, new.skus, new.offer_id);
      END;
    `);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS pli_fts_delete AFTER DELETE ON product_link_index BEGIN
        INSERT INTO product_link_fts(product_link_fts, rowid, title, handle, skus, offer_id)
        VALUES ('delete', old.rowid, old.title, old.handle, old.skus, old.offer_id);
      END;
    `);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS pli_fts_update AFTER UPDATE ON product_link_index BEGIN
        INSERT INTO product_link_fts(product_link_fts, rowid, title, handle, skus, offer_id)
        VALUES ('delete', old.rowid, old.title, old.handle, old.skus, old.offer_id);
        INSERT INTO product_link_fts(rowid, title, handle, skus, offer_id)
        VALUES (new.rowid, new.title, new.handle, new.skus, new.offer_id);
      END;
    `);
  } catch {
    // FTS5 unavailable — search will fall back to LIKE
  }
}

/** Returns true if the FTS5 virtual table was successfully created. */
export function hasFts(db) {
  try {
    const row = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='product_link_fts'",
    ).get();
    return Boolean(row);
  } catch {
    return false;
  }
}
