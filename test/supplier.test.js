import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalSupplierUrl, extractSupplier } from '../server/supplier.js';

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
