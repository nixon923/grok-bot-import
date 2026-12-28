// Sale prices end in 4.99 or 9.99 and only move up. The chosen charm is the one
// whose COGS% of (sale + $7.99) is nearest 33.5% without falling under about 32%.

import { TO_USD } from './spy/fx.js';

export const SUGGESTION_SHIPPING = 7.99;
export const FX_DEFAULT = 6.858;
export const PLATFORM_RMB = 5.5;
export const VALUE_ADDED_RMB = 1.5;
export const DE_TAX_EUR = 5;

// Real processing fee from the CFO's audit of Shopify fee records
// (3.5% card + 1.5% international card + $0.21 fixed).
// Applies to every market in USD, before converting to store currency.
export const PROCESSING_FEE_PCT = 0.05;
export const PROCESSING_FEE_FIXED_USD = 0.21;

/**
 * Low-landed retail floor, keyed by store currency.
 * Only USD has a floor today; GBP / EUR / others are intentionally empty so one can be added later.
 * A price the user typed (price_manual) is never floored — see applyLowPriceFloor.
 */
export const LOW_PRICE_FLOOR = {
  USD: { maxLanded: 12, price: 29.99 },
};

export function resolveStoreCurrency(store = {}) {
  const raw = String(store.currency || '').toUpperCase();
  if (raw) return raw;
  const market = String(store.market || '').toUpperCase();
  if (market === 'UK') return 'GBP';
  if (market === 'DE') return 'EUR';
  return 'USD';
}

/** If this currency has a floor and landed is under the cutoff, return the floor price; otherwise return `price`. */
export function applyLowPriceFloor(price, landed, store = {}, { priceManual = false } = {}) {
  if (priceManual) return price;
  const rule = LOW_PRICE_FLOOR[resolveStoreCurrency(store)];
  if (!rule) return price;
  if (Number(landed) > 0 && Number(landed) < rule.maxLanded) return rule.price;
  return price;
}

export function charmCandidates(around) {
  const center = Math.max(0, Number(around) || 0);
  const start = Math.max(0, Math.floor(center / 5) * 5 - 30);
  const list = [];
  for (let base = start; base <= center + 40; base += 5) {
    if (base >= 0) list.push(Math.round((base + 4.99) * 100) / 100);
    if (base + 5 >= 0) list.push(Math.round((base + 9.99) * 100) / 100);
  }
  return [...new Set(list)].filter((price) => price >= 4.99).sort((a, b) => a - b);
}

export function snapSuggestedSalePrice(raw) {
  return snapUpToCharmPrice(raw);
}

export function snapUpToCharmPrice(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 4.99;
  const options = charmCandidates(Math.max(n, 4.99)).filter((price) => price + 0.001 >= n);
  if (!options.length) return snapSuggestedSalePrice(n);
  const exact = options.find((price) => Math.abs(price - n) < 0.001);
  if (exact) return exact;
  return options[0];
}

export function isCharmPrice(price) {
  const text = Number(price).toFixed(2);
  return text.endsWith('4.99') || text.endsWith('9.99');
}

export function resolveCogsPctBand(cogs) {
  if (Number(cogs) <= 15) return { minPct: 25, maxPct: 30, targetPct: 27.5 };
  return { minPct: 33, maxPct: 35, targetPct: 33 };
}

export function cogsPctOfGrossOrder(price, cogs, shipping = SUGGESTION_SHIPPING) {
  const gross = Number(price) + Number(shipping);
  if (!(gross > 0)) return 0;
  return (Number(cogs) / gross) * 100;
}

export function suggestSalePriceForCogsUsd(cogs, { targetPct, shipping = SUGGESTION_SHIPPING, currency = 'USD', store } = {}) {
  const amount = Number(cogs);
  const ctx = store || { currency };
  if (targetPct == null) {
    const floored = applyLowPriceFloor(null, amount, ctx);
    if (floored != null) return floored;
  }
  const target = targetPct == null ? 33.5 : Number(targetPct);
  const ideal = amount / (target / 100) - shipping;
  const raised = snapUpToCharmPrice(Math.max(ideal, 4.99));
  const options = charmCandidates(Math.max(ideal, raised)).filter((price) => price + 0.001 >= Math.max(ideal, 4.99));
  const qualified = options.filter((price) => cogsPctOfGrossOrder(price, amount, shipping) >= 31.95);
  const pool = qualified.length ? qualified : [raised];
  let best = pool[0];
  let bestDist = Math.abs(cogsPctOfGrossOrder(best, amount, shipping) - 33.5);
  for (const price of pool) {
    const dist = Math.abs(cogsPctOfGrossOrder(price, amount, shipping) - 33.5);
    if (dist < bestDist - 1e-6 || (Math.abs(dist - bestDist) <= 1e-6 && price > best)) {
      best = price;
      bestDist = dist;
    }
  }
  return best;
}

export function applyMaxCogsPctGrossOrder(price, cogs, { maxPct, shipping = SUGGESTION_SHIPPING } = {}) {
  const band = resolveCogsPctBand(cogs);
  const max = maxPct == null ? band.maxPct : Number(maxPct);
  let current = snapSuggestedSalePrice(price);
  if (isCharmPrice(price) && cogsPctOfGrossOrder(price, cogs, shipping) <= max + 1e-9) return Number(price);
  for (let guard = 0; guard < 12; guard += 1) {
    if (cogsPctOfGrossOrder(current, cogs, shipping) <= max + 1e-9) return current;
    const next = snapUpToCharmPrice(current + 0.02);
    if (next <= current) return current;
    current = next;
  }
  return current;
}

export function roundCompareAtUp(price) {
  return Math.ceil(Number(price) / 0.67 / 10) * 10;
}

export function calculateSuggestedPricingFromCogsUsd(cogs, options = {}) {
  const amount = Number(cogs);
  if (!(amount > 0)) return { price: null, compareAt: null, cogs_pct: null };
  if (options.targetPct == null) {
    const floored = applyLowPriceFloor(null, amount, options.store || { currency: options.currency || 'USD' });
    if (floored != null) {
      return { price: floored, compareAt: null, cogs_pct: cogsPctOfGrossOrder(floored, amount, options.shipping) };
    }
  }
  const price = suggestSalePriceForCogsUsd(amount, options);
  return {
    price,
    compareAt: null,
    cogs_pct: Math.round(cogsPctOfGrossOrder(price, amount, options.shipping) * 10) / 10,
  };
}

// ---------------------------------------------------------------------------
// §8 — Route detection (clothing vs air_cargo)
// ---------------------------------------------------------------------------

const CLOTHING_TAGS = new Set([
  'CLOTHING', 'APPAREL', 'TOPS', 'DRESSES', 'BOTTOMS', 'PANTS', 'TROUSERS',
  'JEANS', 'SHORTS', 'JOGGERS', 'SKIRTS', 'SHIRTS', 'BLOUSES', 'TEES',
  'KNITS', 'HOODS', 'SETS', 'OUTERWEAR',
]);

/**
 * Detect shipping route from product tags.
 * @param {string[]} tags - e.g. ['WOMEN', 'SHOES']
 * @returns {'clothing'|'air_cargo'}
 */
export function detectShippingRoute(tags) {
  if (!Array.isArray(tags)) return 'air_cargo';
  for (const t of tags) {
    if (CLOTHING_TAGS.has(String(t).toUpperCase())) return 'clothing';
  }
  return 'air_cargo';
}

/**
 * YunExpress freight estimate in CNY.
 * @param {number} weightG - weight in grams
 * @param {string} market - 'US'|'CA'|'UK'|'DE'
 * @param {'clothing'|'air_cargo'} route
 * @param {Object} [dims] - { lengthCm, widthCm, heightCm } for volumetric weight (US air_cargo only)
 */
export function yunexpressCny(weightG, market = 'US', route = 'air_cargo', dims = {}) {
  const grams = Number(weightG);
  const rawG = Number.isFinite(grams) && grams > 0 ? grams : 400;
  const country = String(market || 'US').toUpperCase();

  // US / CA air_cargo: use volumetric weight if larger
  let billableG = rawG;
  if ((country === 'US' || country === 'CA') && route === 'air_cargo') {
    const vol = dims.lengthCm && dims.widthCm && dims.heightCm
      ? dims.lengthCm * dims.widthCm * dims.heightCm
      : 0;
    if (vol > 0) {
      const divisor = vol > 9000 ? 8.4 : 8;
      billableG = Math.max(rawG, vol / divisor);
    }
  }

  const kg = billableG / 1000;

  if (country === 'UK') {
    // Shipping ¥ = (billable kg × rate) + ¥26.80 in every UK band. Volumetric weight is off.
    // TODO: UK air_cargo volumetric is disabled because the quote is flat above 3,000cm³. If a real bulky UK order shows "Volume weight" charged, enable a ÷8 divisor for GB air_cargo via per-country volumetric config.
    const base = 26.8;
    if (route === 'clothing') {
      if (rawG <= 300) return 39.9 * kg + base;
      if (rawG <= 1000) return 42 * kg + base;
      return 44.1 * kg + base;
    }
    if (rawG <= 300) return 40.95 * kg + base;
    if (rawG <= 1000) return 43.05 * kg + base;
    return 45.15 * kg + base;
  }

  // DE tiers come from the original app; the source notes say the DE cards were
  // lightly sampled. Do not change these numbers without real YunExpress invoices.
  if (country === 'DE') {
    if (route === 'clothing') {
      if (rawG <= 300) return 71.2 * kg + 33.1;
      return 48.3 * kg + 33.1;
    } else {
      if (rawG <= 300) return 52.4 * kg + 32.07;
      return 49.35 * kg + 33.1;
    }
  }

  // US / CA
  if (route === 'clothing') {
    if (rawG <= 600) return 73.5 * kg + 32.75;
    return 78.75 * kg + 22.6;
  } else {
    if (rawG <= 600) return 103.95 * kg + 34.01;
    return 110.25 * kg + 22.6;
  }
}

/**
 * Landed cost from a direct USD cost (Spy/AliPrice path).
 * Applies the same processing fee as landedFromSupplier, then converts to store currency.
 * Never double-counts the fee — call this once per job.
 */
export function landedFromCostUsd(costUsd, store = {}) {
  const usd = Math.max(0, Number(costUsd) || 0);
  if (!usd) return 0;
  const usdWithFee = usd * (1 + PROCESSING_FEE_PCT) + PROCESSING_FEE_FIXED_USD;
  const currencyRaw = String(store.currency || '').toUpperCase();
  const marketUp = String(store.market || 'US').toUpperCase();
  const currency = currencyRaw || (marketUp === 'UK' ? 'GBP' : marketUp === 'DE' ? 'EUR' : 'USD');
  const fxRate = TO_USD[currency] ?? 1;
  return Math.round((usdWithFee / fxRate) * 100) / 100;
}

export function landedFromSupplier(costCny, store = {}, extras = {}) {
  const product = Math.max(0, Number(costCny) || 0);
  const isFree = extras.isFreeShipping || store.isFreeShipping || false;
  const domestic = isFree ? 0 : Math.max(0, Number(extras.domesticCny) || 0);
  const route = extras.route || detectShippingRoute(extras.tags || store.tags || []);
  const freight = extras.freightCny != null
    ? Number(extras.freightCny)
    : yunexpressCny(extras.weightG, store.market, route, {
        lengthCm: extras.lengthCm,
        widthCm: extras.widthCm,
        heightCm: extras.heightCm,
      });
  const totalRmb = product + domestic + freight + PLATFORM_RMB + VALUE_ADDED_RMB;
  // CNY → USD uses FX_DEFAULT (6.858). USD → store currency uses TO_USD from fx.js.
  // Always use FX_DEFAULT — not store.cny_per_currency (every store row has a non-null
  // default there, e.g. US=7.2, UK=9.2, DE=7.8; honouring it would silently shift US prices).
  const usd = totalRmb / FX_DEFAULT; // CNY → USD
  // Apply processing fee in USD before converting to store currency.
  const usdWithFee = usd * (1 + PROCESSING_FEE_PCT) + PROCESSING_FEE_FIXED_USD;
  // Infer currency from store.currency; fall back to market (UK→GBP, DE→EUR, else USD).
  const currencyRaw = String(store.currency || '').toUpperCase();
  const marketUp = String(store.market || 'US').toUpperCase();
  const currency = currencyRaw || (marketUp === 'UK' ? 'GBP' : marketUp === 'DE' ? 'EUR' : 'USD');
  const fxRate = TO_USD[currency] ?? 1;
  let raw;
  if (currency === 'GBP') {
    raw = usdWithFee / fxRate;
  } else if (currency === 'EUR') {
    raw = usdWithFee / fxRate + DE_TAX_EUR; // DE: flat €5 tax per product (supplier charges €5 per parcel; priced into every product)
  } else {
    raw = usdWithFee; // USD/CA/others: already in USD after fee
  }
  return Math.round(raw * 100) / 100;
}
