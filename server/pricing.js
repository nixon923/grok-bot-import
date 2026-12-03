import {
  calculateSuggestedPricingFromCogsUsd,
  cogsPctOfGrossOrder,
  isCharmPrice,
  snapUpToCharmPrice,
  landedFromSupplier,
  SUGGESTION_SHIPPING,
  detectShippingRoute,
  applyLowPriceFloor,
  resolveStoreCurrency,
  LOW_PRICE_FLOOR,
} from './charmPricing.js';
import { compareForTier } from './compareTiers.js';

/** Resolve the store's price-ending preference; treat 'none'/empty as '.99'. */
export function effectiveEnding(store) {
  const e = store?.price_ending;
  return (e === '.99' || e === '.95' || e === 'whole') ? e : '.99';
}

export function money(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

// Landed = product converted from CNY + duty + shipping.
// Retail ex VAT = landed / (1 - margin). Margin is (price - cost) / price.
// Retail = ex VAT + VAT. UK and DE prices are what the customer pays.
export function priceFor(candidate, store) {
  const cost = Math.max(0, Number(candidate.cost_cny) || 0);
  const rate = Number(store.cny_per_currency);
  const fx = Number.isFinite(rate) && rate > 0 ? rate : 1;
  const productLocal = cost / fx;
  const dutyPct = clampPct(store.duty_pct);
  const duty = productLocal * (dutyPct / 100);
  const shipping = Math.max(0, Number(store.shipping_local) || 0);
  const landed = productLocal + duty + shipping;
  let margin = Number(candidate.margin_pct);
  if (!Number.isFinite(margin)) margin = 55;
  if (margin < 0) margin = 0;
  if (margin > 90) margin = 90;
  const retailExVat = landed / (1 - margin / 100);
  const vatPct = clampPct(store.vat_pct);
  const vat = retailExVat * (vatPct / 100);
  const retail = retailExVat + vat;
  return {
    currency: store.currency,
    currency_symbol: store.currency_symbol,
    cny_per_currency: fx,
    product_local: money(productLocal),
    duty_pct: dutyPct,
    duty: money(duty),
    shipping: money(shipping),
    landed: money(landed),
    margin_pct: margin,
    retail_ex_vat: money(retailExVat),
    vat_pct: vatPct,
    vat: money(vat),
    retail: money(retail),
  };
}

function clampPct(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  if (n > 100) return 100;
  return n;
}

// Card processing plus an optional extra platform percent, both on the selling
// price, plus a fixed amount in shop currency. Editable per shop.
export const DEFAULT_FEE_ASSUMPTIONS = {
  payment_fee_pct: 2.9,
  payment_fee_fixed: 0.3,
  platform_fee_pct: 0,
};

function feeNumber(value, fallback, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  if (n > max) return max;
  return n;
}

export function feeAssumptions(store = {}) {
  return {
    payment_fee_pct: feeNumber(store.payment_fee_pct, DEFAULT_FEE_ASSUMPTIONS.payment_fee_pct, 40),
    payment_fee_fixed: feeNumber(store.payment_fee_fixed, DEFAULT_FEE_ASSUMPTIONS.payment_fee_fixed, 100),
    platform_fee_pct: feeNumber(store.platform_fee_pct, DEFAULT_FEE_ASSUMPTIONS.platform_fee_pct, 40),
  };
}

export function feesOnPrice(price, store) {
  const assumptions = feeAssumptions(store);
  const selling = Math.max(0, Number(price) || 0);
  const variable = selling * ((assumptions.payment_fee_pct + assumptions.platform_fee_pct) / 100);
  return {
    assumptions,
    fees: money(variable + assumptions.payment_fee_fixed),
  };
}

// Break-even ROAS = price / (price - COGS - fees).
// Null when the price does not cover landed cost and fees.
// Target COGS as a percent of the selling price.
// 34 means price = landed / 0.34. A higher percent is a lower price.
// Equivalent to the old margin when VAT is in the customer price:
// cogs% = (1 - margin) / (1 + VAT).
export function equivalentCogsPct({ marginPct = 55, vatPct = 0 } = {}) {
  let margin = Number(marginPct);
  if (!Number.isFinite(margin)) margin = 55;
  margin = Math.min(90, Math.max(0, margin));
  const vat = clampPct(vatPct);
  const ratio = (1 - margin / 100) / (1 + vat / 100);
  return Math.round(ratio * 1000) / 10;
}

export function landedCogs(costCny, store = {}) {
  const rate = Number(store.cny_per_currency);
  const fx = Number.isFinite(rate) && rate > 0 ? rate : 1;
  const product = Math.max(0, Number(costCny) || 0) / fx;
  const duty = product * (clampPct(store.duty_pct) / 100);
  const shipping = Math.max(0, Number(store.shipping_local) || 0);
  return money(product + duty + shipping);
}

function clampCogsPct(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 5 || n > 80) return fallback;
  return n;
}

export function activeCogsPct(store = {}, now = new Date()) {
  const normal = clampCogsPct(store.cogs_target_pct, equivalentCogsPct({ vatPct: store.vat_pct }));
  const launch = Number(store.launch_cogs_pct);
  const until = String(store.launch_until || '').slice(0, 10);
  const today = (now instanceof Date ? now : new Date(now)).toISOString().slice(0, 10);
  if (Number.isFinite(launch) && launch >= 5 && launch <= 80 && /^\d{4}-\d{2}-\d{2}$/.test(until) && until >= today) {
    return { pct: launch, launch: true, until };
  }
  return { pct: normal, launch: false, until: until || '' };
}

export function charmPrice(price, ending) {
  const n = Number(price);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (ending === 'whole') return Math.max(1, Math.round(n));
  if (ending === '.99' || ending === '.95') {
    const tail = ending === '.99' ? 0.99 : 0.95;
    let dollars = Math.floor(n);
    let next = Math.round((dollars + tail) * 100) / 100;
    if (next + 0.001 < n) next = Math.round((dollars + 1 + tail) * 100) / 100;
    return next;
  }
  return money(n);
}

// Suggested price for Finds and AI Picks. Does not call priceFor.
export function quoteOffer(costCny, store = {}, now = new Date(), extra = {}) {
  const landed = landedFromSupplier(costCny, store, { route: 'clothing' });
  return quoteFromCogs(landed, store, now, extra);
}

function explicitCogsTarget(store = {}) {
  const n = Number(store.cogs_target_pct);
  return store.cogs_target_pct != null && Number.isFinite(n) && n >= 5 && n <= 80 ? n : null;
}

// Deterministic retail from a landed COGS in shop currency. No AI.
// Default: the x4.99 / x9.99 charm nearest 33.5% COGS of (sale + $7.99),
// never under about 32%, and the per-currency low-landed floor (USD: $29.99 under $12).
// A shop COGS % or an active launch COGS % overrides the default target.
export function quoteFromCogs(cogs, store = {}, now = new Date(), extra = {}) {
  const landed = money(cogs);
  if (!(landed > 0)) {
    return { cogs: 0, price: null, compare_at: null, cogs_pct: null, launch: false, shipping_suggestion: SUGGESTION_SHIPPING };
  }
  const active = activeCogsPct(store, now);
  const explicit = explicitCogsTarget(store);
  const target = active.launch ? active.pct : explicit;
  const currency = resolveStoreCurrency(store);
  let price;
  if (target == null) {
    price = calculateSuggestedPricingFromCogsUsd(landed, { currency, store }).price;
  } else {
    const maxPct = Math.max(target, landed <= 15 ? 30 : 35);
    price = calculateSuggestedPricingFromCogsUsd(landed, { targetPct: target, maxPct, currency, store }).price;
    // Same low-landed floor even when a store/launch target is set (USD only today).
    price = applyLowPriceFloor(price, landed, store);
  }
  const floor = Math.max(0, Number(store.price_floor) || 0);
  if (floor > 0 && price < floor) price = snapUpToCharmPrice(floor);
  const fallback = LOW_PRICE_FLOOR[currency]?.price || 29.99;
  if (!isCharmPrice(price)) price = snapUpToCharmPrice(price || fallback);
  return {
    cogs: landed,
    price,
    compare_at: extra.tier ? compareForTier(price, extra.tier) : null,
    compare_tier: extra.tier || null,
    cogs_pct: target == null ? 33.5 : target,
    actual_cogs_pct: Math.round(cogsPctOfGrossOrder(price, landed) * 10) / 10,
    launch: active.launch,
    shipping_suggestion: SUGGESTION_SHIPPING,
  };
}

// ---------------------------------------------------------------------------
// §8 — Import v2 pricing (34% rule, shipping=0, per-variant)
// ---------------------------------------------------------------------------

/**
 * Price from landed cost using the v2 rule: price = smallest charm ≥ landed / 0.34.
 * COGS% = landed / price (stores have free shipping).
 * Floor: per-currency (USD: $29.99 when landed < $12). GBP / EUR have no floor.
 * Respects store-level COGS overrides and launch overrides. Never floors a manual price
 * (callers must skip this function when payload.price_manual is set).
 */
export function quoteFromCogsV2(landed, store = {}, now = new Date(), extra = {}) {
  const cogs = Number(landed);
  if (!(cogs > 0)) return { cogs: 0, price: null, actual_cogs_pct: null };

  // Only override default 34% when a launch or explicit store target is set.
  // activeCogsPct() derives a value from marginPct even when nothing is set,
  // so we check the explicit keys directly.
  const explicitPct = explicitCogsTarget(store);
  const launchActive = activeCogsPct(store, now);
  const launchPct = launchActive.launch ? launchActive.pct : null;
  const launch = launchActive.launch;
  const targetPct = launchPct || explicitPct || 34;

  const ending = effectiveEnding(store);
  let price = charmPrice(cogs / (targetPct / 100), ending);
  // Floor only when no launch / explicit target override is in play.
  if (!launchPct && !explicitPct) {
    price = applyLowPriceFloor(price, cogs, store, { priceManual: Boolean(extra.priceManual) });
  }

  if (store.price_floor && price < Number(store.price_floor)) {
    price = charmPrice(Number(store.price_floor), ending);
  }

  const actual_cogs_pct = price > 0 ? Math.round((cogs / price) * 1000) / 10 : null;

  return {
    cogs,
    price,
    compare_at: null,
    cogs_pct: actual_cogs_pct,
    actual_cogs_pct,
    launch: !!launch,
    shipping_suggestion: 0,
  };
}

// Competitor or USD source with no supplier cost: price at the competitor's
// exact price (no charm snap). COGS is still unknown, so the job shows
// Needs cost; entering a cost reprices with the normal charm rule.
export function provisionalQuote(competitorPrice, store = {}) {
  const n = Number(competitorPrice);
  if (!(n > 0)) return null;
  const snapped = charmPrice(n, effectiveEnding(store));
  return {
    cogs: null,
    price: snapped,
    compare_at: null,
    compare_tier: null,
    cogs_pct: null,
    launch: false,
    provisional: true,
    needs_cost: true,
    competitor_price: snapped,
    currency: store.currency || '',
    shipping_suggestion: SUGGESTION_SHIPPING,
  };
}

// What the Shopify draft is priced at. COGS % (or launch COGS % while it
// is active) is the only per-store driver. Candidate margin is not used.
export function publishPricing(candidate, store, now = new Date()) {
  const quote = quoteOffer(candidate?.cost_cny, store, now);
  return {
    currency: store.currency,
    currency_symbol: store.currency_symbol || '',
    cny_per_currency: Number(store.cny_per_currency) || 0,
    landed: quote.cogs,
    retail: quote.price,
    compare_at: quote.compare_at,
    cogs_pct: quote.cogs_pct,
    launch: quote.launch,
    vat_pct: clampPct(store.vat_pct),
    margin_pct: null,
  };
}

export function beroasFor({ price, cogs, store, shipping }) {
  const selling = money(price);
  const landed = money(Math.max(0, Number(cogs) || 0));
  const ship = shipping != null ? Math.max(0, Number(shipping) || 0) : Math.max(0, Number(store?.shipping_local) || 0);
  const gross = selling + ship;
  const fees = money(gross * 0.029 + 0.3);
  const net = money(gross - fees);
  const contribution = money(net - landed);
  const result = {
    price: selling,
    cogs: landed,
    shipping: ship,
    fees,
    net,
    contribution,
    beroas: null,
    cogs_pct: gross > 0 ? Math.round((landed / gross) * 1000) / 10 : null,
    formula: 'net / (net - COGS)',
    fees_formula: '(price + shipping) * 2.9% + 0.30',
    assumptions: { payment_fee_pct: 2.9, payment_fee_fixed: 0.3, shipping: ship },
  };
  if (!(net > 0) || contribution <= 0) return result;
  result.beroas = Math.round((net / contribution) * 100) / 100;
  return result;
}
