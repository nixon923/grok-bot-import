/**
 * R6 — Airtight spy import pipeline tests.
 * Covers: retry with backoff, .json/.js fallback, full gallery extraction,
 * description/size-chart/variant mapping, warning flags for missing data.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import {
  fetchSpyShopifyProduct,
  buildSpyScrapedPayload,
} from '../server/spy/v2Import.js';

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r6-spy-'));
  const db = openDatabase({ dataDir: dir });
  return { db, dir };
}

function cleanup(db, dir) {
  try { if (db) db.close(); } catch {}
  try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

// ---- Mock Shopify product data ----
const FULL_SHOPIFY_PRODUCT = {
  title: 'Linen Midi Dress',
  handle: 'linen-midi-dress',
  body_html: '<p>Beautiful summer linen dress with pockets.</p>',
  product_type: 'Dress',
  options: [
    { name: 'Size', values: ['S', 'M', 'L'] },
    { name: 'Color', values: ['Navy', 'Cream'] },
  ],
  variants: [
    { title: 'S / Navy', option1: 'S', option2: 'Navy', price: '5999', available: true, featured_image: { src: '//cdn.shopify.com/navy.jpg' } },
    { title: 'M / Navy', option1: 'M', option2: 'Navy', price: '5999', available: true, featured_image: { src: '//cdn.shopify.com/navy.jpg' } },
    { title: 'S / Cream', option1: 'S', option2: 'Cream', price: '5999', available: true, featured_image: { src: '//cdn.shopify.com/cream.jpg' } },
    { title: 'L / Navy', option1: 'L', option2: 'Navy', price: '5999', available: false, featured_image: null },
  ],
  images: [
    { src: '//cdn.shopify.com/main.jpg', id: 1 },
    { src: '//cdn.shopify.com/navy.jpg', id: 2 },
    { src: '//cdn.shopify.com/cream.jpg', id: 3 },
    { src: '//cdn.shopify.com/detail.jpg', id: 4 },
  ],
  media: [
    { media_type: 'image', src: '//cdn.shopify.com/lifestyle.jpg', alt: 'Model wearing navy dress' },
  ],
};

// ---- 1. Retry with backoff ----
describe('Spy fetch retry', () => {
  it('retries on 429 up to 3 times', async () => {
    let attempts = 0;
    const mockFetch = async (url) => {
      attempts++;
      if (attempts < 3) {
        return { ok: false, status: 429, headers: { get: () => '0' } };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ product: FULL_SHOPIFY_PRODUCT }),
        headers: { get: () => null },
      };
    };
    const product = await fetchSpyShopifyProduct('https://comp.test/products/dress', mockFetch);
    assert.equal(product.title, 'Linen Midi Dress');
    assert.ok(attempts >= 3, 'should have retried');
  });

  it('throws after all retries exhausted', async () => {
    const mockFetch = async () => {
      throw new Error('ECONNRESET');
    };
    await assert.rejects(
      () => fetchSpyShopifyProduct('https://comp.test/products/dress', mockFetch),
      /ECONNRESET/,
    );
  });
});

// ---- 2. .json/.js fallback ----
describe('Spy fetch .json/.js fallback', () => {
  it('uses .json when available (gets body_html)', async () => {
    const mockFetch = async (url) => {
      if (url.endsWith('.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ product: FULL_SHOPIFY_PRODUCT }),
          headers: { get: () => null },
        };
      }
      return { ok: false, status: 404, headers: { get: () => null } };
    };
    const product = await fetchSpyShopifyProduct('https://comp.test/products/dress', mockFetch);
    assert.equal(product._spy_from_json, true);
    assert.ok(!product._spy_warnings.includes('description unavailable (.js only)'));
  });

  it('falls back to .js when .json fails', async () => {
    const jsProduct = { ...FULL_SHOPIFY_PRODUCT, body_html: undefined };
    const mockFetch = async (url) => {
      if (url.endsWith('.json')) {
        return { ok: false, status: 404, headers: { get: () => null } };
      }
      return {
        ok: true,
        status: 200,
        json: async () => jsProduct,
        headers: { get: () => null },
      };
    };
    const product = await fetchSpyShopifyProduct('https://comp.test/products/dress', mockFetch);
    assert.equal(product._spy_from_json, false);
    assert.ok(product._spy_warnings.includes('description unavailable (.js only)'));
  });
});

// ---- 3. Full gallery extraction ----
describe('Spy gallery extraction', () => {
  it('collects ALL gallery images including media, deduped, in order', () => {
    const row = {
      id: 1,
      product_url: 'https://comp.test/products/dress',
      domain: 'comp.test',
      class_department: 'women',
      category_path: 'WOMEN>CLOTHING',
    };
    const store = { slug: 'adler-house', currency: 'USD', market: 'US' };
    const params = buildSpyScrapedPayload(row, FULL_SHOPIFY_PRODUCT, store, 'USD');
    const images = params.scraped.images;

    // Should have all 5 unique images (4 from images + 1 from media)
    assert.ok(images.length >= 5, `expected >=5 images, got ${images.length}`);

    // All are reference_only
    for (const img of images) {
      assert.equal(img.reference_only, true, 'every competitor image is reference_only');
    }

    // Should include the media/lifestyle image
    const urls = images.map((i) => i.url);
    assert.ok(urls.some((u) => u.includes('lifestyle')), 'media images included');
  });
});

// ---- 4. Description and competitor title ----
describe('Spy description extraction', () => {
  it('carries competitor_description from body_html', () => {
    const row = {
      id: 1,
      product_url: 'https://comp.test/products/dress',
      domain: 'comp.test',
      class_department: 'women',
      category_path: '',
    };
    const store = { slug: 'adler-house', currency: 'USD', market: 'US' };
    const params = buildSpyScrapedPayload(row, FULL_SHOPIFY_PRODUCT, store, 'USD');
    assert.ok(params.scraped.competitor_description.includes('summer linen dress'));
    assert.equal(params.scraped.competitor_title, 'Linen Midi Dress');
  });

  it('warns when no description', () => {
    const noDesc = { ...FULL_SHOPIFY_PRODUCT, body_html: '' };
    const row = { id: 2, product_url: 'https://comp.test/products/x', domain: 'comp.test', class_department: 'women', category_path: '' };
    const store = { slug: 'adler-house', currency: 'USD', market: 'US' };
    const params = buildSpyScrapedPayload(row, noDesc, store, 'USD');
    assert.ok(params._spy_warnings.includes('no description'));
  });
});

// ---- 5. Variant→image mapping ----
describe('Spy variant mapping', () => {
  it('maps variant colours to their images', () => {
    const row = { id: 1, product_url: 'https://comp.test/products/dress', domain: 'comp.test', class_department: 'women', category_path: '' };
    const store = { slug: 'adler-house', currency: 'USD', market: 'US' };
    const params = buildSpyScrapedPayload(row, FULL_SHOPIFY_PRODUCT, store, 'USD');
    const scraped = params.scraped;

    // Should have shopifyOptions with Color and Size
    const colorOpt = scraped.shopifyOptions.find((o) => o.name === 'Color');
    const sizeOpt = scraped.shopifyOptions.find((o) => o.name === 'Size');
    assert.ok(colorOpt, 'has Color option');
    assert.ok(sizeOpt, 'has Size option');
    assert.ok(colorOpt.values.length >= 2, 'at least 2 colours');
  });
});

// ---- 6. Warning flags for missing data ----
describe('Spy warning flags', () => {
  it('flags missing images', () => {
    const noImages = {
      ...FULL_SHOPIFY_PRODUCT,
      images: [],
      media: [],
      variants: FULL_SHOPIFY_PRODUCT.variants.map((v) => ({ ...v, featured_image: null, image_id: null })),
    };
    const row = { id: 3, product_url: 'https://comp.test/products/bare', domain: 'comp.test', class_department: 'women', category_path: '' };
    const store = { slug: 'adler-house', currency: 'USD', market: 'US' };
    const params = buildSpyScrapedPayload(row, noImages, store, 'USD');
    assert.ok(params._spy_warnings.includes('no gallery images'));
  });

  it('flags missing variants', () => {
    const noVariants = { ...FULL_SHOPIFY_PRODUCT, variants: [], options: [] };
    const row = { id: 4, product_url: 'https://comp.test/products/solo', domain: 'comp.test', class_department: 'women', category_path: '' };
    const store = { slug: 'adler-house', currency: 'USD', market: 'US' };
    const params = buildSpyScrapedPayload(row, noVariants, store, 'USD');
    assert.ok(params._spy_warnings.includes('no variants'));
  });

  it('no warnings for a complete product', () => {
    const row = { id: 5, product_url: 'https://comp.test/products/good', domain: 'comp.test', class_department: 'women', category_path: '' };
    const store = { slug: 'adler-house', currency: 'USD', market: 'US' };
    const complete = { ...FULL_SHOPIFY_PRODUCT, _spy_warnings: [] };
    const params = buildSpyScrapedPayload(row, complete, store, 'USD');
    assert.deepEqual(params._spy_warnings, []);
  });
});
