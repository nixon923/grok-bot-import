/**
 * Backfill cost/weight and charm pricing on v2 copy before Review.
 */
import { landedFromSupplier, landedFromCostUsd, detectShippingRoute, yunexpressCny, PLATFORM_RMB, VALUE_ADDED_RMB, PROCESSING_FEE_PCT, PROCESSING_FEE_FIXED_USD } from '../charmPricing.js';
import { quoteFromCogsV2 } from '../pricing.js';
import { compareForTier, takeCompareTier } from '../compareTiers.js';
import { TO_USD } from '../spy/fx.js';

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

function unitWeightLooksLikeKg(unitWeight, comboG) {
  const u = Number(unitWeight);
  if (!(u > 0 && u < 20)) return false;
  if (comboG >= 100) return true;
  return Math.round(u) <= 1 && u < 5;
}

function gramsFromUnitWeight(unitWeight) {
  const u = Number(unitWeight);
  if (!(u > 0)) return 0;
  // Pack fields like 0.67 / 1.2 are kilograms. 15+ is almost certainly already grams.
  if (u > 0 && u < 5) return Math.round(u * 1000);
  return Math.round(u);
}

export function resolveWeightG(payload) {
  const comboG = medianComboWeightGrams(payload);
  const persisted = Number(payload?.weight_g || payload?.weightG || 0);
  const rawUnit = payload?.unitWeight;

  // A saved or typed weight in grams wins (the old 1g bug is the only persisted value we ignore).
  if (persisted > 1) return Math.round(persisted);
  if (comboG >= 100 && unitWeightLooksLikeKg(rawUnit, comboG)) return comboG;
  if (comboG > 0) return comboG;
  const fromUnit = gramsFromUnitWeight(rawUnit);
  if (fromUnit > 1) return fromUnit;
  if (persisted === 1 && comboG >= 50) return comboG;
  return 0;
}

/**
 * Mutates payload + copyResult when supplier cost is known (non-Spy retail-only).
 */
export function applyPipelineEconomics(db, store, payload, copyResult, opts = {}) {
  if (!payload || !copyResult) return copyResult;
  const isSpyRetail = opts.spyRetailOnly;
  if (isSpyRetail) return copyResult;

  // USD landed cost (from AliPrice) — apply processing fee then convert to store currency
  const costUsd = Number(payload?.cost_usd || 0);
  if (costUsd > 0 && store) {
    const landed = landedFromCostUsd(costUsd, store) || costUsd;
    const weightG = resolveWeightG(payload);
    if (weightG > 0) payload.weight_g = weightG;
    const quote = quoteFromCogsV2(landed, store);
    if (quote?.price) {
      copyResult.price = quote.price;
      copyResult.sale_price = quote.price;
      if (db && store.slug && !copyResult.compare_tier) {
        const perceived = Number(opts.perceived ?? copyResult.perceived_value ?? 5);
        const { tier } = takeCompareTier(db, store.slug, perceived);
        copyResult.compare_tier = tier;
        if (!copyResult.compare_at) {
          const compare = compareForTier(quote.price, tier);
          if (compare) copyResult.compare_at = compare;
        }
      }
    }
    return copyResult;
  }

  const costCny = resolveCostCny(payload);
  if (costCny > 0) {
    payload.cost_cny = costCny;
    if (!payload.unitPriceRMB) payload.unitPriceRMB = costCny;
  }

  const weightG = resolveWeightG(payload);
  if (weightG > 0) {
    payload.weight_g = weightG;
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

  if (db && store.slug) {
    const perceived = Number(opts.perceived ?? copyResult.perceived_value ?? 5);
    if (!copyResult.compare_tier) {
      const { tier } = takeCompareTier(db, store.slug, perceived);
      copyResult.compare_tier = tier;
      if (!copyResult.compare_at) {
        const compare = compareForTier(quote.price, tier);
        if (compare) copyResult.compare_at = compare;
      }
    }
  }

  return copyResult;
}

export function computeReviewEconomics(payload, copy, priceOverride, store = {}) {
  const costCny = resolveCostCny(payload);
  const costUsdDirect = Number(payload?.cost_usd || 0);
  const weightG = resolveWeightG(payload);
  const price = Number(priceOverride ?? copy?.price ?? copy?.sale_price ?? 0);
  let landedUsd = null;
  let beroas = null;
  let cogsPct = null;
  let margin = null;
  let breakdown = null;
  // Whether landed cost can be computed from weight + rate (not manual)
  let landedComputable = false;

  const dims = payload?.package_dims || {};
  if (costUsdDirect > 0 && store) {
    // Direct USD cost — apply processing fee then convert to store currency
    landedUsd = landedFromCostUsd(costUsdDirect, store) || costUsdDirect;
    landedComputable = true;
    breakdown = { productUsd: costUsdDirect };
  } else if (costCny > 0 && store) {
    const domesticCny = Number(payload?.domesticShippingRMB || 0);
    const route = detectShippingRoute(payload?.tags || []);
    const freightCny = yunexpressCny(weightG || undefined, store.market, route, {
      lengthCm: dims.lengthCm, widthCm: dims.widthCm, heightCm: dims.heightCm,
    });
    const platformCny = PLATFORM_RMB + VALUE_ADDED_RMB;
    const totalRmb = costCny + (domesticCny > 0 ? domesticCny : 0) + freightCny + platformCny;
    landedUsd = landedFromSupplier(costCny, store, {
      domesticCny,
      weightG: weightG || undefined,
      route,
      lengthCm: dims.lengthCm, widthCm: dims.widthCm, heightCm: dims.heightCm,
    });
    landedComputable = true;
    breakdown = {
      productCny: costCny,
      domesticCny: domesticCny > 0 ? domesticCny : 0,
      freightCny: Math.round(freightCny * 100) / 100,
      platformCny,
      totalRmb: Math.round(totalRmb * 100) / 100,
    };
  }
  // Manual override only when landed cost can't be computed
  if (!landedComputable && payload?.landed_cost_override && Number(payload.landed_cost) > 0) {
    landedUsd = Number(payload.landed_cost);
  }
  if (landedUsd > 0 && price > 0) {
    cogsPct = Math.round((landedUsd / price) * 1000) / 10;
    // Real sale fee: 5% + $0.21 USD, converted to store currency for the fixed part.
    const storeCurrency = String(store?.currency || 'USD').toUpperCase();
    const fxRate = TO_USD[storeCurrency] ?? 1;
    const feeFixed = PROCESSING_FEE_FIXED_USD / fxRate;
    const fees = price * PROCESSING_FEE_PCT + feeFixed;
    const net = price - fees;
    const profit = net - landedUsd;
    margin = Math.round(profit * 100) / 100;
    beroas = profit > 0 ? Math.round((net / profit) * 100) / 100 : null;
  }

  return {
    cogsUsd: landedUsd,
    landedUsd,
    price,
    beroas,
    cogsPct,
    margin,
    weightG: weightG || null,
    costCny: costCny || null,
    breakdown,
    landedComputable,
  };
}

export const _test = {
  medianComboWeightGrams,
  resolveCostCny,
  resolveWeightG,
  unitWeightLooksLikeKg,
  computeReviewEconomics,
};
