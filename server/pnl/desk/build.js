// R107 PNL desk — DB loader. Reads only SQLite (snapshots, imports, overrides,
// invoices, top-ups, change log). Never calls Composio, Google, Shopify or Meta.
import { getStoreConfig, getStores } from '../config.js';
import { getAccount } from '../../ads/sync.js';
import { clockFor, dayOf, getReportingTz, tzLabel } from '../../lib/reportingDay.js';
import { readSnapshots, latestSyncedAt } from '../../metrics/snapshots.js';
import { getSettings } from './settings.js';
import { addDays, assembleMonth, buildMonth, monthDays, resolveDay, weekRange, MONEY_SUM, rederive } from './grid.js';
import { fxRate, usdRatesByDay } from './fx.js';
import { ledgerDays, ledgerState } from './ledger.js';
import { buildOverview } from './overview.js';
import { variableBreakdown, variableInputs } from './variable.js';

const GBP_USD_FALLBACK = 1.27;

function tableOk(db, name) {
  try { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)); } catch { return false; }
}

export function storeMeta(db, slug) {
  const cfg = getStoreConfig(slug, db);
  let account = null;
  try { account = getAccount(db, slug); } catch { account = null; }
  let name = slug;
  try { name = db.prepare('SELECT name FROM stores WHERE slug = ?').get(slug)?.name || slug; } catch { /* seed-only */ }
  return {
    slug,
    name,
    currency: cfg.currency,
    shop_tz: cfg.timezone || 'UTC',
    ads_tz: account?.ads_time_zone || null,
    ads_currency: account?.ads_currency || 'CAD',
    ads_account: account?.customer_id ? String(account.customer_id) : null,
  };
}

export function listDeskStores(db) {
  return getStores(db).map((s) => {
    try { return storeMeta(db, s.slug); } catch { return null; }
  }).filter(Boolean);
}

/** Change-log entries → short sheet-style ACTION text ("130>160"). */
export function actionText(e) {
  const fmt = (n) => (Number.isInteger(Number(n)) ? String(Number(n)) : Number(n).toFixed(2));
  const camp = e.campaign ? `${e.campaign}: ` : '';
  if (e.kind === 'budget' && e.from_value != null && e.to_value != null) return `${camp}${fmt(e.from_value)}>${fmt(e.to_value)}`;
  if (e.kind === 'troas' && e.to_value != null) return `${camp}tROAS ${e.from_value != null ? `${fmt(e.from_value)}>` : ''}${fmt(e.to_value)}`;
  if (e.kind === 'pause') return `${camp}${e.source === 'sheet' && e.note ? e.note : 'PAUSED'}`;
  if (e.kind === 'enable') return `${camp}${e.source === 'sheet' && e.note ? e.note : 'ON'}`;
  return `${camp}${e.note || e.kind}`.trim();
}

const fmtN = (n) => (Number.isInteger(Number(n)) ? String(Number(n)) : Number(n).toFixed(2));

/** One day's change-log rows → short cell text. Budgets roll up into one "from→to" total. */
export function actionSummary(rows) {
  const budgets = rows.filter((e) => e.kind === 'budget' && e.to_value != null);
  const out = [];
  if (budgets.length === 1) out.push(`Budget ${budgets[0].from_value != null ? `${fmtN(budgets[0].from_value)}→` : ''}${fmtN(budgets[0].to_value)}`);
  else if (budgets.length > 1) {
    const known = budgets.every((e) => e.from_value != null);
    const a = budgets.reduce((t, e) => t + Number(e.from_value || 0), 0);
    const b = budgets.reduce((t, e) => t + Number(e.to_value || 0), 0);
    out.push(known ? `Budget ${fmtN(a)}→${fmtN(b)}` : `Budget ×${budgets.length}`);
  }
  for (const e of rows) if (e.kind !== 'budget') out.push(actionText({ ...e, campaign: '' }));
  return out;
}

/** Monthly amount of one fixed cost in `currency` for `month` (0 when not active). */
export function fixedMonthly(db, c, currency, month) {
  if (c.start_month && month < c.start_month) return 0;
  if (c.end_month && month > c.end_month) return 0;
  let monthly = Number(c.amount) || 0;
  if (c.cadence === 'year') monthly /= 12;
  return monthly * fxRate(db, c.currency || currency, currency, month);
}

/** Fixed costs for a month in store currency: [{ id, name, category, monthly, currency, amount, source }]. */
export function fixedBreakdown(db, slug, month, currency) {
  if (!tableOk(db, 'pnl_fixed_costs')) return [];
  return db.prepare('SELECT * FROM pnl_fixed_costs WHERE store_slug = ? ORDER BY amount DESC, id').all(slug)
    .map((c) => ({ id: c.id, name: c.name, category: c.category || '', source: c.source || 'desk', amount: c.amount, currency: c.currency, cadence: c.cadence, monthly: Math.round(fixedMonthly(db, c, currency, month) * 100) / 100 }))
    .filter((c) => c.monthly > 0)
    .sort((a, b) => b.monthly - a.monthly);
}

export const FIXED_LABELS = { platform: 'Platform', apps: 'Apps', software: 'Software', wages: 'Wages', services: 'Services', banking: 'Banking', other: 'Other', '': 'Uncategorised' };

/** Fixed costs grouped by category, biggest group first: [{ category, label, monthly, items }]. */
export function fixedGroups(list = []) {
  const by = new Map();
  for (const c of list) {
    const k = c.category || '';
    if (!by.has(k)) by.set(k, { category: k, label: FIXED_LABELS[k] || k, monthly: 0, items: [] });
    const g = by.get(k);
    g.monthly += c.monthly || 0;
    g.items.push(c);
  }
  return [...by.values()].map((g) => ({ ...g, monthly: Math.round(g.monthly * 100) / 100 })).sort((a, b) => b.monthly - a.monthly);
}

/** Fixed costs per day in store currency for [from, to] (any cost currency, ECB rate). */
export function fixedByDay(db, slug, from, to, currency) {
  const out = new Map();
  if (!tableOk(db, 'pnl_fixed_costs')) return out;
  const costs = db.prepare('SELECT * FROM pnl_fixed_costs WHERE store_slug = ?').all(slug);
  if (!costs.length) return out;
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const m = d.slice(0, 7);
    const dim = monthDays(m).length;
    let sum = 0;
    for (const c of costs) sum += fixedMonthly(db, c, currency, m) / dim;
    if (sum) out.set(d, sum);
  }
  return out;
}

function rowsBy(db, sql, args, key = 'date') {
  const out = new Map();
  try {
    for (const r of db.prepare(sql).all(...args)) {
      const k = r[key];
      if (!out.has(k)) out.set(k, []);
      out.get(k).push(r);
    }
  } catch { /* table missing */ }
  return out;
}

/** USD per 1 unit of store currency for a month (avg of snapshot rates, else fx_daily, else fallback). */
function usdPerStore(db, slug, currency, month) {
  if (currency === 'USD') return 1;
  try {
    const r = db.prepare(`SELECT AVG(usd_fx_rate) r FROM metrics_daily_snapshot WHERE store_slug = ? AND date LIKE ? AND usd_fx_rate > 0`).get(slug, `${month}%`);
    if (r?.r > 0) return r.r;
  } catch { /* none */ }
  try {
    const r = db.prepare(`SELECT AVG(rate) r FROM fx_daily WHERE base = ? AND quote = 'USD' AND date LIKE ?`).get(currency, `${month}%`);
    if (r?.r > 0) return r.r;
  } catch { /* none */ }
  return currency === 'GBP' ? GBP_USD_FALLBACK : 1;
}

/**
 * Load raw inputs per date (no top-up %, filled later). Dates are reporting days; clock 'store'
 * reads sales, refunds and Google spend on the store's own days. Typed cells, changes and
 * invoice lines keep their saved date.
 */
function loadInputs(db, slug, from, to, settings, clock = null) {
  const storeTime = clock?.mode === 'store';
  const meta = storeMeta(db, slug);
  const inputs = new Map();
  const get = (d) => { if (!inputs.has(d)) inputs.set(d, { manual: {}, actions: [] }); return inputs.get(d); };

  for (const s of readSnapshots(db, slug, from, to, clock?.mode)) get(s.date).live = s;
  for (const [d, rows] of rowsBy(db, 'SELECT date, field, value, text FROM pnl_desk_import WHERE store_slug = ? AND date BETWEEN ? AND ?', [slug, from, to])) {
    const sheet = {};
    for (const r of rows) {
      if (r.field === 'fx') get(d).sheetFx = r.value;
      else sheet[r.field] = r.value;
    }
    if (Object.keys(sheet).length) get(d).sheet = sheet;
  }
  for (const [d, rows] of rowsBy(db, 'SELECT date, field, value FROM pnl_desk_overrides WHERE store_slug = ? AND date BETWEEN ? AND ?', [slug, from, to])) {
    for (const r of rows) get(d).manual[r.field] = r.value;
  }
  // Google spend on the store's own days: only with store time.
  if (storeTime) try {
    for (const r of db.prepare(`SELECT date, spend_ads, clicks FROM pnl_ads_shopday WHERE store_slug = ? AND channel = 'google' AND date BETWEEN ? AND ? AND complete = 1`).all(slug, from, to)) {
      get(r.date).adsShop = r;
    }
  } catch { /* none */ }
  for (const [d, rows] of rowsBy(db, 'SELECT * FROM pnl_change_log WHERE store_slug = ? AND date BETWEEN ? AND ? ORDER BY changed_at, id', [slug, from, to])) {
    get(d).actions = actionSummary(rows);
    get(d).actionDetail = rows.map((e) => ({ channel: e.channel, kind: e.kind, campaign: e.campaign, text: actionText({ ...e, campaign: '' }), source: e.source }));
  }
  // R108 order ledger: exact revenue / refunds / fees / per-order COGS where it covers the day.
  const { days: led } = ledgerDays(db, slug, from, to, settings, storeTime ? { tz: clock.tz } : {});
  for (const [d, l] of led) get(d).ledger = l;
  const fixed = fixedByDay(db, slug, from, to, meta.currency);
  for (const [d, f] of fixed) get(d).fixed = f;
  for (const [d, vc] of variableInputs(db, slug, from, to, meta.currency)) get(d).varCosts = vc;

  // Invoices: coverage by period (or by line dates when no period) + exact COGS per order day.
  const invoices = tableOk(db, 'pnl_cogs_invoices') ? db.prepare('SELECT * FROM pnl_cogs_invoices WHERE store_slug = ?').all(slug) : [];
  const lineByDay = new Map();
  const lineDays = new Map();
  if (invoices.length) {
    for (const l of db.prepare("SELECT invoice_id, order_date, amount_store FROM pnl_cogs_invoice_lines WHERE store_slug = ? AND order_date != ''").all(slug)) {
      lineByDay.set(l.order_date, (lineByDay.get(l.order_date) || 0) + Number(l.amount_store || 0));
      if (!lineDays.has(l.invoice_id)) lineDays.set(l.invoice_id, new Set());
      lineDays.get(l.invoice_id).add(l.order_date);
    }
  }
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const covered = invoices.some((inv) => (inv.period_from && inv.period_to
      ? d >= inv.period_from && d <= inv.period_to
      : lineDays.get(inv.id)?.has(d)));
    if (covered) get(d).invoice = { covered: true, cogs: Math.round((lineByDay.get(d) || 0) * 100) / 100 };
  }
  return { inputs, meta };
}

/** Month gross (Revenue + Shop) in store currency, without COGS. */
function monthGross(db, slug, month) {
  const days = monthDays(month);
  const settings = getSettings(db, slug);
  const { inputs } = loadInputs(db, slug, days[0], days[days.length - 1], settings);
  let s = 0;
  for (const d of days) {
    const r = resolveDay(d, inputs.get(d) || {}, settings);
    s += (Number(r.v.revenue) || 0) + (Number(r.v.shop_rev) || 0);
  }
  return s;
}

/**
 * COGS % from legacy top-ups for each month touched. Own top-ups count fully;
 * 'shared' top-ups of any store in the same pool are split by USD gross share.
 * Returns Map(month → { pct, amount_store, share, topups: [...] }).
 */
export function topupMonthPct(db, slug, months, settings, meta) {
  const out = new Map();
  if (!tableOk(db, 'pnl_cogs_topups')) return out;
  const pool = settings.topup_pool || '';
  const poolStores = pool
    ? listDeskStores(db).map((s) => s.slug).filter((s) => getSettings(db, s).topup_pool === pool)
    : [slug];
  if (!poolStores.includes(slug)) poolStores.push(slug);
  for (const month of months) {
    const rows = db.prepare(`SELECT * FROM pnl_cogs_topups WHERE date LIKE ? AND store_slug IN (${poolStores.map(() => '?').join(',')})`).all(`${month}%`, ...poolStores);
    const own = rows.filter((r) => r.store_slug === slug && !r.shared);
    const shared = rows.filter((r) => r.shared);
    if (!own.length && !shared.length) continue;
    const rate = usdPerStore(db, slug, meta.currency, month); // USD per store unit
    const toStore = (amt, cur) => (cur === meta.currency ? amt : cur === 'USD' ? amt / rate : amt);
    let amount = own.reduce((s, r) => s + toStore(Number(r.amount), r.currency), 0);
    let share = null;
    const gross = monthGross(db, slug, month);
    if (shared.length) {
      let totalUsd = 0; let mineUsd = 0;
      for (const s of poolStores) {
        const m = storeMeta(db, s);
        const g = s === slug ? gross : monthGross(db, s, month);
        const usd = g * usdPerStore(db, s, m.currency, month);
        totalUsd += usd;
        if (s === slug) mineUsd = usd;
      }
      share = totalUsd > 0 ? mineUsd / totalUsd : 0;
      const sharedUsd = shared.reduce((s, r) => s + (r.currency === 'USD' ? Number(r.amount) : Number(r.amount) * usdPerStore(db, r.store_slug, r.currency, month)), 0);
      amount += (sharedUsd * share) / rate;
    }
    if (gross > 0) out.set(month, { pct: amount / gross, amount_store: Math.round(amount * 100) / 100, share, gross: Math.round(gross * 100) / 100 });
  }
  return out;
}

/** The full month payload for the desk. clock: 'store' = the store's own Shopify days. */
export function buildDeskMonth(db, slug, month, { nowIso = new Date().toISOString(), clock: mode = 'reporting' } = {}) {
  const settings = getSettings(db, slug);
  const { from, to } = weekRange(month);
  const clock = clockFor(db, storeMeta(db, slug).shop_tz, mode);
  const { inputs, meta } = loadInputs(db, slug, from, to, settings, clock);
  const months = [...new Set([from.slice(0, 7), month, to.slice(0, 7)])];
  const topups = topupMonthPct(db, slug, months, settings, meta);
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const t = topups.get(d.slice(0, 7));
    if (!t) continue;
    if (settings.invoice_start && d >= settings.invoice_start) continue;
    const inp = inputs.get(d) || { manual: {}, actions: [] };
    inp.topupPct = t.pct;
    inputs.set(d, inp);
  }
  const today = dayOf(nowIso, clock.tz);
  const out = buildMonth({ month, settings, inputs, today });
  const ledger = ledgerState(db, slug);
  const fixedList = fixedBreakdown(db, slug, month, meta.currency);
  const fixedTotal = fixedList.reduce((a, c) => a + c.monthly, 0);
  let disputeFee = 15;
  try { disputeFee = getStoreConfig(slug, db).disputeFee ?? 15; } catch { /* default */ }
  const variableList = variableBreakdown(db, slug, month, meta.currency, out.total, { disputeFee });
  return {
    store: meta,
    clock,
    settings,
    today,
    topup: topups.get(month) || null,
    synced_at: latestSyncedAt(db, [slug]),
    ledger: { ready: ledger.ready, covered_from: ledger.covered_from || null, last_run: ledger.last_run || null, backfill_done: Boolean(ledger.backfill_done) },
    ...out,
    fixed_costs: fixedList,
    fixed_groups: fixedGroups(fixedList),
    variable_costs: variableList,
    overview: buildOverview({ ...out, settings, today, fixedMonth: Math.round(fixedTotal * 100) / 100 }),
  };
}

// ── All stores, in USD (R109) ───────────────────────────────────────────────
const ALL_KEEP = ['clicks', 'orders', 'shop_orders', 'orders_invoiced', 'orders_costed', 'cancelled', 'uninvoiced_shipped', 'refund_count'];

/**
 * Every store's month converted to USD (each day at that day's store → USD rate,
 * else the month average) and summed per date. Same shape as buildDeskMonth.
 */
export function buildAllStoresMonth(db, month, { nowIso = new Date().toISOString(), slugs = null } = {}) {
  const stores = (slugs || listDeskStores(db).map((s) => s.slug));
  const per = [];
  for (const slug of stores) {
    try { per.push(buildDeskMonth(db, slug, month, { nowIso })); } catch { /* skip a broken store */ }
  }
  const { from, to } = weekRange(month);
  const byDate = new Map();
  let today = '';
  let fixedMonth = 0;
  const fixedList = [];
  const variableList = [];
  const channels = new Set();
  let gross = 0; let cogsTarget = 0;
  for (const m of per) {
    const cur = m.store.currency;
    const rates = usdRatesByDay(db, m.store.slug, cur, from, to);
    const monthRate = fxRate(db, cur, 'USD', month);
    const rateFor = (d) => (cur === 'USD' ? 1 : rates.get(d) || fxRate(db, cur, 'USD', d.slice(0, 7)) || monthRate);
    if (m.today > today) today = m.today;
    for (const c of m.fixed_costs || []) fixedList.push({ ...c, store: m.store.name, monthly: Math.round(c.monthly * monthRate * 100) / 100 });
    for (const c of m.variable_costs || []) variableList.push({ ...c, store: m.store.name, monthly: Math.round(c.monthly * monthRate * 100) / 100 });
    fixedMonth += (m.overview?.fixed_month || 0) * monthRate;
    for (const c of m.settings.channels || []) channels.add(c);
    const g = ((m.total.revenue || 0) + (m.total.shop_rev || 0)) * monthRate;
    gross += g; cogsTarget += g * (Number(m.settings.cogs_target_pct) || 0);
    const rows = [...m.weeks.flatMap((w) => w.days.map((d) => ({ ...d, src: {}, provisional: false })))];
    // weeks[].days are compact; take full rows for in-month days.
    const full = new Map(m.days.map((r) => [r.date, r]));
    for (const r of rows) {
      const row = full.get(r.date) || r;
      const k = row.date;
      if (!byDate.has(k)) byDate.set(k, { date: k, dow: row.dow, in_month: k.slice(0, 7) === month, has_data: false, provisional: false, v: {}, src: {}, diff: {}, action: '', action_detail: [], stores: {} });
      const acc = byDate.get(k);
      const fx = rateFor(k);
      for (const f of MONEY_SUM) {
        const val = row.v?.[f];
        if (val == null || !Number.isFinite(Number(val))) continue;
        const add = f === 'gads_ads' ? Number(val) : Number(val) * fx; // Ads currency (CAD) stays CAD
        acc.v[f] = Math.round(((acc.v[f] || 0) + add) * 100) / 100;
      }
      for (const f of ALL_KEEP) if (row.v?.[f] != null) acc.v[f] = (acc.v[f] || 0) + Number(row.v[f]);
      acc.has_data = acc.has_data || Boolean(row.has_data);
      acc.provisional = acc.provisional || Boolean(row.provisional);
      if (row.action) acc.action_detail.push({ text: `${m.store.name}: ${row.action}` });
      acc.stores[m.store.slug] = row.v?.net_profit ?? null;
    }
  }
  const all = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const r = byDate.get(d) || { date: d, dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(`${d}T00:00:00Z`).getUTCDay()], in_month: d.slice(0, 7) === month, has_data: false, v: {}, src: {}, diff: {}, action: '', action_detail: [] };
    r.future = today ? d > today : false;
    r.action = r.action_detail.length ? `${r.action_detail.length} change${r.action_detail.length === 1 ? '' : 's'}` : '';
    rederive(r.v);
    all.push(r);
  }
  const blendedMb = (() => {
    let mb = 0; let g = 0;
    for (const r of all) if (r.in_month && !r.future) { mb += r.v.mb_fee || 0; g += r.v.gads_store || 0; }
    return g > 0 ? mb / g : 0;
  })();
  const settings = {
    ...(per[0]?.settings || {}),
    cogs_target_pct: gross > 0 ? Math.round((cogsTarget / gross) * 10000) / 10000 : (per[0]?.settings.cogs_target_pct ?? 0.33),
    channels: ['google', 'shop', 'meta', 'email'].filter((c) => channels.has(c)),
    mb_fee_pct: blendedMb,
  };
  const out = assembleMonth({ month, settings, all, mbPct: blendedMb });
  const fixedTotal = Math.round(fixedMonth * 100) / 100;
  return {
    all_stores: true,
    store: { slug: 'all', name: 'All stores', currency: 'USD', ads_currency: 'CAD', shop_tz: 'per store' },
    clock: { mode: 'reporting', tz: getReportingTz(db), label: tzLabel(getReportingTz(db)) },
    stores: per.map((m) => ({
      slug: m.store.slug, name: m.store.name, currency: m.store.currency,
      usd_rate: Math.round(fxRate(db, m.store.currency, 'USD', month) * 10000) / 10000,
      revenue: m.overview.revenue, net_profit: m.total.net_profit, roas: m.total.roas, beroas: m.overview.beroas, margin: m.total.net_pct,
      ads: m.total.ads_total, orders: (m.total.orders || 0) + (m.total.shop_orders || 0),
    })),
    settings,
    today,
    synced_at: latestSyncedAt(db, stores),
    ledger: { ready: per.every((m) => m.ledger?.ready), last_run: per.map((m) => m.ledger?.last_run).filter(Boolean).sort().pop() || null },
    ...out,
    fixed_costs: fixedList.sort((a, b) => b.monthly - a.monthly),
    fixed_groups: fixedGroups(fixedList),
    variable_costs: variableList.sort((a, b) => b.monthly - a.monthly),
    overview: buildOverview({ ...out, settings, today, fixedMonth: fixedTotal }),
  };
}

/** Months that have any data for a store (for the month picker). */
export function deskMonths(db, slug) {
  const set = new Set();
  const add = (sql) => { try { for (const r of db.prepare(sql).all(slug)) if (r.m) set.add(r.m); } catch { /* none */ } };
  add('SELECT DISTINCT substr(date, 1, 7) m FROM metrics_daily_snapshot WHERE store_slug = ?');
  add('SELECT DISTINCT substr(date, 1, 7) m FROM pnl_desk_import WHERE store_slug = ?');
  add('SELECT DISTINCT substr(date, 1, 7) m FROM pnl_desk_overrides WHERE store_slug = ?');
  return [...set].sort().reverse();
}
