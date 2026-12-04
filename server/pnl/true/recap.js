// True-profit recap builder.
// If PNL_RECAP_TRUE_LINES=false (default): do not change existing recap.
// If PNL_RECAP_TRUE_LINES=true: append extra lines (Shop, Refunds, TRUE day, BEROAS).
// If PNL_RECAP_REPLACE_PROFIT=true (AND TRUE_LINES=true): replace the profit line too.

import { buildRecap, formatCurrency, formatDate } from '../recap.js';

/**
 * Extend the existing recap with true-profit lines.
 * Always returns the original recap unchanged if PNL_RECAP_TRUE_LINES != 'true'.
 *
 * @param {string} baseRecap  - recap text from buildRecap()
 * @param {object} trueRow    - computed true-profit row
 * @param {object} shopifyRow - base shopify row (from pnl-api)
 * @param {object} cfg        - store config
 * @param {string} date       - 'YYYY-MM-DD'
 * @returns {string}
 */
export function buildTrueRecap(baseRecap, trueRow, cfg, date) {
  const trueLines = process.env.PNL_RECAP_TRUE_LINES === 'true';
  if (!trueLines) return baseRecap;

  const sym = cfg.currency === 'GBP' ? '£' : '$';
  const extra = [];

  // Shop channel line
  if (trueRow.shopAds > 0) {
    extra.push(`Shop Ads: ${formatCurrency(trueRow.shopAds, sym)}`);
  }

  // Refunds line
  if (trueRow.refundsOnDate > 0) {
    extra.push(`Refunds (by date): ${formatCurrency(trueRow.refundsOnDate, sym)}`);
  }

  // TRUE day profit
  const trueLine = trueRow.trueProfit != null
    ? `TRUE ${formatDate(date)}: ${formatCurrency(trueRow.trueProfit, sym)}`
    : null;
  if (trueLine) extra.push(trueLine);

  // BEROAS
  if (trueRow.beroas_blended != null || trueRow.beroas_google != null) {
    const parts = [];
    if (trueRow.beroas_blended != null) parts.push(`Blended ${trueRow.beroas_blended.toFixed(2)}`);
    if (trueRow.beroas_google != null) parts.push(`Google ${trueRow.beroas_google.toFixed(2)}`);
    extra.push(`BEROAS: ${parts.join(' | ')}`);
  }

  if (!extra.length) return baseRecap;

  // Replace profit line if flag is set
  const replaceProfitLine = process.env.PNL_RECAP_REPLACE_PROFIT === 'true';
  let recap = baseRecap;
  if (replaceProfitLine && trueRow.trueProfit != null) {
    // Replace the last "Profit:" line
    recap = recap.replace(
      /^(ROAS:.*?\| Profit:).*$/m,
      `$1 ${formatCurrency(trueRow.trueProfit, sym)} (TRUE)`,
    );
  }

  return recap + '\n' + extra.join('\n');
}

/**
 * Build a standalone true-profit recap for a day (without the base recap).
 */
export function buildTrueOnlyRecap(trueRow, cfg, date) {
  const sym = cfg.currency === 'GBP' ? '£' : '$';
  const lines = [];

  lines.push(`TRUE ${formatDate(date)} — ${cfg.slug}`);
  lines.push(`Net Rev: ${formatCurrency(trueRow.netRev, sym)}`);

  if (trueRow.refundsOnDate > 0) {
    lines.push(`Refunds: ${formatCurrency(trueRow.refundsOnDate, sym)}`);
  }

  lines.push(`CM: ${formatCurrency(trueRow.cm, sym)} (${((trueRow.cmPct || 0) * 100).toFixed(1)}%)`);

  if (trueRow.googleUSD != null) {
    lines.push(`Google: ${formatCurrency(trueRow.googleUSD, sym)} (CA$${(trueRow.googleCAD ?? 0).toFixed(2)})`);
  }
  if (trueRow.shopAds > 0) {
    lines.push(`Shop Ads: ${formatCurrency(trueRow.shopAds, sym)}`);
  }
  if (trueRow.mbFee != null) {
    lines.push(`MB Fee: ${formatCurrency(trueRow.mbFee, sym)}`);
  }

  lines.push(`Store Profit: ${formatCurrency(trueRow.storeProfit, sym)}`);

  if (trueRow.sharedAlloc > 0) {
    lines.push(`Shared Alloc: ${formatCurrency(trueRow.sharedAlloc, sym)}`);
  }
  lines.push(`TRUE Profit: ${formatCurrency(trueRow.trueProfit, sym)}`);

  if (trueRow.beroas_google != null || trueRow.beroas_blended != null) {
    const parts = [];
    if (trueRow.beroas_blended != null) parts.push(`Blended ${trueRow.beroas_blended.toFixed(2)}`);
    if (trueRow.beroas_google != null) parts.push(`Google ${trueRow.beroas_google.toFixed(2)}`);
    lines.push(`BEROAS: ${parts.join(' | ')}`);
  }

  if (trueRow.targetROAS != null) {
    lines.push(`Target ROAS: ${trueRow.targetROAS.toFixed(2)}`);
  }

  if (trueRow.flags?.length) {
    lines.push(`FLAGS: ${trueRow.flags.join(', ')}`);
  }

  return lines.join('\n');
}
