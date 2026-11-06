import assert from 'node:assert/strict';
import test from 'node:test';
import { priceFor } from '../server/pricing.js';
import {
  assertShopifyReady,
  buildProductPayload,
  expandVariants,
  normalizeShopDomain,
  sortOptionValues,
} from '../server/shopify.js';

test('shop domains normalize', () => {
  assert.equal(normalizeShopDomain('https://Adler-House.myshopify.com/admin'), 'adler-house.myshopify.com');
  assert.equal(normalizeShopDomain('adler-bay'), 'adler-bay.myshopify.com');
  assert.equal(normalizeShopDomain('  '), '');
  assert.throws(() => normalizeShopDomain('not a domain'), /myshopify/);
});

test('size values follow the brand sort rule', () => {
  assert.deepEqual(
    sortOptionValues('Size', ['M', 'XS', 'S', 'L'], 'Size: XS,S,M,L,XL; Color: as listed'),
    ['XS', 'S', 'M', 'L'],
  );
});

test('draft payload keeps supplier image only when it is public', () => {
  const store = {
    slug: 'adler-house',
    name: 'Adler House',
    currency: 'USD',
    currency_symbol: '$',
    cny_per_currency: 7.2,
    duty_pct: 12,
    vat_pct: 0,
    shipping_local: 8.5,
  };
  const pricing = priceFor({ cost_cny: 45, margin_pct: 55 }, store);
  const candidate = {
    id: 'c_abcdef123456',
    supplier_url: 'https://detail.1688.com/offer/1.html',
    supplier_image_url: '/placeholders/jacket.svg',
    size_chart_url: '',
    variant_map: { Color: ['Black', 'Gray'], Size: ['M', 'S', 'XS'] },
  };
  const payload = buildProductPayload({
    candidate,
    store,
    brand: { names: ['Adler House'], category: 'Apparel', variant_sort: 'Size: XS,S,M,L; Color: as listed' },
    copy: {
      chosen_title: 'Winter Jacket',
      description_html: '<p>Winter Jacket.</p>',
      seo_title: 'Winter Jacket | Adler House',
      seo_description: 'A winter jacket.',
      tags: ['Adler House', 'US'],
      brand_name: 'Adler House',
      category: 'Apparel',
    },
    pricing,
  });
  assert.equal(payload.product.status, 'draft');
  assert.equal(payload.product.vendor, 'Adler House');
  assert.equal(payload.imageIncluded, false);
  assert.equal(payload.imageSkipped, true);
  assert.equal(payload.product.variants.length, 6);
  assert.equal(payload.product.variants[0].option1, 'Black');
  assert.equal(payload.product.variants[0].option2, 'XS');
  assert.equal(payload.product.variants[0].price, '34.44');

  const withPhoto = buildProductPayload({
    candidate: { ...candidate, supplier_image_url: 'https://cdn.example.com/jacket.jpg' },
    store,
    brand: { names: ['Adler House'], category: 'Apparel', variant_sort: '' },
    copy: {
      chosen_title: 'Winter Jacket',
      description_html: '<p>Winter Jacket.</p>',
      seo_title: 'Winter Jacket',
      seo_description: '',
      tags: [],
      brand_name: 'Adler House',
      category: 'Apparel',
    },
    pricing,
  });
  assert.equal(withPhoto.imageIncluded, true);
  assert.equal(withPhoto.product.images[0].src, 'https://cdn.example.com/jacket.jpg');
});

test('variant explosion is capped at 100', () => {
  const values = ['1', '2', '3', '4', '5'];
  const expanded = expandVariants({ A: values, B: values, C: values, D: ['x'] }, '');
  assert.equal(expanded.variants.length, 100);
  assert.equal(expanded.truncated, true);
  assert.deepEqual(expanded.droppedOptions, ['D']);
});

test('missing Shopify credentials fail before any network call', () => {
  assert.throws(
    () => assertShopifyReady({ slug: 'adler-bay', name: 'Adler Bay', shopify_domain: '', access_token: '' }),
    (error) => {
      assert.match(error.message, /Shopify credentials missing for adler-bay/);
      assert.equal(error.code, 'SHOPIFY_MISSING');
      return true;
    },
  );
});
