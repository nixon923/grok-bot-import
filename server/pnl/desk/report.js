// R109 media-buyer updates. Plain text to paste in WhatsApp / Slack:
//
//   Dec 18th, 2026 Fri
//
//   * Revenue: $226.18 USD (3 orders)
//   * Spend: $254 CAD ($180 USD)
//   * 1.25 ROAS
//   * $0.75 USD CPC
//   * -$54 USD profit
//
// ROAS is actual (store revenue from our orders ÷ Google spend), not what Google
// reports. Profit is true profit: after COGS, fees, refunds, every ad channel,
// the media buyer fee and fixed costs.
// Daily = yesterday + the day before + month to date (with pace and break-even).
import { addDays, totalRows } from './grid.js';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const SYM = { USD: '$', CAD: '$', AUD: '$', GBP: '£', EUR: '€' };

export function ordinal(n) {
  const v = n % 100;
  if (v >= 11 && v <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] || 'th'}`;
}

/** "Dec 18th, 2026 Fri" */
export function dayTitle(date) {
  const d = new Date(`${date}T00:00:00Z`);
  return `${SHORT[d.getUTCMonth()]} ${ordinal(d.getUTCDate())}, ${d.getUTCFullYear()} ${DOW[d.getUTCDay()]}`;
}
/** "December, 2026" */
export const monthTitle = (month) => `${MONTHS[Number(month.slice(5, 7)) - 1]}, ${month.slice(0, 4)}`;

/** "$1,226.18 USD" · whole=true → "$254 CAD" · negative → "-$54 USD" */
export function cash(v, cur, { whole = false } = {}) {
  const n = Number(v) || 0;
  const dp = whole ? 0 : 2;
  const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
  return `${n < 0 ? '-' : ''}${SYM[cur] ?? ''}${s} ${cur}`;
}

/** The five lines for one totals row (a day or the month). */
export function block(title, v = {}, cur = 'USD', adsCur = 'CAD', extra = []) {
  const orders = Number(v.orders) || 0;
  // Old sheet days have revenue but no order count: leave the count out, not "0 orders".
  const count = orders || !(Number(v.revenue) > 0) ? ` (${orders} order${orders === 1 ? '' : 's'})` : '';
  const lines = [
    `* Revenue: ${cash(v.revenue, cur)}${count}`,
    `* Spend: ${cash(v.gads_ads, adsCur, { whole: true })} (${cash(v.gads_store, cur, { whole: true })})`,
    `* ${v.roas != null ? Number(v.roas).toFixed(2) : '—'} ROAS`,
    `* ${v.cpc_store != null ? cash(v.cpc_store, cur) : '—'} CPC`,
    `* ${cash(v.net_profit ?? v.profit, cur, { whole: true })} profit`,
    ...extra,
  ];
  return `${title}\n\n${lines.join('\n')}`;
}

/** MTD extras: margin, pace and break-even — the bigger picture beyond one day. */
function monthExtras(m, cur) {
  const o = m.overview || {};
  const out = [];
  const isCurrent = (m.today || '').slice(0, 7) === m.month;
  const margin = m.total?.net_pct;
  if (margin != null) out.push(`* ${(margin * 100).toFixed(1)}% margin${isCurrent && o.projected != null ? ` · on pace for ${cash(o.projected, cur, { whole: true })}` : ''}`);
  if (o.beroas) out.push(`* Break-even ROAS ${Number(o.beroas).toFixed(2)}`);
  return out;
}

/**
 * kind: 'daily' (yesterday + day before + MTD) | 'yesterday' | 'month'.
 * m: buildDeskMonth payload for the month that holds `today`.
 * prev: optional payload for the previous month (when yesterday falls in it).
 */
export function mediaBuyerReport(m, { kind = 'daily', prev = null, storeName = true } = {}) {
  const cur = m.store.currency;
  const adsCur = m.store.ads_currency || 'CAD';
  const rowFor = (date) => [...(m.days || []), ...(prev?.days || [])].find((r) => r.date === date);
  const parts = [];
  if (storeName && m.store?.name) parts.push(m.store.name);
  if (kind === 'daily' || kind === 'yesterday') {
    const y = addDays(m.today, -1);
    const dates = kind === 'daily' ? [y, addDays(y, -1)] : [y];
    for (const d of dates) {
      const r = rowFor(d);
      if (r) parts.push(block(dayTitle(d), r.v, cur, adsCur));
    }
  }
  if (kind === 'daily' || kind === 'month') {
    // Daily MTD runs through yesterday (today is still settling).
    const y = addDays(m.today, -1);
    const t = kind === 'daily' ? totalRows((m.days || []).filter((r) => r.date <= y && !r.future)) : m.total;
    const title = kind === 'daily' ? `${monthTitle(m.month)} (month to date)` : monthTitle(m.month);
    parts.push(block(title, t, cur, adsCur, monthExtras({ ...m, total: { ...m.total, net_pct: t.net_pct } }, cur)));
  }
  return parts.join('\n\n');
}
