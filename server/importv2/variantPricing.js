/**
 * Variant price groups for Review (S8).
 */
import { landedFromSupplier, detectShippingRoute } from '../charmPricing.js';
import { quoteFromCogsV2 } from '../pricing.js';
import { capCompareAt, compareForTier } from '../compareTiers.js';
import {
  resolveCostCny,
  resolveWeightG,
  computeReviewEconomics,
} from './pipelineEconomics.js';

function comboCostCny(combo, fallback) {
  const p = Number(combo?.price);
  return p > 0 ? p : fallback;
}

function comboWeightG(combo, fallback, { forceFallback = false } = {}) {
  if (forceFallback && fallback > 0) return fallback;
  const w = Number(combo?.weight);
  return w > 0 ? Math.round(w) : fallback;
}

function clusterGroups(payload) {
  const combos = payload?.variantCombinations || [];
  const fallbackCost = resolveCostCny(payload);
  const fallbackWeight = resolveWeightG(payload);
  const map = new Map();

  if (!combos.length && fallbackCost > 0) {
    return [{
      id: 'all',
      label: null,
      sku_ids: [],
      titles: [],
      cost_cny: fallbackCost,
      weight_g: fallbackWeight || null,
    }];
  }

  for (const combo of combos) {
    const cost = comboCostCny(combo, fallbackCost);
    // A weight typed in Review (weight_manual) applies to every combo; otherwise supplier per-combo weights win.
    const weight = comboWeightG(combo, fallbackWeight, { forceFallback: Boolean(payload?.weight_manual) });
    const key = `${cost}|${weight || 0}`;
    if (!map.has(key)) {
      map.set(key, {
        id: `g_${map.size}`,
        label: null,
        sku_ids: [],
        titles: [],
        cost_cny: cost,
        weight_g: weight || null,
      });
    }
    const g = map.get(key);
    const sku = String(combo.skuId || combo.skuCode || combo.id || combo.label || '').trim();
    if (sku) g.sku_ids.push(sku);
    if (combo.label) g.titles.push(combo.label);
  }

  const groups = [...map.values()];
  if (groups.length === 1) groups[0].id = 'all';
  else {
    groups.forEach((g, i) => {
      if (g.id === 'all') g.id = `g_${i}`;
      g.label = g.titles[0]?.split('/')[0]?.trim() || `Group ${i + 1}`;
    });
  }
  return groups;
}

function quoteGroup(store, payload, group, copy = {}) {
  const route = detectShippingRoute(payload?.tags || []);
  const domesticCny = Number(payload?.domesticShippingRMB || 0);
  const weightG = group.weight_g || resolveWeightG(payload) || undefined;
  const landed = landedFromSupplier(group.cost_cny, store, {
    domesticCny,
    weightG,
    route,
  });
  const quote = quoteFromCogsV2(landed, store);
  const tier = copy.compare_tier || copy.compareTier || 'none';
  const compareAt = tier && tier !== 'none' ? compareForTier(quote.price, tier) : capCompareAt(quote.price, copy.compare_at);
  const econ = computeReviewEconomics(
    { ...payload, cost_cny: group.cost_cny, weight_g: weightG },
    { price: quote.price, sale_price: quote.price },
    quote.price,
    store,
  );
  return {
    price: quote.price,
    compare_at: compareAt || null,
    cogsPct: econ.cogsPct,
    margin: econ.margin,
    beroas: econ.beroas,
  };
}

function cogsPctOk(pct) {
  if (pct == null) return false;
  return pct >= 30 && pct <= 37;
}

function shouldUseGroupedMode(quotedGroups, store, payload) {
  if (quotedGroups.length <= 1) return false;
  const prices = quotedGroups.map((g) => g.price).filter((p) => p > 0);
  if (prices.length <= 1) return false;
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  if (max - min >= 3) return true;
  const unified = max;
  for (const g of quotedGroups) {
    if (!cogsPctOk(g.cogsPct)) continue;
    const econ = computeReviewEconomics(
      { ...payload, cost_cny: g.cost_cny, weight_g: g.weight_g },
      { price: unified },
      unified,
      store,
    );
    if (!cogsPctOk(econ.cogsPct)) return true;
  }
  return false;
}

/**
 * Build `payload.variant_pricing` from variant combinations + charm rules.
 */
export function buildVariantPricing(payload, store, copy = {}) {
  if (!store) return null;
  const rawGroups = clusterGroups(payload);
  const quoted = rawGroups
    .map((g) => {
      const q = quoteGroup(store, payload, g, copy);
      return { ...g, ...q };
    })
    .filter((g) => g.price > 0);
  if (!quoted.length) return null;

  const grouped = shouldUseGroupedMode(quoted, store, payload);
  let groups;
  let mode;
  if (grouped) {
    mode = 'grouped';
    groups = quoted.map((g) => ({ ...g }));
  } else {
    mode = 'single';
    const primary = quoted[0];
  const salePrice = Number(copy?.price || copy?.sale_price) > 0
    ? Number(copy.price || copy.sale_price)
    : primary.price;
    const compareAt = copy.compare_at ?? primary.compare_at;
    const econ = computeReviewEconomics(payload, { price: salePrice }, salePrice, store);
    groups = [{
      id: 'all',
      label: null,
      sku_ids: quoted.flatMap((g) => g.sku_ids),
      titles: quoted.flatMap((g) => g.titles),
      cost_cny: primary.cost_cny,
      weight_g: primary.weight_g,
      price: salePrice,
      compare_at: compareAt,
      cogsPct: econ.cogsPct,
      margin: econ.margin,
      beroas: econ.beroas,
    }];
  }

  return {
    mode,
    currency: store.currency || 'USD',
    groups,
  };
}

export function refreshVariantPricingMetrics(payload, store, copy = {}) {
  const vp = payload?.variant_pricing;
  if (!vp?.groups?.length || !store) return vp;
  const next = { ...vp, groups: vp.groups.map((g) => {
    const price = Number(g.price);
    if (!(price > 0)) return { ...g };
    const econ = computeReviewEconomics(
      { ...payload, cost_cny: g.cost_cny, weight_g: g.weight_g },
      { price },
      price,
      store,
    );
    return { ...g, cogsPct: econ.cogsPct, margin: econ.margin, beroas: econ.beroas };
  }) };
  return next;
}

export function patchVariantGroup(payload, store, copy, { id, price, weight_g, cost_cny, compare_at } = {}) {
  const vp = payload.variant_pricing || buildVariantPricing(payload, store, copy);
  if (!vp) return { error: 'No variant pricing', status: 400 };
  const groupId = id || 'all';
  const idx = vp.groups.findIndex((g) => g.id === groupId);
  if (idx < 0) return { error: 'Unknown variant group', status: 404 };
  const g = { ...vp.groups[idx] };
  if (price !== undefined) {
    g.price = Number(price);
    if (g.price > 0) g.price_manual = true;
  }
  if (weight_g !== undefined) g.weight_g = Math.round(Number(weight_g));
  if (cost_cny !== undefined) g.cost_cny = Number(cost_cny);
  if (compare_at !== undefined) g.compare_at = compare_at === '' ? null : Number(compare_at);

  if (cost_cny !== undefined || weight_g !== undefined) {
    const rq = quoteGroup(store, payload, g, copy);
    // A price the user typed (price_manual) is never replaced by a recalculation.
    if (!g.price_manual) {
      g.price = rq.price;
      if (compare_at === undefined) g.compare_at = rq.compare_at;
    }
    g.cogsPct = rq.cogsPct;
    g.margin = rq.margin;
    g.beroas = rq.beroas;
  } else if (price !== undefined) {
    const econ = computeReviewEconomics(
      { ...payload, cost_cny: g.cost_cny, weight_g: g.weight_g },
      { price: g.price },
      g.price,
      store,
    );
    g.cogsPct = econ.cogsPct;
    g.margin = econ.margin;
    g.beroas = econ.beroas;
  }

  vp.groups[idx] = g;
  payload.variant_pricing = vp;

  if (vp.mode === 'single' && groupId === 'all') {
    if (price !== undefined) {
      copy.price = g.price;
      copy.sale_price = g.price;
      if (g.price > 0) payload.price_manual = true;
    }
    if (weight_g !== undefined) payload.weight_g = g.weight_g;
    if (cost_cny !== undefined) payload.cost_cny = g.cost_cny;
    if (compare_at !== undefined) copy.compare_at = g.compare_at;
  }

  return { ok: true, group: g, variant_pricing: vp };
}

/**
 * Normalize a price value: whole-dollar input (e.g. 39) → 39.99.
 * Already-X.99 prices are kept as-is. Other decimal values are kept as-is.
 */
function normalizePriceValue(raw) {
  const n = Number(raw);
  if (!(n > 0)) return n;
  // Whole dollar (no cents) → add .99
  if (n % 1 === 0) return n + 0.99;
  return n;
}

/**
 * Apply a price (and optionally compare_at) to all variant groups.
 * - price is normalized: whole number → X.99.
 * - derive_compare: true → derive compare_at from copy.compare_tier (default 'deep').
 * - compare_at explicitly provided → apply via capCompareAt.
 * - Always refreshes metrics. Never rebuilds groups from COGS.
 */
export function applyToAllVariantGroups(payload, store, copy, { price, compare_at, derive_compare } = {}) {
  const vp = payload.variant_pricing;
  if (!vp?.groups?.length || !store) return { error: 'No variant pricing', status: 400 };

  for (const g of vp.groups) {
    if (price !== undefined) {
      g.price = normalizePriceValue(price);
      if (g.price > 0) g.price_manual = true;
    }
    if (compare_at !== undefined) {
      const rawCa = compare_at === '' ? null : Number(compare_at);
      g.compare_at = rawCa != null && g.price > 0 ? capCompareAt(g.price, rawCa) : rawCa;
    } else if (derive_compare) {
      const tier = copy.compare_tier || 'deep';
      g.compare_at = (!tier || tier === 'none') ? null : compareForTier(g.price, tier);
    }
  }

  // Refresh metrics for all groups
  for (const g of vp.groups) {
    const p = Number(g.price);
    if (!(p > 0)) continue;
    const econ = computeReviewEconomics(
      { ...payload, cost_cny: g.cost_cny, weight_g: g.weight_g },
      { price: p },
      p,
      store,
    );
    g.cogsPct = econ.cogsPct;
    g.margin = econ.margin;
    g.beroas = econ.beroas;
  }

  payload.variant_pricing = vp;
  if (price !== undefined && Number(vp.groups[0]?.price) > 0) payload.price_manual = true;

  // Also update copy fields to match the first group
  if (price !== undefined && vp.groups[0]) {
    copy.price = vp.groups[0].price;
    copy.sale_price = vp.groups[0].price;
  }
  if ((compare_at !== undefined || derive_compare) && vp.groups[0]) {
    copy.compare_at = vp.groups[0].compare_at;
  }

  return { ok: true, groups: vp.groups.length };
}

/**
 * After buildVariantPricing() rebuilt the groups from COGS, put back every price the user typed.
 * - listing-level payload.price_manual: every group keeps the typed price (matched by id, else copy.price)
 * - group-level price_manual: only that group keeps its price
 * Compare-at travels with the price. Metrics are refreshed.
 */
export function preserveManualPrices(oldVp, newVp, payload, copy, store) {
  if (!newVp?.groups?.length) return newVp;
  const old = new Map((oldVp?.groups || []).map((g) => [g.id, g]));
  const listingManual = Boolean(payload?.price_manual);
  const typed = Number(copy?.price || copy?.sale_price) || 0;
  for (const g of newVp.groups) {
    const prev = old.get(g.id);
    const keep = (prev?.price_manual && Number(prev.price) > 0) ? prev : null;
    if (keep) {
      g.price = Number(keep.price);
      if (keep.compare_at !== undefined) g.compare_at = keep.compare_at;
      g.price_manual = true;
    } else if (listingManual && typed > 0) {
      g.price = typed;
      if (copy?.compare_at) g.compare_at = Number(copy.compare_at) || g.compare_at;
      g.price_manual = true;
    } else {
      continue;
    }
    if (store) {
      const econ = computeReviewEconomics(
        { ...payload, cost_cny: g.cost_cny, weight_g: g.weight_g },
        { price: g.price },
        g.price,
        store,
      );
      g.cogsPct = econ.cogsPct;
      g.margin = econ.margin;
      g.beroas = econ.beroas;
    }
  }
  return newVp;
}

export const _test = {
  clusterGroups,
  shouldUseGroupedMode,
  quoteGroup,
  applyToAllVariantGroups,
};