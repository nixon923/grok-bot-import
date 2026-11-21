/**
 * Fixed FX for competitor → target store currency (spy imports).
 * CNY cost uses charmPricing.FX_DEFAULT (6.858) elsewhere.
 */

const TO_USD = {
  USD: 1,
  GBP: 1.27,
  EUR: 1.08,
  AUD: 0.65,
  CAD: 0.73,
  CNY: 1 / 6.858,
};

export function convertToStoreCurrency(amount, fromCurrency, store = {}) {
  const n = Number(amount);
  if (!(n > 0)) return null;
  const from = String(fromCurrency || 'USD').toUpperCase();
  const target = String(store.currency || 'USD').toUpperCase();
  if (from === target) return Math.round(n * 100) / 100;
  const usd = n * (TO_USD[from] ?? 1);
  const rate = TO_USD[target] ?? 1;
  return Math.round((usd / rate) * 100) / 100;
}