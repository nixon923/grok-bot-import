/**
 * r43b-fx — landedFromSupplier currency-conversion fix
 * UK/DE landed costs now returned in GBP/EUR, not USD.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  landedFromSupplier,
  yunexpressCny,
  FX_DEFAULT,
  PLATFORM_RMB,
  VALUE_ADDED_RMB,
} from '../server/charmPricing.js';
import { TO_USD, convertToStoreCurrency } from '../server/spy/fx.js';
import { quoteFromCogsV2 } from '../server/pricing.js';

// ─── helpers ────────────────────────────────────────────────────────────────

function zeroFreightLanded(store) {
  return landedFromSupplier(100, store, { freightCny: 0 });
}

// Expected total RMB and USD for the zero-freight, costCny=100 case.
const TOTAL_RMB = 100 + PLATFORM_RMB + VALUE_ADDED_RMB; // 107
const USD_RAW   = TOTAL_RMB / FX_DEFAULT;                // ~15.6022

// ─── zero-freight hard numbers ───────────────────────────────────────────────

describe('landedFromSupplier zero-freight (costCny=100, freightCny=0)', () => {
  test('totalRmb = 107', () => {
    assert.equal(TOTAL_RMB, 107);
  });

  test('USD intermediate = 107 / 6.858 ≈ 15.6022', () => {
    assert.ok(Math.abs(USD_RAW - 15.6022) < 0.001, `got ${USD_RAW}`);
  });

  test('US: 16.59', () => {
    const result = zeroFreightLanded({ market: 'US', currency: 'USD' });
    assert.equal(result, 16.59);
  });

  test('UK: 12.60', () => {
    const result = zeroFreightLanded({ market: 'UK', currency: 'GBP' });
    assert.equal(result, 12.60);
  });

  test('DE: 18.08', () => {
    const result = zeroFreightLanded({ market: 'DE', currency: 'EUR' });
    assert.equal(result, 18.08);
  });

  test('UK store with market but no currency → inferred GBP → 12.60', () => {
    const result = zeroFreightLanded({ market: 'UK' });
    assert.equal(result, 12.60);
  });

  test('unknown currency (XYZ) → no conversion, same as USD processing path', () => {
    const xyz   = zeroFreightLanded({ market: 'US', currency: 'XYZ' });
    const usd   = zeroFreightLanded({ market: 'US', currency: 'USD' });
    assert.equal(xyz, usd);
  });

  test('cny_per_currency: 9.2 on UK store does not change result', () => {
    const a = zeroFreightLanded({ market: 'UK', currency: 'GBP', cny_per_currency: 9.2 });
    const b = zeroFreightLanded({ market: 'UK', currency: 'GBP' });
    assert.equal(a, b);
  });
});

// ─── freight-included case ───────────────────────────────────────────────────

describe('landedFromSupplier with freight (extras weightG=400, route=clothing)', () => {
  const extras = { weightG: 400, route: 'clothing' };

  function expectedLanded(market, currency) {
    const freight = yunexpressCny(400, market, 'clothing', {});
    const totalRmb = 100 + PLATFORM_RMB + VALUE_ADDED_RMB + freight;
    const usd      = totalRmb / FX_DEFAULT;
    const usdWithFee = usd * 1.05 + 0.21;
    const fxRate   = TO_USD[currency] ?? 1;
    if (currency === 'GBP') return Math.round((usdWithFee / fxRate) * 100) / 100;
    if (currency === 'EUR') return Math.round((usdWithFee / fxRate + 3) * 100) / 100;
    return Math.round(usdWithFee * 100) / 100;
  }

  test('US landed derived from exported pieces', () => {
    const expected = expectedLanded('US', 'USD');
    const result   = landedFromSupplier(100, { market: 'US', currency: 'USD' }, extras);
    assert.ok(Math.abs(result - expected) < 0.01, `expected ${expected}, got ${result}`);
  });

  test('UK landed derived from exported pieces', () => {
    const expected = expectedLanded('UK', 'GBP');
    const result   = landedFromSupplier(100, { market: 'UK', currency: 'GBP' }, extras);
    assert.ok(Math.abs(result - expected) < 0.01, `expected ${expected}, got ${result}`);
  });

  test('DE landed derived from exported pieces', () => {
    const expected = expectedLanded('DE', 'EUR');
    const result   = landedFromSupplier(100, { market: 'DE', currency: 'EUR' }, extras);
    assert.ok(Math.abs(result - expected) < 0.01, `expected ${expected}, got ${result}`);
  });
});

// ─── correction magnitude ────────────────────────────────────────────────────

describe('UK result is ~0.787× the old (unconverted) value', () => {
  test('UK landed ≈ 0.787 × USD intermediate', () => {
    const uk  = zeroFreightLanded({ market: 'UK', currency: 'GBP' });
    // old value was USD_RAW (no conversion); new value divides by 1.27
    const old = Math.round((USD_RAW * 1.03 + 0.3) * 100) / 100; // old UK = US path
    const ratio = uk / old;
    // UK result should be meaningfully lower than old value
    assert.ok(ratio < 0.9, `ratio ${ratio} not < 0.9 (UK should be lower than old USD value)`);
  });
});

// ─── quoteOffer / charm checks ───────────────────────────────────────────────

describe('quoteFromCogsV2 on UK landed still produces valid charm prices', () => {
  test('quoteOffer(costCny=100, ukStore) price ends in .99', () => {
    const ukLanded = zeroFreightLanded({ market: 'UK', currency: 'GBP' });
    const q = quoteFromCogsV2(ukLanded, { market: 'UK', currency: 'GBP' });
    assert.ok(q && q.price > 0, 'quoteFromCogsV2 returned a result');
    // charm prices end in .99
    const cents = Math.round((q.price % 1) * 100);
    assert.equal(cents, 99, `price ${q.price} does not end in .99`);
  });
});

// ─── convertToStoreCurrency still works ─────────────────────────────────────

describe('convertToStoreCurrency (unchanged behaviour)', () => {
  test('100 USD → GBP ≈ 75.92', () => {
    const result = convertToStoreCurrency(100, 'USD', { currency: 'GBP' });
    assert.equal(result, 75.92);
  });

  test('100 USD → USD = 100', () => {
    assert.equal(convertToStoreCurrency(100, 'USD', { currency: 'USD' }), 100);
  });
});
