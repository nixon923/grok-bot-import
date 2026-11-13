// Ads dashboard actions: Set to Draft (Shopify REST) and Exclude/Include
// (Shopify metafield mm-google-shopping.custom_label_N). See spec §8.
// Hard rules: setDraft hard-codes 'draft' and takes no status argument; the
// metafield is never deleted — include writes the value "include".
import { getStore } from '../db.js';
import { shopifyAdminFetch } from '../shopifyAuth.js';
import { adsMockEnabled, mockFetch } from './mock.js';
import { ADS_API_VERSION, makeGraphql } from './shopify.js';
import { getAccount } from './sync.js';

const DRAFT_CONCURRENCY = 4;
const METAFIELD_BATCH = 25;

function nowIso() {
  return new Date().toISOString();
}

function logAction(db, slug, productId, action, { dryRun = false, ok = false, detail = '' } = {}) {
  db.prepare(
    `INSERT INTO ads_actions (store_slug, product_id, action, dry_run, ok, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(slug, String(productId), action, dryRun ? 1 : 0, ok ? 1 : 0, detail, nowIso());
}

function pickFetch(fetchImpl) {
  if (fetchImpl) return { doFetch: fetchImpl, mock: adsMockEnabled() };
  const mock = adsMockEnabled();
  return { doFetch: mock ? mockFetch : fetch, mock };
}

function shopDomain(store, mock) {
  if (mock) return `${store?.slug || 'mock-shop'}.mock.myshopify.com`;
  return String(store?.shopify_domain || store?.shop_domain || '').trim();
}

// Set products to Draft. The status is hard-coded here on purpose.
export async function setDraft(db, slug, ids, { fetchImpl } = {}) {
  const { doFetch, mock } = pickFetch(fetchImpl);
  const store = getStore(db, slug) || { slug };
  const domain = shopDomain(store, mock);
  const queue = [...new Set(ids.map((id) => String(id)))];
  const results = [];

  async function worker() {
    for (;;) {
      const productId = queue.shift();
      if (productId == null) return;
      try {
        const url = `https://${domain}/admin/api/${ADS_API_VERSION}/products/${productId}.json`;
        const init = {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ product: { id: Number(productId), status: 'draft' } }),
        };
        const response = mock ? await doFetch(url, init) : await shopifyAdminFetch(db, store, url, init, { fetchImpl: doFetch });
        if (!response.ok) throw new Error(`Shopify ${response.status}`);
        db.prepare(`UPDATE ads_products SET status = 'DRAFT', updated_at = ? WHERE store_slug = ? AND product_id = ?`)
          .run(nowIso(), slug, productId);
        logAction(db, slug, productId, 'draft', { ok: true });
        results.push({ product_id: productId, ok: true });
      } catch (error) {
        const detail = error?.message || 'Draft failed';
        logAction(db, slug, productId, 'draft', { ok: false, detail });
        results.push({ product_id: productId, ok: false, error: detail });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(DRAFT_CONCURRENCY, queue.length || 1) }, worker));
  return results;
}

const METAFIELDS_SET = `
mutation AdsExclude($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) {
    metafields { key value }
    userErrors { field message }
  }
}`;

// Exclude or include products from Google campaigns through the shopping label
// metafield. A dry run never touches the network: it reports what would change.
export async function setExcluded(db, slug, ids, { excluded, dryRun = false, fetchImpl } = {}) {
  const { doFetch, mock } = pickFetch(fetchImpl);
  const store = getStore(db, slug) || { slug };
  const account = getAccount(db, slug) || {};
  const index = account.exclude_label_index ?? 4;
  const key = `custom_label_${index}`;
  const excludeValue = account.exclude_label_value || 'exclude';
  const nextValue = excluded ? excludeValue : 'include';
  const unique = [...new Set(ids.map((id) => String(id)))];

  const snapshots = new Map(
    db.prepare(`SELECT product_id, title, image_url, excluded FROM ads_products WHERE store_slug = ?`).all(slug)
      .map((row) => [row.product_id, row]),
  );
  const preview = unique.map((productId) => {
    const snap = snapshots.get(productId);
    return {
      product_id: productId,
      title: snap?.title || `Product ${productId}`,
      image_url: snap?.image_url || '',
      current: snap?.excluded ? excludeValue : '—',
      next: nextValue,
    };
  });

  if (dryRun) {
    for (const row of preview) logAction(db, slug, row.product_id, excluded ? 'exclude' : 'include', { dryRun: true, ok: true });
    return {
      dry_run: true,
      namespace: 'mm-google-shopping',
      key,
      value: nextValue,
      rows: preview,
      note: 'The Google channel syncs labels to Merchant Center in hours, up to about 1-2 days. To stop spend now, use Set to Draft.',
    };
  }

  const graphql = makeGraphql(db, store, { fetchImpl: doFetch, mock });
  const results = [];
  for (let at = 0; at < unique.length; at += METAFIELD_BATCH) {
    const batch = unique.slice(at, at + METAFIELD_BATCH);
    try {
      const data = await graphql(METAFIELDS_SET, {
        metafields: batch.map((productId) => ({
          ownerId: `gid://shopify/Product/${productId}`,
          namespace: 'mm-google-shopping',
          key,
          type: 'single_line_text_field',
          value: nextValue,
        })),
      });
      const errors = data.metafieldsSet?.userErrors || [];
      if (errors.length) throw new Error(errors[0]?.message || 'metafieldsSet failed');
      const stamp = nowIso();
      for (const productId of batch) {
        db.prepare(`UPDATE ads_products SET excluded = ?, updated_at = ? WHERE store_slug = ? AND product_id = ?`)
          .run(excluded ? 1 : 0, stamp, slug, productId);
        logAction(db, slug, productId, excluded ? 'exclude' : 'include', { ok: true });
        results.push({ product_id: productId, ok: true });
      }
    } catch (error) {
      const detail = error?.message || 'Exclude failed';
      for (const productId of batch) {
        logAction(db, slug, productId, excluded ? 'exclude' : 'include', { ok: false, detail });
        results.push({ product_id: productId, ok: false, error: detail });
      }
    }
  }
  return { dry_run: false, key, value: nextValue, results };
}
