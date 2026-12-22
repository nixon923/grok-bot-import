// R108 P&L overview — pure. The month at a glance: where profit stands now,
// where it is heading, what each channel really returns, and what needs action.
import { addDays, monthDays, totalRows } from './grid.js';

const r2 = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);
const div = (a, b) => (a != null && b ? a / b : null);

export function buildOverview({ month, days = [], total = {}, targets = {}, settings = {}, today = '', fixedMonth = 0 }) {
  const past = days.filter((r) => !r.future);
  const complete = past.filter((r) => r.date < today);
  const last7 = complete.slice(-7);
  const dim = monthDays(month).length;
  const t7 = totalRows(last7);
  const tToday = past.find((r) => r.date === today)?.v || null;
  const yRow = past.find((r) => r.date === addDays(today, -1))?.v || null;
  const beroas = targets.at_actual?.beroas ?? targets.at_target?.beroas ?? null;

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
    ['va', 'VA', -(total.va || 0)],
    ['fixed', 'Fixed', -(total.fixed || 0)],
  ].filter(([id, , v]) => id === 'revenue' || Math.abs(v) >= 0.005).map(([id, label, v]) => ({ id, label, value: r2(v), pct: r2(div(Math.abs(v), gross) * 100) }));

  const channels = [
    {
      id: 'google', label: 'Google', spend: r2(total.gads_store), fee: r2(total.mb_fee),
      platform_value: r2(total.google_value), actual_value: r2(total.google_rev),
      roas_platform: r2(div(total.google_value, total.gads_store)), roas_actual: r2(div(total.google_rev, total.gads_store)),
      roas: total.roas,
    },
    {
      id: 'meta', label: 'Meta', spend: r2(total.meta_ads),
      platform_value: r2(total.meta_value), actual_value: r2(total.meta_rev),
      roas_platform: r2(div(total.meta_value, total.meta_ads)), roas_actual: r2(div(total.meta_rev, total.meta_ads)),
    },
    {
      id: 'shop', label: 'Shop', spend: r2(total.shop_ads), orders: total.shop_orders ?? null,
      actual_value: r2(total.shop_rev), roas_actual: total.shop_roas, estimate: true,
    },
  ].filter((c) => (c.spend || 0) > 0 || (c.actual_value || 0) > 0 || (c.platform_value || 0) > 0);

  const alerts = [];
  if (last7.length >= 3 && (t7.net_profit ?? t7.profit) < 0) alerts.push({ tone: 'neg', text: `Last ${last7.length} days lost money`, value: r2(t7.net_profit ?? t7.profit) });
  if (last7.length >= 3 && beroas && t7.roas != null && t7.roas < beroas) alerts.push({ tone: 'warn', text: `ROAS ${t7.roas.toFixed(2)} is under break-even ${beroas.toFixed(2)}` });
  const late = complete.filter((r) => r.date <= addDays(today, -3)).reduce((n, r) => n + (r.v.uninvoiced_shipped || 0), 0);
  if (late) alerts.push({ tone: 'warn', text: `${late} shipped order${late === 1 ? '' : 's'} without a supplier invoice`, action: 'cogs' });
  if (isCurrent && projected != null && projected < 0 && complete.length >= 5) alerts.push({ tone: 'neg', text: 'On pace to lose money this month', value: projected });

  const period = (v) => (v ? {
    revenue: r2((v.revenue || 0) + (v.shop_rev || 0)), ads: v.ads_total, roas: v.roas, mer: v.mer, profit: v.net_profit ?? v.profit, orders: (v.orders || 0) + (v.shop_orders || 0),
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
    projected,
    fixed_month: fixedMonth,
    days_left: left,
    periods: { today: period(tToday), yesterday: period(yRow), last7: period(t7) },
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
    alerts: alerts.slice(0, 3),
  };
}
