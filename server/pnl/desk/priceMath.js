// Pure price maths for the P&L product check. No DB, no Node APIs: the desk
// imports this too, so the numbers it shows while you type a price are the
// same numbers the server uses.
import { charmCandidates, snapUpToCharmPrice } from '../../charmPricing.js';

const r2 = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);
const r4 = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10000) / 10000);

// Payment processing per sale (CLAUDE.md pricing rules, unit-economics skill).
export const FEE_RATE = 0.029;
export const FEE_FIXED = 0.3;

/**
 * One sale at a price, before ads (the owner's unit-economics formula):
 *   net    = what the sale brings in (price ÷ gross-up for discounts / VAT) − 2.9% − $0.30
 *   profit = net − landed cost  → also the most one sale can spend on ads
 *   BEROAS = net ÷ profit       → the ROAS at which ads eat the whole profit
 * Reference: $64.99, cost $20.95 → net 62.81, profit 41.86, BEROAS 1.50.
 */
export function unitEconomics(price, cost, grossUp = 1) {
  const p = Number(price);
  const c = Number(cost);
  if (!(p > 0) || cost == null || !Number.isFinite(c)) return null;
  const net = p / (grossUp > 0 ? grossUp : 1) - (p * FEE_RATE + FEE_FIXED);
  const profit = net - c;
  return { net: r2(net), profit: r2(profit), cogs_pct: r4(c / (p / (grossUp > 0 ? grossUp : 1))), be_roas: profit > 0 ? r2(net / profit) : null, margin: net > 0 ? r4(profit / net) : null };
}

/** Charm price for a unit cost at a COGS target (gross-up = customer price ÷ net revenue, VAT). */
export function suggestPrice(unitCost, targetPct, grossUp = 1) {
  if (!(unitCost > 0) || !(targetPct > 0)) return null;
  return snapUpToCharmPrice((unitCost / targetPct) * (grossUp || 1));
}

/** Next charm price (x4.99 / x9.99) above or below a price: the desk's − / + buttons. */
export function stepCharm(price, dir) {
  const p = Number(price) || 0;
  if (dir > 0) return snapUpToCharmPrice(p + 0.01);
  const below = charmCandidates(Math.max(p, 4.99)).filter((x) => x < p - 0.001);
  return below.length ? below[below.length - 1] : 4.99;
}

/**
 * Compare-at that keeps the old % off (rounded up to the next $5) and only ever goes up:
 * a lower price keeps the old compare-at. Never more than 50% off (Merchant Center).
 */
export function compareFor(newPrice, oldPrice, oldCompare) {
  const op = Number(oldPrice); const oc = Number(oldCompare);
  if (!(oc > op) || !(op > 0)) return null;
  let c = Math.max(oc, Math.ceil(((newPrice * oc) / op) / 5) * 5);
  if (c > newPrice * 2) {
    const cap = Math.floor(newPrice * 2); // largest whole dollar ending in 9 (e.g. $44.99 → $89)
    c = cap - ((((cap - 9) % 10) + 10) % 10);
  }
  return c > newPrice ? c : null;
}
