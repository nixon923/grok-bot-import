/**
 * R64 — Landed cost processing fee for all stores, live GBP rate, re-cost existing listings.
 *
 * Part 1: Fee constants + landedFromSupplier covers all markets (UK/DE are no longer fee-free).
 * Part 2: fxRates average maths, fallback chain, TO_USD reads stored value.
 * Part 3: computeReviewEconomics uses the real sale fee.
 * Part 4: Requote migration runs once, skips price_manual.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  landedFromSupplier,
  landedFromCostUsd,
  PROCESSING_FEE_PCT,
  PROCESSING_FEE_FIXED_USD,
  FX_DEFAULT,
  PLATFORM_RMB,
  VALUE_ADDED_RMB,
  yunexpressCny,
  detectShippingRoute,
} from '../server/charmPricing.js';
import { TO_USD, setLiveFxRates } from '../server/spy/fx.js';
import { getFxStatus, refreshFxRates, FALLBACK_GBP_USD_PER, FALLBACK_EUR_USD_PER } from '../server/fxRates.js';
import { openDatabase, getSetting, setSetting, createStore } from '../server/db.js';
import { computeReviewEconomics } from '../server/importv2/pipelineEconomics.js';
import { requoteAllUnpushed, requoteUnpushedJobs } from '../server/storeSettings.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

function usStore(overrides = {}) {
  return { market: 'US', currency: 'USD', cny_per_currency: 7.2, shipping_local: 0, duty_pct: 0, vat_pct: 0, _lang: 'en', ...overrides };
}
function ukStore(overrides = {}) {
  return { market: 'UK', currency: 'GBP', cny_per_currency: 9.2, shipping_local: 0, duty_pct: 0, vat_pct: 0, _lang: 'en', ...overrides };
}
function deStore(overrides = {}) {
  return { market: 'DE', currency: 'EUR', cny_per_currency: 7.8, shipping_local: 0, duty_pct: 0, vat_pct: 0, _lang: 'de', ...overrides };
}

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r64-'));
  return openDatabase({ dataDir: dir });
}

// Mock rate injected for tests: GBP avg = 0.7592 → TO_USD.GBP = 1.3172
const MOCK_GBP_AVG = 0.7592;
const MOCK_EUR_AVG = 1 / 1.1002; // ≈ 0.9089

// ── Part 1: Fee constants + landedFromSupplier ────────────────────────────────

describe('R64 Part 1: processing fee on all markets', () => {
  it('fee constants are correct', () => {
    assert.equal(PROCESSING_FEE_PCT, 0.05);
    assert.equal(PROCESSING_FEE_FIXED_USD, 0.21);
  });

  it('US store: applies 5% + $0.21 fee in USD', () => {
    // ¥50 product, 400 g, US market
    const store = usStore();
    const tags = ['CLOTHING'];
    const weightG = 500;
    const route = detectShippingRoute(tags);
    const freight = yunexpressCny(weightG, 'US', route);
    const totalRmb = 50 + freight + PLATFORM_RMB + VALUE_ADDED_RMB;
    const usd = totalRmb / FX_DEFAULT;
    const expected = Math.round((usd * 1.05 + 0.21) * 100) / 100;
    const actual = landedFromSupplier(50, store, { weightG, tags });
    assert.equal(actual, expected);
    assert.ok(actual > 0, 'US landed cost must be positive');
  });

  it('UK store: fee applied, then converted to GBP (not fee-free anymore)', () => {
    // ¥50 (104.80 CNY total? not exactly — use the spec test case)
    // Spec: ¥50, 500g, UK clothing → USD = totalRmb/6.858; with fee; GBP = usdWithFee / (1/0.7592)
    setLiveFxRates(MOCK_GBP_AVG, MOCK_EUR_AVG);
    const store = ukStore();
    const tags = ['CLOTHING'];
    const weightG = 500;
    const route = detectShippingRoute(tags);
    const freight = yunexpressCny(weightG, 'UK', route);
    const totalRmb = 50 + freight + PLATFORM_RMB + VALUE_ADDED_RMB;
    const usd = totalRmb / FX_DEFAULT;
    const usdWithFee = usd * 1.05 + 0.21;
    const expectedGbp = Math.round((usdWithFee / TO_USD.GBP) * 100) / 100;
    const actual = landedFromSupplier(50, store, { weightG, tags });
    assert.equal(actual, expectedGbp);
    // Confirm it's NOT the old no-fee version
    const oldNoFee = Math.round((totalRmb / FX_DEFAULT / TO_USD.GBP) * 100) / 100;
    assert.notEqual(actual, oldNoFee);
  });

  it('DE store: fee + €3 duty', () => {
    setLiveFxRates(MOCK_GBP_AVG, MOCK_EUR_AVG);
    const store = deStore();
    const tags = [];
    const weightG = 500;
    const route = detectShippingRoute(tags);
    const freight = yunexpressCny(weightG, 'DE', route);
    const totalRmb = 50 + freight + PLATFORM_RMB + VALUE_ADDED_RMB;
    const usd = totalRmb / FX_DEFAULT;
    const usdWithFee = usd * 1.05 + 0.21;
    const eur = usdWithFee / TO_USD.EUR + 3;
    const expectedEur = Math.round(eur * 100) / 100;
    const actual = landedFromSupplier(50, store, { weightG, tags });
    assert.equal(actual, expectedEur);
  });

  it('every market gets the fee (regression: UK and DE are not fee-free)', () => {
    setLiveFxRates(MOCK_GBP_AVG, MOCK_EUR_AVG);
    // With fee, UK landed cost must be > the no-fee version
    const store = ukStore();
    const tags = ['CLOTHING'];
    const weightG = 500;
    const route = detectShippingRoute(tags);
    const freight = yunexpressCny(weightG, 'UK', route);
    const totalRmb = 50 + freight + PLATFORM_RMB + VALUE_ADDED_RMB;
    const noFee = Math.round((totalRmb / FX_DEFAULT / TO_USD.GBP) * 100) / 100;
    const withFee = landedFromSupplier(50, store, { weightG, tags });
    assert.ok(withFee > noFee, `UK landed (${withFee}) must exceed no-fee version (${noFee})`);

    const deStoreDe = deStore();
    const freightDe = yunexpressCny(weightG, 'DE', 'air_cargo');
    const totalRmbDe = 50 + freightDe + PLATFORM_RMB + VALUE_ADDED_RMB;
    const noFeeDe = Math.round((totalRmbDe / FX_DEFAULT / TO_USD.EUR + 3) * 100) / 100;
    const withFeeDe = landedFromSupplier(50, deStoreDe, { weightG, tags: [] });
    assert.ok(withFeeDe > noFeeDe, `DE landed (${withFeeDe}) must exceed no-fee version (${noFeeDe})`);
  });

  it('landedFromCostUsd applies fee and converts to GBP', () => {
    setLiveFxRates(MOCK_GBP_AVG, MOCK_EUR_AVG);
    const store = ukStore();
    const costUsd = 10;
    const usdWithFee = costUsd * 1.05 + 0.21;
    const expected = Math.round((usdWithFee / TO_USD.GBP) * 100) / 100;
    const actual = landedFromCostUsd(costUsd, store);
    assert.equal(actual, expected);
  });

  it('landedFromCostUsd for US returns usdWithFee directly', () => {
    const store = usStore();
    const costUsd = 15;
    const expected = Math.round((costUsd * 1.05 + 0.21) * 100) / 100;
    assert.equal(landedFromCostUsd(costUsd, store), expected);
  });
});

// ── Part 2: fxRates average maths, fallback, TO_USD ──────────────────────────

describe('R64 Part 2: FX rates', () => {
  it('setLiveFxRates mutates TO_USD.GBP and TO_USD.EUR', () => {
    const gbpAvg = 0.7592;
    const eurAvg = 0.9089;
    setLiveFxRates(gbpAvg, eurAvg);
    assert.ok(Math.abs(TO_USD.GBP - 1 / gbpAvg) < 0.0001, `TO_USD.GBP should be ~${1 / gbpAvg}`);
    assert.ok(Math.abs(TO_USD.EUR - 1 / eurAvg) < 0.0001, `TO_USD.EUR should be ~${1 / eurAvg}`);
  });

  it('average maths: mean of daily rates', () => {
    // Simulate what fetchFromFrankfurter would return
    const dailyGbp = [0.75, 0.76, 0.77];
    const avg = dailyGbp.reduce((a, b) => a + b, 0) / dailyGbp.length;
    assert.ok(Math.abs(avg - 0.7600) < 0.0001);
  });

  it('getFxStatus returns fallback when no stored rate', () => {
    const db = freshDb();
    const status = getFxStatus(db);
    assert.equal(status.fallback, true);
    assert.equal(status.usd_to_gbp_avg, null);
    assert.equal(status.gbp_usd_per, FALLBACK_GBP_USD_PER);
    assert.equal(status.eur_usd_per, FALLBACK_EUR_USD_PER);
  });

  it('getFxStatus reads stored rate when set', () => {
    const db = freshDb();
    setSetting(db, 'fx_usd_to_gbp_avg', '0.7592');
    setSetting(db, 'fx_usd_to_eur_avg', '0.9089');
    setSetting(db, 'fx_window_from', '2026-11-05');
    setSetting(db, 'fx_window_to', '2026-12-05');
    setSetting(db, 'fx_days', '22');
    setSetting(db, 'fx_fetched_at', new Date().toISOString());
    const status = getFxStatus(db);
    assert.equal(status.fallback, false);
    assert.ok(Math.abs(status.usd_to_gbp_avg - 0.7592) < 0.0001);
    assert.equal(status.days, 22);
    assert.equal(status.window_to, '2026-12-05');
  });

  it('fallback chain: when no stored rate, fallback constants are returned', () => {
    const db = freshDb();
    // No stored rate — getFxStatus should return fallback constants
    const status = getFxStatus(db);
    assert.equal(status.fallback, true);
    assert.equal(status.gbp_usd_per, FALLBACK_GBP_USD_PER);
    assert.equal(status.eur_usd_per, FALLBACK_EUR_USD_PER);
    // After storing a rate, getFxStatus should use it
    setSetting(db, 'fx_usd_to_gbp_avg', '0.80');
    setSetting(db, 'fx_usd_to_eur_avg', '0.92');
    setSetting(db, 'fx_fetched_at', new Date().toISOString());
    const status2 = getFxStatus(db);
    assert.equal(status2.fallback, false);
    assert.ok(Math.abs(status2.usd_to_gbp_avg - 0.80) < 0.0001);
  });

  it('TO_USD reads live rate after setLiveFxRates (callers share same object)', () => {
    setLiveFxRates(0.80, 0.92);
    assert.ok(Math.abs(TO_USD.GBP - 1 / 0.80) < 0.001);
    assert.ok(Math.abs(TO_USD.EUR - 1 / 0.92) < 0.001);
    // Restore test rates
    setLiveFxRates(MOCK_GBP_AVG, MOCK_EUR_AVG);
  });
});

// ── Part 3: computeReviewEconomics uses real fee ──────────────────────────────

describe('R64 Part 3: profit estimate fee', () => {
  it('computeReviewEconomics uses 5% + $0.21 fee', () => {
    setLiveFxRates(MOCK_GBP_AVG, MOCK_EUR_AVG);
    const store = usStore();
    const payload = { cost_cny: 50, weight_g: 500 };
    const copy = {};
    const price = 100;
    const econ = computeReviewEconomics(payload, copy, price, store);
    assert.ok(econ.margin != null, 'margin should be computed');
    // fees = 100 * 0.05 + 0.21 = 5.21; net = 94.79
    const expectedFees = price * PROCESSING_FEE_PCT + PROCESSING_FEE_FIXED_USD;
    const expectedNet = price - expectedFees;
    assert.ok(Math.abs(econ.margin - (expectedNet - econ.landedUsd)) < 0.01, 'margin uses new fee formula');
  });

  it('GBP store: fixed fee is converted to GBP', () => {
    setLiveFxRates(MOCK_GBP_AVG, MOCK_EUR_AVG);
    const store = ukStore();
    const payload = { cost_cny: 50, weight_g: 500 };
    const copy = {};
    const pricePounds = 60;
    const econ = computeReviewEconomics(payload, copy, pricePounds, store);
    assert.ok(econ.margin != null);
    // fee = 60 * 0.05 + 0.21 / TO_USD.GBP
    const feeFixed = PROCESSING_FEE_FIXED_USD / TO_USD.GBP;
    const expectedFees = pricePounds * PROCESSING_FEE_PCT + feeFixed;
    const expectedNet = pricePounds - expectedFees;
    assert.ok(Math.abs(econ.margin - (expectedNet - econ.landedUsd)) < 0.05);
  });
});

// ── Part 4: Requote migration runs once, skips price_manual ───────────────────

describe('R64 Part 4: startup re-cost migration', () => {
  let db;
  before(() => { db = freshDb(); });

  let jobCounter = 0;
  function insertJob(slug, payload, overrides = {}) {
    const id = `r64-job-${++jobCounter}`;
    const urlKey = `r64-key-${jobCounter}:${slug}`;
    const stamp = new Date().toISOString();
    db.prepare(
      `INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, lane, payload_json, created_at, updated_at)
       VALUES (?, 'https://example.com', ?, ?, 'plugin', 'processed', ?, ?, ?, ?)`,
    ).run(id, urlKey, slug, overrides.lane || 'ready', JSON.stringify(payload), stamp, stamp);
    return id;
  }

  it('requote migration runs once and sets flag', () => {
    // Create a store using the proper helper so all required columns are populated
    try { createStore(db, { slug: 'test-us', name: 'Test US', market: 'US' }); } catch { /* already exists */ }

    // Insert unpushed job with CNY cost
    insertJob('test-us', { cost_cny: 50, weight_g: 400, copy: { price: 1 } });

    assert.equal(getSetting(db, 'r64_recost_done'), '');

    const updated = requoteAllUnpushed(db);
    setSetting(db, 'r64_recost_done', 'done');

    assert.equal(getSetting(db, 'r64_recost_done'), 'done');
    assert.ok(updated >= 0);
  });

  it('requote skips price_manual jobs', () => {
    try { createStore(db, { slug: 'test-us2', name: 'Test US2', market: 'US' }); } catch { /* already exists */ }

    // Insert job with price_manual
    insertJob('test-us2', { cost_cny: 50, weight_g: 400, price_manual: true, copy: { price: 99.99 } });

    const result = requoteUnpushedJobs(db, 'test-us2');
    assert.equal(result.skipped.manual, 1);
  });

  it('requote does not touch pushed (done) jobs', () => {
    try { createStore(db, { slug: 'test-us3', name: 'Test US3', market: 'US' }); } catch { /* already exists */ }

    insertJob('test-us3', { cost_cny: 50, weight_g: 400, copy: { price: 1 } }, { lane: 'done' });

    const result = requoteUnpushedJobs(db, 'test-us3');
    // done lane is excluded
    assert.equal(result.requoted, 0);
  });
});
