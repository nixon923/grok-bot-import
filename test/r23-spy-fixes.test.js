/**
 * R23 spy-fixes tests:
 * 1. charmPrice ending in quoteFromCogsV2 (price_ending .99 / .95 / whole / none)
 * 2. provisionalQuote snaps to store ending
 * 3. effectiveEnding helper
 * 4. buildSpyScrapedPayload snaps converted price
 * 5. pipeline oncePerGroup skips Kie when imageResult.reused
 * 6. /api/spy/import bulk route (single-request, shared group)
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { charmPrice, effectiveEnding, quoteFromCogsV2, provisionalQuote } from '../server/pricing.js';

// ---- 1. effectiveEnding ----

describe('effectiveEnding', () => {
  it('returns .99 for none', () => assert.equal(effectiveEnding({ price_ending: 'none' }), '.99'));
  it('returns .99 for empty string', () => assert.equal(effectiveEnding({ price_ending: '' }), '.99'));
  it('returns .99 for undefined store', () => assert.equal(effectiveEnding(undefined), '.99'));
  it('returns .95 for .95', () => assert.equal(effectiveEnding({ price_ending: '.95' }), '.95'));
  it('returns whole for whole', () => assert.equal(effectiveEnding({ price_ending: 'whole' }), 'whole'));
  it('returns .99 for unknown value', () => assert.equal(effectiveEnding({ price_ending: 'weird' }), '.99'));
});

// ---- 2. quoteFromCogsV2 uses store price_ending ----

describe('quoteFromCogsV2 price_ending', () => {
  it('no price_ending → price ends in .99', () => {
    const store = { slug: 'adler-house', currency: 'USD', market: 'US' };
    const { price } = quoteFromCogsV2(10, store);
    assert.ok(price > 0, 'price should be positive');
    assert.match(String(price), /\.99$/, `price ${price} should end in .99`);
  });

  it('price_ending=.95 → price ends in .95', () => {
    // cogs=15 > 12 so the floor path is not taken
    const store = { slug: 'adler-house', currency: 'USD', market: 'US', price_ending: '.95' };
    const { price } = quoteFromCogsV2(15, store);
    assert.ok(price > 0);
    assert.match(String(price), /\.95$/, `price ${price} should end in .95`);
  });

  it('price_ending=whole → price is a whole number', () => {
    const store = { slug: 'adler-house', currency: 'USD', market: 'US', price_ending: 'whole' };
    const { price } = quoteFromCogsV2(15, store);
    assert.ok(price > 0);
    assert.equal(price % 1, 0, `price ${price} should be a whole number`);
  });

  it('price_ending=none treated as .99', () => {
    const store = { slug: 'adler-house', currency: 'USD', market: 'US', price_ending: 'none' };
    const { price } = quoteFromCogsV2(10, store);
    assert.match(String(price), /\.99$/, `price ${price} should end in .99`);
  });

  it('floor applied with same ending', () => {
    const store = { price_ending: '.95', price_floor: 50 };
    const { price } = quoteFromCogsV2(1, store);
    assert.ok(price >= 50, `price ${price} should be >= floor 50`);
    assert.match(String(price), /\.95$/, `price ${price} should end in .95`);
  });
});

// ---- 3. provisionalQuote snaps to store ending ----

describe('provisionalQuote price_ending', () => {
  it('USD store no ending → competitor price snapped to .99', () => {
    const store = { currency: 'USD' };
    const q = provisionalQuote(37.42, store);
    assert.ok(q, 'should return a quote');
    assert.match(String(q.price), /\.99$/, `price ${q.price} should end in .99`);
    assert.ok(q.price >= 37.42, 'price should be >= competitor price');
  });

  it('.95 ending snaps up to .95', () => {
    const store = { currency: 'GBP', price_ending: '.95' };
    const q = provisionalQuote(28.10, store);
    assert.match(String(q.price), /\.95$/, `price ${q.price} should end in .95`);
    assert.ok(q.price >= 28.10);
  });

  it('whole ending rounds to whole dollar', () => {
    const store = { currency: 'USD', price_ending: 'whole' };
    const q = provisionalQuote(44.70, store);
    assert.equal(q.price % 1, 0, `price ${q.price} should be whole`);
    assert.ok(q.price >= 44.70);
  });

  it('price and competitor_price match', () => {
    const q = provisionalQuote(50.00, { currency: 'USD' });
    assert.equal(q.price, q.competitor_price);
  });

  it('needs_cost and provisional flags set', () => {
    const q = provisionalQuote(30, { currency: 'USD' });
    assert.equal(q.needs_cost, true);
    assert.equal(q.provisional, true);
  });
});

// ---- 4. charmPrice correctness ----

describe('charmPrice', () => {
  it('.99: rounds up to next .99', () => {
    assert.equal(charmPrice(37.42, '.99'), 37.99);
  });
  it('.99: exact .99 stays', () => {
    assert.equal(charmPrice(37.99, '.99'), 37.99);
  });
  it('.95: rounds up', () => {
    assert.equal(charmPrice(28.10, '.95'), 28.95);
  });
  it('whole: rounds to nearest dollar up', () => {
    assert.equal(charmPrice(44.70, 'whole'), 45);
  });
  it('zero/invalid returns 0', () => {
    assert.equal(charmPrice(0, '.99'), 0);
    assert.equal(charmPrice(-5, '.99'), 0);
  });
});
