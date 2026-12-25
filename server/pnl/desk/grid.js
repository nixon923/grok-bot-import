// R107 PNL desk — pure math. No DB, no network.
// One row per shop-timezone day, the same columns as the old Google Sheet, with
// each input cell tagged by where it came from:
//   manual  typed in the desk (always wins)
//   live    metrics_daily_snapshot (Shopify + Google + Meta, saved by the sync)
//   shopday Google spend re-bucketed into the shop's own day (hourly)
//   sheet   imported from the old Google Sheet
//   invoice exact supplier invoice COGS
//   topup   legacy BuckyDrop top-ups spread over the month as one COGS %
//   est     target COGS % estimate
//   ledger  the order ledger (Shopify orders, synced incrementally) — R108
//   shopify Shopify unit cost per order (COGS when no invoice yet)

// email_ads = email tool / SMS cost on the day (typed, or Grok from QuickBooks);
// other = any other variable cost (contractors, samples…).
export const INPUT_FIELDS = ['revenue', 'refunds', 'shop_refunds', 'gads_ads', 'shop_rev', 'shop_ads', 'meta_ads', 'email_ads', 'fees', 'cogs', 'va', 'other', 'clicks', 'orders'];
export const MONEY_SUM = ['revenue', 'refunds', 'shop_refunds', 'fees', 'gads_ads', 'gads_store', 'mb_fee', 'shop_rev', 'shop_ads', 'meta_ads', 'email_ads', 'cogs', 'va', 'other', 'profit', 'ads_total',
  'fixed', 'net_profit', 'google_value', 'meta_value', 'google_rev', 'meta_rev', 'email_rev', 'cogs_invoice', 'cancelled_lost', 'fees_est', 'var_costs', 'cb_fees'];
export const COUNT_SUM = ['clicks', 'orders', 'shop_orders', 'orders_invoiced', 'orders_costed', 'cancelled', 'uninvoiced_shipped', 'refund_count'];
// Profit margins the break-even card always shows a ROAS for.
const PROFIT_STEPS = [0.1, 0.2, 0.3, 0.4];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const r2 = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);
const r4 = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10000) / 10000);
const has = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
const div = (a, b) => (has(a) && has(b) && Number(b) !== 0 ? Number(a) / Number(b) : null);

export function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function dowOf(date) { return new Date(`${date}T00:00:00Z`).getUTCDay(); }
export function monthDays(month) {
  const out = [];
  for (let d = `${month}-01`; d.slice(0, 7) === month; d = addDays(d, 1)) out.push(d);
  return out;
}
/** Monday on/before the 1st .. Sunday on/after the last day. */
export function weekRange(month) {
  const days = monthDays(month);
  const first = days[0];
  const last = days[days.length - 1];
  const from = addDays(first, -((dowOf(first) + 6) % 7));
  const to = addDays(last, (7 - dowOf(last)) % 7);
  return { from, to };
}

/** One day's variable cost (R111) from its inputs and resolved counts. */
export function dayVariable({ once = 0, rules = [] } = {}, { orders = 0, refunds = 0, gross = 0 } = {}) {
  let s = Number(once) || 0;
  for (const r of rules) {
    if (r.kind === 'per_order') s += r.amount * (Number(orders) || 0);
    else if (r.kind === 'per_refund') s += r.amount * (Number(refunds) || 0);
    else if (r.kind === 'pct') s += r.amount * (Number(gross) || 0);
  }
  return r2(s) || 0;
}

/** Pick the first defined value in priority order; returns [value, source]. */
function pick(cands) {
  for (const [v, src] of cands) if (has(v)) return [Number(v), src];
  return [null, null];
}

/**
 * Resolve one day's inputs.
 * input: { live, sheet, manual, adsShop, invoice: {covered, cogs, lines}, topupPct, actions, sheetFx }
 */
export function resolveDay(date, input = {}, settings = {}) {
  const { live = null, sheet = null, manual = {}, adsShop = null, invoice = null, topupPct = null, actions = [], sheetFx = null, ledger = null, fixed = 0, actionDetail = [], varCosts = null } = input;
  const v = {};
  const src = {};
  const diff = {};
  const set = (k, cands) => { const [val, s] = pick(cands); v[k] = val; src[k] = s; };

  // Revenue is Online Store only. Old snapshot rows without the channel split
  // carried gross incl. the Shop app: take the Shop part out (it has its own column).
  const liveRev = live ? (has(live.online_gross) && (Number(live.online_gross) > 0 || !has(live.gross_sales))
    ? live.online_gross
    : r2((live.gross_sales || 0) - (live.discounts || 0) - (live.shop_app_gross || 0))) : null;
  const chargebacks = live ? Number(live.chargebacks || 0) : 0;
  const cbFees = live ? Number(live.chargeback_fees || 0) : 0;
  const liveRefunds = live ? r2((has(live.online_refunds) ? Number(live.online_refunds) : Number(live.refunds || 0)) + chargebacks) : null;
  const liveFees = live ? r2(Number(live.payment_fees || 0) + cbFees) : null;
  const L = ledger;

  set('revenue', [[manual.revenue, 'manual'], [L?.revenue, 'ledger'], [liveRev, 'live'], [sheet?.revenue, 'sheet']]);
  set('refunds', [[manual.refunds, 'manual'], [L ? r2(L.refunds + chargebacks) : null, 'ledger'], [liveRefunds, 'live'], [sheet?.refunds, 'sheet']]);
  set('shop_refunds', [[manual.shop_refunds, 'manual'], [L?.shop_refunds, 'ledger'], [live?.shop_app_refunds, 'live']]);
  set('shop_rev', [[manual.shop_rev, 'manual'], [L?.shop_rev, 'ledger'], [sheet?.shop_rev, 'sheet'], [live && Number(live.shop_app_gross) > 0 ? live.shop_app_gross : null, 'live']]);
  set('shop_ads', [[manual.shop_ads, 'manual'], [sheet?.shop_ads, 'sheet'], [L && L.shop_ads > 0 ? L.shop_ads : null, 'est']]);
  set('meta_ads', [[manual.meta_ads, 'manual'], [live && Number(live.meta_spend) ? live.meta_spend : null, 'live']]);
  set('va', [[manual.va, 'manual']]);
  set('other', [[manual.other, 'manual']]);
  set('email_ads', [[manual.email_ads, 'manual']]);
  set('orders', [[manual.orders, 'manual'], [L?.orders, 'ledger'], [live?.online_orders ?? live?.orders, 'live']]);
  v.shop_orders = L ? L.shop_orders : (live?.shop_app_orders ?? null);

  // Google spend in the Ads account currency (CAD).
  const useShopDay = settings.ads_day !== 'ads' && adsShop && has(adsShop.spend_ads);
  const liveAds = live && has(live.google_spend_ads) ? live.google_spend_ads : null;
  set('gads_ads', [[manual.gads_ads, 'manual'], [useShopDay ? adsShop.spend_ads : null, 'shopday'], [liveAds, 'live'], [sheet?.gads_ads, 'sheet']]);
  // Old sheet rows only kept CPC (CAD): clicks ≈ spend ÷ CPC.
  const sheetClicks = src.gads_ads === 'sheet' && has(sheet?.cpc_ads) && Number(sheet.cpc_ads) > 0 && has(v.gads_ads) ? Math.round(v.gads_ads / sheet.cpc_ads) : null;
  set('clicks', [[manual.clicks, 'manual'], [useShopDay ? adsShop.clicks : null, 'shopday'], [live?.google_clicks, 'live'], [sheetClicks, 'sheet']]);

  // CAD → store currency.
  let fx = null;
  let fxSrc = null;
  if (src.gads_ads === 'sheet' && has(sheetFx)) { fx = Number(sheetFx); fxSrc = 'sheet'; }
  else if (settings.ads_fx_mode === 'fixed' && has(settings.ads_fx_fixed)) { fx = Number(settings.ads_fx_fixed); fxSrc = 'fixed'; }
  else if (live && has(live.ads_fx_rate)) { fx = Number(live.ads_fx_rate); fxSrc = 'daily'; }
  else if (has(settings.ads_fx_fixed)) { fx = Number(settings.ads_fx_fixed); fxSrc = 'fixed'; }
  else if (has(sheetFx)) { fx = Number(sheetFx); fxSrc = 'sheet'; }
  const fxFee = 1 + (Number(settings.ads_fx_fee_pct) || 0);
  v.fx = r4(fx);
  src.fx = fxSrc;
  if (has(v.gads_ads) && has(fx)) v.gads_store = r2(v.gads_ads * fx * fxFee);
  else if (!has(manual.gads_ads) && live && has(live.google_spend) && src.gads_ads !== 'sheet') v.gads_store = r2(Number(live.google_spend) * fxFee);
  else v.gads_store = null;
  if (!has(v.gads_ads) && has(v.gads_store) && has(live?.ads_fx_rate)) v.gads_ads = r2(v.gads_store / fxFee / live.ads_fx_rate);

  const mbOn = !settings.mb_fee_from || date >= settings.mb_fee_from;
  v.mb_fee = has(v.gads_store) ? r2(v.gads_store * (mbOn ? Number(settings.mb_fee_pct) || 0 : 0)) : null;

  const rev = Number(v.revenue) || 0;
  const shopRev = Number(v.shop_rev) || 0;
  const grossBase = rev + shopRev;

  // Fees: manual > ledger (real Shopify Payments fees per order) > live snapshot > old sheet formula.
  if (has(manual.fees)) { v.fees = Number(manual.fees); src.fees = 'manual'; }
  else if (L) { v.fees = r2(L.fees + cbFees); src.fees = L.fees_est > 0.005 ? 'est' : 'ledger'; }
  else if (has(liveFees) && src.revenue === 'live') { v.fees = liveFees; src.fees = live.fees_is_estimate ? 'est' : 'live'; }
  else if (grossBase > 0) { v.fees = r2(grossBase * (Number(settings.hist_fee_pct) || 0) + (Number(settings.hist_fee_fixed) || 0)); src.fees = 'est'; }
  else { v.fees = null; src.fees = null; }

  // COGS: manual > invoice > top-up % > target %.
  const cogsBase = settings.cogs_on === 'net' ? grossBase - (Number(v.refunds) || 0) - (Number(v.shop_refunds) || 0) : grossBase;
  if (has(manual.cogs)) { v.cogs = Number(manual.cogs); src.cogs = 'manual'; }
  else if (L) {
    // Per order: invoice (exact) > Shopify unit cost > target %. Cancelled / refunded before shipping = 0.
    v.cogs = r2(L.cogs);
    src.cogs = L.orders_costed > 0 && L.orders_invoiced >= L.orders_costed ? 'invoice' : (L.cogs_est > 0.005 ? 'est' : (L.cogs > 0 ? 'shopify' : 'ledger'));
  }
  else if (invoice?.covered) { v.cogs = r2(invoice.cogs || 0); src.cogs = 'invoice'; }
  else if (has(topupPct) && cogsBase > 0) { v.cogs = r2(cogsBase * topupPct); src.cogs = 'topup'; }
  else if (cogsBase > 0) { v.cogs = r2(cogsBase * (Number(settings.cogs_target_pct) || 0)); src.cogs = 'est'; }
  else { v.cogs = null; src.cogs = null; }

  // Reconcile: imported sheet value vs what the desk now shows.
  if (sheet) {
    for (const k of ['revenue', 'refunds', 'gads_ads', 'shop_rev', 'shop_ads']) {
      if (src[k] !== 'sheet' && has(sheet[k]) && Math.abs(Number(sheet[k]) - (Number(v[k]) || 0)) >= 0.01) diff[k] = Number(sheet[k]);
    }
  }

  // Ledger extras for the overview (attribution + COGS coverage).
  // Platform-reported value (server-tracked conversions sent to Google / Meta). 0 = not tracked.
  v.google_value = live && Number(live.google_server_value) > 0 ? Number(live.google_server_value) : null;
  v.meta_value = live && Number(live.meta_server_value) > 0 ? Number(live.meta_server_value) : null;
  v.fees_est = L ? L.fees_est : (src.fees === 'est' ? v.fees : 0);
  for (const k of ['google_rev', 'meta_rev', 'email_rev', 'cogs_invoice', 'cancelled_lost', 'orders_invoiced', 'orders_costed', 'cancelled', 'uninvoiced_shipped']) v[k] = L ? L[k] : null;
  v.refund_count = L ? (L.refund_count ?? null) : null;
  v.cb_fees = cbFees ? r2(cbFees) : null; // Shopify chargeback fee — already inside fees
  // R111 variable costs (chargeback.io alerts, AI credits, per order / per refund / % rules).
  v.var_costs = varCosts ? (dayVariable(varCosts, { orders: (Number(v.orders) || 0) + (Number(v.shop_orders) || 0), refunds: v.refund_count, gross: grossBase }) || null) : null;

  const hasAny = has(v.revenue) || has(v.gads_ads) || has(v.shop_rev) || has(v.refunds);
  v.ads_total = r2((Number(v.gads_store) || 0) + (Number(v.shop_ads) || 0) + (Number(v.meta_ads) || 0) + (Number(v.email_ads) || 0));
  const refundCut = settings.profit_minus_refunds === false ? 0 : (Number(v.refunds) || 0) + (Number(v.shop_refunds) || 0);
  v.profit = hasAny
    ? r2(grossBase - refundCut - (Number(v.fees) || 0) - (Number(v.gads_store) || 0) - (Number(v.mb_fee) || 0)
      - (Number(v.shop_ads) || 0) - (Number(v.meta_ads) || 0) - (Number(v.email_ads) || 0) - (Number(v.cogs) || 0) - (Number(v.va) || 0) - (Number(v.other) || 0)
      - (Number(v.var_costs) || 0))
    : (v.var_costs ? r2(-v.var_costs) : null); // a bill on a day with no sales still costs money
  v.fixed = r2(Number(fixed) || 0);
  v.net_profit = v.profit == null && !v.fixed ? null : r2((Number(v.profit) || 0) - v.fixed);
  deriveRatios(v);
  return {
    date,
    dow: DOW[dowOf(date)],
    provisional: Boolean(live?.provisional),
    has_data: hasAny,
    v, src, diff,
    action: actions.join(' · '),
    action_detail: actionDetail,
  };
}

function deriveRatios(v) {
  const rev = Number(v.revenue) || 0;
  const shopRev = Number(v.shop_rev) || 0;
  v.roas = r2(div(v.revenue, v.gads_store));
  v.mer = r2(div(rev + shopRev, v.ads_total || null));
  v.google_roas_platform = r2(div(v.google_value, v.gads_store));
  v.google_roas_actual = r2(div(v.google_rev, v.gads_store));
  v.meta_roas_platform = r2(div(v.meta_value, v.meta_ads));
  v.meta_roas_actual = r2(div(v.meta_rev, v.meta_ads));
  v.email_roas = r2(div(v.email_rev, v.email_ads));
  v.fee_pct = r4(div(v.fees, rev + shopRev || null));
  v.net_pct = r4(div(v.net_profit, rev + shopRev || null));
  v.invoiced_pct = r4(div(v.orders_invoiced, v.orders_costed || null));
  v.shop_roas = r2(div(v.shop_rev, v.shop_ads));
  v.cogs_pct = r4(div(v.cogs, rev + shopRev || null));
  v.profit_pct = r4(div(v.profit, rev + shopRev || null));
  v.poas = r2(div(v.profit, v.ads_total || null));
  v.cpc_ads = r2(div(v.gads_ads, v.clicks || null));
  v.cpc_store = r2(div(v.gads_store, v.clicks || null));
  v.cvr = r4(div(v.orders, v.clicks || null));
  v.aov = r2(div(v.revenue, v.orders || null));
}

/** Sum rows (money + counts) and recompute ratios. */
export function totalRows(rows) {
  const v = {};
  for (const k of [...MONEY_SUM, ...COUNT_SUM]) {
    let s = 0; let any = false;
    for (const r of rows) if (has(r.v[k])) { s += Number(r.v[k]); any = true; }
    v[k] = any ? (COUNT_SUM.includes(k) ? s : r2(s)) : null;
  }
  deriveRatios(v);
  return v;
}

/** Break-even and target ROAS (revenue ÷ Google spend) from cost shares of revenue. */
export function targetRoas({ cogsPct, feePct = 0, refundPct = 0, mbPct = 0, targets = [], revShare = 1 }) {
  // Shares are of revenue + Shop; ROAS is Online revenue ÷ Google spend, so scale by Online's share.
  const base = 1 - (cogsPct || 0) - (feePct || 0) - (refundPct || 0);
  const k = revShare > 0 && revShare <= 1 ? revShare : 1;
  const one = (t) => (base - t > 0 ? r2((k * (1 + (mbPct || 0))) / (base - t)) : null);
  return { beroas: one(0), troas: targets.map((t) => ({ margin: t, roas: one(t) })) };
}

/**
 * Break-even and target ROAS at a given Google spend, with fixed costs kept in dollars.
 * Profit = (online + shop) × (1 − shares) − spend × (1 + mb) − dollars.
 * For a target margin t of revenue: online = (spend × (1 + mb) + dollars) / (1 − shares − t) − shop.
 * ROAS = online ÷ spend. Null with no spend, or when the margin can't be reached.
 */
export function spendRoas({ spend, shopRev = 0, cogsPct = 0, feePct = 0, refundPct = 0, varPct = 0, mbPct = 0, dollars = 0, targets = [] }) {
  const base = 1 - (cogsPct || 0) - (feePct || 0) - (refundPct || 0) - (varPct || 0);
  const one = (t) => {
    if (!(spend > 0) || base - t <= 0) return null;
    const online = (spend * (1 + (mbPct || 0)) + (dollars || 0)) / (base - t) - (shopRev || 0);
    return r2(Math.max(0, online) / spend);
  };
  return { beroas: one(0), troas: targets.map((t) => ({ margin: t, roas: one(t) })) };
}

/**
 * Build the month view.
 * inputs: Map(date → input) covering at least weekRange(month).
 */
export function buildMonth({ month, settings = {}, inputs = new Map(), today = null }) {
  const { from, to } = weekRange(month);
  const all = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const row = resolveDay(d, inputs.get(d) || {}, settings);
    row.in_month = d.slice(0, 7) === month;
    row.future = today ? d > today : false;
    if (row.future && !row.has_data) { row.v.fixed = null; row.v.net_profit = null; row.v.net_pct = null; }
    all.push(row);
  }
  return assembleMonth({ month, settings, all });
}

/** Re-derive one row's ratios (after summing / converting money fields). */
export function rederive(v) { deriveRatios(v); return v; }

/**
 * Weeks, totals, break-even targets and data quality from resolved day rows
 * (weekRange(month), Mon..Sun). Also used by the all-stores roll-up.
 * opts.mbPct overrides settings.mb_fee_pct (the roll-up uses the blended share).
 */
export function assembleMonth({ month, settings = {}, all = [], mbPct: mbOverride = null }) {
  const from = all[0]?.date || weekRange(month).from;
  const to = all[all.length - 1]?.date || weekRange(month).to;
  const days = all.filter((r) => r.in_month);

  // Sheet-style week ROAS on each Sunday (and the last day), week clipped to the month.
  let wk = [];
  for (const r of days) {
    wk.push(r);
    const isEnd = r.dow === 'Sun' || r === days[days.length - 1];
    if (isEnd) {
      const t = totalRows(wk.filter((x) => !x.future));
      r.week_roas = wk.some((x) => x.has_data) ? t.roas : null;
      wk = [];
    }
  }

  // Weekly view: full Mon–Sun weeks touching the month (like the old sheet grid).
  const weeks = [];
  for (let i = 0; i < all.length; i += 7) {
    const cells = all.slice(i, i + 7);
    weeks.push({
      n: weeks.length + 1,
      from: cells[0].date,
      to: cells[cells.length - 1].date,
      days: cells.map((c) => ({ date: c.date, dow: c.dow, in_month: c.in_month, future: c.future, has_data: c.has_data, v: c.v, action: c.action })),
      total: totalRows(cells.filter((c) => !c.future)),
      actions: cells.map((c) => c.action).filter(Boolean),
    });
  }

  const past = days.filter((r) => !r.future);
  const total = totalRows(past);
  const grossBase = (total.revenue || 0) + (total.shop_rev || 0);
  const shares = {
    cogs_pct: div(total.cogs, grossBase),
    fee_pct: div(total.fees, grossBase),
    refund_pct: settings.profit_minus_refunds === false ? 0 : div((total.refunds || 0) + (total.shop_refunds || 0), grossBase),
  };
  const mbPct = mbOverride != null ? mbOverride : (Number(settings.mb_fee_pct) || 0);
  const revShare = grossBase > 0 ? (total.revenue || 0) / grossBase : 1;
  const T = settings.targets || [];
  const targets = {
    cogs_target_pct: settings.cogs_target_pct,
    cogs_actual_pct: r4(shares.cogs_pct),
    fee_pct: r4(shares.fee_pct),
    refund_pct: r4(shares.refund_pct),
    at_target: targetRoas({ cogsPct: settings.cogs_target_pct, feePct: shares.fee_pct || 0, refundPct: shares.refund_pct || 0, mbPct, targets: T, revShare }),
    at_actual: shares.cogs_pct == null ? null : targetRoas({ cogsPct: shares.cogs_pct, feePct: shares.fee_pct || 0, refundPct: shares.refund_pct || 0, mbPct, targets: T, revShare }),
  };
  // True break-even (R111 ladder, R114 fixed in dollars): the Google ROAS where net profit is
  // zero at this month's Google spend. Costs that move with sales (product, fees, refunds,
  // variable costs) are a share of revenue; fixed costs and the other ad channels stay in
  // dollars, so a higher ROAS on the same spend spreads them over more revenue.
  const variable = (total.va || 0) + (total.other || 0) + (total.var_costs || 0);
  const otherAds = (total.shop_ads || 0) + (total.meta_ads || 0) + (total.email_ads || 0);
  const fixed = total.fixed || 0;
  const overhead = variable + otherAds + fixed;
  targets.variable = r2(variable);
  targets.variable_pct = r4(div(variable, grossBase));
  targets.other_ads = r2(otherAds);
  targets.other_ads_pct = r4(div(otherAds, grossBase));
  targets.fixed = r2(fixed);
  targets.fixed_pct = r4(div(fixed, grossBase));
  targets.overhead = r2(overhead);
  targets.overhead_pct = r4(div(overhead, grossBase));
  targets.google_spend = r2(total.gads_store || 0);
  const at = (varPct, dollars) => (shares.cogs_pct == null ? null : spendRoas({
    spend: total.gads_store || 0, shopRev: total.shop_rev || 0, mbPct, targets: PROFIT_STEPS, dollars,
    cogsPct: shares.cogs_pct || 0, feePct: shares.fee_pct || 0, refundPct: shares.refund_pct || 0, varPct,
  }));
  const varPct = targets.variable_pct || 0;
  targets.with_overhead = at(varPct, otherAds + fixed);
  const steps = [['product', 'Product, fees & refunds', 0, 0]];
  if (variable > 0.005) steps.push(['variable', 'Variable costs', varPct, 0]);
  if (otherAds > 0.005) steps.push(['ads', 'Shop, Meta & email ads', varPct, otherAds]);
  if (fixed > 0.005) steps.push(['fixed', 'Fixed costs', varPct, otherAds + fixed]);
  let prev = null;
  targets.ladder = shares.cogs_pct == null ? [] : steps.map(([id, label, vp, dollars]) => {
    const roas = at(vp, dollars)?.beroas ?? null;
    const step = { id, label, roas, add: prev != null && roas != null ? r2(roas - prev) : null, amount: id === 'variable' ? r2(variable) : id === 'ads' ? r2(otherAds) : id === 'fixed' ? r2(fixed) : null };
    prev = roas;
    return step;
  });
  targets.mb_pct = r4(mbPct);

  const count = (pred) => past.filter(pred).length;
  const quality = {
    days: past.length,
    with_data: count((r) => r.has_data),
    live: count((r) => r.src.revenue === 'live'),
    sheet: count((r) => r.src.revenue === 'sheet'),
    manual_cells: past.reduce((n, r) => n + Object.values(r.src).filter((s) => s === 'manual').length, 0),
    cogs_invoice: count((r) => r.src.cogs === 'invoice'),
    cogs_topup: count((r) => r.src.cogs === 'topup'),
    cogs_est: count((r) => r.src.cogs === 'est'),
    provisional: count((r) => r.provisional),
    diffs: past.reduce((n, r) => n + Object.keys(r.diff).length, 0),
    ads_shopday: count((r) => r.src.gads_ads === 'shopday'),
  };
  return { month, from, to, days, weeks, total, targets, quality };
}
