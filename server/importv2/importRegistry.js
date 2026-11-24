/**
 * Lightweight import registry after successful Shopify push (S15).
 * Active jobs are removed from intake_jobs; registry keeps reimport / plugin badges.
 */

function now() {
  return new Date().toISOString();
}

export function upsertImportRegistry(db, {
  store_slug,
  url_key,
  source_url = '',
  offer_id = '',
  shopify_product_id = '',
}) {
  if (!store_slug || !url_key) return;
  db.prepare(`
    INSERT INTO import_registry (store_slug, url_key, source_url, offer_id, shopify_product_id, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(store_slug, url_key) DO UPDATE SET
      source_url = excluded.source_url,
      offer_id = excluded.offer_id,
      shopify_product_id = excluded.shopify_product_id,
      updated_at = excluded.updated_at
  `).run(store_slug, url_key, source_url, offer_id, shopify_product_id || '', now());
}

export function getImportRegistry(db, store_slug, url_key) {
  return db.prepare(`
    SELECT * FROM import_registry WHERE store_slug = ? AND url_key = ?
  `).get(store_slug, url_key) || null;
}

export function lookupImportedProduct(db, { store_slug, offer_id, url }) {
  const code = String(offer_id || '').trim();
  const urlKey = code ? `offer:${code}` : null;
  if (urlKey) {
    const reg = getImportRegistry(db, store_slug, urlKey);
    if (reg?.shopify_product_id) {
      return { imported: true, source: 'registry', shopify_product_id: reg.shopify_product_id, url_key: urlKey };
    }
    const row = db.prepare(`
      SELECT id, lane, shopify_product_id, url_key FROM intake_jobs
      WHERE store_slug = ? AND url_key = ?
      ORDER BY updated_at DESC LIMIT 1
    `).get(store_slug, urlKey);
    if (row && row.lane !== 'failed') {
      return {
        imported: true,
        source: 'job',
        job_id: row.id,
        shopify_product_id: row.shopify_product_id || null,
        status: row.lane,
        url_key: urlKey,
      };
    }
  }
  if (url) {
    const row = db.prepare(`
      SELECT id, lane, shopify_product_id, url_key FROM intake_jobs
      WHERE store_slug = ? AND url = ?
      ORDER BY updated_at DESC LIMIT 1
    `).get(store_slug, url);
    if (row && row.lane !== 'failed') {
      return {
        imported: true,
        source: 'job',
        job_id: row.id,
        shopify_product_id: row.shopify_product_id || null,
        status: row.lane,
        url_key: row.url_key,
      };
    }
  }
  return { imported: false };
}

export function lookupOfferStores(db, offerId) {
  const code = String(offerId || '').trim();
  if (!code) return [];
  const key = `offer:${code}`;
  const jobs = db.prepare(`
    SELECT store_slug, lane, shopify_product_id FROM intake_jobs
    WHERE url_key = ?
  `).all(key);
  const regs = db.prepare(`
    SELECT store_slug, shopify_product_id FROM import_registry
    WHERE url_key = ? OR offer_id = ?
  `).all(key, code);
  const byStore = new Map();
  for (const row of [...jobs, ...regs]) {
    const slug = row.store_slug;
    if (!slug) continue;
    const prev = byStore.get(slug) || { store_slug: slug, lane: '', shopify_product_id: '' };
    byStore.set(slug, {
      store_slug: slug,
      lane: row.lane || prev.lane || (row.shopify_product_id ? 'done' : ''),
      shopify_product_id: row.shopify_product_id || prev.shopify_product_id || '',
    });
  }
  return [...byStore.values()];
}

export const _test = { upsertImportRegistry, getImportRegistry, lookupImportedProduct, lookupOfferStores };