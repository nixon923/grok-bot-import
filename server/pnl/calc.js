// Pure financial computation functions for P&L rows.

/**
 * Convert an amount in CAD (or ads-native currency) to store currency.
 * @param {number} amountCAD
 * @param {number} fxRate - CAD → store currency rate
 */
export function fxConvert(amountCAD, fxRate) {
  if (amountCAD == null || fxRate == null) return null;
  return amountCAD * fxRate;
}

/**
 * Compute daily profit.
 * profit = rev - spendStore - mbFee - cogs - transactionFees
 *
 * Note: transFixed is charged once per day (not per order) for simplicity.
 *
 * @param {object} p
 * @param {number} p.rev          - Total net revenue in store currency
 * @param {number|null} p.spendCAD - Ad spend in CAD (null = unknown)
 * @param {number} p.fxRate       - CAD → store currency
 * @param {number} p.cogsPct      - COGS as fraction of revenue (e.g. 0.33)
 * @param {number} p.mbFeePct     - MOAR Brands fee on ad spend (e.g. 0.10)
 * @param {number} [p.transFeePct=0.029] - Payment processing % (Shopify default)
 * @param {number} [p.transFixed=0.30]   - Payment processing flat fee per day
 * @returns {number|null}
 */
export function computeProfit({
  rev,
  spendCAD,
  fxRate,
  cogsPct,
  mbFeePct,
  transFeePct = 0.029,
  transFixed = 0.30,
}) {
  if (rev == null || rev <= 0) return null;
  const spendStore = spendCAD != null && fxRate != null ? spendCAD * fxRate : 0;
  const mbFee = spendStore * mbFeePct;
  const cogs = rev * cogsPct;
  const fees = rev * transFeePct + transFixed;
  return rev - spendStore - mbFee - cogs - fees;
}

/**
 * Compute ROAS (Return on Ad Spend).
 * @param {number} rev        - Revenue in store currency
 * @param {number} spendStore - Ad spend in store currency
 * @returns {number|null}
 */
export function computeRoas(rev, spendStore) {
  if (!spendStore || spendStore <= 0) return null;
  return Math.round((rev / spendStore) * 100) / 100;
}

/**
 * Convert a CPC in CAD to store currency.
 * @param {number|null} cpcCAD
 * @param {number} fxRate
 * @returns {number|null}
 */
export function computeCpcStore(cpcCAD, fxRate) {
  if (cpcCAD == null || fxRate == null) return null;
  return Math.round(cpcCAD * fxRate * 10000) / 10000;
}

/**
 * Compute all derived P&L fields for a day row.
 *
 * @param {object} p
 * @param {object} p.shopifyData  - from fetchDayRevenue
 * @param {object} p.adsData      - from fetchAdsDay
 * @param {object|null} p.metaData - from fetchMetaDay
 * @param {object} p.cfg          - store config
 * @param {number} p.fxRate       - resolved CAD → store currency rate
 * @returns {object} row
 */
export function computeRow({ shopifyData, adsData, metaData, cfg, fxRate }) {
  const rev = shopifyData.onlineNet + shopifyData.shopNet;
  const googleRev = shopifyData.googleRev;
  const metaRevShopify = shopifyData.metaRev;
  const shopRev = shopifyData.shopNet;

  // For sheet column C: "REVENUE" = google-attributed online store revenue
  // For sheet column J: "SHOP REV" = shop channel
  const columnCRev = shopifyData.onlineNet - metaRevShopify; // google + other online

  const spendCAD = adsData?.spendCAD ?? null;
  const cpcCAD = adsData?.cpcCAD ?? null;
  const spendStore = spendCAD != null && fxRate != null ? spendCAD * fxRate : null;
  const cpcStore = computeCpcStore(cpcCAD, fxRate);

  const roas = computeRoas(rev, spendStore);

  const profit = computeProfit({
    rev,
    spendCAD,
    fxRate,
    cogsPct: cfg.cogsPctFallback,
    mbFeePct: cfg.mbFeePct,
  });

  const profitPct = rev > 0 && profit != null ? Math.round((profit / rev) * 10000) / 100 : null;

  const metaSpend = metaData?.spend ?? null;

  return {
    // Revenue
    rev,
    columnCRev,         // Google/other online store rev (sheet col C)
    shopRev,            // Shop channel rev (sheet col J)
    metaRevShopify,     // Meta-attributed rev (sheet col Y)
    googleRev,          // Google-attributed rev
    returns: shopifyData.returns,
    onlineOrders: shopifyData.onlineOrders,
    shopOrders: shopifyData.shopOrders,

    // Ads
    spendCAD,
    spendStore,
    cpcCAD,
    cpcStore,           // CPC in store currency (sheet col T)
    roas,               // combined ROAS

    // Meta
    metaSpend,          // Meta ad spend (sheet col Z)

    // Computed
    mbFee: spendStore != null ? spendStore * cfg.mbFeePct : null,
    cogs: rev * cfg.cogsPctFallback,
    cogsPct: cfg.cogsPctFallback,
    profit,
    profitPct,
    fxRate,

    // Diagnostics
    journeyMissing: shopifyData.journeyMissing,
    cancelledSubtracted: shopifyData.cancelledSubtracted,
    reconciliationWarn: shopifyData.reconciliationWarn,
  };
}
