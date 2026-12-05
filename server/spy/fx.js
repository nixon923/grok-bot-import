/**
 * FX rates. CNY → USD uses charmPricing.FX_DEFAULT (6.858).
 * USD → store currency uses TO_USD: divide USD by TO_USD[currency].
 * TO_USD[GBP]=1.3172 means 1 GBP costs $1.3172 USD (i.e. 1 USD = 1/1.3172 GBP).
 * GBP and EUR are updated at runtime by initFxRates (server/fxRates.js) using
 * the 30-day ECB average. All callers share this same mutable object.
 */

export const TO_USD = {
  USD: 1,
  GBP: 1.3172, // fallback; overwritten by live 30-day ECB average on startup
  EUR: 1.1002, // fallback; overwritten by live 30-day ECB average on startup
  AUD: 0.65,
  CAD: 0.73,
  CNY: 1 / 6.858,
};

/**
 * Update the live GBP and EUR rates.
 * Called by fxRates.js; callers reading TO_USD see the new values immediately.
 * @param {number} gbpAvg - 30-day average of USD→GBP (1 USD buys this many GBP)
 * @param {number} eurAvg - 30-day average of USD→EUR
 */
export function setLiveFxRates(gbpAvg, eurAvg) {
  if (gbpAvg > 0) TO_USD.GBP = Math.round((1 / gbpAvg) * 100000) / 100000;
  if (eurAvg > 0) TO_USD.EUR = Math.round((1 / eurAvg) * 100000) / 100000;
}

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