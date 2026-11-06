import assert from 'node:assert/strict';
import test from 'node:test';
import { priceFor } from '../server/pricing.js';

const us = {
  currency: 'USD',
  currency_symbol: '$',
  cny_per_currency: 7.2,
  duty_pct: 12,
  vat_pct: 0,
  shipping_local: 8.5,
};

const uk = {
  currency: 'GBP',
  currency_symbol: '£',
  cny_per_currency: 9.2,
  duty_pct: 6,
  vat_pct: 20,
  shipping_local: 6.5,
};

test('US landed cost and margin', () => {
  const priced = priceFor({ cost_cny: 45, margin_pct: 55 }, us);
  assert.equal(priced.product_local, 6.25);
  assert.equal(priced.duty, 0.75);
  assert.equal(priced.landed, 15.5);
  assert.equal(priced.retail_ex_vat, 34.44);
  assert.equal(priced.vat, 0);
  assert.equal(priced.retail, 34.44);
  assert.equal(priced.currency, 'USD');
});

test('UK price includes VAT on top of margin', () => {
  const priced = priceFor({ cost_cny: 45, margin_pct: 55 }, uk);
  assert.equal(priced.landed, 11.68);
  assert.equal(priced.retail_ex_vat, 25.97);
  assert.equal(priced.vat, 5.19);
  assert.equal(priced.retail, 31.16);
  assert.equal(priced.currency, 'GBP');
});

test('zero margin sells at landed cost when VAT is zero', () => {
  const priced = priceFor(
    { cost_cny: 72, margin_pct: 0 },
    { ...us, duty_pct: 0, vat_pct: 0, shipping_local: 0 },
  );
  assert.equal(priced.landed, 10);
  assert.equal(priced.retail, 10);
});

test('margin above 90 is capped', () => {
  const priced = priceFor({ cost_cny: 10, margin_pct: 99 }, us);
  assert.equal(priced.margin_pct, 90);
});
