import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalSupplierUrl, extractSupplier } from '../server/supplier.js';
import { buildCopyPrompt } from '../server/copy.js';

test('1688 offer URLs collapse to one canonical page', () => {
  const expected = 'https://detail.1688.com/offer/9988.html';
  assert.equal(canonicalSupplierUrl('https://detail.1688.com/offer/9988.html?spm=a.b&utm_source=ad'), expected);
  assert.equal(canonicalSupplierUrl('https://m.1688.com/offer/9988.html#top'), expected);
});

test('extracts title, image, and price without a browser', () => {
  const html = `<html><head>
    <title>Ignored - 1688</title>
    <meta property="og:title" content="Fleece Hooded Jacket - 1688" />
    <meta property="og:image" content="https://cbu01.alicdn.com/img/jacket.jpg" />
  </head><body><script>{"subject":"other","price":"45.5"}</script></body></html>`;
  const extracted = extractSupplier(html);
  assert.equal(extracted.title, 'Fleece Hooded Jacket');
  assert.equal(extracted.image_url, 'https://cbu01.alicdn.com/img/jacket.jpg');
  assert.equal(extracted.price_cny, 45.5);
});

test('model prompt stays short even if a template is long', () => {
  const prompt = buildCopyPrompt({
    candidate: {
      keyword_title: 'Wool coat',
      notes: 'n'.repeat(2000),
      variant_map: { Color: ['Black'] },
    },
    brand: {
      names: ['Adler House'],
      title_rules: 'r'.repeat(2000),
      description_tone: 't'.repeat(2000),
      seo_pattern: '{title} | {brand}',
      category: 'Apparel',
    },
    store: { slug: 'adler-house', name: 'Adler House', market: 'US', language: 'en', currency: 'USD', niche: 'Fashion' },
    prompts: [
      { kind: 'copy', name: 'Long', body: 'x'.repeat(5000) },
      { kind: 'copy', name: 'Second', body: 'y'.repeat(5000) },
      { kind: 'copy', name: 'Third', body: 'dropped' },
      { kind: 'seo', name: 'Search', body: 'seo' },
      { kind: 'image', name: 'Photo', body: 'square' },
    ],
    pricing: { currency_symbol: '$', retail: 40, currency: 'USD' },
  });
  assert.ok(prompt.system.length < 2500, `system prompt is ${prompt.system.length} chars`);
  assert.ok(prompt.user.length < 800);
  assert.match(prompt.system, /Long/);
  assert.doesNotMatch(prompt.system, /Third/);
});
