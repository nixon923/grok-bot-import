/**
 * R25 fixes tests.
 * Covers: apply-price-to-all persistence, liveReferences scans source_galleries,
 * size 8XL, women's clothing not Pants, Adler Bay Women's Fashion synonym,
 * composioGoogleAdsAccount per-store override, weight sync to siblings.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { patchImportItem } from '../server/importv2/editItem.js';
import { applyToAllVariantGroups } from '../server/importv2/variantPricing.js';
import { liveReferences, unreferencedTokens, referencesInText } from '../server/importv2/sharedFiles.js';
import { SIZE_ORDER, shiftSizeDown, applyShiftDown } from '../server/importv2/sizeChart.js';
import { pickDeepestTaxonomySuggestion, categoryGid } from '../server/importv2/categories.js';
import { addProductToCollections, clearCollectionCache } from '../server/importv2/shopifyCollections.js';
import { composioGoogleAdsAccount, DEFAULT_GOOGLEADS_COMPOSIO_ACCOUNT } from '../server/ads/composioMcp.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r25-'));
  return openDatabase({ dataDir: dir });
}

function insertStore(db, slug, currency = 'USD') {
  const now = new Date().toISOString();
  db.prepare(`INSERT OR IGNORE INTO stores (slug, name, market, currency, shopify_domain, created_at, updated_at)
    VALUES (?, ?, 'US', ?, 'test.myshopify.com', ?, ?)`).run(slug, slug, currency, now, now);
}

function insertJob(db, { id, url_key = '1688:12345', store_slug, lane = 'check', shopify_product_id = '', payload = {} }) {
  const stamp = new Date().toISOString();
  db.prepare(`INSERT INTO intake_jobs
    (id, url, url_key, store_slug, source, stage, group_id, lane, shopify_product_id, payload_json, created_at, updated_at)
    VALUES (?, 'https://detail.1688.com/offer/12345.html', ?, ?, 'plugin', 'processed', '', ?, ?, ?, ?, ?)
  `).run(id, url_key, store_slug, lane, shopify_product_id, JSON.stringify(payload), stamp, stamp);
}

// ── 1. apply-price-to-all persists ───────────────────────────────────────────

describe('apply-price-to-all persistence', () => {
  it('applying 39.99 to all groups is not wiped by buildVariantPricing when COGS exists', () => {
    const db = makeDb();
    insertStore(db, 'adler-house');

    // Product with cost so buildVariantPricing would be triggered by old code.
    const payload = {
      cost_cny: 50,
      variant_pricing: {
        mode: 'grouped',
        currency: 'USD',
        groups: [
          { id: 'g_0', label: 'Blue', sku_ids: [], price: 44.99, compare_at: null, cost_cny: 50, weight_g: null, cogsPct: 33 },
          { id: 'g_1', label: 'Red',  sku_ids: [], price: 44.99, compare_at: null, cost_cny: 55, weight_g: null, cogsPct: 35 },
        ],
      },
      copy: { price: 44.99 },
    };
    insertJob(db, { id: 'job1', store_slug: 'adler-house', payload });

    const result = patchImportItem(db, 'job1', { variant_group_all: { price: 39.99 } });
    assert.ok(result.ok, 'patch should succeed');

    const after = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('job1');
    const p = JSON.parse(after.payload_json);
    // Both groups must have 39.99, NOT the COGS-computed price.
    for (const g of p.variant_pricing.groups) {
      assert.equal(g.price, 39.99, `group ${g.id} should have 39.99`);
    }
  });

  it('applyToAllVariantGroups caps compare-at at 50%', () => {
    const payload = {
      variant_pricing: {
        mode: 'grouped',
        currency: 'USD',
        groups: [
          { id: 'g_0', price: 44.99, compare_at: null, cost_cny: 50, weight_g: null },
          { id: 'g_1', price: 44.99, compare_at: null, cost_cny: 55, weight_g: null },
        ],
      },
    };
    const store = { currency: 'USD', shipping_local: 8.5, duty_pct: 12, vat_pct: 0, cny_per_currency: 7.2 };
    // 2× price = 89.98; cap should end in 9 → 89
    const result = applyToAllVariantGroups(payload, store, {}, { compare_at: 200 });
    assert.ok(result.ok);
    for (const g of payload.variant_pricing.groups) {
      // compare_at must not exceed 2× price
      assert.ok((g.compare_at || 0) <= g.price * 2, `compare_at ${g.compare_at} must be ≤ ${g.price * 2}`);
    }
  });
});

// ── 2. liveReferences scans source_galleries ─────────────────────────────────

describe('liveReferences with source_galleries', () => {
  it('token referenced only in source_galleries is treated as live', () => {
    const db = makeDb();
    // Insert a source_gallery that references a media token and a pipeline folder.
    const fakeToken = 'abcdef1234567890abcdef12';
    const jobIdA = 'jobA-src';
    const galleryJson = JSON.stringify({
      gallery: [{ pipeline_url: `/m/pipeline/${jobIdA}/crop.jpg`, source_url: 'https://img.1688.com/x.jpg' }],
      generated_images: [{ url: `/m/${fakeToken}` }],
    });
    db.prepare(`INSERT INTO source_galleries (listing_source_key, gallery_json, rev, updated_by_job_id, updated_at)
      VALUES ('1688:12345', ?, 1, ?, ?)`).run(galleryJson, jobIdA, new Date().toISOString());

    // liveReferences for jobA should find the pipeline file and the token via source_galleries.
    const { files, tokens: usedTokens } = liveReferences(db, jobIdA, [fakeToken]);
    assert.ok(files.has('crop.jpg'), 'pipeline crop.jpg should be referenced via source_galleries');
    assert.ok(usedTokens.has(fakeToken), 'media token should be referenced via source_galleries');
  });

  it('unreferencedTokens excludes tokens still in source_galleries', () => {
    const db = makeDb();
    const token = 'deadbeef00112233deadbeef';
    const jobId = 'jobB-src';
    const galleryJson = JSON.stringify({ generated_images: [{ url: `/m/${token}` }] });
    db.prepare(`INSERT INTO source_galleries (listing_source_key, gallery_json, rev, updated_by_job_id, updated_at)
      VALUES ('1688:99999', ?, 1, ?, ?)`).run(galleryJson, jobId, new Date().toISOString());

    const unref = unreferencedTokens(db, jobId, [token]);
    assert.ok(!unref.includes(token), 'token still in source_galleries should NOT be in unreferenced list');
  });

  it('token only in deleted job (no source_gallery) is unreferenced', () => {
    const db = makeDb();
    const token = 'cafe12340000000000000000';
    const unref = unreferencedTokens(db, 'gone-job', [token]);
    assert.ok(unref.includes(token), 'token with no references should be unreferenced');
  });
});

// ── 3. Size 8XL ──────────────────────────────────────────────────────────────

describe('size 8XL support', () => {
  it('SIZE_ORDER includes up to 8XL', () => {
    assert.ok(SIZE_ORDER.includes('6XL'), '6XL in SIZE_ORDER');
    assert.ok(SIZE_ORDER.includes('7XL'), '7XL in SIZE_ORDER');
    assert.ok(SIZE_ORDER.includes('8XL'), '8XL in SIZE_ORDER');
  });

  it('shiftSizeDown works from 8XL down to 6XL', () => {
    assert.equal(shiftSizeDown('8XL', 2), '6XL');
  });

  it('applyShiftDown maps 8XL down by 1 step', () => {
    const result = applyShiftDown(['8XL', 'XL'], { sizeShiftDown1: true });
    assert.equal(result[0], '7XL');
    assert.equal(result[1], 'L');
  });

  it('applyShiftDown maps 8XL down by 3 steps', () => {
    const result = applyShiftDown(['8XL'], { sizeShiftDown3: true });
    assert.equal(result[0], '5XL');
  });
});

// ── 4. Women's clothing GIDs are correct ─────────────────────────────────────

describe('taxonomy GIDs are correct (not Pants for tops/skirts)', () => {
  it('women-bottoms GID is null — no confident single leaf', () => {
    const gid = categoryGid('women-bottoms');
    assert.equal(gid, null, 'women-bottoms must have null GID (no confident leaf)');
  });

  it('women-skirts GID is Skirts (aa-1-15)', () => {
    const gid = categoryGid('women-skirts');
    assert.ok(gid?.includes('aa-1-15'), 'women-skirts should use Skirts GID aa-1-15');
  });

  it('women-tops GID is Clothing Tops (aa-1-13), not Pants (aa-1-12)', () => {
    const gid = categoryGid('women-tops');
    assert.ok(gid?.includes('aa-1-13'), 'women-tops should use Tops GID aa-1-13');
    assert.ok(!gid?.includes('aa-1-12'), 'women-tops must not use Pants GID aa-1-12');
  });

  it('outfit-sets (aa-1-11) is NOT Pants — pickDeepestTaxonomySuggestion allows it', () => {
    // aa-1-11 is Outfit Sets, not Pants. Should not be blocked by the Pants filter.
    const outfitSetsSuggestion = [{
      productCategory: { productTaxonomyNode: { id: 'gid://shopify/TaxonomyCategory/aa-1-11' } },
    }];
    const result = pickDeepestTaxonomySuggestion(outfitSetsSuggestion, 'gid://shopify/TaxonomyCategory/aa-1-11');
    assert.ok(String(result || '').includes('aa-1-11'), 'aa-1-11 (Outfit Sets) should be accepted when fallback is aa-1-11');
  });

  it('pickDeepestTaxonomySuggestion does not pick Pants (aa-1-12) from a Tops fallback', () => {
    const pantsSuggestion = [{
      productCategory: { productTaxonomyNode: { id: 'gid://shopify/TaxonomyCategory/aa-1-12' } },
    }];
    // Fallback is Tops (aa-1-13), not Pants.
    const result = pickDeepestTaxonomySuggestion(pantsSuggestion, 'gid://shopify/TaxonomyCategory/aa-1-13');
    assert.ok(!String(result || '').includes('aa-1-12'), 'must not promote to Pants from Tops fallback');
  });

  it('pickDeepestTaxonomySuggestion DOES pick Pants leaf when fallback is already Pants', () => {
    const pantsLeafSuggestion = [{
      productCategory: { productTaxonomyNode: { id: 'gid://shopify/TaxonomyCategory/aa-1-12-4' } },
    }];
    // Fallback is Pants (aa-1-12), so a deeper pants leaf is fine.
    const result = pickDeepestTaxonomySuggestion(pantsLeafSuggestion, 'gid://shopify/TaxonomyCategory/aa-1-12');
    assert.ok(String(result || '').includes('aa-1-12'), 'should accept deeper Pants leaf when fallback is Pants');
  });
});

// ── 5. Adler Bay Women's Fashion collection ──────────────────────────────────

describe('Adler Bay Women\'s Fashion collection matching', () => {
  it('women + clothing product matches "Women\'s Fashion" collection via clothing→fashion synonym', async () => {
    clearCollectionCache();
    const mockCollections = [{ id: 'gid://shopify/Collection/1', title: "Women's Fashion", handle: 'womens-fashion' }];
    const gqlFn = async () => ({
      data: { collections: { pageInfo: { hasNextPage: false }, nodes: mockCollections } },
    });
    const { added } = await addProductToCollections(gqlFn, 'adler-bay', 'gid://shopify/Product/999', {
      categoryTokens: ['women', 'clothing'],
    });
    assert.ok(added.includes('gid://shopify/Collection/1'), "women+clothing should match Women's Fashion");
  });

  it('unrelated product does not match "Women\'s Fashion"', async () => {
    clearCollectionCache();
    const mockCollections = [{ id: 'gid://shopify/Collection/1', title: "Women's Fashion", handle: 'womens-fashion' }];
    const gqlFn = async () => ({
      data: { collections: { pageInfo: { hasNextPage: false }, nodes: mockCollections } },
    });
    const { added } = await addProductToCollections(gqlFn, 'adler-bay', 'gid://shopify/Product/888', {
      categoryTokens: ['home', 'cushions'],
    });
    assert.ok(!added.includes('gid://shopify/Collection/1'), 'home+cushions should not match Women\'s Fashion');
  });
});

// ── 6. Composio per-store account ────────────────────────────────────────────

describe('composioGoogleAdsAccount per-store override', () => {
  it('returns default when no override', () => {
    const result = composioGoogleAdsAccount();
    assert.equal(result, DEFAULT_GOOGLEADS_COMPOSIO_ACCOUNT);
  });

  it('returns override when provided', () => {
    const result = composioGoogleAdsAccount('googleads_chest-damped');
    assert.equal(result, 'googleads_chest-damped');
  });

  it('returns default when override is empty string', () => {
    const result = composioGoogleAdsAccount('');
    assert.equal(result, DEFAULT_GOOGLEADS_COMPOSIO_ACCOUNT);
  });
});

// ── 7. Weight syncs to siblings, price does not ──────────────────────────────

describe('weight syncs to siblings; prices stay unique', () => {
  it('saving weight_g on job A updates sibling job B weight but not price', () => {
    const db = makeDb();
    insertStore(db, 'adler-house');
    insertStore(db, 'adler-bay');

    const sharedPayload = {
      cost_cny: 0,
      weight_g: 300,
      copy: { price: '44.99', sale_price: '44.99' },
    };
    const payloadB = { ...sharedPayload, copy: { price: '39.99', sale_price: '39.99' } };
    insertJob(db, { id: 'wA', url_key: '1688:77777', store_slug: 'adler-house', payload: sharedPayload });
    insertJob(db, { id: 'wB', url_key: '1688:77777', store_slug: 'adler-bay',   payload: payloadB });

    patchImportItem(db, 'wA', { weight_g: 500 });

    const afterB = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('wB').payload_json);
    assert.equal(afterB.weight_g, 500, 'sibling should get updated weight');
    assert.equal(String(afterB.copy?.price || afterB.copy?.sale_price || ''), '39.99', 'sibling price should be unchanged');
  });
});
