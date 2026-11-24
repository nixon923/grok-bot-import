/**
 * S11 — Shopify push: media queue, sizes, taxonomy leaf, source_url, variant thumbs.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, updateStore } from '../server/db.js';
import { initCrypto } from '../server/crypto.js';
import { pushV2Job, resetStoreQueues, _test } from '../server/importv2/shopifyPush.js';
import { resolveTaxonomyGid } from '../server/importv2/categories.js';
import { sortVariantsCanonical } from '../server/importv2/variantSort.js';

const { buildProductSetInput, buildReviewMediaQueue, mediaTokenFromReference } = _test;

function freshDb() {
  if (!process.env.APP_SECRET) process.env.APP_SECRET = 's11-shopify-test';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-s11-'));
  const db = openDatabase({ dataDir: dir });
  return { db, dir };
}

function cleanup(db, dir) {
  try { if (db) db.close(); } catch {}
  try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function insertJob(db, id, payload) {
  db.prepare(`
    INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
    VALUES (?, 'https://detail.1688.com/offer/123.html', ?, 'adler-house', 'plugin', 'processed', 'ig_s11', 'ready', ?, datetime('now'), datetime('now'))
  `).run(id, `key-${id}`, JSON.stringify(payload));
}

function ensurePushStore(db, dir) {
  initCrypto(dir);
  updateStore(db, 'adler-house', {
    shopify_domain: 'adler-house.myshopify.com',
    shopify_client_id: 'test_client_id',
    shopify_client_secret: 'test_client_secret',
    cny_per_currency: 7.1,
    market: 'US',
    currency: 'USD',
    shipping_local: 0,
    duty_pct: 0,
    vat_pct: 0,
  });
}

function withOAuthToken(fetchImpl) {
  return async (url, init) => {
    if (String(url).includes('/admin/oauth/access_token')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ access_token: 'shpat_test', expires_in: 86399 }),
      };
    }
    return fetchImpl(url, init);
  };
}

describe('S11 taxonomy leaf', () => {
  it('bomber jacket refines women-outerwear to Bomber Jackets leaf', () => {
    const gid = resolveTaxonomyGid('women-outerwear', {
      title: 'Women Leather Bomber Jacket',
      keyword: 'bomber',
    });
    assert.equal(gid, 'gid://shopify/TaxonomyCategory/aa-1-10-2-2');
  });
});

describe('S11 size order', () => {
  it('sorts sizes XS, S, M, L within colour', () => {
    const sorted = sortVariantsCanonical([
      { color: 'Black', size: 'M' },
      { color: 'Black', size: 'L' },
      { color: 'Black', size: 'XS' },
      { color: 'Black', size: 'S' },
    ]);
    assert.deepEqual(sorted.map((v) => v.size), ['XS', 'S', 'M', 'L']);
  });
});

describe('S11 productSet shape', () => {
  const store = { market: 'US', currency: 'USD', cny_per_currency: 7.1, shipping_local: 0, duty_pct: 0, vat_pct: 0 };
  const bomberPayload = {
    url: 'https://detail.1688.com/offer/733419122555.html',
    cost_cny: 120,
    tags: ['WOMEN', 'OUTERWEAR'],
    _colourRenames: { Coffee: 'Brown' },
    copy: { title: 'Leather Bomber', seo_title: 'Bomber SEO', brand_name: 'Elara', product_type: 'WOMEN>CLOTHING', description_html: '<p>desc</p>' },
    shopifyOptions: [
      { name: 'Color', values: [{ value: 'Black' }, { value: 'Coffee' }, { value: 'Orange' }] },
      { name: 'Size', values: [{ value: 'M' }, { value: 'L' }, { value: 'XS' }, { value: 'S' }] },
    ],
    variantCombinations: [
      { optionValues: ['Black', 'M'], skuId: '1' },
      { optionValues: ['Black', 'L'], skuId: '2' },
      { optionValues: ['Coffee', 'XS'], skuId: '3' },
      { optionValues: ['Orange', 'S'], skuId: '4' },
    ],
  };

  it('omits productType and sets custom.source_url', () => {
    const { input } = buildProductSetInput(bomberPayload, { category: 'women-outerwear' }, bomberPayload.copy, 'off_s11', 'Color', 'Size', store);
    assert.ok(!('productType' in input));
    const src = input.metafields.find((m) => m.namespace === 'custom' && m.key === 'source_url');
    assert.ok(src);
    assert.equal(src.value, bomberPayload.url);
  });

  it('size option values are canonical', () => {
    const { input } = buildProductSetInput(bomberPayload, {}, bomberPayload.copy, 'off_s11', 'Color', 'Size', store);
    const sizeOpt = input.productOptions.find((o) => o.name === 'Size');
    assert.deepEqual(sizeOpt.values.map((v) => v.name), ['XS', 'S', 'M', 'L']);
  });
});

describe('S11 review media queue', () => {
  it('orders the review panel, then any file-only leftovers; parses /m/ token', () => {
    const queue = buildReviewMediaQueue({
      image_pipeline: {
        gallery: [
          { id: 'hero', file: '/tmp/hero.jpg', url: '/m/hero' },
          { id: 'shot2', file: '/tmp/shot2.jpg' },
        ],
      },
      generated_images: [
        { url: '/m/gen_black', colour: 'Black', type: 'generated' },
        { url: '/m/gen_brown', colour: 'Brown', type: 'generated' },
      ],
    });
    assert.equal(queue.length, 4);
    assert.equal(queue[0].colour, 'Black');
    assert.equal(queue[1].colour, 'Brown');
    assert.equal(queue[2].trackId, 'hero');
    assert.equal(queue[3].trackId, 'shot2');
    assert.equal(mediaTokenFromReference({ url: '/m/gen_black' }), 'gen_black');
  });
});

describe('S11 push uploads generated + links variants', () => {
  let db, dir;

  before(() => {
    ({ db, dir } = freshDb());
    ensurePushStore(db, dir);
    const mediaPath = path.join(dir, 'media');
    fs.mkdirSync(mediaPath, { recursive: true });
    for (const t of ['hero', 'gen_black', 'gen_brown']) {
      fs.writeFileSync(path.join(mediaPath, `${t}.jpg`), `fake-${t}`);
    }
  });
  after(() => { cleanup(db, dir); resetStoreQueues(); });

  it('staged uploads per Review item and calls productVariantAppendMedia', async () => {
    const stages = [];
    let appendCalled = false;
    let appendPayload = null;

    const payload = {
      offer_id: 'off_bomber',
      url: 'https://detail.1688.com/offer/99.html',
      cost_cny: 80,
      tags: ['WOMEN', 'CLOTHING'],
      _colourRenames: { Coffee: 'Brown' },
      copy: { title: 'Bomber', seo_title: 'Bomber SEO', brand_name: 'Elara', description_html: '<p>x</p>' },
      stage1: { category: 'women-outerwear', keyword_phrase: 'leather bomber jacket' },
      suggested_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2',
      image_pipeline: {
        gallery: [{ id: 'hero', file: path.join(dir, 'media', 'hero.jpg'), url: '/m/hero' }],
      },
      generated_images: [
        { url: '/m/gen_black', colour: 'Black', type: 'generated' },
        { url: '/m/gen_brown', colour: 'Brown', type: 'generated' },
      ],
      shopifyOptions: [
        { name: 'Color', values: [{ value: 'Black' }, { value: 'Coffee' }] },
        { name: 'Size', values: [{ value: 'S' }, { value: 'M' }] },
      ],
      variantCombinations: [
        { optionValues: ['Black', 'S'], skuId: 'a' },
        { optionValues: ['Black', 'M'], skuId: 'b' },
        { optionValues: ['Coffee', 'S'], skuId: 'c' },
      ],
    };
    insertJob(db, 'ij_s11', payload);

    let mediaCounter = 0;
    const mockFetch = async (url, init) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      const parsed = JSON.parse(body || '{}');
      if (parsed.query?.includes('checkOfferExists')) {
        return { ok: true, text: async () => JSON.stringify({ data: { products: { nodes: [] } } }) };
      }
      if (parsed.query?.includes('metafieldDefinitionCreate')) {
        return { ok: true, text: async () => JSON.stringify({ data: { metafieldDefinitionCreate: { userErrors: [] } } }) };
      }
      if (parsed.query?.includes('productSet')) {
        return {
          ok: true,
          text: async () => JSON.stringify({
            data: {
              productSet: {
                product: {
                  id: 'gid://shopify/Product/s11',
                  handle: 'bomber',
                  variants: {
                    nodes: [
                      { id: 'gid://shopify/ProductVariant/1', sku: 'off_bomber-a', selectedOptions: [{ name: 'Color', value: 'Black' }, { name: 'Size', value: 'S' }] },
                      { id: 'gid://shopify/ProductVariant/2', sku: 'off_bomber-b', selectedOptions: [{ name: 'Color', value: 'Black' }, { name: 'Size', value: 'M' }] },
                      { id: 'gid://shopify/ProductVariant/3', sku: 'off_bomber-c', selectedOptions: [{ name: 'Color', value: 'Brown' }, { name: 'Size', value: 'S' }] },
                    ],
                  },
                },
                userErrors: [],
              },
            },
          }),
        };
      }
      if (parsed.query?.includes('productCategorySuggestions')) {
        return {
          ok: true,
          text: async () => JSON.stringify({
            data: {
              productCategorySuggestions: {
                productCategorySuggestions: [{
                  productCategory: {
                    productTaxonomyNode: {
                      id: 'gid://shopify/TaxonomyCategory/aa-1-10-2-2',
                      fullName: 'Apparel & Accessories > Clothing > Outerwear > Coats & Jackets > Bomber Jackets',
                    },
                  },
                }],
              },
            },
          }),
        };
      }
      if (parsed.query?.includes('productUpdateTaxonomy')) {
        return { ok: true, text: async () => JSON.stringify({ data: { productUpdate: { product: { id: 'x' }, userErrors: [] } } }) };
      }
      if (parsed.query?.includes('stagedUploadsCreate')) {
        stages.push(parsed.variables?.input?.[0]?.filename);
        return {
          ok: true,
          text: async () => JSON.stringify({
            data: {
              stagedUploadsCreate: {
                stagedTargets: [{ url: 'https://s3.test/upload', resourceUrl: 'https://cdn.test/img.jpg', parameters: [] }],
                userErrors: [],
              },
            },
          }),
        };
      }
      if (typeof url === 'string' && url.includes('s3.test')) {
        return { ok: true, text: async () => '' };
      }
      if (parsed.query?.includes('productCreateMedia')) {
        mediaCounter += 1;
        return {
          ok: true,
          text: async () => JSON.stringify({
            data: { productCreateMedia: { media: [{ id: `gid://shopify/MediaImage/${mediaCounter}` }], mediaUserErrors: [] } },
          }),
        };
      }
      if (parsed.query?.includes('productVariantAppendMedia')) {
        appendCalled = true;
        appendPayload = parsed.variables;
        return { ok: true, text: async () => JSON.stringify({ data: { productVariantAppendMedia: { productVariants: [], userErrors: [] } } }) };
      }
      if (parsed.query?.includes('readProductBack') || parsed.query?.includes('mediaStatus')) {
        return {
          ok: true,
          text: async () => JSON.stringify({
            data: {
              product: {
                id: 'gid://shopify/Product/s11',
                handle: 'bomber',
                status: 'DRAFT',
                seo: { title: 'Bomber SEO' },
                variants: {
                  nodes: [
                    { id: '1', sku: 'off_bomber-a' },
                    { id: '2', sku: 'off_bomber-b' },
                    { id: '3', sku: 'off_bomber-c' },
                  ],
                },
                media: {
                  nodes: [
                    { id: 'gid://shopify/MediaImage/1', status: 'READY', mediaContentType: 'IMAGE' },
                    { id: 'gid://shopify/MediaImage/2', status: 'READY', mediaContentType: 'IMAGE' },
                    { id: 'gid://shopify/MediaImage/3', status: 'READY', mediaContentType: 'IMAGE' },
                  ],
                },
              },
            },
          }),
        };
      }
      return { ok: true, text: async () => JSON.stringify({ data: {} }) };
    };

    const result = await pushV2Job(db, 'ij_s11', { slug: 'adler-house' }, { mock: false, fetchImpl: withOAuthToken(mockFetch), dataDir: dir });

    assert.equal(stages.length, 3, 'hero + 2 generated images staged');
    assert.deepEqual(stages, ['gen_black.jpg', 'gen_brown.jpg', 'hero.jpg']);
    assert.ok(appendCalled, 'productVariantAppendMedia should run');
    const mediaIds = new Set((appendPayload?.variantMedia || []).flatMap((v) => v.mediaIds));
    assert.ok(mediaIds.has('gid://shopify/MediaImage/1'));
    assert.ok(mediaIds.has('gid://shopify/MediaImage/2'));
    assert.equal(result.verified, true);
  });
});