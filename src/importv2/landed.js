/**
 * Landed cost helpers shared by ImportsPage.jsx and tests.
 * computeReviewEconomics already returns landedUsd in the store's currency
 * (despite the name — USD only for US stores; GBP for UK, etc.).
 * Never scale by cny_per_currency here; that caused double-conversion.
 */
import { computeReviewEconomics } from '../../server/importv2/pipelineEconomics.js';

function reviewEconomics(payload, copy, priceOverride, store) {
  return computeReviewEconomics(payload, copy, priceOverride, store || {
    shipping_local: 0,
    market: 'US',
    cny_per_currency: 6.858,
  });
}

export function landedFieldValue(payload, copy, store) {
  const econ = reviewEconomics(payload, copy, undefined, store);
  const internal = econ.landedUsd;
  if (!(internal > 0)) return '';
  return internal.toFixed(2);
}

export function landedFromField(text) {
  // Server-side landed cost is already in store currency; return the typed value directly.
  const n = Number(text);
  if (!(n > 0)) return null;
  return Math.round(n * 100) / 100;
}
