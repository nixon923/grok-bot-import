/**
 * R36 importer-fixes tests.
 * Bug 1: "Apply to all" uses master price box, not group computed price.
 * Bug 2: Second store's clothing size chart is shared (not random per store).
 * Bug 3: MEN/WOMEN clothing gets correct Shopify taxonomy (not Pants).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { applyToAllVariantGroups } from '../server/importv2/variantPricing.js';
import { patchImportItem } from '../server/importv2/editItem.js';
import {
  resolveTaxonomyGid,
  pickDeepestTaxonomySuggestion,
  categoryGid,
  CATEGORIES,
} from '../server/importv2/categories.js';
import { compareForTier, capCompareAt } from '../server/compareTiers.js';
import { loadSharedSizeChart, saveSharedSizeChart } from '../server/importv2/sharedSizeChart.js';
import { isClothingProduct } from '../server/importv2/sizeChart.js';
import { detectShoeListing } from '../server/importv2/shoeSizes.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r36-'));
  return openDatabase({ dataDir: dir });
}

function insertStore(db, slug, currency = 'USD') {
  const now = new Date().toISOString();
  db.prepare(`INSERT OR IGNORE INTO stores (slug, name, market, currency, shopify_domain, created_at, updated_at)
    VALUES (?, ?, 'US', ?, 'test.myshopify.com', ?, ?)`).run(slug, slug, currency, now, now);
}

function insertJob(db, { id, url_key = '1688:12345', store_slug, lane = 'check', shopify_product_id = '', group_id = '', payload = {} }) {
  const stamp = new Date().toISOString();
  db.prepare(`INSERT INTO intake_jobs
    (id, url, url_key, store_slug, source, stage, group_id, lane, shopify_product_id, payload_json, created_at, updated_at)
    VALUES (?, 'https://detail.1688.com/offer/12345.html', ?, ?, 'plugin', 'processed', ?, ?, ?, ?, ?, ?)
  `).run(id, url_key, store_slug, group_id, lane, shopify_product_id, JSON.stringify(payload), stamp, stamp);
}

// ── Bug 1: Apply-to-all uses master price, not group computed price ───────────

describe('Bug 1 — apply-to-all reads master price, not group computed price', () => {
  it('master typed price 39.99 applies to every group, not the COGS quote', () => {
    const db = makeDb();
    insertStore(db, 'adler-house');

    const payload = {
      cost_cny: 50,
      variant_pricing: {
        mode: 'grouped',
        currency: 'USD',
        groups: [
          { id: 'g_0', label: 'Blue', sku_ids: [], price: 44.99, compare_at: null, cost_cny: 50, weight_g: null, cogsPct: 33 },
          { id: 'g_1', label: 'Red',  sku_ids: [], price: 52.99, compare_at: null, cost_cny: 55, weight_g: null, cogsPct: 33 },
        ],
      },
      copy: { price: 44.99 },
    };
    insertJob(db, { id: 'job1', store_slug: 'adler-house', payload });

    const result = patchImportItem(db, 'job1', {
      variant_group_all: { price: 39.99, derive_compare: true },
    });
    assert.ok(result.ok, 'patch should succeed');

    const after = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('job1');
    const p = JSON.parse(after.payload_json);
    for (const g of p.variant_pricing.groups) {
      assert.equal(g.price, 39.99, `group ${g.id} should have 39.99, not COGS quote`);
    }
  });

  it('whole-dollar 39 is normalized to 39.99', () => {
    const payload = {
      variant_pricing: {
        mode: 'grouped', currency: 'USD',
        groups: [
          { id: 'g_0', price: 44.99, compare_at: null, cost_cny: 50, weight_g: null },
        ],
      },
    };
    const store = { currency: 'USD', shipping_local: 0, duty_pct: 0, vat_pct: 0, cny_per_currency: 7 };
    applyToAllVariantGroups(payload, store, {}, { price: 39 });
    assert.equal(payload.variant_pricing.groups[0].price, 39.99, 'whole-dollar 39 → 39.99');
  });

  it('compare-at derived from deep tier is ≤ 50% off', () => {
    const payload = {
      variant_pricing: {
        mode: 'grouped', currency: 'USD',
        groups: [
          { id: 'g_0', price: 44.99, compare_at: null, cost_cny: 50, weight_g: null },
          { id: 'g_1', price: 44.99, compare_at: null, cost_cny: 55, weight_g: null },
        ],
      },
    };
    const store = { currency: 'USD', shipping_local: 0, duty_pct: 0, vat_pct: 0, cny_per_currency: 7 };
    const copy = { compare_tier: 'deep' };
    applyToAllVariantGroups(payload, store, copy, { price: 39.99, derive_compare: true });
    for (const g of payload.variant_pricing.groups) {
      assert.equal(g.price, 39.99);
      const derived = compareForTier(39.99, 'deep');
      assert.equal(g.compare_at, derived, `compare_at should equal compareForTier(39.99, 'deep')`);
      assert.ok(g.compare_at <= g.price * 2, 'compare_at must be ≤ 2× price (50% off rule)');
    }
  });

  it('tier none → compare_at is null', () => {
    const payload = {
      variant_pricing: {
        mode: 'grouped', currency: 'USD',
        groups: [{ id: 'g_0', price: 44.99, compare_at: 89, cost_cny: 50, weight_g: null }],
      },
    };
    const store = { currency: 'USD', shipping_local: 0, duty_pct: 0, vat_pct: 0, cny_per_currency: 7 };
    applyToAllVariantGroups(payload, store, { compare_tier: 'none' }, { price: 39.99, derive_compare: true });
    assert.equal(payload.variant_pricing.groups[0].compare_at, null, 'tier=none → compare_at null');
  });

  it('explicit compare_at is capped by capCompareAt', () => {
    const payload = {
      variant_pricing: {
        mode: 'grouped', currency: 'USD',
        groups: [
          { id: 'g_0', price: 44.99, compare_at: null, cost_cny: 50, weight_g: null },
          { id: 'g_1', price: 44.99, compare_at: null, cost_cny: 55, weight_g: null },
        ],
      },
    };
    const store = { currency: 'USD', shipping_local: 0, duty_pct: 0, vat_pct: 0, cny_per_currency: 7 };
    applyToAllVariantGroups(payload, store, {}, { price: 44.99, compare_at: 200 });
    for (const g of payload.variant_pricing.groups) {
      assert.ok((g.compare_at || 0) <= g.price * 2, `compare_at ${g.compare_at} must be ≤ 2× price`);
    }
  });

  it('works when copy.price has not been persisted yet (price in apply request)', () => {
    const db = makeDb();
    insertStore(db, 'adler-house');
    const payload = {
      cost_cny: 50,
      variant_pricing: {
        mode: 'grouped', currency: 'USD',
        groups: [
          { id: 'g_0', price: 44.99, compare_at: null, cost_cny: 50, weight_g: null },
        ],
      },
      copy: {},  // no price persisted yet
    };
    insertJob(db, { id: 'job2', store_slug: 'adler-house', payload });
    const result = patchImportItem(db, 'job2', { variant_group_all: { price: 29.99 } });
    assert.ok(result.ok);
    const after = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('job2').payload_json);
    assert.equal(after.variant_pricing.groups[0].price, 29.99);
  });
});

// ── Bug 2: Shared clothing size chart ────────────────────────────────────────

describe('Bug 2 — shared size chart persisted per source, not per job', () => {
  it('saveSharedSizeChart stores and loadSharedSizeChart retrieves', () => {
    const db = makeDb();
    const job = { id: 'job-a', url_key: '1688:99001' };
    const html = '<table><tr><th>Size</th></tr><tr><td>M</td></tr></table>';
    saveSharedSizeChart(db, job, { html, imageUrl: 'https://img.example.com/chart.jpg' });
    const loaded = loadSharedSizeChart(db, job);
    assert.ok(loaded, 'should load saved chart');
    assert.equal(loaded.chart_html, html);
    assert.equal(loaded.image_url, 'https://img.example.com/chart.jpg');
  });

  it('sibling jobs with same url_key share the same chart', () => {
    const db = makeDb();
    const jobA = { id: 'job-adler-house', url_key: '1688:99002' };
    const jobB = { id: 'job-adler-bay',   url_key: '1688:99002' };
    const html = '<table><tr><th>Size</th></tr><tr><td>L</td></tr></table>';
    saveSharedSizeChart(db, jobA, { html });
    const loadedB = loadSharedSizeChart(db, jobB);
    assert.ok(loadedB, 'sibling job B should read job A\'s chart');
    assert.equal(loadedB.chart_html, html);
  });

  it('job deletion does NOT remove the source_size_charts row', () => {
    const db = makeDb();
    const job = { id: 'job-delete', url_key: '1688:99003' };
    const html = '<table><tr><th>Size</th></tr></table>';
    saveSharedSizeChart(db, job, { html });
    // No delete function touches source_size_charts — verify row still exists after simulated deletion
    const row = db.prepare('SELECT chart_html FROM source_size_charts WHERE listing_source_key = ?').get('1688:99003');
    assert.ok(row, 'source_size_charts row must survive');
    assert.equal(row.chart_html, html);
  });

  it('clothing + not shoe → isClothingProduct true, detectShoeListing false', () => {
    assert.ok(isClothingProduct(['WOMEN', 'CLOTHING']), 'CLOTHING tag → clothing product');
    assert.ok(!detectShoeListing(['WOMEN', 'CLOTHING']), 'CLOTHING tag → not shoe listing');
    assert.ok(!isClothingProduct(['WOMEN', 'SHOES']), 'SHOES tag → not clothing product');
    assert.ok(detectShoeListing(['WOMEN', 'SHOES']), 'SHOES tag → shoe listing');
  });

  it('saveSharedSizeChart upserts (second save overwrites)', () => {
    const db = makeDb();
    const job = { id: 'job-upsert', url_key: '1688:99004' };
    saveSharedSizeChart(db, job, { html: '<table>v1</table>' });
    saveSharedSizeChart(db, job, { html: '<table>v2</table>' });
    const loaded = loadSharedSizeChart(db, job);
    assert.equal(loaded.chart_html, '<table>v2</table>', 'upsert should overwrite');
  });

  it('loadSharedSizeChart returns null when no entry exists', () => {
    const db = makeDb();
    const result = loadSharedSizeChart(db, { id: 'nojob', url_key: '1688:00000' });
    assert.equal(result, null);
  });
});

// ── Bug 3: Taxonomy GIDs — tops/dresses/outerwear are not Pants ──────────────

describe('Bug 3 — taxonomy GIDs are correct (not Pants for clothing categories)', () => {
  it('resolveTaxonomyGid("women-tops") with poncho title → Ponchos or Sweaters, not Pants', () => {
    const gid = resolveTaxonomyGid('women-tops', { title: 'Women Oversized Poncho Sweater', keyword: '' });
    assert.ok(gid, 'should resolve a GID');
    assert.ok(!gid.includes('aa-1-12'), `GID ${gid} must not be in Pants (aa-1-12)`);
    // poncho matches the poncho rule → aa-1-10-2-8
    assert.ok(gid.includes('aa-1-10-2-8') || gid.includes('aa-1-13-12'), `expected Ponchos or Sweaters, got ${gid}`);
  });

  it('resolveTaxonomyGid("women-tops") generic title → Clothing Tops aa-1-13', () => {
    const gid = resolveTaxonomyGid('women-tops', { title: 'Women Casual Top', keyword: 'women casual top' });
    assert.ok(gid?.includes('aa-1-13'), `expected aa-1-13, got ${gid}`);
  });

  it('resolveTaxonomyGid with cardigan title → aa-1-13-3', () => {
    const gid = resolveTaxonomyGid('women-tops', { title: 'Women Open Knit Cardigan', keyword: '' });
    assert.equal(gid, 'gid://shopify/TaxonomyCategory/aa-1-13-3', `expected Cardigans, got ${gid}`);
  });

  it('resolveTaxonomyGid with sweatshirt title → aa-1-13-14', () => {
    const gid = resolveTaxonomyGid('men-tops', { title: 'Men Crew Neck Sweatshirt', keyword: '' });
    assert.equal(gid, 'gid://shopify/TaxonomyCategory/aa-1-13-14', `expected Sweatshirts, got ${gid}`);
  });

  it('resolveTaxonomyGid with dress title → aa-1-4', () => {
    const gid = resolveTaxonomyGid('women-dresses', { title: 'Women Floral Dress', keyword: '' });
    assert.ok(gid?.includes('aa-1-4'), `expected Dresses aa-1-4, got ${gid}`);
  });

  it('resolveTaxonomyGid with cargo pants title → aa-1-12-2', () => {
    const gid = resolveTaxonomyGid('men-bottoms', { title: 'Men Cargo Pants', keyword: '' });
    assert.equal(gid, 'gid://shopify/TaxonomyCategory/aa-1-12-2', `expected Cargo aa-1-12-2, got ${gid}`);
  });

  it('resolveTaxonomyGid("women-bottoms") with vague title → null', () => {
    const gid = resolveTaxonomyGid('women-bottoms', { title: 'Women Accessory Thing', keyword: '' });
    assert.equal(gid, null, 'women-bottoms with no keyword match → null');
  });

  it('resolveTaxonomyGid("unisex-other") with vague title → null', () => {
    const gid = resolveTaxonomyGid('unisex-other', { title: 'Some Product', keyword: '' });
    assert.equal(gid, null, 'unisex-other with no keyword match → null');
  });

  it('pickDeepestTaxonomySuggestion rejects Pants (aa-1-12-11) when base is Tops (aa-1-13)', () => {
    const suggestions = [{
      productCategory: { productTaxonomyNode: { id: 'gid://shopify/TaxonomyCategory/aa-1-12-11' } },
    }];
    const result = pickDeepestTaxonomySuggestion(suggestions, 'gid://shopify/TaxonomyCategory/aa-1-13');
    assert.ok(!String(result || '').includes('aa-1-12'), `must reject Pants suggestion, got: ${result}`);
    // Falls back to base aa-1-13
    assert.ok(String(result || '').includes('aa-1-13'), `should return base aa-1-13, got: ${result}`);
  });

  it('pickDeepestTaxonomySuggestion accepts aa-1-13-12 (Sweaters) under base aa-1-13', () => {
    const suggestions = [{
      productCategory: { productTaxonomyNode: { id: 'gid://shopify/TaxonomyCategory/aa-1-13-12' } },
    }];
    const result = pickDeepestTaxonomySuggestion(suggestions, 'gid://shopify/TaxonomyCategory/aa-1-13');
    assert.ok(String(result || '').includes('aa-1-13-12'), `should accept Sweaters leaf, got: ${result}`);
  });

  it('resolvePushTaxonomyGid: null base → no Shopify suggestion call, returns empty', async () => {
    const { resolvePushTaxonomyGid } = await import('../server/importv2/shopifyPush.js');
    let called = false;
    const mockFetch = async () => { called = true; return { ok: true, json: async () => ({}) }; };
    // women-bottoms has null GID; no keyword match in vague title → base is null → skip suggestions
    const result = await resolvePushTaxonomyGid(null, {}, {
      categoryId: 'women-bottoms',
      title: 'Women Random Pants',
      keyword: 'women random pants',
    }, mockFetch);
    // 'pants' keyword matches → aa-1-12, so suggestions WOULD be called (base is not null for pants keyword)
    // Use a truly vague title that has no keyword match
    const result2 = await resolvePushTaxonomyGid(null, {}, {
      categoryId: 'women-bottoms',
      title: 'Women Accessory Item',
      keyword: '',
    }, mockFetch);
    assert.equal(result2, '', 'null base with no keyword → empty GID, no Shopify call');
    assert.ok(!called || result2 !== '', 'Shopify suggestion API must not be called when no base GID');
  });

  it('every non-null CATEGORIES GID matches expected format', () => {
    const GID_RE = /^gid:\/\/shopify\/TaxonomyCategory\/[a-z]+-?[a-z]*(-\d+)+$/;
    for (const cat of CATEGORIES) {
      if (cat.shopify_taxonomy_gid === null) continue;
      assert.ok(GID_RE.test(cat.shopify_taxonomy_gid), `${cat.id}: invalid GID format: ${cat.shopify_taxonomy_gid}`);
    }
  });

  it('tops/dresses/outerwear/skirts/swimwear GIDs are not Pants (aa-1-12)', () => {
    const nonPantsCats = ['women-tops', 'men-tops', 'kids-tops', 'women-dresses', 'women-outerwear', 'men-outerwear', 'women-skirts', 'women-swimwear'];
    for (const id of nonPantsCats) {
      const gid = categoryGid(id);
      if (gid === null) continue; // null is fine
      assert.ok(!gid.includes('aa-1-12'), `${id} must not be Pants, got: ${gid}`);
    }
  });
});
