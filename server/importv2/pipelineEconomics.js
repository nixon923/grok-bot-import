/**
 * Backfill cost/weight and charm pricing on v2 copy before Review.
 */
import { landedFromSupplier, detectShippingRoute } from '../charmPricing.js';
import { quoteFromCogsV2 } from '../pricing.js';
import { compareForTier, takeCompareTier } from '../compareTiers.js';

export function medianComboWeightGrams(payload) {
  const combos = payload?.variantCombinations || [];
  const weights = combos.map((c) => Number(c.weight)).filter((w) => w > 0);
  if (!weights.length) return 0;
  weights.sort((a, b) => a - b);
  const mid = Math.floor(weights.length / 2);
  return weights.length % 2 ? weights[mid] : Math.round((weights[mid - 1] + weights[mid]) / 2);
}

export function resolveCostCny(payload) {
  const cny = Number(
    payload?.cost_cny
    || payload?.price_cny
    || payload?.unitPriceRMB
    || payload?.scraped?.unitPriceRMB
    || 0,
  );
  return cny > 0 ? cny : 0;
}

export function resolveWeightG(payload) {
  const direct = Number(payload?.weight_g || payload?.weightG || payload?.unitWeight || 0);
  if (direct > 0) return Math.round(direct);
  return medianComboWeightGrams(payload);
}

/**
 * Mutates payload + copyResult when supplier cost is known (non-Spy retail-only).
 */
export function applyPipelineEconomics(db, store, payload, copyResult, opts = {}) {
  if (!payload || !copyResult) return copyResult;
  const isSpyRetail = opts.spyRetailOnly;
  if (isSpyRetail) return copyResult;

  const costCny = resolveCostCny(payload);
  if (costCny > 0) {
    payload.cost_cny = costCny;
    if (!payload.unitPriceRMB) payload.unitPriceRMB = costCny;
  }

  const weightG = resolveWeightG(payload);
  if (weightG > 0) {
    payload.weight_g = weightG;
    if (!payload.unitWeight || Number(payload.unitWeight) <= 0) payload.unitWeight = weightG;
  }

  if (!store || !costCny) return copyResult;
  if (copyResult.provisional && copyResult.needs_cost) return copyResult;

  const route = detectShippingRoute(payload.tags || []);
  const landed = landedFromSupplier(costCny, store, {
    domesticCny: Number(payload.domesticShippingRMB || 0),
    weightG: weightG || undefined,
    route,
  });
  const quote = quoteFromCogsV2(landed, store);
  if (!quote?.price) return copyResult;

  copyResult.price = quote.price;
  copyResult.sale_price = quote.price;

  if (db && store.slug && !copyResult.compare_at) {
    const perceived = Number(opts.perceived ?? copyResult.perceived_value ?? 5);
    const { tier } = takeCompareTier(db, store.slug, perceived);
    const compare = compareForTier(quote.price, tier);
    if (compare) copyResult.compare_at = compare;
  }

  return copyResult;
}

export const _test = { medianComboWeightGrams, resolveCostCny, resolveWeightG };
