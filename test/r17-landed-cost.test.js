import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeReviewEconomics, resolveWeightG } from '../server/importv2/pipelineEconomics.js';

const STORE_US = { market: 'US', shipping_local: 0, cny_per_currency: 6.858 };

describe('landed cost: computed from weight', () => {
  it('changing weight changes the landed cost', () => {
    const payload1 = { cost_cny: 50, weight_g: 300 };
    const payload2 = { cost_cny: 50, weight_g: 800 };
    const copy = { price: 44.99 };
    const e1 = computeReviewEconomics(payload1, copy, undefined, STORE_US);
    const e2 = computeReviewEconomics(payload2, copy, undefined, STORE_US);
    assert.ok(e1.landedUsd > 0);
    assert.ok(e2.landedUsd > 0);
    assert.notEqual(e1.landedUsd, e2.landedUsd, 'different weights must give different landed costs');
  });

  it('landed cost is NOT editable when computable (landedComputable = true)', () => {
    const payload = { cost_cny: 50, weight_g: 400 };
    const copy = { price: 44.99 };
    const econ = computeReviewEconomics(payload, copy, undefined, STORE_US);
    assert.equal(econ.landedComputable, true, 'must be computable when cost and store exist');
    assert.ok(econ.landedUsd > 0);
  });

  it('manual fallback when cost is unavailable (landedComputable = false)', () => {
    const payload = { landed_cost: 15, landed_cost_override: true };
    const copy = { price: 44.99 };
    const econ = computeReviewEconomics(payload, copy, undefined, STORE_US);
    assert.equal(econ.landedComputable, false, 'no cost_cny → not computable');
    assert.equal(econ.landedUsd, 15, 'manual override should be used');
  });

  it('manual override is ignored when cost IS available', () => {
    const payload = { cost_cny: 50, weight_g: 400, landed_cost: 999, landed_cost_override: true };
    const copy = { price: 44.99 };
    const econ = computeReviewEconomics(payload, copy, undefined, STORE_US);
    assert.equal(econ.landedComputable, true);
    assert.notEqual(econ.landedUsd, 999, 'must NOT use manual override when computable');
    assert.ok(econ.landedUsd > 0 && econ.landedUsd < 50, 'computed landed cost should be reasonable');
  });

  it('package dimensions feed into the calculation', () => {
    const payload1 = { cost_cny: 50, weight_g: 300, tags: ['HOME'] }; // air_cargo route
    const payload2 = { cost_cny: 50, weight_g: 300, tags: ['HOME'], package_dims: { lengthCm: 50, widthCm: 40, heightCm: 30 } };
    const copy = { price: 44.99 };
    const e1 = computeReviewEconomics(payload1, copy, undefined, STORE_US);
    const e2 = computeReviewEconomics(payload2, copy, undefined, STORE_US);
    // Large dims → volumetric weight → higher freight → higher landed cost
    assert.ok(e2.landedUsd > e1.landedUsd, 'large dimensions should increase landed cost');
  });

  it('no store → not computable, falls back to manual', () => {
    const payload = { cost_cny: 50, weight_g: 400, landed_cost: 10, landed_cost_override: true };
    const copy = { price: 44.99 };
    const econ = computeReviewEconomics(payload, copy, undefined, null);
    assert.equal(econ.landedComputable, false);
  });
});

describe('resolveWeightG', () => {
  it('returns saved weight_g', () => {
    assert.equal(resolveWeightG({ weight_g: 500 }), 500);
  });
  it('returns combo median weight', () => {
    const payload = { variantCombinations: [{ weight: 300 }, { weight: 500 }] };
    assert.equal(resolveWeightG(payload), 400);
  });
  it('returns 0 when nothing available', () => {
    assert.equal(resolveWeightG({}), 0);
  });
});
