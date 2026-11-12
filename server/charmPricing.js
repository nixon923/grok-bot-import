// Sale prices end in 4.99 or 9.99 and only move up. The chosen charm is the one
// whose COGS% of (sale + $7.99) is nearest 33.5% without falling under about 32%.

export const SUGGESTION_SHIPPING = 7.99;
export const FX_DEFAULT = 6.858;
export const PLATFORM_RMB = 5.5;
export const VALUE_ADDED_RMB = 1.5;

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

export function suggestSalePriceForCogsUsd(cogs, { targetPct, shipping = SUGGESTION_SHIPPING } = {}) {
  const amount = Number(cogs);
  if (amount < 12 && targetPct == null) return 29.99;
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
  if (amount < 12 && options.targetPct == null) {
    return { price: 29.99, compareAt: null, cogs_pct: cogsPctOfGrossOrder(29.99, amount, options.shipping) };
  }
  const price = suggestSalePriceForCogsUsd(amount, options);
  return {
    price,
    compareAt: null,
    cogs_pct: Math.round(cogsPctOfGrossOrder(price, amount, options.shipping) * 10) / 10,
  };
}

export function yunexpressCny(weightG, market = 'US') {
  const grams = Number(weightG);
  const kg = (Number.isFinite(grams) && grams > 0 ? grams : 400) / 1000;
  const country = String(market || 'US').toUpperCase();
  // US clothing card. Canada uses the same card. UK and DE cards were not in the reference extracts.
  if (country === 'UK' || country === 'DE') {
    if (kg * 1000 <= 300) return 68 * kg + 28;
    if (kg * 1000 <= 1000) return 72 * kg + 26;
  }
  if (kg * 1000 <= 600) return 73.5 * kg + 32.75;
  return 78.75 * kg + 22.6;
}

export function landedFromSupplier(costCny, store = {}, extras = {}) {
  const product = Math.max(0, Number(costCny) || 0);
  const domestic = Math.max(0, Number(extras.domesticCny) || 0);
  const freight = extras.freightCny != null ? Number(extras.freightCny) : yunexpressCny(extras.weightG, store.market);
  const totalRmb = product + domestic + freight + PLATFORM_RMB + VALUE_ADDED_RMB;
  const rate = Number(store.cny_per_currency);
  const fx = Number.isFinite(rate) && rate > 0 ? rate : FX_DEFAULT;
  const converted = totalRmb / fx;
  const market = String(store.market || 'US').toUpperCase();
  const duty = market === 'DE' ? 3 : 0;
  const raw = market === 'UK' || market === 'DE' ? converted + duty : converted * 1.03 + 0.3 + duty;
  return Math.round(raw * 100) / 100;
}
