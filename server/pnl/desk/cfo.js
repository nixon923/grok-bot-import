// R109 CFO layer. One brief for Claude (MCP), Grok (bot API) and the desk:
// where profit stands per store and for all stores in USD, what is leaking,
// and the concrete moves that protect margin. SQLite only.
//
// Also the cost writers Grok uses with QuickBooks: fixed costs (upsert by
// QuickBooks id or name) and variable cost cells (VA, other, email tools).
import { buildAllStoresMonth, buildDeskMonth, listDeskStores } from './build.js';
import { metricsFromMonth, productCogs } from './products.js';
import { monthDays } from './grid.js';
import { getStoreConfig } from '../config.js';

const r2 = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);
const MONTH = /^\d{4}-\d{2}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const FIXED_CATEGORIES = ['platform', 'apps', 'software', 'wages', 'services', 'banking', 'other'];
export const VARIABLE_FIELDS = ['va', 'other', 'email_ads', 'shop_ads', 'meta_ads'];

function storeSummary(m, products) {
  const t = m.total;
  const o = m.overview;
  return {
    slug: m.store.slug,
    name: m.store.name,
    currency: m.store.currency,
    revenue: o.revenue,
    orders: (t.orders || 0) + (t.shop_orders || 0),
    ad_spend: t.ads_total,
    roas: t.roas,
    mer: t.mer,
    break_even_roas: o.beroas,
    true_break_even_roas: o.beroas_true,
    profit_before_fixed: t.profit,
    net_profit: t.net_profit,
    margin: t.net_pct,
    on_pace_for: o.projected,
    cogs_pct: m.targets.cogs_actual_pct,
    cogs_target_pct: m.settings.cogs_target_pct,
    fee_pct: m.targets.fee_pct,
    fees_estimated_share: o.fees?.estimated_pct ?? null,
    refund_pct: m.targets.refund_pct,
    invoiced_pct: t.invoiced_pct,
    fixed_month: o.fixed_month,
    channels: o.channels,
    alerts: o.alerts,
    products_over_target: (products?.high || []).slice(0, 8).map(slim),
    products_under_target: (products?.low || []).slice(0, 4).map(slim),
  };
}
const slim = (p) => ({ title: p.title, units: p.units, price: p.price, unit_cost: p.unit_cost_actual, cogs_pct: p.cogs_pct_actual, suggested_price: p.suggested_price, impact: p.impact, product_id: p.product_id });

/** Concrete moves, most valuable first. Plain sentences a person can act on. */
export function cfoActions(s) {
  const out = [];
  const cur = s.currency;
  const fmt = (v) => `${cur === 'GBP' ? '£' : '$'}${Math.abs(Math.round(v)).toLocaleString('en-US')}`;
  if (s.break_even_roas && s.roas != null && s.roas < s.break_even_roas) {
    out.push(`${s.name}: ROAS ${s.roas.toFixed(2)} is under break-even ${s.break_even_roas.toFixed(2)} — cut budget on the weakest campaigns or raise tROAS before scaling.`);
  } else if (s.break_even_roas && s.roas != null && s.roas > s.break_even_roas * 1.25 && (s.margin ?? 0) > 0.1) {
    out.push(`${s.name}: ROAS ${s.roas.toFixed(2)} is well over break-even ${s.break_even_roas.toFixed(2)} at ${(s.margin * 100).toFixed(0)}% margin — room to scale budget 10–20%.`);
  }
  const high = s.products_over_target || [];
  if (high.length) {
    const gain = high.reduce((t, p) => t + Math.abs(p.impact || 0), 0);
    out.push(`${s.name}: ${high.length} product${high.length === 1 ? '' : 's'} over the COGS ceiling (≈${fmt(gain)} this month) — apply the suggested prices, starting with ${high[0].title}.`);
  }
  if (s.cogs_pct != null && s.cogs_target_pct && s.cogs_pct > s.cogs_target_pct + 0.02) out.push(`${s.name}: COGS ${(s.cogs_pct * 100).toFixed(1)}% vs ${(s.cogs_target_pct * 100).toFixed(0)}% target — check supplier invoices and shipping weights.`);
  if (s.refund_pct != null && s.refund_pct > 0.08) out.push(`${s.name}: refunds ${(s.refund_pct * 100).toFixed(1)}% of revenue — look at the top refunded products and sizing.`);
  if (s.fees_estimated_share != null && s.fees_estimated_share > 0.2) out.push(`${s.name}: ${(s.fees_estimated_share * 100).toFixed(0)}% of fees are estimates (PayPal or orders not re-read yet) — press Refresh.`);
  if (!s.fixed_month) out.push(`${s.name}: no fixed costs — add the Shopify plan and apps (or let Grok sync them from QuickBooks).`);
  if (s.on_pace_for != null && s.on_pace_for < 0) out.push(`${s.name}: on pace to lose ${fmt(s.on_pace_for)} this month.`);
  return out;
}

/** The CFO brief for a month: all stores in USD + each store in its own currency. */
export function cfoBrief(db, month, { nowIso = new Date().toISOString(), store = null } = {}) {
  if (!MONTH.test(String(month || ''))) throw new Error('month must be YYYY-MM.');
  const slugs = store ? [store] : listDeskStores(db).map((s) => s.slug);
  const days = monthDays(month);
  const stores = [];
  for (const slug of slugs) {
    const m = buildDeskMonth(db, slug, month, { nowIso });
    let products = null;
    try { products = productCogs(db, slug, days[0], days[days.length - 1], m.settings, metricsFromMonth(m)); } catch { products = null; }
    stores.push(storeSummary(m, products));
  }
  let all = null;
  if (!store && slugs.length > 1) {
    const a = buildAllStoresMonth(db, month, { nowIso, slugs });
    all = {
      currency: 'USD', revenue: a.overview.revenue, ad_spend: a.total.ads_total, roas: a.total.roas, mer: a.total.mer,
      net_profit: a.total.net_profit, margin: a.total.net_pct, on_pace_for: a.overview.projected, break_even_roas: a.overview.beroas, fixed_month: r2(a.overview.fixed_month),
    };
  }
  const actions = stores.flatMap(cfoActions);
  return {
    month,
    note: 'Profit is true profit: revenue + Shop − refunds − real Shopify fees − COGS (supplier invoices where known) − every ad channel − media buyer fee − VA/other − fixed costs. ROAS = store revenue ÷ Google spend (actual, not Google-reported).',
    all_stores_usd: all,
    stores,
    actions,
  };
}

// ── Cost writers (desk, MCP, Grok / QuickBooks) ──────────────────────────────

/**
 * Upsert fixed costs. Each: { name, amount, currency?, cadence?, category?, start_month?, end_month?, ext_id?, note? }.
 * Match: ext_id (e.g. QuickBooks vendor/recurring id) → same name. amount 0 with end_month ends it.
 */
export function upsertFixedCosts(db, slug, costs = [], { source = 'desk' } = {}) {
  const cfg = getStoreConfig(slug, db);
  const now = new Date().toISOString();
  const res = { added: 0, updated: 0, errors: [] };
  for (const [i, c] of (costs || []).entries()) {
    const name = String(c?.name || '').trim().slice(0, 60);
    const amount = Number(c?.amount);
    if (!name || !(amount >= 0) || amount > 1e6) { res.errors.push({ i, error: 'name and a non-negative amount are required' }); continue; }
    const m = (v) => (MONTH.test(String(v || '')) ? String(v) : '');
    const row = {
      name, amount,
      currency: String(c.currency || cfg.currency || 'USD').toUpperCase().slice(0, 3),
      cadence: c.cadence === 'year' ? 'year' : 'month',
      category: FIXED_CATEGORIES.includes(c.category) ? c.category : '',
      start_month: m(c.start_month), end_month: m(c.end_month),
      ext_id: String(c.ext_id || '').slice(0, 80), note: String(c.note || '').slice(0, 200),
    };
    const found = row.ext_id
      ? db.prepare('SELECT id FROM pnl_fixed_costs WHERE store_slug = ? AND ext_id = ?').get(slug, row.ext_id)
      : db.prepare('SELECT id FROM pnl_fixed_costs WHERE store_slug = ? AND lower(name) = lower(?)').get(slug, row.name);
    if (found) {
      db.prepare('UPDATE pnl_fixed_costs SET name = ?, amount = ?, currency = ?, cadence = ?, category = ?, start_month = ?, end_month = ?, ext_id = ?, note = ?, source = ? WHERE id = ?')
        .run(row.name, row.amount, row.currency, row.cadence, row.category, row.start_month, row.end_month, row.ext_id, row.note, source, found.id);
      res.updated += 1;
    } else {
      db.prepare('INSERT INTO pnl_fixed_costs (store_slug, name, amount, currency, cadence, category, start_month, end_month, ext_id, note, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(slug, row.name, row.amount, row.currency, row.cadence, row.category, row.start_month, row.end_month, row.ext_id, row.note, source, now);
      res.added += 1;
    }
  }
  return res;
}

/**
 * Variable costs per day as manual cells. Each: { date, field, amount, note?, mode? }.
 * field: va | other | email_ads | shop_ads | meta_ads. mode 'add' adds to the day's typed value (several bills on one day).
 * A month total (date = YYYY-MM) is spread evenly over that month's days.
 */
export function setVariableCosts(db, slug, entries = [], { author = 'desk' } = {}) {
  getStoreConfig(slug, db);
  const res = { set: 0, errors: [] };
  const now = new Date().toISOString();
  const get = db.prepare('SELECT value FROM pnl_desk_overrides WHERE store_slug = ? AND date = ? AND field = ?');
  const put = db.prepare('INSERT OR REPLACE INTO pnl_desk_overrides (store_slug, date, field, value, note, author, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const [i, e] of (entries || []).entries()) {
    const field = String(e?.field || '');
    const amount = Number(e?.amount);
    if (!VARIABLE_FIELDS.includes(field)) { res.errors.push({ i, error: `field must be one of ${VARIABLE_FIELDS.join(', ')}` }); continue; }
    if (!Number.isFinite(amount) || Math.abs(amount) > 1e6) { res.errors.push({ i, error: 'amount must be a number' }); continue; }
    const d = String(e.date || '');
    let dates;
    if (DATE.test(d)) dates = [d];
    else if (MONTH.test(d)) dates = monthDays(d);
    else { res.errors.push({ i, error: 'date must be YYYY-MM-DD or YYYY-MM' }); continue; }
    const each = amount / dates.length;
    for (const day of dates) {
      const prev = e.mode === 'add' ? Number(get.get(slug, day, field)?.value || 0) : 0;
      put.run(slug, day, field, Math.round((prev + each) * 100) / 100, String(e.note || '').slice(0, 200), String(author).slice(0, 40), now);
      res.set += 1;
    }
  }
  return res;
}
