// R108 → R109 P&L overview — pure. The month at a glance: where profit stands,
// where it is heading, what each channel really returns (our orders, not the
// ad platform), whether fixed costs are covered, and what needs action.
import { addDays, monthDays, totalRows } from './grid.js';

const r2 = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);
const r4 = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10000) / 10000);
const div = (a, b) => (a != null && b ? a / b : null);

const CHANNEL_LABEL = { google: 'Google', shop: 'Shop', meta: 'Meta', email: 'Email' };

/** One channel's actual numbers (revenue from our orders) for a totals row. */
export function channelLine(id, t = {}) {
  if (id === 'google') {
    return {
      id, label: 'Google', spend: r2(t.gads_store), fee: r2(t.mb_fee), revenue: r2(t.google_rev),
      roas: r2(div(t.google_rev, t.gads_store)), reported: r2(t.google_value), roas_reported: r2(div(t.google_value, t.gads_store)),
      store_roas: t.roas, // all online revenue ÷ Google spend — the number the media buyer scales on
    };
  }
  if (id === 'shop') return { id, label: 'Shop', spend: r2(t.shop_ads), revenue: r2(t.shop_rev), roas: r2(div(t.shop_rev, t.shop_ads)), orders: t.shop_orders ?? null, estimate: true };
  if (id === 'meta') return { id, label: 'Meta', spend: r2(t.meta_ads), revenue: r2(t.meta_rev), roas: r2(div(t.meta_rev, t.meta_ads)), reported: r2(t.meta_value), roas_reported: r2(div(t.meta_value, t.meta_ads)) };
  if (id === 'email') return { id, label: 'Email', spend: r2(t.email_ads), revenue: r2(t.email_rev), roas: r2(div(t.email_rev, t.email_ads)) };
  return { id, label: CHANNEL_LABEL[id] || id };
}

export function buildOverview({ month, days = [], total = {}, targets = {}, settings = {}, today = '', fixedMonth = 0 }) {
  const past = days.filter((r) => !r.future);
  const complete = past.filter((r) => r.date < today);
  const last7 = complete.slice(-7);
  const dim = monthDays(month).length;
  const t7 = totalRows(last7);
  const tToday = past.find((r) => r.date === today)?.v || null;
  const yRow = past.find((r) => r.date === addDays(today, -1))?.v || null;
  const beroas = targets.at_actual?.beroas ?? targets.at_target?.beroas ?? null;
  const beTrue = targets.with_overhead?.beroas ?? null;

  // Run-rate: MTD contribution + last-7-day average × days left − the whole month's fixed costs.
  const isCurrent = today.slice(0, 7) === month;
  const left = isCurrent ? Math.max(0, dim - complete.length) : 0;
  const avg = last7.length ? (t7.profit || 0) / last7.length : 0;
  const projected = past.length ? r2((total.profit || 0) + avg * left - (isCurrent ? fixedMonth : (total.fixed || 0))) : null;

  const gross = (total.revenue || 0) + (total.shop_rev || 0);
  const lines = [
    ['revenue', 'Revenue', gross],
    ['refunds', 'Refunds', -((total.refunds || 0) + (total.shop_refunds || 0))],
    ['cogs', 'COGS', -(total.cogs || 0)],
    ['fees', 'Fees', -(total.fees || 0)],
    ['google', 'Google', -((total.gads_store || 0) + (total.mb_fee || 0))],
    ['meta', 'Meta', -(total.meta_ads || 0)],
    ['shop', 'Shop', -(total.shop_ads || 0)],
    ['email', 'Email', -(total.email_ads || 0)],
    ['va', 'VA', -(total.va || 0)],
    ['other', 'Other', -(total.other || 0)],
    ['variable', 'Variable', -(total.var_costs || 0)],
    ['fixed', 'Fixed', -(total.fixed || 0)],
  ].filter(([id, , v]) => id === 'revenue' || Math.abs(v) >= 0.005).map(([id, label, v]) => ({ id, label, value: r2(v), pct: r2(div(Math.abs(v), gross) * 100) }));

  const enabled = settings.channels?.length ? settings.channels : ['google'];
  const channels = enabled.map((id) => channelLine(id, total));

  // Fixed costs covered: contribution so far vs the whole month's fixed costs.
  const contribution = total.profit ?? null;
  const fixed = {
    month: r2(fixedMonth),
    to_date: r2(total.fixed || 0),
    covered_pct: fixedMonth > 0 && contribution != null ? r4(Math.max(0, contribution) / fixedMonth) : null,
    // Revenue that pays the month's fixed costs at today's margin before fixed (profit ÷ revenue).
    cover_revenue: fixedMonth > 0 && contribution > 0 && gross > 0 ? r2(fixedMonth / (contribution / gross)) : null,
    pct_of_revenue: r4(div(fixedMonth, gross ? (gross / Math.max(1, past.length)) * dim : null)),
  };

  const alerts = cfoAlerts({ last7, t7, total, targets, beroas, today, complete, isCurrent, projected, settings, fixedMonth });

  const period = (v, label) => (v ? {
    label,
    revenue: r2((v.revenue || 0) + (v.shop_rev || 0)), ads: v.ads_total, roas: v.roas, mer: v.mer, profit: v.net_profit ?? v.profit,
    orders: (v.orders || 0) + (v.shop_orders || 0), margin: v.net_pct, cpc: v.cpc_store,
  } : null);

  return {
    net_profit: total.net_profit,
    profit: total.profit,
    revenue: r2(gross),
    ads: total.ads_total,
    roas: total.roas,
    mer: total.mer,
    margin: total.net_pct,
    beroas,
    beroas_true: beTrue,
    ladder: targets.ladder || [],
    projected,
    fixed_month: fixedMonth,
    fixed,
    days_left: left,
    periods: { today: period(tToday, 'Today'), yesterday: period(yRow, 'Yesterday'), last7: period(t7, 'Last 7 days'), mtd: period(total, isCurrent ? 'Month to date' : 'Month') },
    lines,
    channels,
    series: past.map((r) => ({ date: r.date, profit: r.v.net_profit ?? r.v.profit, revenue: r.v.revenue, roas: r.v.roas, has_data: r.has_data })),
    cogs: {
      invoiced_pct: total.invoiced_pct,
      orders_invoiced: total.orders_invoiced,
      orders_costed: total.orders_costed,
      cancelled: total.cancelled,
      cancelled_lost: r2(total.cancelled_lost),
      sources: { invoice: past.filter((r) => r.src.cogs === 'invoice').length, shopify: past.filter((r) => r.src.cogs === 'shopify').length, est: past.filter((r) => ['est', 'topup'].includes(r.src.cogs)).length },
    },
    fees: { pct: total.fee_pct ?? null, estimated_pct: r4(div(total.fees_est, total.fees)) },
    alerts: alerts.slice(0, 4),
  };
}

/** CFO rules: the few things that cost money right now, most expensive first. */
export function cfoAlerts({ last7 = [], t7 = {}, total = {}, targets = {}, beroas = null, today = '', complete = [], isCurrent = false, projected = null, settings = {}, fixedMonth = 0 }) {
  const out = [];
  const gross = (total.revenue || 0) + (total.shop_rev || 0);
  if (last7.length >= 3 && (t7.net_profit ?? t7.profit) < 0) out.push({ tone: 'neg', text: `Last ${last7.length} days lost money`, value: r2(t7.net_profit ?? t7.profit) });
  if (last7.length >= 3 && beroas && t7.roas != null && t7.roas < beroas) out.push({ tone: 'warn', text: `7-day ROAS ${t7.roas.toFixed(2)} is under break-even ${beroas.toFixed(2)}` });
  if (isCurrent && projected != null && projected < 0 && complete.length >= 5) out.push({ tone: 'neg', text: 'On pace to lose money this month', value: projected });
  const tgt = Number(settings.cogs_target_pct) || 0;
  const cogsPct = targets.cogs_actual_pct;
  if (tgt && cogsPct != null && cogsPct > tgt + 0.02 && gross > 0) {
    out.push({ tone: 'warn', text: `COGS ${(cogsPct * 100).toFixed(1)}% is over the ${(tgt * 100).toFixed(0)}% target`, value: r2(-(cogsPct - tgt) * gross), action: 'products' });
  }
  const refundPct = targets.refund_pct;
  if (refundPct != null && refundPct > 0.08 && gross > 0) out.push({ tone: 'warn', text: `Refunds are ${(refundPct * 100).toFixed(1)}% of revenue`, value: r2(-((total.refunds || 0) + (total.shop_refunds || 0))) });
  const late = complete.filter((r) => r.date <= addDays(today, -3)).reduce((n, r) => n + (r.v.uninvoiced_shipped || 0), 0);
  if (late) out.push({ tone: 'info', text: `${late} shipped order${late === 1 ? '' : 's'} not billed after 3+ days`, action: 'cogs' });
  if (!fixedMonth && gross > 0) out.push({ tone: 'info', text: 'No fixed costs yet — profit is overstated', action: 'fixed' });
  return out;
}
