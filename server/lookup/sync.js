/**
 * Lookup sync: populates product_link_index from Shopify.
 *
 * Full sync  → Shopify Bulk Operations API (JSONL download).
 *             If bulk queries are denied (Dev Dashboard toggle), fall back
 *             to the same paged GraphQL path used for incremental sync.
 * Incremental → GraphQL cursor paging with updated_at filter (250/page, cost-aware)
 * Push hook  → upsertFromPush() called after importv2 Shopify push
 */

import { shopifyAdminFetch } from '../shopifyAuth.js';
import { shopifyConfigured } from '../shopify.js';
import { getStore } from '../db.js';
import { SHOPIFY_API_VERSION } from '../shopifyVersion.js';

const API_VERSION = SHOPIFY_API_VERSION;

// ── 1688 URL utilities ────────────────────────────────────────────────────────

/** Extracts the numeric offer ID from a 1688 URL or bare ID string. */
export function extractOfferId(value) {
  if (!value) return '';
  const s = String(value).trim();
  // Bare numeric ID
  if (/^\d{6,}$/.test(s)) return s;
  const m = s.match(/\/offer\/(\d+)/);
  return m ? m[1] : '';
}

/** Normalises to canonical https://detail.1688.com/offer/<id>.html */
export function normalize1688Url(value) {
  if (!value) return '';
  const id = extractOfferId(value);
  if (id) return `https://detail.1688.com/offer/${id}.html`;
  // If the value contains 1688.com but we couldn't extract an ID, return as-is
  if (String(value).includes('1688.com')) return String(value).trim();
  return '';
}

/** Returns true if value looks like a 1688 supplier URL or offer path. */
export function is1688Value(value) {
  if (!value) return false;
  const s = String(value);
  return s.includes('1688.com') || /\/offer\/\d{6,}/.test(s);
}

/**
 * Extracts the best 1688 supplier URL from a product's metafields.
 * Also records the winning namespace.key when it's non-standard.
 *
 * Priority:
 *  1. moar.supplier_url
 *  2. custom.source_url
 *  3. moar.offer_id (bare numeric id → normalise)
 *  4. Any other metafield whose value contains a 1688 URL
 *
 * Returns { supplierUrl, offerId, detectedKey } where detectedKey is set
 * when the winning source is not one of our standard keys.
 */
export function extractLinkFromMetafields(metafields) {
  const mfs = Array.isArray(metafields) ? metafields : [];

  const find = (ns, k) => mfs.find((mf) => mf.namespace === ns && mf.key === k)?.value || '';

  // 1. moar.supplier_url
  const moarSupplier = find('moar', 'supplier_url');
  if (is1688Value(moarSupplier)) {
    return { supplierUrl: normalize1688Url(moarSupplier), offerId: extractOfferId(moarSupplier), detectedKey: null };
  }

  // 2. custom.source_url
  const customSource = find('custom', 'source_url');
  if (is1688Value(customSource)) {
    return { supplierUrl: normalize1688Url(customSource), offerId: extractOfferId(customSource), detectedKey: null };
  }

  // 3. moar.offer_id
  const moarOfferId = find('moar', 'offer_id');
  if (moarOfferId && /^\d{6,}$/.test(moarOfferId.trim())) {
    return {
      supplierUrl: normalize1688Url(moarOfferId),
      offerId: moarOfferId.trim(),
      detectedKey: null,
    };
  }

  // 4. Any other metafield containing a 1688 URL
  for (const mf of mfs) {
    const val = String(mf.value || '');
    if (is1688Value(val)) {
      const key = `${mf.namespace}.${mf.key}`;
      return {
        supplierUrl: normalize1688Url(val),
        offerId: extractOfferId(val),
        detectedKey: key,
      };
    }
  }

  return { supplierUrl: '', offerId: '', detectedKey: null };
}

// ── DB helpers ────────────────────────────────────────────────────────────────

function now() {
  return new Date().toISOString();
}

export function getSyncState(db, storeSlug) {
  return db.prepare('SELECT * FROM lookup_sync_state WHERE store_slug = ?').get(storeSlug) || null;
}

function upsertSyncState(db, storeSlug, patch) {
  const existing = getSyncState(db, storeSlug);
  const stamp = now();
  if (existing) {
    const fields = Object.keys(patch).map((k) => `${k} = ?`).join(', ');
    db.prepare(`UPDATE lookup_sync_state SET ${fields}, updated_at = ? WHERE store_slug = ?`)
      .run(...Object.values(patch), stamp, storeSlug);
  } else {
    db.prepare(
      `INSERT INTO lookup_sync_state (store_slug, last_sync_at, product_count, with_link_count, sync_error, updated_at)
       VALUES (?, '', 0, 0, '', ?)`,
    ).run(storeSlug, stamp);
    if (Object.keys(patch).length) {
      const fields = Object.keys(patch).map((k) => `${k} = ?`).join(', ');
      db.prepare(`UPDATE lookup_sync_state SET ${fields}, updated_at = ? WHERE store_slug = ?`)
        .run(...Object.values(patch), stamp, storeSlug);
    }
  }
}

function refreshCounts(db, storeSlug) {
  const total = db.prepare('SELECT COUNT(*) AS n FROM product_link_index WHERE store_slug = ?').get(storeSlug)?.n || 0;
  const withLink = db.prepare(
    "SELECT COUNT(*) AS n FROM product_link_index WHERE store_slug = ? AND supplier_url != ''",
  ).get(storeSlug)?.n || 0;
  upsertSyncState(db, storeSlug, { product_count: total, with_link_count: withLink, sync_error: '' });
}

function recordDetectedKey(db, storeSlug, key) {
  if (!key) return;
  const existing = db.prepare('SELECT namespace_key FROM lookup_detected_mf WHERE store_slug = ?').get(storeSlug);
  if (existing?.namespace_key === key) return;
  db.prepare(
    `INSERT INTO lookup_detected_mf (store_slug, namespace_key, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(store_slug) DO UPDATE SET namespace_key = excluded.namespace_key, updated_at = excluded.updated_at`,
  ).run(storeSlug, key, now());
}

/** Upsert a single product row into the index. */
export function upsertProduct(db, storeSlug, product) {
  const { supplierUrl, offerId, detectedKey } = extractLinkFromMetafields(product._metafields || []);

  // Also try our own DB as fallback (candidates.supplier_url via jobs.shopify_product_id)
  let resolvedSupplierUrl = supplierUrl;
  let resolvedOfferId = offerId;
  if (!resolvedSupplierUrl) {
    const numericId = String(product.id || '').replace(/\D/g, '');
    if (numericId) {
      const dbRow = db.prepare(
        `SELECT c.supplier_url FROM jobs j
         JOIN candidates c ON c.id = j.candidate_id
         WHERE j.shopify_product_id = ? LIMIT 1`,
      ).get(numericId);
      if (dbRow?.supplier_url && is1688Value(dbRow.supplier_url)) {
        resolvedSupplierUrl = normalize1688Url(dbRow.supplier_url);
        resolvedOfferId = extractOfferId(dbRow.supplier_url);
      } else {
        // Try importv2 import_registry
        const regRow = db.prepare(
          'SELECT source_url, offer_id FROM import_registry WHERE shopify_product_id = ? LIMIT 1',
        ).get(numericId);
        if (regRow?.source_url && is1688Value(regRow.source_url)) {
          resolvedSupplierUrl = normalize1688Url(regRow.source_url);
          resolvedOfferId = regRow.offer_id || extractOfferId(regRow.source_url);
        } else if (regRow?.offer_id) {
          resolvedSupplierUrl = normalize1688Url(regRow.offer_id);
          resolvedOfferId = regRow.offer_id;
        }
      }
    }
  }

  if (detectedKey) recordDetectedKey(db, storeSlug, detectedKey);

  const skus = (product._variants || [])
    .map((v) => String(v.sku || '').trim())
    .filter(Boolean)
    .join(' ');

  const imageUrl = product.featuredImage?.url
    || product._images?.[0]?.url
    || product._images?.[0]?.src
    || '';

  const numericProductId = String(product.id || '').replace(/\D/g, '');

  db.prepare(
    `INSERT INTO product_link_index
       (store_slug, shopify_product_id, handle, title, status, image_url, vendor,
        supplier_url, offer_id, source_url, skus, shopify_updated_at, indexed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(store_slug, shopify_product_id) DO UPDATE SET
       handle = excluded.handle,
       title = excluded.title,
       status = excluded.status,
       image_url = excluded.image_url,
       vendor = excluded.vendor,
       supplier_url = excluded.supplier_url,
       offer_id = excluded.offer_id,
       source_url = excluded.source_url,
       skus = excluded.skus,
       shopify_updated_at = excluded.shopify_updated_at,
       indexed_at = excluded.indexed_at`,
  ).run(
    storeSlug,
    numericProductId,
    product.handle || '',
    product.title || '',
    (product.status || '').toUpperCase(),
    imageUrl,
    product.vendor || '',
    resolvedSupplierUrl,
    resolvedOfferId,
    product.source_url || '',
    skus,
    product.updatedAt || product.updated_at || '',
    now(),
  );
}

// ── Shopify GraphQL helpers ───────────────────────────────────────────────────

export function isBulkAccessDenied(err) {
  const msg = String(err?.message || err || '');
  return /access denied/i.test(msg) && /bulkOperationRunQuery|bulk.?quer/i.test(msg)
    || /enabling-access-to-bulk-operations/i.test(msg);
}

/** Milliseconds to wait before the next GraphQL call given Shopify cost throttle status. */
export function throttleWaitMs(throttle, requestedQueryCost = 0, reserve = 50) {
  if (!throttle) return 0;
  const available = Number(throttle.currentlyAvailable);
  const restore = Number(throttle.restoreRate);
  if (!Number.isFinite(available) || !Number.isFinite(restore) || restore <= 0) return 0;
  const needed = Math.max(Number(requestedQueryCost) || 0, reserve);
  if (available >= needed) return 0;
  const waitMs = Math.ceil(((needed - available) / restore) * 1000) + 50;
  return Math.min(Math.max(waitMs, 0), 30000);
}

async function gql(db, store, query, variables = {}, fetchImpl = fetch) {
  const domain = String(store.shopify_domain || '').replace(/^https?:\/\//, '');
  const response = await shopifyAdminFetch(
    db, store,
    `https://${domain}/admin/api/${API_VERSION}/graphql.json`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(60000),
    },
    { fetchImpl },
  );
  const text = await response.text();
  if (!response.ok) throw new Error(`Shopify GraphQL HTTP ${response.status}: ${text.slice(0, 200)}`);
  let body;
  try { body = JSON.parse(text); } catch { throw new Error('Shopify GraphQL returned non-JSON'); }
  const throttle = body.extensions?.cost?.throttleStatus || null;
  const requestedQueryCost = body.extensions?.cost?.requestedQueryCost;
  if (body.errors?.length) {
    const first = body.errors[0];
    const code = first?.extensions?.code || '';
    if (/THROTTLED/i.test(code) || /throttl/i.test(first?.message || '')) {
      const wait = throttleWaitMs(throttle, requestedQueryCost) || 1000;
      const err = new Error(`GraphQL error: ${first.message}`);
      err.code = 'THROTTLED';
      err.retryAfterMs = wait;
      throw err;
    }
    throw new Error(`GraphQL error: ${first.message}`);
  }
  return { data: body.data || {}, throttle, requestedQueryCost };
}

// ── Full sync via Bulk Operations ─────────────────────────────────────────────

const BULK_QUERY = `{
  products {
    edges {
      node {
        id
        handle
        title
        status
        vendor
        updatedAt
        featuredImage { url }
        variants(first: 100) { edges { node { sku } } }
        metafields(first: 30) { edges { node { namespace key value } } }
      }
    }
  }
}`;

async function startBulkOp(db, store, fetchImpl) {
  const { data } = await gql(db, store, `
    mutation {
      bulkOperationRunQuery(query: ${JSON.stringify(BULK_QUERY)}) {
        bulkOperation { id status }
        userErrors { message }
      }
    }
  `, {}, fetchImpl);
  const errors = data.bulkOperationRunQuery?.userErrors || [];
  if (errors.length) {
    const err = new Error(`Bulk op start failed: ${errors[0].message}`);
    throw err;
  }
  return data.bulkOperationRunQuery?.bulkOperation?.id;
}

async function pollBulkOp(db, store, fetchImpl) {
  for (let attempt = 0; attempt < 120; attempt++) {
    await sleep(3000);
    const { data } = await gql(db, store, `
      { currentBulkOperation { id status errorCode url objectCount } }
    `, {}, fetchImpl);
    const op = data.currentBulkOperation;
    if (!op) throw new Error('No current bulk operation found');
    if (op.status === 'COMPLETED') return op.url;
    if (op.status === 'FAILED' || op.status === 'CANCELED') {
      throw new Error(`Bulk operation ${op.status}: ${op.errorCode || 'unknown error'}`);
    }
    // RUNNING or CREATED — keep polling
  }
  throw new Error('Bulk operation timed out after 6 minutes');
}

/** Parse Shopify bulk operation JSONL and group variants/metafields by product. */
export function parseBulkJsonl(text) {
  const products = new Map();
  const orphans = [];

  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try { obj = JSON.parse(trimmed); } catch { continue; }

    if (!obj.__parentId) {
      // Product line
      if (!obj.id || !obj.id.includes('/Product/')) continue;
      products.set(obj.id, { ...obj, _variants: [], _metafields: [], _images: [] });
    } else {
      orphans.push(obj);
    }
  }

  for (const child of orphans) {
    const parent = products.get(child.__parentId);
    if (!parent) continue;
    if ('sku' in child) {
      parent._variants.push(child);
    } else if ('namespace' in child && 'key' in child) {
      parent._metafields.push(child);
    } else if ('url' in child) {
      parent._images.push(child);
    }
  }

  return [...products.values()];
}

export async function runFullSync(db, storeSlug, store, fetchImpl) {
  try {
    await startBulkOp(db, store, fetchImpl);
  } catch (err) {
    if (!isBulkAccessDenied(err)) throw err;
    console.warn(`[lookup] bulk query denied for ${storeSlug}; falling back to paged GraphQL`);
    await runIncrementalSync(db, storeSlug, store, '', fetchImpl);
    return { method: 'paged' };
  }

  const url = await pollBulkOp(db, store, fetchImpl);
  if (!url) {
    // Empty store — nothing to do
    upsertSyncState(db, storeSlug, { last_sync_at: now() });
    refreshCounts(db, storeSlug);
    return { method: 'bulk', empty: true };
  }

  const resp = await fetchImpl(url, { signal: AbortSignal.timeout(120000) });
  if (!resp.ok) throw new Error(`Failed to download bulk JSONL: HTTP ${resp.status}`);
  const text = await resp.text();

  const products = parseBulkJsonl(text);
  for (const product of products) {
    upsertProduct(db, storeSlug, product);
  }

  upsertSyncState(db, storeSlug, { last_sync_at: now() });
  refreshCounts(db, storeSlug);
  return { method: 'bulk' };
}

// ── Incremental sync via cursor paging ────────────────────────────────────────

const INC_QUERY = `
  query($cursor: String, $filter: String) {
    products(first: 250, after: $cursor, query: $filter) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id handle title status vendor updatedAt
          featuredImage { url }
          variants(first: 100) { edges { node { sku } } }
          metafields(first: 30) { edges { node { namespace key value } } }
        }
      }
    }
  }
`;

function flattenProduct(node) {
  return {
    ...node,
    _variants: (node.variants?.edges || []).map((e) => e.node),
    _metafields: (node.metafields?.edges || []).map((e) => e.node),
    _images: [],
  };
}

export async function runIncrementalSync(db, storeSlug, store, since, fetchImpl) {
  const filter = since ? `updated_at:>'${since}'` : '';
  let cursor = null;
  let count = 0;

  while (true) {
    let result;
    let retries = 0;
    while (true) {
      try {
        result = await gql(db, store, INC_QUERY, { cursor, filter }, fetchImpl);
        break;
      } catch (err) {
        if (err?.code !== 'THROTTLED' || retries >= 5) throw err;
        retries++;
        await sleep(err.retryAfterMs || 1000);
      }
    }
    const products = result.data.products;
    if (!products) break;

    for (const edge of products.edges || []) {
      upsertProduct(db, storeSlug, flattenProduct(edge.node));
      count++;
    }

    if (!products.pageInfo?.hasNextPage) break;
    cursor = products.pageInfo.endCursor;
    const wait = throttleWaitMs(result.throttle, result.requestedQueryCost);
    if (wait) await sleep(wait);
  }

  upsertSyncState(db, storeSlug, { last_sync_at: now() });
  refreshCounts(db, storeSlug);
  return count;
}

// ── Public sync API ───────────────────────────────────────────────────────────

const runningSyncs = new Set();

/**
 * Run sync for a store.
 * Returns the promise so callers (tests) can await it.
 * Routes use triggerSyncBackground for fire-and-forget behaviour.
 */
export async function syncStore(db, storeSlug, { fetchImpl = fetch, force = false } = {}) {
  const store = getStore(db, storeSlug);
  if (!store?.shopify_domain || !shopifyConfigured(store)) {
    throw new Error(`Store "${storeSlug}" is not connected to Shopify`);
  }

  const state = getSyncState(db, storeSlug);
  const lastSync = state?.last_sync_at || '';
  const isFirstSync = !lastSync;

  if (!force && !isFirstSync) {
    const ageMs = Date.now() - new Date(lastSync).getTime();
    if (ageMs < 15 * 60 * 1000) return { skipped: true, last_sync_at: lastSync };
  }

  if (isFirstSync) {
    await runFullSync(db, storeSlug, store, fetchImpl);
  } else {
    await runIncrementalSync(db, storeSlug, store, lastSync, fetchImpl);
  }

  return { ok: true, first_sync: isFirstSync, last_sync_at: now() };
}

/**
 * Fire-and-forget sync for the route layer.
 * Returns immediately with { status }.
 */
export function triggerSyncBackground(db, storeSlug, { fetchImpl = fetch } = {}) {
  if (runningSyncs.has(storeSlug)) return { status: 'already_running' };

  const store = getStore(db, storeSlug);
  if (!store?.shopify_domain || !shopifyConfigured(store)) {
    return { status: 'not_connected' };
  }

  const state = getSyncState(db, storeSlug);
  const lastSync = state?.last_sync_at || '';
  const isFirstSync = !lastSync;

  runningSyncs.add(storeSlug);
  const p = (isFirstSync
    ? runFullSync(db, storeSlug, store, fetchImpl)
    : runIncrementalSync(db, storeSlug, store, lastSync, fetchImpl)
  ).catch((err) => {
    upsertSyncState(db, storeSlug, { sync_error: String(err.message || err).slice(0, 500) });
    console.warn(`[lookup] sync error for ${storeSlug}:`, err.message);
  }).finally(() => {
    runningSyncs.delete(storeSlug);
  });

  void p;
  return { status: 'started', first_sync: isFirstSync };
}

export function isSyncing(storeSlug) {
  return runningSyncs.has(storeSlug);
}

// ── Push hook: called after importv2 Shopify push ─────────────────────────────

/**
 * Called immediately after a successful Shopify push so the new product
 * appears in the index without waiting for the next background sync.
 */
export function upsertFromPush(db, { store_slug, shopify_product_id, handle, title, supplier_url, offer_id, skus, image_url, vendor }) {
  if (!store_slug || !shopify_product_id) return;
  const numericId = String(shopify_product_id).replace(/\D/g, '');
  if (!numericId) return;

  let resolvedSupplier = supplier_url || '';
  let resolvedOffer = offer_id || '';

  if (is1688Value(resolvedSupplier)) {
    resolvedSupplier = normalize1688Url(resolvedSupplier);
    resolvedOffer = resolvedOffer || extractOfferId(resolvedSupplier);
  } else {
    resolvedSupplier = '';
    resolvedOffer = '';
  }

  try {
    db.prepare(
      `INSERT INTO product_link_index
         (store_slug, shopify_product_id, handle, title, status, image_url, vendor,
          supplier_url, offer_id, source_url, skus, shopify_updated_at, indexed_at)
       VALUES (?, ?, ?, ?, 'DRAFT', ?, ?, ?, ?, '', ?, ?, ?)
       ON CONFLICT(store_slug, shopify_product_id) DO UPDATE SET
         handle = excluded.handle,
         title = excluded.title,
         status = 'DRAFT',
         image_url = CASE WHEN excluded.image_url != '' THEN excluded.image_url ELSE image_url END,
         vendor = excluded.vendor,
         supplier_url = CASE WHEN excluded.supplier_url != '' THEN excluded.supplier_url ELSE supplier_url END,
         offer_id = CASE WHEN excluded.offer_id != '' THEN excluded.offer_id ELSE offer_id END,
         skus = excluded.skus,
         shopify_updated_at = excluded.shopify_updated_at,
         indexed_at = excluded.indexed_at`,
    ).run(
      store_slug,
      numericId,
      handle || '',
      title || '',
      image_url || '',
      vendor || '',
      resolvedSupplier,
      resolvedOffer,
      skus || '',
      now(),
      now(),
    );
  } catch (err) {
    console.warn('[lookup] upsertFromPush failed:', err.message);
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
