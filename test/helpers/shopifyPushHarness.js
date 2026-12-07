/**
 * Shared test harness for pushV2Job: a stateful fake Shopify Admin API that records
 * what was created, ordered, and linked. No real network calls.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, updateStore } from '../../server/db.js';
import { initCrypto } from '../../server/crypto.js';

export function freshDb(prefix = 'moar-r20-push-') {
  if (!process.env.APP_SECRET) process.env.APP_SECRET = 'r20-push-test-app-secret';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const db = openDatabase({ dataDir: dir });
  initCrypto(dir);
  updateStore(db, 'adler-house', {
    shopify_domain: 'adler-house.myshopify.com',
    shopify_client_id: 'test_client_id',
    shopify_client_secret: 'test_client_secret',
  });
  return { db, dir };
}

export function cleanup(db, dir) {
  try { db?.close(); } catch { /* closed */ }
  try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ }
}

export function insertJob(db, { id, storeSlug = 'adler-house', payload = {}, groupId = 'ig_test' }) {
  const offer = payload.offer_id || payload.spuCode;
  db.prepare(`
    INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
    VALUES (?, 'https://example.com', ?, ?, 'plugin', 'processed', ?, 'ready', ?, datetime('now'), datetime('now'))
  `).run(id, offer ? `offer:${offer}:${storeSlug}` : `key-${id}`, storeSlug, groupId, JSON.stringify(payload));
}

export function storeRow() {
  return { slug: 'adler-house', shopify_domain: 'adler-house.myshopify.com' };
}

/** Write fake JPEG bytes and return the gallery entry that points at them. */
export function galleryFile(dir, jobId, name, extra = {}) {
  const outDir = path.join(dir, 'pipeline-images', jobId);
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, name);
  fs.writeFileSync(file, `bytes-of-${name}`);
  return {
    id: name.replace(/\.jpg$/, ''),
    url: `https://cbu01.alicdn.com/${name}`,
    source_url: `https://cbu01.alicdn.com/${name}`,
    file,
    filename: name,
    pipeline_url: `/m/pipeline/${jobId}/${name}`,
    type: 'product_clean',
    view: 'product',
    hero_score: 3,
    ...extra,
  };
}

/**
 * @param {object} opts
 * @param {(input: object) => object[]} [opts.variantNodes] build variant nodes from the productSet input
 */
export function createShopifyMock() {
  const state = {
    calls: [],
    setInput: null,
    mediaBySource: new Map(), // staged filename -> media id
    mediaOrder: [],           // media ids in creation order
    appended: [],             // [{ variantId, mediaIds }]
    reordered: [],
    variants: [],
    nextMedia: 100,
  };

  function ok(data) {
    return { ok: true, status: 200, text: async () => JSON.stringify({ data }) };
  }

  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes('/admin/oauth/access_token')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ access_token: 'shpat_test_token', scope: 'write_products,read_products', expires_in: 86399 }),
      };
    }
    if (u.includes('s3.test.invalid')) return { ok: true, status: 200, text: async () => '' };
    const body = typeof init?.body === 'string' ? init.body : '';
    let parsed = {};
    try { parsed = JSON.parse(body || '{}'); } catch { /* multipart */ }
    const q = String(parsed.query || '');
    const vars = parsed.variables || {};
    if (q) state.calls.push({ name: (q.match(/(?:mutation|query)\s+(\w+)/) || [])[1] || 'anon', vars });
    // Reject queries using featuredMedia — that field does not exist on ProductVariant in this API version
    if (q.includes('featuredMedia')) {
      return { ok: false, status: 422, text: async () => JSON.stringify({ errors: [{ message: "Field 'featuredMedia' doesn't exist on type 'ProductVariant'." }] }) };
    }

    if (q.includes('checkOfferExists')) return ok({ products: { nodes: [] } });
    if (q.includes('mutation productSet')) {
      // Reject duplicate option-value combinations, mirroring Shopify's behaviour
      const inputVariants = vars.input?.variants || [];
      const optionKeys = new Set();
      for (let i = 0; i < inputVariants.length; i++) {
        const v = inputVariants[i];
        const key = (v.optionValues || []).map((o) => `${o.optionName}:${o.name}`).sort().join('|');
        if (key && optionKeys.has(key)) {
          const label = (v.optionValues || []).map((o) => o.name).join(' / ');
          return ok({
            productSet: {
              product: null,
              userErrors: [{ field: ['input', 'variants', String(i)], message: `The variant '${label}' already exists` }],
            },
          });
        }
        if (key) optionKeys.add(key);
      }
      state.setInput = vars.input;
      state.variants = inputVariants.map((v, i) => ({
        id: `gid://shopify/ProductVariant/${i + 1}`,
        sku: v.sku,
        selectedOptions: (v.optionValues || []).map((o) => ({ name: o.optionName, value: o.name })),
      }));
      return ok({
        productSet: {
          product: { id: 'gid://shopify/Product/555', handle: 'p', variants: { nodes: state.variants } },
          userErrors: [],
        },
      });
    }
    if (q.includes('stagedUploadsCreate')) {
      const filename = vars.input?.[0]?.filename || 'file.jpg';
      return ok({
        stagedUploadsCreate: {
          stagedTargets: [{ url: `https://s3.test.invalid/${filename}`, resourceUrl: `https://cdn.test.invalid/${filename}`, parameters: [] }],
          userErrors: [],
        },
      });
    }
    if (q.includes('productCreateMedia')) {
      const media = (vars.media || []).map((m) => {
        const id = `gid://shopify/MediaImage/${state.nextMedia++}`;
        state.mediaBySource.set(String(m.originalSource).split('/').pop(), id);
        state.mediaOrder.push(id);
        return { id };
      });
      return ok({ productCreateMedia: { media, mediaUserErrors: [] } });
    }
    if (q.includes('productVariantAppendMedia')) {
      state.appended.push(...(vars.variantMedia || []));
      return ok({ productVariantAppendMedia: { userErrors: [] } });
    }
    if (q.includes('productReorderMedia')) {
      state.reordered.push(vars.moves);
      return ok({ productReorderMedia: { job: { id: 'j' }, mediaUserErrors: [] } });
    }
    if (q.includes('mediaStatus')) {
      return ok({ product: { media: { nodes: state.mediaOrder.map((id) => ({ id, status: 'READY' })) } } });
    }
    if (q.includes('readProductBack')) {
      // Build a price map from the last productSet input so readback prices match what was pushed
      const pushedPrices = {};
      for (const v of (state.setInput?.variants || [])) {
        if (v.sku) pushedPrices[v.sku] = v.price ?? null;
      }
      return ok({
        product: {
          id: 'gid://shopify/Product/555',
          handle: 'p',
          status: 'DRAFT',
          seo: { title: state.setInput?.seo?.title || '' },
          variants: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: state.variants.map((v) => ({
              id: v.id,
              sku: v.sku,
              price: pushedPrices[v.sku] ?? null,
              inventoryItem: { sku: v.sku },
              selectedOptions: v.selectedOptions || [],
              // Note: featuredMedia is NOT a valid field on ProductVariant in this API version.
              // Any query containing featuredMedia must be rejected (see Part 3 fixes).
            })),
          },
          media: { nodes: state.mediaOrder.map((id) => ({ id, mediaContentType: 'IMAGE' })) },
          collections: { nodes: [] },
        },
      });
    }
    if (q.includes('selectedOptions') && q.includes('product(id: $id)')) {
      return ok({ product: { variants: { nodes: state.variants } } });
    }
    return ok({});
  };

  return { state, fetchImpl };
}
