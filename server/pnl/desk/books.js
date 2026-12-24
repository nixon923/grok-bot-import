// R110 Books bridge: what the CFO routine needs to keep QuickBooks and the desk
// in step. SQLite only (the syncs fill payouts and Bank of Canada rates).
//
// - truePeriod / trueProfitReport: true profit for any date range (the bi-weekly
//   report), the period before, month to date and the trailing 4 weeks.
// - booksMonth: proposed QuickBooks summary journal entries for a month, per
//   store, in CAD at the Bank of Canada monthly average, with checks.
//   Nothing here posts to QuickBooks: Claude posts after the owner says yes,
//   then records the DocNumber with markPosted so it is never posted twice.
// - gstReport: GST34 lines 101 / 103 from the order ledger.
// - cfoCalendar: tax and close deadlines for MOAR BRANDS CORP.
import { buildDeskMonth, listDeskStores } from './build.js';
import { addDays, monthDays, totalRows, targetRoas } from './grid.js';
import { fxRate } from './fx.js';
import { cadRateMonth } from './bocfx.js';
import { aggregateLedger, invoiceCostByOrder, ledgerState } from './ledger.js';
import { listPayouts, payoutCash, payoutsState } from './payouts.js';
import { getSettings } from './settings.js';
import { getStoreConfig } from '../config.js';
import { dayInZone } from '../../ads/shopify.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;
const r2 = (n) => (n == null || !Number.isFinite(Number(n)) ? null : Math.round(Number(n) * 100) / 100);
const r4 = (n) => (n == null || !Number.isFinite(Number(n)) ? null : Math.round(Number(n) * 10000) / 10000);
const c = (n) => Math.round((Number(n) || 0) * 100) / 100;
const div = (a, b) => (b ? a / b : null);
export const BOOKS_TZ = 'America/Vancouver'; // the company's own day (BC)

// ── Company facts (MOAR BRANDS CORP.) ───────────────────────────────────────
export const COMPANY = {
  incorporated: '2025-08-13',
  fiscal_year_end: '07-31',
  gst_registered: '2025-08-18',
  home_currency: 'CAD',
};

/** Fiscal year for a month: Aug–Jul. 2025-08…2026-07 = Y1. */
export function fiscalYear(month) {
  const [y, mo] = String(month).split('-').map(Number);
  const startYear = mo >= 8 ? y : y - 1;
  const n = startYear - 2025 + 1;
  return { n, code: `Y${n}`, from: n === 1 ? COMPANY.incorporated : `${startYear}-08-01`, to: `${startYear + 1}-07-31` };
}

export function monthsBetween(from, to) {
  const out = [];
  let m = from.slice(0, 7);
  const end = to.slice(0, 7);
  while (m <= end) {
    out.push(m);
    const [y, mo] = m.split('-').map(Number);
    m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
  }
  return out;
}

// ── True profit for any range ───────────────────────────────────────────────
const KEEP = ['revenue', 'shop_rev', 'refunds', 'shop_refunds', 'fees', 'fees_est', 'cogs', 'cogs_invoice', 'gads_ads', 'gads_store', 'mb_fee', 'meta_ads', 'shop_ads', 'email_ads', 'ads_total', 'va', 'other', 'fixed', 'profit', 'net_profit', 'cancelled_lost'];

/** Resolved desk day rows for a store in [from, to] (past days only) + store meta/settings. */
function deskRows(db, slug, from, to, nowIso, cache) {
  const rows = [];
  let store = null;
  let settings = null;
  for (const mo of monthsBetween(from, to)) {
    const key = `${slug}:${mo}`;
    let m = cache?.get(key);
    if (!m) { m = buildDeskMonth(db, slug, mo, { nowIso }); cache?.set(key, m); }
    store = m.store; settings = m.settings;
    for (const r of m.days) if (r.date >= from && r.date <= to && !r.future) rows.push(r);
  }
  return { rows, store, settings };
}

/** Pure: day rows → the period summary a CFO reads. */
export function summarize(rows, { settings = {}, cadRate = () => 1, usdRate = () => 1 } = {}) {
  const t = totalRows(rows);
  const gross = (t.revenue || 0) + (t.shop_rev || 0);
  const refunds = (t.refunds || 0) + (t.shop_refunds || 0);
  const shares = { cogs: div(t.cogs || 0, gross), fee: div(t.fees || 0, gross), refund: div(refunds, gross) };
  const mbPct = div(t.mb_fee || 0, t.gads_store || 0) || 0;
  const be = shares.cogs == null ? null : targetRoas({ cogsPct: shares.cogs, feePct: shares.fee || 0, refundPct: shares.refund || 0, mbPct }).beroas;
  const overheadPct = div((t.fixed || 0) + (t.va || 0) + (t.other || 0), gross) || 0;
  const beAll = shares.cogs == null ? null : targetRoas({ cogsPct: shares.cogs + overheadPct, feePct: shares.fee || 0, refundPct: shares.refund || 0, mbPct }).beroas;
  let cadNet = 0; let usdNet = 0; let cadGross = 0; let usdGross = 0; let usdAds = 0;
  for (const r of rows) {
    const g = (Number(r.v.revenue) || 0) + (Number(r.v.shop_rev) || 0);
    const cr = cadRate(r.date); const ur = usdRate(r.date);
    cadNet += (Number(r.v.net_profit) || 0) * cr; usdNet += (Number(r.v.net_profit) || 0) * ur;
    cadGross += g * cr; usdGross += g * ur; usdAds += (Number(r.v.ads_total) || 0) * ur;
  }
  const out = {
    days: rows.length,
    days_with_data: rows.filter((r) => r.has_data).length,
    orders: (t.orders || 0) + (t.shop_orders || 0),
    revenue: r2(gross),
    online_revenue: t.revenue, shop_revenue: t.shop_rev,
    refunds: r2(refunds),
    fees: t.fees,
    cogs: t.cogs,
    google_ads: t.gads_store, google_ads_cad: t.gads_ads,
    media_buyer_fee: t.mb_fee, meta_ads: t.meta_ads, shop_ads: t.shop_ads, email_tools: t.email_ads,
    ad_spend: t.ads_total,
    va: t.va, other: t.other, fixed: t.fixed,
    cancelled_lost: t.cancelled_lost,
    profit_before_fixed: t.profit,
    net_profit: t.net_profit,
    margin: r4(div(t.net_profit || 0, gross)),
    roas: t.roas,
    mer: t.mer,
    poas: t.poas,
    break_even_roas: be,
    break_even_roas_incl_fixed: beAll,
    cogs_pct: r4(shares.cogs), fee_pct: r4(shares.fee), refund_pct: r4(shares.refund),
    cogs_target_pct: settings.cogs_target_pct ?? null,
    cogs_invoiced_share: r4(div(t.cogs_invoice || 0, t.cogs || 0)),
    fees_estimated_share: r4(div(t.fees_est || 0, t.fees || 0)),
    net_profit_cad: r2(cadNet), revenue_cad: r2(cadGross),
    net_profit_usd: r2(usdNet), revenue_usd: r2(usdGross), ad_spend_usd: r2(usdAds),
  };
  return out;
}

/** True profit for one store over [from, to]. */
export function truePeriod(db, slug, from, to, { nowIso = new Date().toISOString(), cache = new Map() } = {}) {
  const { rows, store, settings } = deskRows(db, slug, from, to, nowIso, cache);
  const cur = store?.currency || getStoreConfig(slug, db).currency;
  const cadRate = (d) => cadRateMonth(db, cur, d.slice(0, 7)).rate;
  const usdRate = (d) => fxRate(db, cur, 'USD', d.slice(0, 7));
  return { from, to, currency: cur, ...summarize(rows, { settings, cadRate, usdRate }) };
}

const pct = (a, b) => (a != null && b ? r4((a - b) / Math.abs(b)) : null);

/**
 * The bi-weekly (or weekly) CFO numbers. to = last complete day (default
 * yesterday, Vancouver). Each store: period, prior period, month to date and
 * trailing 4 weeks; payouts; checks. Plus all stores in USD and CAD.
 */
export function trueProfitReport(db, { to: toIn, days = 14, store = null, nowIso = new Date().toISOString() } = {}) {
  const to = DATE.test(String(toIn || '')) ? toIn : addDays(dayInZone(nowIso, BOOKS_TZ), -1);
  const n = Math.max(1, Math.min(92, Number(days) || 14));
  const from = addDays(to, -n + 1);
  const pTo = addDays(from, -1);
  const pFrom = addDays(pTo, -n + 1);
  const mtdFrom = `${to.slice(0, 7)}-01`;
  const t4From = addDays(to, -27);
  const slugs = store ? [store] : listDeskStores(db).map((s) => s.slug);
  const cache = new Map();
  const stores = [];
  for (const slug of slugs) {
    const name = (() => { try { return db.prepare('SELECT name FROM stores WHERE slug = ?').get(slug)?.name || slug; } catch { return slug; } })();
    const period = truePeriod(db, slug, from, to, { nowIso, cache });
    const prior = truePeriod(db, slug, pFrom, pTo, { nowIso, cache });
    const mtd = truePeriod(db, slug, mtdFrom, to, { nowIso, cache });
    const t4w = truePeriod(db, slug, t4From, to, { nowIso, cache });
    const pay = payoutSummary(db, slug, from, to);
    const s = {
      slug, name, currency: period.currency,
      period, prior, month_to_date: mtd, trailing_4_weeks: t4w,
      change: {
        revenue: pct(period.revenue, prior.revenue),
        net_profit: r2((period.net_profit || 0) - (prior.net_profit || 0)),
        margin_pts: period.margin != null && prior.margin != null ? r4(period.margin - prior.margin) : null,
        roas: period.roas != null && prior.roas != null ? r2(period.roas - prior.roas) : null,
      },
      payouts: pay,
    };
    s.checks = storeChecks(db, slug, s, { to });
    stores.push(s);
  }
  const sum = (k, f) => r2(stores.reduce((t, s) => t + (Number(s[k]?.[f]) || 0), 0));
  const all = stores.length > 1 ? {
    period: { revenue_usd: sum('period', 'revenue_usd'), net_profit_usd: sum('period', 'net_profit_usd'), ad_spend_usd: sum('period', 'ad_spend_usd'), net_profit_cad: sum('period', 'net_profit_cad'), revenue_cad: sum('period', 'revenue_cad') },
    prior: { revenue_usd: sum('prior', 'revenue_usd'), net_profit_usd: sum('prior', 'net_profit_usd'), net_profit_cad: sum('prior', 'net_profit_cad') },
    month_to_date: { revenue_usd: sum('month_to_date', 'revenue_usd'), net_profit_usd: sum('month_to_date', 'net_profit_usd'), net_profit_cad: sum('month_to_date', 'net_profit_cad') },
    trailing_4_weeks: { revenue_usd: sum('trailing_4_weeks', 'revenue_usd'), net_profit_usd: sum('trailing_4_weeks', 'net_profit_usd'), net_profit_cad: sum('trailing_4_weeks', 'net_profit_cad') },
  } : null;
  if (all) {
    all.period.margin = r4(div(all.period.net_profit_usd, all.period.revenue_usd));
    all.period.mer = r2(div(all.period.revenue_usd, all.period.ad_spend_usd));
  }
  return {
    period: { from, to, days: n },
    prior: { from: pFrom, to: pTo },
    month_to_date: { from: mtdFrom, to },
    trailing_4_weeks: { from: t4From, to },
    definition: 'True profit = revenue + Shop − refunds − real Shopify/PayPal fees − COGS (supplier invoices where known) − Google (incl. card FX) − media buyer fee − Meta − Shop ads − email tools − VA/other − fixed costs. Desk view (by order day, store currency). CAD uses the Bank of Canada monthly average.',
    all_stores: all,
    stores,
    actions: stores.flatMap((s) => s.checks.filter((k) => k.level !== 'info').map((k) => `${s.name}: ${k.text}`)),
    calendar: cfoCalendar(dayInZone(nowIso, BOOKS_TZ)).filter((d) => d.days_left <= 60),
  };
}

/** Payouts in [from, to]: count, cash to the bank per currency, scheduled vs paid, chargebacks. */
export function payoutSummary(db, slug, from, to) {
  const rows = listPayouts(db, slug, from, to);
  const st = payoutsState(db, slug);
  const by = {};
  for (const p of rows) {
    const k = p.currency || '?';
    by[k] ||= { currency: k, count: 0, paid: 0, scheduled: 0, failed: 0, cash: 0, charges_gross: 0, fees: 0, refunds: 0, chargebacks: 0, reserved: 0 };
    const b = by[k];
    b.count += 1;
    const status = String(p.status).toUpperCase();
    if (status === 'PAID') { b.paid += 1; b.cash += payoutCash(p); } else if (status === 'SCHEDULED') b.scheduled += 1; else b.failed += 1;
    b.charges_gross += p.charges_gross;
    b.fees += p.charges_fee + p.refunds_fee + p.adjustments_fee + p.reserved_fee;
    b.refunds += p.refunds_gross;
    b.chargebacks += p.adjustments_gross;
    b.reserved += p.reserved_gross;
  }
  for (const b of Object.values(by)) for (const k of Object.keys(b)) if (typeof b[k] === 'number' && !Number.isInteger(b[k])) b[k] = c(b[k]);
  return { status: st.status || 'not_synced', last_run: st.last_run || null, by_currency: Object.values(by) };
}

/** Gaps and risks for one store's period. level: warn (fix) | info. */
function storeChecks(db, slug, s, { to }) {
  const out = [];
  const p = s.period;
  const led = ledgerState(db, slug);
  if (!led.ready) out.push({ level: 'warn', code: 'ledger', text: 'Order ledger not ready — press Refresh on the P&L page.' });
  else if (led.covered_from > s.period.from) out.push({ level: 'info', code: 'ledger_partial', text: `Order ledger starts ${led.covered_from}; earlier days use snapshots.` });
  if (s.payouts.status === 'no_scope') out.push({ level: 'warn', code: 'payouts_scope', text: 'Shopify token cannot read payouts — add read_shopify_payments_payouts to the app.' });
  else if (s.payouts.status === 'not_synced') out.push({ level: 'warn', code: 'payouts_sync', text: 'Payouts not synced yet — press Refresh once the desk is deployed.' });
  if (p.fees_estimated_share != null && p.fees_estimated_share > 0.1) out.push({ level: 'warn', code: 'fees_est', text: `${Math.round(p.fees_estimated_share * 100)}% of fees are estimates (PayPal or not re-read).` });
  if (p.cogs && p.cogs_invoiced_share != null && p.cogs_invoiced_share < 0.8) out.push({ level: 'warn', code: 'cogs_est', text: `Only ${Math.round(p.cogs_invoiced_share * 100)}% of COGS is from supplier invoices — upload the missing WinWin/BuckyDrop invoices.` });
  try {
    const n = db.prepare("SELECT COUNT(*) n FROM pnl_orders o WHERE o.store_slug = ? AND o.fulfilled_at != '' AND o.cancelled_at = '' AND o.test = 0 AND o.day BETWEEN ? AND ? AND o.name_key NOT IN (SELECT upper(replace(replace(order_name, '#', ''), ' ', '')) FROM pnl_cogs_invoice_lines WHERE store_slug = ?)")
      .get(slug, addDays(to, -60), addDays(to, -3), slug).n;
    if (n) out.push({ level: 'warn', code: 'uninvoiced', text: `${n} shipped order${n === 1 ? '' : 's'} (last 60 days) still without a supplier invoice line.` });
  } catch { /* no ledger */ }
  if (!p.fixed) out.push({ level: 'warn', code: 'fixed', text: 'No fixed costs in the period — sync them from QuickBooks (pnl_fixed_costs).' });
  if (p.break_even_roas && p.roas != null && p.roas < p.break_even_roas) out.push({ level: 'warn', code: 'roas', text: `ROAS ${p.roas} under break-even ${p.break_even_roas} — losing money on Google at the margin.` });
  if (p.net_profit != null && p.net_profit < 0) out.push({ level: 'warn', code: 'loss', text: `Net loss of ${p.net_profit} ${s.currency} in the period.` });
  if (p.refund_pct != null && p.refund_pct > 0.08) out.push({ level: 'warn', code: 'refunds', text: `Refunds ${(p.refund_pct * 100).toFixed(1)}% of revenue.` });
  for (const b of s.payouts.by_currency || []) {
    if (b.chargebacks < 0) out.push({ level: 'warn', code: 'chargebacks', text: `Chargebacks/adjustments ${b.chargebacks} ${b.currency} in payouts.` });
    if (b.failed) out.push({ level: 'warn', code: 'payout_failed', text: `${b.failed} payout(s) failed or cancelled (${b.currency}) — check the bank details.` });
  }
  return out;
}

// ── QuickBooks accounts (names; Claude fills the QuickBooks ids) ─────────────
export const BOOKS_ROLES = {
  sales: 'Sales - {store}',
  shipping_income: 'Shipping income',
  refunds: 'Refunds & returns',
  chargebacks: 'Chargebacks',
  merchant_fees: 'Merchant account fees',
  gst_payable: 'GST/HST Payable',
  pst_payable: 'PST/QST Payable',
  other_tax: 'Sales tax payable (other)',
  clearing_shopify: 'Shopify clearing - {store}',
  clearing_paypal: 'PayPal USD',
  bank_payout: 'Airwallex USD',
  reserve: 'Shopify reserve - {store}',
};
const STORE_CODES = { 'adler-house': 'AH', 'adler-bay': 'AB' };

export function storeCode(slug) {
  if (STORE_CODES[slug]) return STORE_CODES[slug];
  return String(slug).split('-').map((w) => w[0] || '').join('').toUpperCase().slice(0, 4) || 'ST';
}

function readAccounts(db) {
  try { const r = db.prepare("SELECT value FROM pnl_desk_state WHERE key = 'books:accounts'").get(); return r ? JSON.parse(r.value || '{}') : {}; } catch { return {}; }
}

/** Account for a role, per store override first: { role, name, id }. */
export function bookAccount(db, role, slug, storeName, saved = readAccounts(db)) {
  const hit = saved[`${slug}:${role}`] || saved[role] || {};
  const name = hit.name || String(BOOKS_ROLES[role] || role).replace('{store}', storeName || slug);
  return { role, name, id: hit.id || null };
}

/** Save account mapping. entries: [{ role, store?, name?, id? }]. */
export function saveAccounts(db, entries = []) {
  const saved = readAccounts(db);
  const errors = [];
  for (const [i, e] of (entries || []).entries()) {
    if (!BOOKS_ROLES[e?.role]) { errors.push({ i, error: `role must be one of ${Object.keys(BOOKS_ROLES).join(', ')}` }); continue; }
    const key = e.store ? `${e.store}:${e.role}` : e.role;
    saved[key] = { ...(saved[key] || {}), ...(e.name ? { name: String(e.name).slice(0, 100) } : {}), ...(e.id != null ? { id: String(e.id).slice(0, 40) } : {}) };
  }
  db.prepare("INSERT OR REPLACE INTO pnl_desk_state (key, value, updated_at) VALUES ('books:accounts', ?, ?)").run(JSON.stringify(saved), new Date().toISOString());
  return { ok: !errors.length, errors, accounts: saved };
}

export function listAccounts(db) {
  const saved = readAccounts(db);
  const stores = listDeskStores(db);
  return {
    roles: Object.keys(BOOKS_ROLES),
    stores: stores.map((s) => ({ store: s.slug, code: storeCode(s.slug), accounts: Object.keys(BOOKS_ROLES).map((r) => bookAccount(db, r, s.slug, s.name, saved)) })),
    saved,
  };
}

// ── Posted log ──────────────────────────────────────────────────────────────
export function markPosted(db, entries = [], { author = 'mcp' } = {}) {
  const now = new Date().toISOString();
  const up = db.prepare(`INSERT INTO pnl_books_posts (doc_number, store_slug, period, kind, qbo_id, amount_cad, ref, note, author, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(doc_number, kind, ref) DO UPDATE SET qbo_id = excluded.qbo_id, amount_cad = excluded.amount_cad, note = excluded.note, author = excluded.author, created_at = excluded.created_at`);
  const res = { saved: 0, errors: [] };
  for (const [i, e] of (entries || []).entries()) {
    const doc = String(e?.doc_number || '').trim();
    if (!doc || doc.length > 21) { res.errors.push({ i, error: 'doc_number is required (max 21 characters, the QuickBooks limit)' }); continue; }
    up.run(doc, String(e.store || ''), String(e.period || ''), ['journal', 'deposit', 'reconcile', 'note'].includes(e.kind) ? e.kind : 'journal',
      String(e.qbo_id || ''), e.amount_cad == null ? null : Number(e.amount_cad), String(e.ref || ''), String(e.note || '').slice(0, 300), author, now);
    res.saved += 1;
  }
  return res;
}

export function listPosted(db, { period = '', store = '' } = {}) {
  try {
    return db.prepare("SELECT * FROM pnl_books_posts WHERE (? = '' OR period = ?) AND (? = '' OR store_slug = ?) ORDER BY created_at DESC, id DESC LIMIT 500").all(period, period, store, store);
  } catch { return []; }
}
const postedDoc = (db, doc) => { try { return db.prepare("SELECT * FROM pnl_books_posts WHERE doc_number = ? AND kind = 'journal' ORDER BY id DESC LIMIT 1").get(doc) || null; } catch { return null; } };

// ── Month: QuickBooks journal entry proposals ───────────────────────────────

/** Pure: order ledger rows for one month → sales, refunds, tax, by gateway. */
export function monthSales({ orders = [], refunds = [], month }) {
  const z = () => ({ orders: 0, total: 0, net: 0, shipping: 0, tax: 0, gst: 0, pst: 0, other_tax: 0, refunds: 0, refunds_gst: 0, refunds_pst: 0 });
  const by = { shopify: z(), paypal: z() };
  const byId = new Map(orders.map((o) => [o.order_id, o]));
  const gw = (o) => (/paypal/i.test(o.gateway || '') ? 'paypal' : 'shopify');
  for (const o of orders) {
    if (o.test || o.cancelled_at || !String(o.day).startsWith(month)) continue;
    const b = by[gw(o)];
    const tax = Number(o.tax) || 0;
    const gst = Number(o.gst) || 0;
    const pst = Number(o.pst) || 0;
    b.orders += 1;
    b.total += Number(o.total) || 0;
    b.net += Number(o.net) || 0;
    b.shipping += (Number(o.total) || 0) - (Number(o.net) || 0) - tax;
    b.tax += tax; b.gst += gst; b.pst += pst; b.other_tax += Math.max(0, tax - gst - pst);
  }
  for (const r of refunds) {
    const o = byId.get(r.order_id);
    if (!o || o.test || o.cancelled_at || !String(r.day).startsWith(month)) continue;
    const b = by[gw(o)];
    const amt = Number(r.amount) || 0;
    b.refunds += amt;
    // GST/PST give-back in proportion to the order (refund ÷ order total).
    const share = Number(o.total) > 0 ? Math.min(1, amt / Number(o.total)) : 0;
    b.refunds_gst += (Number(o.gst) || 0) * share;
    b.refunds_pst += (Number(o.pst) || 0) * share;
  }
  for (const b of Object.values(by)) for (const k of Object.keys(b)) if (k !== 'orders') b[k] = c(b[k]);
  return by;
}

/**
 * Pure: signed lines (+ debit, − credit) in a source currency → QuickBooks
 * JournalEntry lines converted at `rate`, zero lines dropped, pennies from
 * rounding put on the balancing line so debits = credits to the cent.
 */
export function journalLines(lines, { rate = 1, balance = null } = {}) {
  const conv = lines.map((l) => ({ ...l, amount_src: c(l.amount), amount: c((Number(l.amount) || 0) * rate) })).filter((l) => l.amount !== 0 || l.amount_src !== 0);
  const net = c(conv.reduce((t, l) => t + l.amount, 0));
  if (net !== 0) {
    const target = conv.find((l) => l.role === balance) || conv.slice().sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount))[0];
    if (target) target.amount = c(target.amount - net);
  }
  return conv.filter((l) => l.amount !== 0).map((l) => ({
    role: l.role, account: l.account, account_id: l.account_id, posting: l.amount > 0 ? 'Debit' : 'Credit', amount: Math.abs(l.amount), amount_src: Math.abs(l.amount_src), memo: l.memo || '',
  }));
}

const totals = (lines) => ({ debits: c(lines.filter((l) => l.posting === 'Debit').reduce((t, l) => t + l.amount, 0)), credits: c(lines.filter((l) => l.posting === 'Credit').reduce((t, l) => t + l.amount, 0)) });

function entry(db, { doc, date, currency, rate, rateSource, memo, lines, kind, store }) {
  const t = totals(lines);
  const posted = postedDoc(db, doc);
  return {
    doc_number: doc, kind, store, txn_date: date, currency, exchange_rate: currency === 'CAD' ? null : rate, rate_source: rateSource,
    private_note: memo, lines, ...t, balanced: t.debits === t.credits,
    status: posted ? 'posted' : 'proposed', qbo_id: posted?.qbo_id || null,
  };
}

/**
 * Proposed QuickBooks entries for one month.
 * method 'payouts' (default, cash): one JE per store per payout currency from
 *   Shopify's payout summaries — Dr Airwallex, fees, refunds, chargebacks,
 *   reserve / Cr Sales, GST. Matches the bank deposits.
 * method 'clearing' (accrual): SALES JE in CAD from the order ledger (Dr
 *   clearing, refunds, fees / Cr sales, shipping, GST) + PAYOUT JE (Dr bank /
 *   Cr clearing). The clearing balance left over is timing + FX.
 */
export function booksMonth(db, { month, store = null, method = 'payouts', nowIso = new Date().toISOString() } = {}) {
  if (!MONTH.test(String(month || ''))) throw new Error('month must be YYYY-MM.');
  const fy = fiscalYear(month);
  const days = monthDays(month);
  const from = days[0];
  const to = days[days.length - 1];
  const today = dayInZone(nowIso, BOOKS_TZ);
  const yymm = month.slice(2, 4) + month.slice(5, 7);
  const saved = readAccounts(db);
  const slugs = store ? [store] : listDeskStores(db).map((s) => s.slug);
  const out = [];
  for (const slug of slugs) {
    const cfg = getStoreConfig(slug, db);
    const cur = cfg.currency;
    const name = (() => { try { return db.prepare('SELECT name FROM stores WHERE slug = ?').get(slug)?.name || slug; } catch { return slug; } })();
    const acct = (role) => bookAccount(db, role, slug, name, saved);
    const L = (role, amount, memo) => { const a = acct(role); return { role, account: a.name, account_id: a.id, amount, memo }; };
    const code = storeCode(slug);
    const led = ledgerState(db, slug);
    const orders = (() => { try { return db.prepare('SELECT * FROM pnl_orders WHERE store_slug = ? AND (day BETWEEN ? AND ? OR order_id IN (SELECT order_id FROM pnl_order_refunds WHERE store_slug = ? AND day BETWEEN ? AND ?))').all(slug, from, to, slug, from, to); } catch { return []; } })();
    const refunds = (() => { try { return db.prepare('SELECT * FROM pnl_order_refunds WHERE store_slug = ? AND day BETWEEN ? AND ?').all(slug, from, to); } catch { return []; } })();
    const sales = monthSales({ orders, refunds, month });
    const settings = getSettings(db, slug);
    const agg = (list) => [...aggregateLedger({ orders: list, refunds: [], settings, cfg, invoiceCost: invoiceCostByOrder(db, slug), from, to }).values()];
    const dayFees = (list) => c(agg(list).reduce((t, d) => t + d.fees, 0));
    const ppOrders = orders.filter((o) => /paypal/i.test(o.gateway || ''));
    const spOrders = orders.filter((o) => !/paypal/i.test(o.gateway || ''));
    const fees = { shopify: dayFees(spOrders), paypal: dayFees(ppOrders) };
    const deskCogs = c(agg(orders).reduce((t, d) => t + d.cogs, 0));
    const pays = listPayouts(db, slug, from, to);
    const paid = pays.filter((p) => String(p.status).toUpperCase() === 'PAID');
    const boc = cadRateMonth(db, cur, month);
    const entries = [];
    const checks = [];
    const monthEnd = to;

    if (method === 'clearing') {
      const sp = sales.shopify; const pp = sales.paypal;
      const lines = [
        L('clearing_shopify', sp.total - sp.refunds - fees.shopify, `Shopify Payments: ${sp.orders} orders − refunds − fees`),
        L('clearing_paypal', pp.total - pp.refunds - fees.paypal, `PayPal: ${pp.orders} orders − refunds − fees`),
        L('refunds', (sp.refunds + pp.refunds) - (sp.refunds_gst + pp.refunds_gst) - (sp.refunds_pst + pp.refunds_pst), 'Refunds by refund day (ex GST/PST share)'),
        L('gst_payable', (sp.refunds_gst + pp.refunds_gst) - (sp.gst + pp.gst), 'GST/HST collected − GST/HST refunded'),
        L('pst_payable', (sp.refunds_pst + pp.refunds_pst) - (sp.pst + pp.pst), 'PST/QST collected − refunded'),
        L('merchant_fees', fees.shopify + fees.paypal, 'Shopify Payments + PayPal fees (desk ledger)'),
        L('sales', -(sp.net + pp.net), `${name} sales ex tax, by order day`),
        L('shipping_income', -(sp.shipping + pp.shipping), 'Shipping charged'),
        L('other_tax', -(sp.other_tax + pp.other_tax), 'Non-Canadian sales tax collected'),
      ];
      entries.push(entry(db, {
        doc: `${fy.code}-SALES-${code}-${yymm}`, kind: 'sales', store: slug, date: monthEnd, currency: 'CAD', rate: boc.rate, rateSource: boc.source,
        memo: `${name} ${month} sales summary from the MOAR Desk order ledger, ${cur}→CAD at BoC monthly avg ${boc.rate}.`, lines: journalLines(lines, { rate: boc.rate, balance: 'sales' }),
      }));
      const byCur = groupBy(paid, (p) => p.currency || cur);
      for (const [pc, list] of byCur) {
        const r = cadRateMonth(db, pc, month);
        const cash = c(list.reduce((t, p) => t + payoutCash(p), 0));
        const adj = c(list.reduce((t, p) => t + p.adjustments_gross, 0));
        const adjFee = c(list.reduce((t, p) => t + p.adjustments_fee + p.reserved_fee, 0));
        const res = c(list.reduce((t, p) => t + p.reserved_gross, 0));
        const pl = [
          L('bank_payout', cash, `${list.length} Shopify payouts`),
          L('chargebacks', -adj, 'Chargebacks and adjustments'),
          L('merchant_fees', adjFee, 'Dispute / reserve fees'),
          L('reserve', -res, 'Reserve held (+) / released (−)'),
          L('clearing_shopify', -(cash - adj + adjFee - res), 'Clear Shopify clearing'),
        ];
        entries.push(entry(db, {
          doc: `${fy.code}-PAYOUT-${code}-${yymm}${byCur.size > 1 ? pc[0] : ''}`, kind: 'payouts', store: slug, date: monthEnd, currency: pc, rate: r.rate, rateSource: r.source,
          memo: `${name} ${month}: ${list.length} Shopify payouts to ${acct('bank_payout').name}.`, lines: journalLines(pl, { rate: 1, balance: 'clearing_shopify' }),
        }));
      }
    } else {
      const byCur = groupBy(paid, (p) => p.currency || cur);
      for (const [pc, list] of byCur) {
        const r = cadRateMonth(db, pc, month);
        const s = (k) => c(list.reduce((t, p) => t + (Number(p[k]) || 0), 0));
        const cash = c(list.reduce((t, p) => t + payoutCash(p), 0));
        const feeAll = c(s('charges_fee') + s('refunds_fee') + s('adjustments_fee') + s('reserved_fee'));
        // GST/PST inside Shopify Payments charges, from the ledger (store currency → payout currency).
        const toPc = pc === cur ? 1 : fxRate(db, cur, pc, month);
        const gst = c((sales.shopify.gst - sales.shopify.refunds_gst) * toPc);
        const pst = c((sales.shopify.pst - sales.shopify.refunds_pst) * toPc);
        const gross = s('charges_gross');
        const pl = [
          L('bank_payout', cash, `${list.length} Shopify payouts, ${list[0].day}…${list[list.length - 1].day}`),
          L('merchant_fees', feeAll, 'Shopify Payments fees (payout summaries)'),
          L('refunds', -s('refunds_gross'), 'Refunds'),
          L('chargebacks', -s('adjustments_gross'), 'Chargebacks and adjustments'),
          L('reserve', -s('reserved_gross'), 'Reserve held (+) / released (−)'),
          L('gst_payable', -gst, 'GST/HST in these sales (order ledger)'),
          L('pst_payable', -pst, 'PST/QST in these sales (order ledger)'),
          L('sales', -(gross - gst - pst), `${name} gross charges ex GST/PST`),
        ];
        // Anything Shopify's summary does not explain (retries, advances, sign quirks) goes to clearing, and is flagged.
        const residual = c(pl.reduce((t, l) => t + (Number(l.amount) || 0), 0));
        if (residual !== 0) {
          pl.push(L('clearing_shopify', -residual, 'Retried payouts / advances / unexplained'));
          if (Math.abs(residual) > 1) checks.push({ level: 'warn', code: 'payout_residual', text: `${pc} payouts: ${residual} not explained by Shopify's summaries — went to ${acct('clearing_shopify').name}; check before posting.` });
        }
        entries.push(entry(db, {
          doc: `${fy.code}-SHOP-${code}-${yymm}${byCur.size > 1 ? pc[0] : ''}`, kind: 'payouts', store: slug, date: monthEnd, currency: pc, rate: r.rate, rateSource: r.source,
          memo: `${name} ${month}: ${list.length} Shopify payouts (cash basis) to ${acct('bank_payout').name}. Rate BoC monthly avg ${r.rate}.`, lines: journalLines(pl, { rate: 1, balance: 'sales' }),
        }));
      }
      if (sales.paypal.orders) checks.push({ level: 'info', code: 'paypal', text: `${sales.paypal.orders} PayPal orders (${sales.paypal.total} ${cur}) are not in Shopify payouts — book them from PayPal activity.` });
    }

    // Checks every month needs before posting.
    if (!led.ready || led.covered_from > from) checks.push({ level: 'warn', code: 'ledger_coverage', text: `Order ledger covers from ${led.covered_from || 'nothing yet'} — ${month} ${led.ready && led.covered_from <= to ? 'is partial' : 'is not covered'}; GST/sales figures need QuickBooks/Shopify reports.` });
    if (to >= today) checks.push({ level: 'warn', code: 'open_month', text: `${month} is not over yet — numbers will change.` });
    const sched = pays.filter((p) => String(p.status).toUpperCase() === 'SCHEDULED').length;
    if (sched) checks.push({ level: 'info', code: 'scheduled', text: `${sched} payout(s) still scheduled.` });
    if (payoutsState(db, slug).status === 'no_scope') checks.push({ level: 'warn', code: 'payouts_scope', text: 'Payouts unreadable (scope) — use the Shopify payouts CSV.' });
    if (boc.source !== 'boc') checks.push({ level: 'warn', code: 'fx', text: `No Bank of Canada rates for ${month} yet — ECB fallback ${boc.rate} used.` });
    const missingIds = new Set(entries.flatMap((e) => e.lines.filter((l) => !l.account_id).map((l) => l.account)));
    if (missingIds.size) checks.push({ level: 'info', code: 'account_ids', text: `Map QuickBooks ids for: ${[...missingIds].join(', ')} (pnl_books_accounts).` });

    const spCash = sales.shopify.total - sales.shopify.refunds - fees.shopify;
    out.push({
      store: slug, name, code, currency: cur, month, fiscal_year: fy.code,
      fx: { [`${cur}_CAD`]: boc.rate, source: boc.source },
      sales,
      fees,
      desk_cogs: deskCogs,
      desk_cogs_note: 'Desk COGS (invoices → Shopify cost → target %). The books book COGS from BuckyDrop/WinWin wallet usage — compare, do not post this.',
      payouts: { count: pays.length, paid: paid.length, cash: c(paid.reduce((t, p) => t + payoutCash(p), 0)), currency: [...new Set(pays.map((p) => p.currency))].join(',') || null },
      expected_shopify_cash: c(spCash),
      entries,
      checks,
    });
  }
  return {
    month, method, fiscal_year: fy,
    before_posting: [
      'Check QuickBooks for each doc_number first (QUICKBOOKS_QUERY_ENTITIES on JournalEntry DocNumber); never post one twice.',
      'Check how this month\'s Airwallex USD and PayPal deposits are already booked. If the bank-feed deposits were already categorised as sales, do not post the payout JE — exclude or recategorise those feed rows instead.',
      'Resolve every account to a QuickBooks Account.Id (QUICKBOOKS_QUERY_ACCOUNT) and save them with pnl_books_accounts.',
      'Show the owner each entry (lines, CAD totals) and post only after a yes. Read it back, then record it with pnl_books_mark_posted.',
    ],
    stores: out,
  };
}

function groupBy(list, key) {
  const m = new Map();
  for (const x of list) { const k = key(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); }
  return m;
}

// ── GST34 ───────────────────────────────────────────────────────────────────
/**
 * GST return figures from the order ledger for [from, to] (default: calendar
 * year). Line 101 = all sales and other revenue (zero-rated exports included),
 * line 103 = GST/HST collected, net of GST/HST given back on refunds. ITCs (106)
 * come from QuickBooks. CAD at the Bank of Canada monthly average.
 */
export function gstReport(db, { from, to, store = null } = {}) {
  if (!DATE.test(String(from || '')) || !DATE.test(String(to || ''))) throw new Error('from and to must be YYYY-MM-DD.');
  const slugs = store ? [store] : listDeskStores(db).map((s) => s.slug);
  const stores = [];
  let l101 = 0; let l103 = 0;
  for (const slug of slugs) {
    const cfg = getStoreConfig(slug, db);
    const led = ledgerState(db, slug);
    let sales = 0; let gst = 0; let gstBack = 0; let pst = 0; let refunds = 0; let caOrders = 0; let orders = 0;
    let salesCad = 0; let gstCad = 0;
    for (const mo of monthsBetween(from, to)) {
      const md = monthDays(mo);
      const f = from > md[0] ? from : md[0];
      const t = to < md[md.length - 1] ? to : md[md.length - 1];
      let rows = []; let refs = [];
      try {
        rows = db.prepare('SELECT * FROM pnl_orders WHERE store_slug = ? AND (day BETWEEN ? AND ? OR order_id IN (SELECT order_id FROM pnl_order_refunds WHERE store_slug = ? AND day BETWEEN ? AND ?))').all(slug, f, t, slug, f, t);
        refs = db.prepare('SELECT * FROM pnl_order_refunds WHERE store_slug = ? AND day BETWEEN ? AND ?').all(slug, f, t);
      } catch { /* none */ }
      const inRange = rows.filter((o) => o.day >= f && o.day <= t);
      const s = monthSales({ orders: rows.map((o) => ({ ...o, day: o.day >= f && o.day <= t ? mo : '' })), refunds: refs.map((r) => ({ ...r, day: mo })), month: mo });
      const rate = cadRateMonth(db, cfg.currency, mo).rate;
      for (const b of [s.shopify, s.paypal]) {
        const mSales = b.net + b.shipping - b.refunds + b.refunds_gst + b.refunds_pst; // revenue ex GST/PST, after refunds
        const mGst = b.gst - b.refunds_gst;
        sales += mSales; gst += b.gst; gstBack += b.refunds_gst; pst += b.pst - b.refunds_pst; refunds += b.refunds;
        salesCad += mSales * rate; gstCad += mGst * rate;
      }
      orders += inRange.filter((o) => !o.test && !o.cancelled_at).length;
      caOrders += inRange.filter((o) => !o.test && !o.cancelled_at && (o.gst > 0 || o.pst > 0)).length;
    }
    const covered = led.ready && led.covered_from <= from;
    stores.push({
      store: slug, currency: cfg.currency, orders, canadian_orders: caOrders,
      sales: c(sales), refunds: c(refunds), gst_collected: c(gst), gst_refunded: c(gstBack), pst_net: c(pst),
      line_101_cad: c(salesCad), line_103_cad: c(gstCad),
      coverage: covered ? 'full' : `ledger from ${led.covered_from || 'none'} — earlier days missing`,
    });
    l101 += salesCad; l103 += gstCad;
  }
  return {
    from, to,
    line_101_sales_cad: c(l101),
    line_103_gst_collected_cad: c(l103),
    line_106_itcs: 'From QuickBooks: GST/HST paid on eligible business costs (not Meta\'s 5% — not claimable).',
    notes: ['US and UK orders are zero-rated exports: in line 101, no GST.', 'Only Canadian orders carry GST/HST (Shopify tax lines titled GST/HST).', 'Revenue ex GST/PST; shipping included; refunds by refund day.'],
    stores,
  };
}

// ── Deadlines ───────────────────────────────────────────────────────────────
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/** Upcoming deadlines from `today` (YYYY-MM-DD), soonest first. */
export function cfoCalendar(today) {
  const [y] = today.split('-').map(Number);
  const out = [];
  const add = (date, what, note = '') => { const d = daysBetween(today, date); if (d >= -60) out.push({ date, days_left: d, what, note }); };
  for (const fyEnd of [y - 1, y, y + 1]) {
    const n = fyEnd - 2025;
    if (n < 1) continue;
    const yr = `Y${n}`;
    add(`${fyEnd}-07-31`, `${yr} fiscal year end`, 'Close July, revalue USD balances at the month-end rate.');
    add(lastDay(fyEnd, 10), `${yr} corporate tax balance due`, 'CCPC with the small business deduction: 3 months after year end. Pay any tax owing to avoid interest.');
    add(lastDay(fyEnd + 1, 1), `${yr} T2 return due`, 'Six months after year end. Aim to file 3 days early.');
  }
  for (const gy of [y - 1, y]) add(`${gy + 1}-03-31`, `GST/HST return ${gy} (GST34) due`, 'Annual filer. Lines 101, 103 from pnl_gst; ITCs from QuickBooks.');
  for (const by of [y, y + 1]) add(`${by}-10-13`, `BC annual report window ends (${by})`, 'File within 2 months after Aug 13 at bcregistry.ca (≈$43).');
  for (const sy of [y, y + 1]) add(`${sy}-02-28`, `T4 / T5 slips (${sy - 1})`, 'Only if salary or dividends were paid in that calendar year.');
  const [ty, tm] = today.split('-').map(Number);
  const prev = tm === 1 ? `${ty - 1}-12` : `${ty}-${String(tm - 1).padStart(2, '0')}`;
  add(`${today.slice(0, 7)}-10`, `Close ${prev} in QuickBooks`, 'Summary journal entries, reconcile every account to the statement.');
  return out.sort((a, b) => a.date.localeCompare(b.date)).filter((d, i, a) => a.findIndex((x) => x.what === d.what) === i);
}
