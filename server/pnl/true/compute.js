// True-profit row computation.
// All amounts in store currency (USD for Adler House) unless noted.
//
// CM = NetRev − (COGS + SPfees + PPfees + TPfee + disputes + payoutFxFee)
// Ads = Google_USD + Shop + MB
// StoreProfit = CM − Ads − StoreFixed
// TrueProfit  = StoreProfit − SharedAlloc
//
// ROAS_google  = GoogleRev / Google_USD
// ROAS_blended = NetRev / (Google_USD + Shop)
// CM%_14d      = Σ14d CM / Σ14d NetRev  (or single-day if only one day provided)
// BEROAS_google  = 1.10 / CM%_14d
// BEROAS_blended = 1    / CM%_14d
// (with fixed: use PTD (CM−StoreFixed)/NetRev as CM%)
// TargetROAS = 1.10 / (CM% − Fixed% − target_margin)

/**
 * Compute PayPal fees for a day.
 * @param {number} ppRev       - Revenue paid via PayPal gateway
 * @param {number} ppOrders    - Number of PayPal orders
 * @param {number} paypalPct   - PayPal fee rate (e.g. 0.0435)
 * @param {number} paypalFixed - PayPal fixed fee per transaction (e.g. 0)
 */
export function computePaypalFees(ppRev, ppOrders, paypalPct, paypalFixed) {
  if (!ppRev && !ppOrders) return 0;
  return (ppRev || 0) * (paypalPct || 0) + (ppOrders || 0) * (paypalFixed || 0);
}

/**
 * Compute all true-profit fields for a day.
 *
 * @param {object} p
 * @param {number} p.netRev           - Net revenue (store ccy)
 * @param {number} p.cogsOnDate       - COGS for orders created on this date
 * @param {number} p.cogsReversals    - COGS reversed for restocked refunds
 * @param {number} p.spFees           - Shopify Payments fees
 * @param {number} p.ppFees           - PayPal fees
 * @param {number} p.tpFee            - Third-party processor fee (default 0)
 * @param {number} p.disputes         - Net disputes/adjustments (positive = net loss)
 * @param {number|null} p.googleCAD   - Google Ads spend in CAD
 * @param {number} p.shopAds          - Shop channel ads in store ccy
 * @param {number} p.fxRate           - CAD → store ccy rate
 * @param {number} p.mbFeePct         - MOAR Brands fee pct on Google spend (e.g. 0.10)
 * @param {number} p.storeFixed       - Store-specific fixed costs (daily)
 * @param {number} p.sharedAlloc      - Shared allocated fixed costs (daily)
 * @param {number|null} p.googleRev   - Google-attributed revenue (for ROAS_google)
 * @param {number} [p.metaAds]          - Meta ad spend (future; stub 0 in P1)
 * @param {number[]} [p.cm14d]          - Array of [CM, NetRev] pairs for the last 14 days (for rolling CM%)
 * @param {object} [p.settings]         - SETTINGS overrides
 * @param {number} [p.payoutFxFeePct]   - Payout FX conversion fee % on gross captured (default 0)
 * @param {number} [p.grossCaptured]    - Gross captured revenue for payoutFxFee calc (defaults to netRev when omitted)
 * @returns {TrueRow}
 */
export function computeTrueRow(p) {
  const {
    netRev = 0,
    cogsOnDate = 0,
    cogsReversals = 0,
    spFees = 0,
    ppFees = 0,
    tpFee = 0,
    disputes = 0,
    googleCAD = null,
    shopAds = 0,
    fxRate,
    mbFeePct = 0.10,
    storeFixed = 0,
    sharedAlloc = 0,
    googleRev = null,
    metaAds = 0,
    cm14d = null,
    settings = {},
    payoutFxFeePct = 0,
    grossCaptured,
  } = p;

  // Net COGS (reversals reduce COGS)
  const netCogs = Math.max(0, cogsOnDate - cogsReversals);

  // Google ads in store currency
  const googleUSD =
    googleCAD != null && fxRate != null ? googleCAD * fxRate : null;

  // MB fee = mbFeePct% of Google spend in store currency
  const mbFee = googleUSD != null ? googleUSD * mbFeePct : null;

  // Payout FX conversion fee — applied on gross captured revenue (not net).
  // refunds do not reduce this fee since the payout processor charges on gross.
  const grossForFxFee = grossCaptured != null ? grossCaptured : netRev;
  const payoutFxFee = grossForFxFee * (payoutFxFeePct || 0);

  // Contribution margin
  const cm = netRev - (netCogs + spFees + ppFees + tpFee + disputes + payoutFxFee);
  const cmPct = netRev > 0 ? cm / netRev : null;

  // Ads total
  const googleForAds = googleUSD ?? 0;
  const mbForAds = mbFee ?? 0;
  const totalAds = googleForAds + shopAds + mbForAds + (metaAds || 0);

  // Store profit and true profit
  const storeProfit = cm - totalAds - storeFixed;
  const trueProfit = storeProfit - sharedAlloc;

  // ROAS
  const roas_google =
    googleRev != null && googleUSD != null && googleUSD > 0
      ? googleRev / googleUSD
      : null;
  const roas_blended =
    googleForAds + shopAds > 0 ? netRev / (googleForAds + shopAds) : null;

  // Rolling 14-day CM%
  let cm14dPct = cmPct; // default: single-day
  if (cm14d && cm14d.length > 0) {
    const sumCm = cm14d.reduce((s, [c]) => s + c, 0);
    const sumRev = cm14d.reduce((s, [, r]) => s + r, 0);
    cm14dPct = sumRev > 0 ? sumCm / sumRev : cmPct;
  }

  // BEROAS
  const beroas_google = cm14dPct != null && cm14dPct > 0 ? 1.10 / cm14dPct : null;
  const beroas_blended = cm14dPct != null && cm14dPct > 0 ? 1.0 / cm14dPct : null;

  // With fixed: use (CM - StoreFixed) / NetRev
  const cmPctWithFixed = netRev > 0 ? (cm - storeFixed) / netRev : null;
  const beroas_google_fixed =
    cmPctWithFixed != null && cmPctWithFixed > 0 ? 1.10 / cmPctWithFixed : null;

  // TargetROAS = 1.10 / (CM% - Fixed% - target_margin)
  const targetMargin = settings.target_margin_default ?? 0.10;
  const fixedPct = netRev > 0 ? storeFixed / netRev : 0;
  const targetDenom = (cmPct ?? 0) - fixedPct - targetMargin;
  const targetROAS = targetDenom > 0 ? 1.10 / targetDenom : null;

  return {
    netRev: round2(netRev),
    netCogs: round2(netCogs),
    cogsOnDate: round2(cogsOnDate),
    cogsReversals: round2(cogsReversals),
    spFees: round2(spFees),
    ppFees: round2(ppFees),
    tpFee: round2(tpFee),
    disputes: round2(disputes),
    payoutFxFee: round2(payoutFxFee),
    cm: round2(cm),
    cmPct: cmPct != null ? round4(cmPct) : null,
    googleCAD: googleCAD != null ? round2(googleCAD) : null,
    googleUSD: googleUSD != null ? round2(googleUSD) : null,
    shopAds: round2(shopAds),
    mbFee: mbFee != null ? round2(mbFee) : null,
    metaAds: round2(metaAds || 0),
    totalAds: round2(totalAds),
    storeFixed: round2(storeFixed),
    sharedAlloc: round2(sharedAlloc),
    storeProfit: round2(storeProfit),
    trueProfit: round2(trueProfit),
    googleRev: googleRev != null ? round2(googleRev) : null,
    roas_google: roas_google != null ? round4(roas_google) : null,
    roas_blended: roas_blended != null ? round4(roas_blended) : null,
    cm14dPct: cm14dPct != null ? round4(cm14dPct) : null,
    beroas_google: beroas_google != null ? round2(beroas_google) : null,
    beroas_blended: beroas_blended != null ? round2(beroas_blended) : null,
    beroas_google_fixed: beroas_google_fixed != null ? round2(beroas_google_fixed) : null,
    targetROAS: targetROAS != null ? round2(targetROAS) : null,
    fxRate,
  };
}

/**
 * Aggregate an array of daily TrueRows into a period total.
 * Uses rolling CM% from the period for BEROAS.
 */
export function aggregateTrueRows(rows) {
  if (!rows.length) return null;

  const sumOf = (key) => rows.reduce((s, r) => s + (r[key] ?? 0), 0);

  const netRev = sumOf('netRev');
  const cm = sumOf('cm');
  const cogsOnDate = sumOf('cogsOnDate');
  const cogsReversals = sumOf('cogsReversals');
  const netCogs = sumOf('netCogs');
  const spFees = sumOf('spFees');
  const ppFees = sumOf('ppFees');
  const tpFee = sumOf('tpFee');
  const disputes = sumOf('disputes');
  const googleCAD = rows.some((r) => r.googleCAD != null) ? sumOf('googleCAD') : null;
  const googleUSD = rows.some((r) => r.googleUSD != null) ? sumOf('googleUSD') : null;
  const shopAds = sumOf('shopAds');
  const mbFee = rows.some((r) => r.mbFee != null) ? sumOf('mbFee') : null;
  const metaAds = sumOf('metaAds');
  const totalAds = sumOf('totalAds');
  const storeFixed = sumOf('storeFixed');
  const sharedAlloc = sumOf('sharedAlloc');
  const storeProfit = sumOf('storeProfit');
  const trueProfit = sumOf('trueProfit');
  const googleRev = rows.some((r) => r.googleRev != null) ? sumOf('googleRev') : null;

  const cmPct = netRev > 0 ? cm / netRev : null;
  const beroas_google = cmPct != null && cmPct > 0 ? 1.10 / cmPct : null;
  const beroas_blended = cmPct != null && cmPct > 0 ? 1.0 / cmPct : null;

  const roas_google =
    googleRev != null && googleUSD != null && googleUSD > 0
      ? googleRev / googleUSD
      : null;
  const roas_blended =
    googleUSD != null && shopAds > 0
      ? netRev / ((googleUSD ?? 0) + shopAds)
      : googleUSD != null && googleUSD > 0
      ? netRev / googleUSD
      : null;

  const fxRate = rows[rows.length - 1]?.fxRate ?? null;

  return {
    netRev: round2(netRev),
    netCogs: round2(netCogs),
    cogsOnDate: round2(cogsOnDate),
    cogsReversals: round2(cogsReversals),
    spFees: round2(spFees),
    ppFees: round2(ppFees),
    tpFee: round2(tpFee),
    disputes: round2(disputes),
    cm: round2(cm),
    cmPct: cmPct != null ? round4(cmPct) : null,
    googleCAD: googleCAD != null ? round2(googleCAD) : null,
    googleUSD: googleUSD != null ? round2(googleUSD) : null,
    shopAds: round2(shopAds),
    mbFee: mbFee != null ? round2(mbFee) : null,
    metaAds: round2(metaAds),
    totalAds: round2(totalAds),
    storeFixed: round2(storeFixed),
    sharedAlloc: round2(sharedAlloc),
    storeProfit: round2(storeProfit),
    trueProfit: round2(trueProfit),
    googleRev: googleRev != null ? round2(googleRev) : null,
    roas_google: roas_google != null ? round4(roas_google) : null,
    roas_blended: roas_blended != null ? round4(roas_blended) : null,
    cm14dPct: cmPct != null ? round4(cmPct) : null,
    beroas_google: beroas_google != null ? round2(beroas_google) : null,
    beroas_blended: beroas_blended != null ? round2(beroas_blended) : null,
    fxRate,
    days: rows.length,
  };
}

function round2(n) { return Math.round((n ?? 0) * 100) / 100; }
function round4(n) { return Math.round((n ?? 0) * 10000) / 10000; }
