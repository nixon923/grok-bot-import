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

/**
 * Returns one entry per configured store (from the stores table).
 * Checks three sources for hits:
 *  - intake_jobs / import_registry (via url_key = 'offer:'+offerId)
 *  - product_link_index (offer_id = offerId)
 *  - candidates (supplier_url LIKE '%/offer/'+offerId+'%') — only for 8+ digit numeric ids
 */
export function lookupAllOfferStores(db, offerId) {
  const code = String(offerId || '').trim();
  // Get all configured stores
  const allStores = db.prepare(`SELECT slug, name FROM stores ORDER BY slug`).all();
  if (!allStores.length) return [];
  if (!code) {
    return allStores.map((s) => ({
      storeId: s.slug, storeName: s.name, imported: false, pushed: false,
      status: '', shopifyProductId: null, source: '',
    }));
  }

  const key = `offer:${code}`;
  // Source 1: intake_jobs
  const jobs = db.prepare(`
    SELECT store_slug, lane, shopify_product_id, flags_json FROM intake_jobs WHERE url_key = ?
  `).all(key);
  // Source 2: import_registry
  const regs = db.prepare(`
    SELECT store_slug, shopify_product_id FROM import_registry WHERE url_key = ? OR offer_id = ?
  `).all(key, code);
  // Source 3: product_link_index
  const links = db.prepare(`
    SELECT store_slug, shopify_product_id, status FROM product_link_index WHERE offer_id = ?
  `).all(code);
  // Source 4: candidates (only for numeric 8+ digit offer IDs)
  let candRows = [];
  if (String(code).match(/^\d{8,}$/)) {
    candRows = db.prepare(`
      SELECT store_slug FROM candidates WHERE supplier_url LIKE '%/offer/' || ? || '%'
    `).all(code);
  }

  // Build a map of store hits
  const hitMap = new Map(); // storeSlug -> { lane, shopify_product_id, source, status }

  for (const row of jobs) {
    if (!row.store_slug) continue;
    const prev = hitMap.get(row.store_slug);
    const spid = row.shopify_product_id || prev?.shopify_product_id || '';
    const isFailed = row.lane === 'failed';
    let failReason = '';
    if (isFailed && row.flags_json) {
      try {
        const flags = JSON.parse(row.flags_json);
        failReason = Array.isArray(flags) && flags[0]?.message ? String(flags[0].message) : '';
      } catch (_) {}
    }
    hitMap.set(row.store_slug, {
      lane: row.lane || prev?.lane || (spid ? 'done' : ''),
      shopify_product_id: spid,
      source: 'job',
      status: row.lane === 'done' || spid ? 'pushed' : (row.lane || 'imported'),
      failed: isFailed || prev?.failed || false,
      failReason: failReason || prev?.failReason || '',
    });
  }
  for (const row of regs) {
    if (!row.store_slug) continue;
    if (!hitMap.has(row.store_slug)) {
      const spid = row.shopify_product_id || '';
      hitMap.set(row.store_slug, {
        lane: spid ? 'done' : '',
        shopify_product_id: spid,
        source: 'registry',
        status: spid ? 'pushed' : 'imported',
      });
    } else {
      const prev = hitMap.get(row.store_slug);
      if (!prev.shopify_product_id && row.shopify_product_id) {
        prev.shopify_product_id = row.shopify_product_id;
        prev.status = 'pushed';
      }
    }
  }
  for (const row of links) {
    if (!row.store_slug) continue;
    if (!hitMap.has(row.store_slug)) {
      const spid = row.shopify_product_id || '';
      const st = row.status || '';
      hitMap.set(row.store_slug, {
        lane: st,
        shopify_product_id: spid,
        source: 'lookup',
        status: spid || st === 'ACTIVE' || st === 'DRAFT' ? 'pushed' : 'imported',
      });
    }
  }
  for (const row of candRows) {
    if (!row.store_slug) continue;
    if (!hitMap.has(row.store_slug)) {
      hitMap.set(row.store_slug, {
        lane: '',
        shopify_product_id: '',
        source: 'candidate',
        status: 'imported',
      });
    }
  }

  return allStores.map((s) => {
    const hit = hitMap.get(s.slug);
    if (!hit) {
      return { storeId: s.slug, storeName: s.name, imported: false, pushed: false, status: '', shopifyProductId: null, source: '' };
    }
    const pushed = Boolean(hit.shopify_product_id) || hit.lane === 'done' || hit.status === 'pushed' ||
      (hit.source === 'lookup' && (hit.lane === 'ACTIVE' || hit.lane === 'DRAFT'));
    return {
      storeId: s.slug,
      storeName: s.name,
      imported: true,
      pushed,
      status: pushed ? 'pushed' : (hit.lane || hit.status || 'imported'),
      shopifyProductId: hit.shopify_product_id || null,
      source: hit.source,
      failed: hit.failed || false,
      failReason: hit.failReason || '',
    };
  });
}

export const _test = { upsertImportRegistry, getImportRegistry, lookupImportedProduct, lookupOfferStores, lookupAllOfferStores };