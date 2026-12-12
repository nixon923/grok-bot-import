// Pure math for the metrics API — no I/O, no DB.
// All rollup ratios are computed from sums (never averages of daily ratios).

/** Add two nullable numbers; returns null if either is null. */
function addN(a, b) {
  if (a == null || b == null) return null;
  return a + b;
}

function r2(n) { return n == null ? null : Math.round(n * 100) / 100; }
function r4(n) { return n == null ? null : Math.round(n * 10000) / 10000; }

/**
 * Compute per-day derived fields from raw day data.
 *
 * @param {object} d - raw day fields
 * @param {number} cogsPct - COGS % (0–1)
 * @param {object} cfg - store config (mbFeePct, feePct, feeFixed, payoutFxFeePct, cogsPctFallback)
 * @returns {object} computed day fields added to d
 */
export function computeDayFields(d, cogsPct, cfg) {
  const {
    ads = {},
    shop = {},
    server_matched = {},
    fx = {},
    purchases = {},
    true_profit,
  } = d;

  const fxRate = fx.rate ?? null;
  const spendCad = ads.spend_cad ?? null;
  const spendStore = spendCad != null && fxRate != null ? r2(spendCad * fxRate) : null;

  const gross = shop.gross ?? null;
  const refunds = shop.refunds ?? null;
  const qty = shop.qty ?? null;
  const netRevenue = gross != null && refunds != null ? r2(gross - refunds) : null;

  const ordersPaid = server_matched.orders_paid ?? null;
  const mbFee = spendStore != null ? r2(spendStore * (cfg.mbFeePct ?? 0)) : null;
  const co = d.cogs_override;
  const cogsEst = co?.amount != null ? r2(co.amount) : (netRevenue != null ? r2(netRevenue * cogsPct) : null);
  const cogsSource = co?.amount != null ? (co.source || 'override') : 'estimate_pct';
  const metaSpend = d.meta?.spend_store ?? 0;

  // payout FX fee: on gross (not net), cfg.payoutFxFeePct
  const payoutFxFeePct = cfg.payoutFxFeePct ?? 0;
  const payoutFxFee = gross != null ? r2(gross * payoutFxFeePct) : null;

  // Fee estimate vs actual (from true_profit when available)
  let feesEst = null;
  let feesSource = 'estimate';
  if (true_profit?.available && true_profit.row?.spFees != null) {
    feesEst = r2(true_profit.row.spFees);
    feesSource = 'actual';
    // when actual, don't add payoutFxFee on top
  } else {
    const feePct = cfg.feePct ?? 0.035;
    const feeFixed = cfg.feeFixed ?? 0.21;
    if (netRevenue != null) {
      const pctFee = netRevenue * feePct;
      const fixedFee = (ordersPaid ?? 0) * feeFixed;
      const pfFee = payoutFxFee ?? 0;
      feesEst = r2(pctFee + fixedFee + pfFee);
    }
  }

  // profit_est = net_revenue - cogs_est - fees_est - spend_store - mb_fee
  let profitEst = null;
  if (netRevenue != null && cogsEst != null && feesEst != null && spendStore != null && mbFee != null) {
    profitEst = r2(netRevenue - cogsEst - feesEst - spendStore - metaSpend - mbFee);
  }

  // R71: dispute impact on profit_est
  // disputesAffect: 'revenue' (default R71) | 'profit' | 'none'
  // 'revenue': dispute amounts already baked into net_revenue via shop.refunds (routes.js Part E).
  //            Only fees are subtracted from profit here. chargebackLoss = revenue_impact + fees.
  // 'profit':  old behavior — subtract lost_amount + open_amount + fees from profit (revenue unchanged).
  const disputesAffect = cfg.disputesAffect ?? 'revenue';
  const disputes = d.disputes || null;
  const cbImpact = d.chargeback_impact || null; // R71: pre-computed revenue impact
  const profitEstBeforeDisputes = profitEst;
  let chargebackLoss = 0;

  if (disputesAffect === 'revenue' && cbImpact) {
    // Revenue impact already in net_revenue via adjusted shop.refunds (injected by routes.js)
    // Only subtract fees from profit_est
    const feesOnly = r2(cbImpact.fees || 0);
    const revenueImpact = r2(cbImpact.revenue_subtract || 0);
    chargebackLoss = r2(revenueImpact + feesOnly); // for display (both affected profit)
    if (feesOnly > 0 && profitEst != null) {
      profitEst = r2(profitEst - feesOnly);
    }
  } else if (disputes && disputesAffect === 'profit' && profitEst != null) {
    // Old behavior: subtract amounts + fees from profit (revenue unchanged)
    chargebackLoss = r2(
      (disputes.lost_amount || 0) + (disputes.open_amount || 0) + (disputes.fees || 0),
    );
    if (chargebackLoss > 0) {
      profitEst = r2(profitEst - chargebackLoss);
    }
  }

  const profitPct = profitEst != null && netRevenue != null && netRevenue > 0
    ? r4(profitEst / netRevenue) : null;

  // roas_google = purchases.value_cad / ads.spend_cad (both CAD — fx-free)
  const purchasesValueCad = purchases.value_cad ?? null;
  const roasGoogle = purchasesValueCad != null && spendCad != null && spendCad > 0
    ? r4(purchasesValueCad / spendCad) : null;

  // roas_blended = shop.net_revenue / spend_store
  const roasBlended = netRevenue != null && spendStore != null && spendStore > 0
    ? r4(netRevenue / spendStore) : null;

  return {
    ...d,
    shop: { ...shop, net_revenue: netRevenue, qty, orders: shop.orders ?? null },
    spend_store: spendStore,
    meta_spend_store: r2(metaSpend),
    ad_cost_store: spendStore != null ? r2(spendStore + metaSpend) : null,
    cogs_source: cogsSource,
    mb_fee: mbFee,
    cogs_est: cogsEst,
    fees_est: feesEst,
    fees_source: feesSource,
    profit_est: profitEst,
    // R67: dispute fields (only set when different from base profit_est)
    profit_est_before_disputes: (chargebackLoss > 0 && profitEstBeforeDisputes !== profitEst)
      ? profitEstBeforeDisputes : undefined,
    chargeback_loss: chargebackLoss > 0 ? chargebackLoss : undefined,
    open_disputes: (disputes?.count > 0) ? true : undefined,
    profit_pct: profitPct,
    payout_fx_fee: payoutFxFee,
    roas_google: roasGoogle,
    roas_blended: roasBlended,
  };
}

/**
 * Compute rollup over a list of day objects.
 * Returns null for a field if any day in the window has null for that field (never partial sums).
 *
 * @param {object[]} days - full days array (from: included window)
 * @param {string[]} dates - the dates to include in this rollup window
 * @returns {object} rollup
 */
export function computeRollup(days, dates) {
  if (!dates.length) return null;

  const dayMap = new Map(days.map((d) => [d.date, d]));
  const included = dates.map((date) => ({ date, day: dayMap.get(date) || null }));

  const missing = included.filter((x) => !x.day).map((x) => x.date);
  const present = included.filter((x) => x.day).map((x) => x.day);
  const daysIncluded = dates.length;
  const daysMissing = missing.length;
  const provisional = present.some((d) => d.provisional);

  // Helper: sum a field, returning null if any included date has null for it
  function sumField(key, nested) {
    for (const { date, day } of included) {
      if (!day) return null; // missing day = null rollup
      const val = nested ? day[nested]?.[key] : day[key];
      if (val == null) return null;
    }
    let total = 0;
    for (const { day } of included) {
      const val = nested ? day[nested]?.[key] : day[key];
      total += val;
    }
    return r2(total);
  }

  const spendCad = sumField('spend_cad', 'ads');
  const clicks = sumField('clicks', 'ads');
  const impressions = sumField('impressions', 'ads');
  const purchasesConv = sumField('conversions', 'purchases');
  const purchasesValueCad = sumField('value_cad', 'purchases');
  const shopGross = sumField('gross', 'shop');
  const shopRefunds = sumField('refunds', 'shop');
  const shopNetRevenue = sumField('net_revenue', 'shop');
  const shopQty = sumField('qty', 'shop');
  const shopOrders = sumField('orders', 'shop');
  const smOrdersPaid = sumField('orders_paid', 'server_matched');
  const smOrdersWithClick = sumField('orders_with_click', 'server_matched');
  const smValue = sumField('value', 'server_matched');
  const smRefundedOrders = sumField('refunded_orders', 'server_matched');
  const serverNetValue = sumField('net_value', 'server');
  const serverOrders = sumField('orders', 'server');
  const serverRefunds = sumField('refunds', 'server');
  const serverPaidLikely = sumField('paid_likely', 'server');
  const serverPaidLikelyWithClick = sumField('paid_likely_with_click', 'server');
  const spendStore = sumField('spend_store');
  const metaSpendStore = sumField('meta_spend_store');
  const adCostStore = sumField('ad_cost_store');
  const metaServerValue = sumField('server_value', 'meta');
  const metaServerOrders = sumField('server_orders', 'meta');
  const mbFee = sumField('mb_fee');
  const cogsEst = sumField('cogs_est');
  const feesEst = sumField('fees_est');
  const payoutFxFee = sumField('payout_fx_fee');
  const profitEst = sumField('profit_est');

  // Ratios from sums (not averages of daily ratios)
  const roasGoogle = purchasesValueCad != null && spendCad != null && spendCad > 0
    ? r4(purchasesValueCad / spendCad) : null;
  const roasBlended = shopNetRevenue != null && spendStore != null && spendStore > 0
    ? r4(shopNetRevenue / spendStore) : null;
  const cpcCad = clicks != null && spendCad != null && clicks > 0
    ? r4(spendCad / clicks) : null;
  const cpcStore = clicks != null && spendStore != null && clicks > 0
    ? r4(spendStore / clicks) : null;
  const cpaCad = purchasesConv != null && spendCad != null && purchasesConv > 0
    ? r4(spendCad / purchasesConv) : null;
  const convRate = clicks != null && purchasesConv != null && clicks > 0
    ? r4(purchasesConv / clicks) : null;
  const serverRoas = serverNetValue != null && spendStore != null && spendStore > 0
    ? r4(serverNetValue / spendStore) : null;
  const metaServerRoas = metaServerValue != null && metaSpendStore != null && metaSpendStore > 0
    ? r4(metaServerValue / metaSpendStore) : null;
  const serverCapturePct = serverPaidLikely != null && serverPaidLikelyWithClick != null && serverPaidLikely > 0
    ? Math.round((serverPaidLikelyWithClick / serverPaidLikely) * 10000) / 100 : null;
  const profitPct = profitEst != null && shopNetRevenue != null && shopNetRevenue > 0
    ? r4(profitEst / shopNetRevenue) : null;

  return {
    days_included: daysIncluded,
    days_missing: daysMissing,
    missing_dates: missing.length ? missing : undefined,
    provisional,
    sums: {
      spend_cad: spendCad,
      clicks,
      impressions,
      purchases_conversions: purchasesConv,
      purchases_value_cad: purchasesValueCad,
      shop_gross: shopGross,
      shop_refunds: shopRefunds,
      shop_net_revenue: shopNetRevenue,
      shop_qty: shopQty,
      shop_orders: shopOrders,
      server_matched_orders_paid: smOrdersPaid,
      server_matched_orders_with_click: smOrdersWithClick,
      server_matched_value: smValue,
      server_matched_refunded_orders: smRefundedOrders,
      spend_store: spendStore,
      meta_spend_store: metaSpendStore,
      ad_cost_store: adCostStore,
      meta_server_value: metaServerValue,
      meta_server_orders: metaServerOrders,
      mb_fee: mbFee,
      cogs_est: cogsEst,
      fees_est: feesEst,
      payout_fx_fee: payoutFxFee,
      profit_est: profitEst,
      server_net_value: serverNetValue,
      server_orders: serverOrders,
      server_refunds: serverRefunds,
    },
    ratios: {
      roas_google: roasGoogle,
      roas_blended: roasBlended,
      server_roas: serverRoas,
      server_capture_pct: serverCapturePct,
      meta_server_roas: metaServerRoas,
      cpc_cad: cpcCad,
      cpc_store: cpcStore,
      cpa_cad: cpaCad,
      conv_rate: convRate,
      profit_pct: profitPct,
    },
  };
}

/**
 * Build rollup windows anchored at `to`.
 * d1, d3, d7, range: anchored at to.
 * d3_final, d7_final: anchored at finalThrough.
 */
export function buildRollups(days, from, to, finalThrough) {
  const sortedDates = days.map((d) => d.date).sort();

  function datesInWindow(anchor, nDays) {
    const anchorDt = new Date(`${anchor}T00:00:00Z`);
    const start = new Date(anchorDt);
    start.setUTCDate(start.getUTCDate() - (nDays - 1));
    const startStr = start.toISOString().slice(0, 10);
    return sortedDates.filter((d) => d >= startStr && d <= anchor);
  }

  return {
    d1: computeRollup(days, datesInWindow(to, 1)),
    d3: computeRollup(days, datesInWindow(to, 3)),
    d7: computeRollup(days, datesInWindow(to, 7)),
    range: computeRollup(days, sortedDates.filter((d) => d >= from && d <= to)),
    d3_final: finalThrough ? computeRollup(days, datesInWindow(finalThrough, 3)) : null,
    d7_final: finalThrough ? computeRollup(days, datesInWindow(finalThrough, 7)) : null,
  };
}
