// R95 Command Center home: one DB-only payload for the home page.
// Every money number comes from buildCommandSummary (metrics_daily_snapshot), so
// the home page can never disagree with Command Center. Zero external calls.
import { dayInZone } from '../ads/shopify.js';
import { getReportingTz } from '../lib/reportingDay.js';
import { buildCommandSummary, parseCommandQuery } from './commandSummary.js';
import { channelRollups } from './channels.js';
import { dateAdd, daysBetween } from './storeDays.js';
import { computeAlerts } from '../tracking/queue.js';
import { computeSla } from '../cs/inbox.js';
import { readSnapshots } from './snapshots.js';
import { loadCampaignMap, resolvePath } from '../tracking/campaignMap.js';
import { budgetMove, BOOSTER_DAILY_USD, MOVES } from './budgetRules.js';
import { getStoreConfig, getStores } from '../pnl/config.js';
import { canWriteBudgets } from '../ads/budgetWrite.js';
import { shopCac } from '../pnl/desk/ledger.js';
import { getSettings } from '../pnl/desk/settings.js';
import { startOfDayMs } from './shopDay.js';
import { knownOrders, missingFromSnapshot, shopReadAt } from './liveOrders.js';

const r2 = (n) => (n == null ? null : Math.round(n * 100) / 100);
const r4 = (n) => (n == null ? null : Math.round(n * 10000) / 10000);
const STALE_MS = 3 * 3600 * 1000;

/** Blended ROAS = Σ net revenue ÷ Σ ad spend (Google + Meta). Spend 0 → null. */
export function blendedRoas(block) {
  if (!block || !(block.ad_cost > 0)) return null;
  return r4((block.revenue_net || 0) / block.ad_cost);
}

/** Blended CAC = ad spend ÷ new customers. 0 new customers → null. */
export function blendedCac(adCost, newCustomers) {
  if (!(newCustomers > 0) || adCost == null) return null;
  return r2(adCost / newCustomers);
}

/** New customers (is_returning = 0) on days of `tz`, bucketed like channelRollups(). */
export function newCustomers(db, slug, from, to, tz) {
  return trackedCustomers(db, slug, from, to, tz).new;
}

/** Tracked orders split new / returning (tracking_order_attribution, days of `tz`). */
export function trackedCustomers(db, slug, from, to, tz) {
  try {
    const lc = channelRollups(db, slug, from, to, tz).last_click;
    const out = { new: 0, returning: 0 };
    for (const b of Object.values(lc)) { out.new += b.new || 0; out.returning += b.returning || 0; }
    return out;
  } catch { return { new: 0, returning: 0 }; }
}

/**
 * New customers for CAC. Only some orders carry tracking, so the raw tracked "new"
 * count undercounts (and inflated CAC). Scale the tracked new share to all Shopify
 * orders: new ≈ orders × new / (new + returning). No tracked orders → null (unknown).
 */
export function estimateNewCustomers(orders, tracked) {
  const n = (tracked?.new || 0) + (tracked?.returning || 0);
  if (!(n > 0) || !(orders > 0)) return null;
  return Math.round(Math.max(orders, n) * (tracked.new / n) * 100) / 100;
}

/** Cost per order (CPA) = ad spend ÷ Shopify orders. 0 orders → null. */
export function blendedCpa(adCost, orders) {
  if (!(orders > 0) || adCost == null) return null;
  return r2(adCost / orders);
}

const ratio = (v, s) => (s > 0 ? r4(v / s) : null);

/**
 * Per-day Google ROAS (Google Ads reported value ÷ cost) and Server ROAS
 * (server-tracked Google value ÷ Google spend), each for the day, trailing 3d and 7d.
 * Ends at `end`, `n` days long, newest first. Store currency + USD-converted CPC.
 */
export function roasDays(db, slug, end, n = 7, clock = 'reporting') {
  const first = dateAdd(end, -(n - 1));
  const readFrom = dateAdd(first, -6);
  const snaps = new Map(readSnapshots(db, slug, readFrom, end, clock).map((r) => [r.date, r]));
  const plat = new Map();
  try {
    for (const r of db.prepare(
      `SELECT date, SUM(COALESCE(spend_store, spend)) spend, SUM(COALESCE(platform_value_store, platform_value)) value
       FROM metrics_google_entities_daily WHERE store_slug = ? AND level = 'campaign' AND date BETWEEN ? AND ?
       GROUP BY date`,
    ).all(slug, readFrom, end)) plat.set(r.date, r);
  } catch { /* table missing */ }
  const win = (date, k) => {
    let sSpend = 0; let sVal = 0; let gSpend = 0; let gVal = 0; let gAny = false;
    for (let i = 0; i < k; i++) {
      const d = dateAdd(date, -i);
      const s = snaps.get(d);
      if (s) { sSpend += s.google_spend || 0; sVal += s.google_server_value || 0; }
      const p = plat.get(d);
      if (p) { gAny = true; gSpend += p.spend || 0; gVal += p.value || 0; }
    }
    return { server: ratio(sVal, sSpend), google: gAny ? ratio(gVal, gSpend) : null, spend: r2(sSpend) };
  };
  const out = [];
  for (let i = 0; i < n; i++) {
    const date = dateAdd(end, -i);
    const s = snaps.get(date);
    const w1 = win(date, 1); const w3 = win(date, 3); const w7 = win(date, 7);
    const fxRate = s?.usd_fx_rate > 0 ? s.usd_fx_rate : null;
    const spend = s?.google_spend ?? 0;
    const clicks = s?.google_clicks || 0;
    const cpc = clicks > 0 ? r2(spend / clicks) : null;
    const revenue = s?.net_revenue ?? 0;
    const profit = s?.net_profit ?? 0;
    const adCost = (s?.google_spend || 0) + (s?.meta_spend || 0);
    out.push({
      date,
      has_data: !!s,
      provisional: !!s?.provisional,
      orders: s?.orders ?? 0,
      revenue_net: r2(revenue),
      profit: r2(profit),
      margin_pct: revenue > 0 ? r4(profit / revenue) : null,
      ad_cost: r2(adCost),
      google_spend: r2(spend),
      spend_usd: fxRate ? r2(spend * fxRate) : null,
      clicks,
      cpc,
      cpc_usd: cpc != null && fxRate ? r2(cpc * fxRate) : null,
      google: { d1: w1.google, d3: w3.google, d7: w7.google },
      server: { d1: w1.server, d3: w3.server, d7: w7.server },
    });
  }
  return out;
}

/**
 * Average Google CPC over [from, to]: Σ Google spend ÷ Σ clicks (snapshots), store currency
 * and USD (per-day rate). No clicks → null.
 */
export function avgCpc(db, slug, from, to, currency = '', clock = 'reporting') {
  let spend = 0; let usd = 0; let clicks = 0; let usdOk = true;
  for (const r of readSnapshots(db, slug, from, to, clock)) {
    const sp = r.google_spend || 0;
    spend += sp;
    clicks += r.google_clicks || 0;
    const rate = currency === 'USD' ? 1 : r.usd_fx_rate;
    if (rate > 0) usd += sp * rate; else if (sp > 0) usdOk = false;
  }
  if (!(clicks > 0)) return { cpc: null, cpc_usd: null, clicks: 0, spend_usd: usdOk ? r2(usd) : null };
  return { cpc: r2(spend / clicks), cpc_usd: usdOk ? r2(usd / clicks) : null, clicks, spend_usd: usdOk ? r2(usd) : null };
}

/** Days with Google spend in the 14 days to `end` (testing length for the 7d hard-cut rule). */
function spendDays(db, slug, end) {
  try {
    return db.prepare(
      `SELECT COUNT(*) c FROM metrics_daily_snapshot WHERE store_slug = ? AND date BETWEEN ? AND ? AND google_spend > 0`,
    ).get(slug, dateAdd(end, -13), end)?.c || 0;
  } catch { return 0; }
}

/** Days since the last logged Google budget change (P&L desk change log), or null. */
function daysSinceBudgetChange(db, slug, today) {
  try {
    const d = db.prepare(
      `SELECT MAX(date) d FROM pnl_change_log WHERE store_slug = ? AND channel = 'google' AND kind = 'budget' AND date <= ?`,
    ).get(slug, today)?.d;
    return d ? daysBetween(d, today) : null;
  } catch { return null; }
}

// Server tracking that shows no Google orders for 7 days while Google spends is a tracking
// gap, not a 0x ROAS: no move until tracking is back (never a cut, never Google's number).
const TRACKING_GAP = 'No server-tracked Google orders in 7 days: check tracking';
const gapMove = () => ({ id: 'no_data', ...MOVES.no_data, reason: TRACKING_GAP });

/** The store's budget move from today's Server ROAS windows. Server ROAS only, never Google ROAS. */
export function storeBudget(db, slug, days, today) {
  const t = days[0];
  const y = days[1];
  if (!t) return { ...budgetMove({}), basis: 'server' };
  if (t.server.d7 === 0) return { ...gapMove(), basis: 'server' };
  const m = budgetMove({
    d1: t.server.d1, d3: t.server.d3, d7: t.server.d7, prevD1: y ? y.server.d1 : null,
    spendD1Usd: t.spend_usd, cpcUsd: t.cpc_usd, prevCpcUsd: y?.cpc_usd ?? null,
    testingDays: spendDays(db, slug, today),
    daysSinceChange: daysSinceBudgetChange(db, slug, today),
  });
  return { ...m, basis: 'server' };
}

/**
 * Server-tracked Google value per campaign per day of `tz` (store currency), net of refunds:
 * last-paid Google orders in tracking_order_attribution, each resolved to its Google
 * campaign ID (campaignMap.js), the same orders the Attribution table counts.
 * -> { byCampaign: Map(id -> Map(date -> value)), orders: Map(date -> count) }
 */
export function serverCampaignValues(db, slug, from, to, tz) {
  const byCampaign = new Map();
  const orders = new Map();
  const lo = Date.parse(`${from}T00:00:00Z`) - 86_400_000;
  const hi = Date.parse(`${to}T00:00:00Z`) + 2 * 86_400_000;
  let rows = [];
  try {
    rows = db.prepare(
      `SELECT order_id, order_ts, value, attr_campaign, attr_adset FROM tracking_order_attribution
       WHERE store_slug = ? AND last_paid_channel = 'google' AND order_ts >= ? AND order_ts < ?`,
    ).all(slug, lo, hi);
  } catch { return { byCampaign, orders }; }
  if (!rows.length) return { byCampaign, orders };
  // The refund log holds Google-click orders; the P&L ledger knows the rest.
  const refunds = new Map();
  for (const table of ['tracking_refund_log', 'pnl_order_refunds']) {
    try {
      for (const r of db.prepare(
        `SELECT r.order_id, SUM(r.amount) amount FROM ${table} r
         JOIN tracking_order_attribution a ON a.store_slug = r.store_slug AND a.order_id = r.order_id
         WHERE a.store_slug = ? AND a.last_paid_channel = 'google' AND a.order_ts >= ? AND a.order_ts < ? GROUP BY r.order_id`,
      ).all(slug, lo, hi)) if (!refunds.has(String(r.order_id))) refunds.set(String(r.order_id), Number(r.amount) || 0);
    } catch { /* table missing */ }
  }
  const map = loadCampaignMap(db, slug, 'google');
  for (const o of rows) {
    const day = dayInZone(new Date(o.order_ts).toISOString(), tz);
    if (day < from || day > to) continue;
    orders.set(day, (orders.get(day) || 0) + 1);
    const [c] = resolvePath(map, 'google', o.attr_campaign, o.attr_adset, '');
    if (!c) continue;
    const v = Math.max(0, (Number(o.value) || 0) - (refunds.get(String(o.order_id)) || 0));
    const days = byCampaign.get(c) || new Map();
    days.set(day, (days.get(day) || 0) + v);
    byCampaign.set(c, days);
  }
  return { byCampaign, orders };
}

function marketOf(db, slug) {
  try { return db.prepare('SELECT market FROM stores WHERE slug = ?').get(slug)?.market || ''; } catch { return ''; }
}

// ── Google campaign moves (ROAS rule book; read-only, never changes a budget) ──

export const ACTION_ORDER = { hard_cut: 0, trim: 1, double: 2, scale_hard: 3, scale_steady: 4, wait: 5, hold: 6, booster: 7, no_data: 8 };
const MOVE_PCT = { double: [1, 1], scale_hard: [0.5, 1], scale_steady: [0.2, 0.3], trim: [-0.3, -0.25], hard_cut: [-1, -0.5] };

/**
 * One budget move per Google campaign, from Server ROAS (server-tracked order value ÷
 * Google spend) for the day `end`, its trailing 3 days and 7 days. Never Google's
 * reported ROAS: that stays on each row as `google_roas`, for reference only. CPC and day spend in USD use the
 * snapshot's FX rate. The last logged daily budget (P&L change log) gives the
 * suggested new budget.
 */
export function campaignMoves(db, slug, end, tz = getReportingTz(db)) {
  const readFrom = dateAdd(end, -13);
  let rows = [];
  try {
    rows = db.prepare(
      `SELECT entity_id, date, name, COALESCE(spend_store, spend) AS spend, clicks,
              COALESCE(platform_value_store, platform_value) AS value
       FROM metrics_google_entities_daily
       WHERE store_slug = ? AND level = 'campaign' AND date BETWEEN ? AND ?`,
    ).all(slug, readFrom, end);
  } catch { rows = []; }
  const fx = new Map(readSnapshots(db, slug, dateAdd(end, -1), end).map((r) => [r.date, r.usd_fx_rate > 0 ? r.usd_fx_rate : null]));
  const byId = new Map();
  for (const r of rows) {
    const c = byId.get(r.entity_id) || { id: r.entity_id, name: '', days: new Map() };
    c.days.set(r.date, { spend: r.spend || 0, value: r.value || 0, clicks: r.clicks || 0 });
    if (r.name) c.name = r.name;
    byId.set(r.entity_id, c);
  }
  const server = serverCampaignValues(db, slug, readFrom, end, tz);
  let orders7 = 0;
  for (let i = 0; i < 7; i++) orders7 += server.orders.get(dateAdd(end, -i)) || 0;
  const lastBudget = (name) => {
    try {
      return db.prepare(
        `SELECT date, to_value FROM pnl_change_log WHERE store_slug = ? AND channel = 'google' AND kind = 'budget'
         AND (campaign = ? OR campaign = ?) AND date <= ? ORDER BY date DESC, changed_at DESC LIMIT 1`,
      ).get(slug, name, `#${name}`, end) || null;
    } catch { return null; }
  };
  let adsCurrency = 'CAD';
  try { adsCurrency = db.prepare(`SELECT ads_currency FROM ads_accounts WHERE store_slug = ? AND channel = 'google'`).get(slug)?.ads_currency || 'CAD'; } catch { /* default */ }

  const out = [];
  for (const c of byId.values()) {
    const sv = server.byCampaign.get(String(c.id)) || new Map();
    const win = (from, k) => {
      let sp = 0; let v = 0; let cl = 0; let s = 0;
      for (let i = 0; i < k; i++) {
        const date = dateAdd(from, -i);
        const d = c.days.get(date);
        if (d) { sp += d.spend; v += d.value; cl += d.clicks; }
        s += sv.get(date) || 0;
      }
      return { spend: sp, value: s, clicks: cl, roas: sp > 0 ? r4(s / sp) : null, google: sp > 0 ? r4(v / sp) : null };
    };
    const w1 = win(end, 1); const w3 = win(end, 3); const w7 = win(end, 7);
    if (!(w3.spend > 0)) continue; // only campaigns with spend (last 3 days); paused ones drop off
    const prev = win(dateAdd(end, -1), 1);
    const rate = fx.get(end) ?? null;
    const prevRate = fx.get(dateAdd(end, -1)) ?? rate;
    const cpcUsd = w1.clicks > 0 && rate ? r2((w1.spend / w1.clicks) * rate) : null;
    const prevCpcUsd = prev.clicks > 0 && prevRate ? r2((prev.spend / prev.clicks) * prevRate) : null;
    let testing = 0;
    for (let i = 0; i < 14; i++) if ((c.days.get(dateAdd(end, -i))?.spend || 0) > 0) testing++;
    const name = c.name || c.id;
    const lb = lastBudget(name);
    const dailyUsd = (w7.spend / 7) * (rate ?? 1);
    const booster = dailyUsd < BOOSTER_DAILY_USD;
    const m = booster
      ? { id: 'booster', ...MOVES.booster, reason: `About $${dailyUsd.toFixed(0)}/day: too few clicks for ROAS rules. Leave it.` }
      : orders7 === 0 ? gapMove() : budgetMove({
        d1: w1.roas, d3: w3.roas, d7: w7.roas, prevD1: prev.roas,
        spendD1Usd: rate ? w1.spend * rate : null, cpcUsd, prevCpcUsd,
        testingDays: testing, daysSinceChange: lb ? daysBetween(lb.date, end) : null,
      });
    const budget = lb?.to_value > 0 ? r2(lb.to_value) : null;
    const pct = MOVE_PCT[m.id];
    out.push({
      id: c.id,
      name,
      move: m,
      roas: { d1: w1.roas, d3: w3.roas, d7: w7.roas },
      roas_basis: 'server',
      google_roas: { d1: w1.google, d3: w3.google, d7: w7.google },
      spend_d1: r2(w1.spend),
      spend_7d: r2(w7.spend),
      cpc_usd: cpcUsd,
      budget: budget == null ? null : {
        value: budget, currency: adsCurrency, since: lb.date,
        to: pct ? [r2(Math.max(0, budget * (1 + pct[0]))), r2(Math.max(0, budget * (1 + pct[1])))] : null,
      },
    });
  }
  out.sort((x, y) => (ACTION_ORDER[x.move.id] - ACTION_ORDER[y.move.id]) || (y.spend_7d - x.spend_7d));
  const counts = {};
  for (const c of out) counts[c.move.id] = (counts[c.move.id] || 0) + 1;
  return { counts, campaigns: out };
}

// ── ROAS windows (snapshot + Google entities, one source of truth) ────────────

function windowRows(db, slug, from, to, clock) {
  const snaps = readSnapshots(db, slug, from, to, clock);
  const plat = new Map();
  try {
    for (const r of db.prepare(
      `SELECT date, SUM(COALESCE(spend_store, spend)) spend, SUM(COALESCE(platform_value_store, platform_value)) value
       FROM metrics_google_entities_daily WHERE store_slug = ? AND level = 'campaign' AND date BETWEEN ? AND ? GROUP BY date`,
    ).all(slug, from, to)) plat.set(r.date, r);
  } catch { /* none */ }
  return { snaps, plat };
}

/**
 * Shop campaign cost per day (store currency): every paid, not-cancelled Shop app order in
 * the P&L ledger costs the store's Shop CAC (P&L settings: e.g. $30, or $16.50 for small orders).
 * Shopify reports no Shop ad spend, so this is the estimate the P&L desk uses too.
 */
export function shopAdsByDay(db, slug, from, to, storeTz = null) {
  const out = new Map();
  let settings;
  try { settings = getSettings(db, slug); } catch { return out; }
  if (!(Number(settings?.shop_cac) > 0)) return out;
  let rows = [];
  try {
    rows = db.prepare(
      `SELECT day, net, created_at FROM pnl_orders WHERE store_slug = ? AND channel = 'shop' AND test = 0 AND cancelled_at = '' AND day BETWEEN ? AND ?`,
    ).all(slug, storeTz ? dateAdd(from, -1) : from, storeTz ? dateAdd(to, 1) : to);
  } catch { return out; }
  // Saved days are reporting days; store time reads the order's own time.
  if (storeTz) rows = rows.map((r) => ({ ...r, day: r.created_at ? dayInZone(r.created_at, storeTz) : r.day })).filter((r) => r.day >= from && r.day <= to);
  for (const r of rows) out.set(r.day, (out.get(r.day) || 0) + shopCac(r.net, settings));
  return out;
}

/** Σ for [from, to]: blended (net revenue ÷ ad spend), Google (Ads value ÷ cost), Server (server value ÷ Google spend). */
export function sumWindow(db, slug, from, to, { usd = false, clock = null } = {}) {
  const { snaps, plat } = windowRows(db, slug, from, to, clock?.mode);
  const shop = shopAdsByDay(db, slug, from, to, clock?.mode === 'store' ? clock.tz : null);
  const t = { rev: 0, ad: 0, profit: 0, gSpend: 0, sVal: 0, pSpend: 0, pVal: 0, ok: true, plat: false };
  for (const r of snaps) {
    const rate = usd ? r.usd_fx_rate : 1;
    if (!(rate > 0)) { t.ok = false; continue; }
    t.rev += (r.net_revenue || 0) * rate;
    t.profit += (r.net_profit || 0) * rate;
    const shopAds = shop.get(r.date) || 0;
    t.ad += ((r.google_spend || 0) + (r.meta_spend || 0) + shopAds) * rate;
    t.profit -= shopAds * rate;
    t.gSpend += (r.google_spend || 0) * rate;
    t.sVal += (r.google_server_value || 0) * rate;
    const p = plat.get(r.date);
    if (p) { t.plat = true; t.pSpend += (p.spend || 0) * rate; t.pVal += (p.value || 0) * rate; }
  }
  return t;
}

function roasOf(t) {
  return {
    blended: t.ad > 0 ? r4(t.rev / t.ad) : null,
    // POAS = profit before ad spend ÷ ad spend (net profit already has COGS, fees, MB fee and ads out). 1.00 = break-even.
    poas: t.ad > 0 ? r4((t.profit + t.ad) / t.ad) : null,
    google: t.plat && t.pSpend > 0 ? r4(t.pVal / t.pSpend) : null,
    server: t.gSpend > 0 ? r4(t.sVal / t.gSpend) : null,
  };
}

function addWin(a, b) {
  return { rev: a.rev + b.rev, ad: a.ad + b.ad, profit: a.profit + b.profit, gSpend: a.gSpend + b.gSpend, sVal: a.sVal + b.sVal, pSpend: a.pSpend + b.pSpend, pVal: a.pVal + b.pVal, ok: a.ok && b.ok, plat: a.plat || b.plat };
}
const ZERO_WIN = { rev: 0, ad: 0, profit: 0, gSpend: 0, sVal: 0, pSpend: 0, pVal: 0, ok: true, plat: false };

/**
 * ROAS for the selected dates. One day → that day, its trailing 3d and 7d.
 * Several days → the range (Σ value ÷ Σ spend, the spend-weighted average).
 * Shape: { mode: 'day'|'range', blended, google, server } with {d1,d3,d7} or {range}.
 */
export function roasForSelection(wins, single) {
  if (!single) {
    const r = roasOf(wins.range);
    return { mode: 'range', blended: { range: r.blended }, google: { range: r.google }, server: { range: r.server }, poas: { range: r.poas } };
  }
  const [a, b, c] = [roasOf(wins.d1), roasOf(wins.d3), roasOf(wins.d7)];
  const pick = (k) => ({ d1: a[k], d3: b[k], d7: c[k] });
  return { mode: 'day', blended: pick('blended'), google: pick('google'), server: pick('server'), poas: pick('poas') };
}

function storeWindows(db, slug, from, to, usd, clock) {
  const single = from === to;
  if (!single) return { range: sumWindow(db, slug, from, to, { usd, clock }) };
  return {
    d1: sumWindow(db, slug, to, to, { usd, clock }),
    d3: sumWindow(db, slug, dateAdd(to, -2), to, { usd, clock }),
    d7: sumWindow(db, slug, dateAdd(to, -6), to, { usd, clock }),
  };
}

/** Add today's webhook orders to every window that covers today (revenue + estimated profit). */
function addLive(wins, live, today, from, to, rate = 1) {
  if (!live) return wins;
  const add = (w) => ({ ...w, rev: w.rev + live.revenue * rate, profit: w.profit + live.profit * rate });
  if (wins.range) return from <= today && today <= to ? { range: add(wins.range) } : wins;
  return to === today ? { d1: add(wins.d1), d3: add(wins.d3), d7: add(wins.d7) } : wins;
}

/**
 * Profit before ads per unit of revenue, for orders not in a snapshot yet: today's own
 * (net profit + ad spend + MB fee) ÷ net revenue, else 1 − COGS % − fee % from the store config.
 */
function contributionRate(db, slug, today, clock) {
  const r = readSnapshots(db, slug, today, today, clock)[0];
  if (r?.net_revenue > 0) {
    return ((r.net_profit || 0) + (r.google_spend || 0) + (r.meta_spend || 0) + (r.mb_fee || 0)) / r.net_revenue;
  }
  try {
    const cfg = getStoreConfig(slug, db);
    return 1 - (cfg.cogsPctFallback ?? 0.33) - (cfg.feePct ?? 0.035);
  } catch { return 0.6; }
}

// When today's Shopify numbers were last read: shared with Live Pulse (liveOrders.js).
export { shopReadAt };

/**
 * Paid orders the snapshot for `today` has not counted yet: every order after the Shopify
 * read, plus (when `snapOrders` is given) orders before it that Shopify had not counted
 * yet. All local sources (tracking, P&L ledger, webhooks), each order once. Zero API calls.
 */
export function liveSinceSync(db, slug, today, tz, syncedAt, snapOrders = null) {
  if (!syncedAt) return null;
  const since = Date.parse(syncedAt);
  if (!Number.isFinite(since)) return null;
  let known = [];
  try {
    known = knownOrders(db, slug, startOfDayMs(today, tz), startOfDayMs(dateAdd(today, 1), tz));
  } catch { return null; }
  const live = missingFromSnapshot(known, snapOrders, since);
  return { orders: live.length, revenue: r2(live.reduce((t, r) => t + (r.value || 0), 0)), since: syncedAt };
}

// ── Quick-access "new stuff" timestamps ─────────────────────────────────────

const safe = (fn) => { try { return fn() || null; } catch { return null; } };
const maxIso = (list) => list.filter(Boolean).sort().pop() || null;

export function quickAccess(db, { stores = [], nowMs = Date.now() } = {}) {
  const picks = safe(() => db.prepare(`SELECT MAX(created_at) m FROM pick_items WHERE status = 'open'`).get()?.m);
  const imports = safe(() => db.prepare(
    `SELECT MAX(COALESCE(NULLIF(updated_at, ''), created_at)) m FROM intake_jobs WHERE lane IN ('check', 'doubt', 'ready')`,
  ).get()?.m);
  const support = safe(() => {
    const human = db.prepare(
      `SELECT MAX(MAX(COALESCE(updated_at, ''), COALESCE(last_inbound_at, ''))) m FROM cs_tickets
       WHERE status IN ('drafted', 'needs_info', 'qa_hold', 'escalated')`,
    ).get()?.m || null;
    const open = db.prepare(
      `SELECT t.status, t.sla_due_at, t.last_inbound_at, s.sla_hours FROM cs_tickets t
       LEFT JOIN cs_stores s ON s.store_slug = t.store_slug WHERE t.status NOT IN ('sent', 'closed', 'spam')`,
    ).all();
    const overdue = open
      .filter((r) => computeSla({ status: r.status, due_at: r.sla_due_at, last_inbound_at: r.last_inbound_at }, r.sla_hours, nowMs).state === 'overdue')
      .map((r) => r.sla_due_at || r.last_inbound_at);
    return maxIso([human, ...overdue]);
  });
  // Attribution: stale / failing sync, or a tracking alert in warn (alerts are daily → start of today UTC).
  const attr = [];
  for (const st of stores) {
    const sync = st.sync;
    if (sync?.status === 'error') {
      attr.push(maxIso((sync.jobs || []).filter((j) => j.status === 'error').map((j) => j.ran_at)) || sync.last_ran_at);
    } else if (sync?.status === 'stale' && sync.last_ran_at) {
      attr.push(new Date(new Date(sync.last_ran_at).getTime() + STALE_MS).toISOString());
    }
    const warn = safe(() => computeAlerts(db, st.slug).some((a) => a.state === 'warn'));
    if (warn) attr.push(`${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00.000Z`);
  }
  return {
    picks: { latest_at: picks },
    imports: { latest_at: imports },
    support: { latest_at: support },
    attribution: { latest_at: maxIso(attr) },
  };
}

// ── Payload ─────────────────────────────────────────────────────────────────

const pct = (a, b) => (b > 0 && a != null ? r4(a / b) : null);

function metricBlock(t, roas, cac) {
  const revenue = t?.revenue_net ?? 0;
  const sales = (t?.gross ?? 0) - (t?.discounts ?? 0);
  return {
    revenue_net: revenue,
    refunds: t?.refunds ?? 0,
    profit: t?.profit ?? 0,
    ad_cost: t?.ad_cost ?? 0,
    shop_ads: t?.shop_ads ?? 0,
    google_spend: t?.google_spend ?? 0,
    meta_spend: t?.meta_spend ?? 0,
    orders: t?.orders ?? 0,
    shop_app_orders: t?.shop_app_orders ?? 0,
    blended_cac: cac,
    cpa: blendedCpa(t?.ad_cost ?? 0, t?.orders ?? 0),
    margin_pct: pct(t?.profit ?? 0, revenue),
    refund_pct: pct(t?.refunds ?? 0, sales),
    ad_pct: pct(t?.ad_cost ?? 0, revenue),
    roas,
  };
}

/** Shop campaign cost folded into a totals block: more ad spend, less profit. */
function withShopAds(t, cost) {
  if (!t || !(cost > 0)) return t;
  return {
    ...t,
    shop_ads: r2((t.shop_ads || 0) + cost),
    ad_cost: r2((t.ad_cost || 0) + cost),
    profit: r2((t.profit || 0) - cost),
  };
}

/** Live webhook orders folded into a totals block (store currency or USD with `rate`). */
function withLive(t, live, rate = 1) {
  if (!live || !t) return t;
  return {
    ...t,
    revenue_net: r2((t.revenue_net || 0) + live.revenue * rate),
    gross: r2((t.gross || 0) + live.revenue * rate),
    orders: (t.orders || 0) + live.orders,
    profit: r2((t.profit || 0) + live.profit * rate),
  };
}

export async function buildCommandHome(db, query = {}, deps = {}) {
  const q = parseCommandQuery(query, db); // validates (400 on bad input)
  const nowIso = typeof deps.nowIso === 'function' ? deps.nowIso() : (deps.nowIso || new Date().toISOString());
  const d = { ...deps, nowIso, buildStoreDays: undefined };
  const main = await buildCommandSummary(db, { ...query, nocache: '1' }, d);

  const stores = [];
  const newAll = { main: 0, known: false };
  const moves = {};
  const campaignCounts = {};
  let allWins = null;
  let allSingle = true;
  const liveUsd = { revenue: 0, profit: 0, orders: 0 };
  let shopUsd = 0;
  const cpcAll = { usd: 0, clicks: 0, ok: true };
  for (const st of main.stores) {
    if (st.error) { stores.push({ slug: st.slug, error: st.error }); continue; }
    const { clock } = st;
    const { tz } = clock;
    const { from, to } = st.range;
    const today = st.range.today || dayInZone(nowIso, tz);
    const single = from === to;
    if (!single) allSingle = false;

    // Today: paid orders that arrived by webhook since the last sync go straight into the numbers.
    const todaySnap = readSnapshots(db, st.slug, today, today, clock.mode)[0];
    const raw = from <= today && today <= to ? liveSinceSync(db, st.slug, today, tz, shopReadAt(db, st.slug, today, todaySnap?.synced_at, todaySnap), todaySnap ? todaySnap.orders : null) : null;
    const live = raw && raw.orders > 0 ? { ...raw, profit: r2(raw.revenue * contributionRate(db, st.slug, today, clock.mode)) } : null;
    const included = main.all.stores_included.includes(st.slug);
    const fxToday = st.currency === 'USD' ? 1 : (todaySnap?.usd_fx_rate > 0 ? todaySnap.usd_fx_rate : null);
    // Shop app orders cost a Shop CAC each (no Shop ad spend from Shopify).
    let shopCost = 0;
    const shopDays = shopAdsByDay(db, st.slug, from, to, clock.mode === 'store' ? tz : null);
    if (shopDays.size) {
      const rates = new Map(readSnapshots(db, st.slug, from, to, clock.mode).map((x) => [x.date, x.usd_fx_rate]));
      for (const [day, c] of shopDays) {
        shopCost += c;
        const rate = st.currency === 'USD' ? 1 : (rates.get(day) > 0 ? rates.get(day) : fxToday);
        if (included && rate) shopUsd += c * rate;
      }
    }
    const nat = withShopAds(withLive(st.totals.native, live), shopCost);
    if (live && included && fxToday) {
      liveUsd.revenue += live.revenue * fxToday; liveUsd.profit += live.profit * fxToday; liveUsd.orders += live.orders;
    }

    const wins = addLive(storeWindows(db, st.slug, from, to, false, clock), live, today, from, to);
    const r = roasForSelection(wins, single);
    const roas = single ? { today: r.blended.d1, p3d: r.blended.d3, p7d: r.blended.d7 } : { range: r.blended.range };
    if (included) {
      const uw = addLive(storeWindows(db, st.slug, from, to, true, clock), fxToday ? live : null, today, from, to, fxToday || 1);
      allWins = allWins
        ? Object.fromEntries(Object.keys(uw).map((k) => [k, addWin(allWins[k] || ZERO_WIN, uw[k])]))
        : uw;
    }
    const tracked = trackedCustomers(db, st.slug, from, to, tz);
    const nc = estimateNewCustomers(nat.orders || 0, tracked);
    if (nc != null && included) { newAll.main += nc; newAll.known = true; }

    const cpc = avgCpc(db, st.slug, from, to, st.currency, clock.mode);
    if (included && cpc.clicks > 0) {
      if (cpc.spend_usd == null) cpcAll.ok = false;
      else { cpcAll.usd += cpc.spend_usd; cpcAll.clicks += cpc.clicks; }
    }

    // Moves are for the last day selected (today by default).
    const days = roasDays(db, st.slug, to, 2, clock.mode);
    const budget = storeBudget(db, st.slug, days, to);
    moves[budget.id] = (moves[budget.id] || 0) + 1;
    // Campaign moves stay on the reporting clock, also in store time.
    const reportTz = getReportingTz(db);
    const reportToday = dayInZone(nowIso, reportTz);
    const campaigns = campaignMoves(db, st.slug, to > reportToday ? reportToday : to, reportTz);
    for (const [k, v] of Object.entries(campaigns.counts)) campaignCounts[k] = (campaignCounts[k] || 0) + v;

    stores.push({
      slug: st.slug,
      name: st.name,
      currency: st.currency,
      market: marketOf(db, st.slug),
      timezone: st.timezone,
      clock,
      range: st.range,
      inactive: !((nat.orders || 0) > 0 || (nat.ad_cost || 0) > 0),
      sync: { status: st.sync?.status || 'never', last_ran_at: st.sync?.last_ran_at || null },
      synced_at: st.synced_at || null,
      new_customers: nc,
      tracked_customers: tracked,
      ...metricBlock(nat, roas, blendedCac(nat.ad_cost, nc)),
      roas_mode: r.mode,
      google_roas: r.google,
      server_roas: r.server,
      poas: r.poas,
      cpc_usd: days[0]?.cpc_usd ?? null,
      avg_cpc: cpc.cpc, // Google spend ÷ clicks over the selected dates (store currency)
      avg_cpc_usd: cpc.cpc_usd,
      google_clicks: cpc.clicks,
      budget,
      campaigns: campaigns.campaigns,
      live_orders: live ? live.orders : 0,
      fx_usd: fxToday, // store currency → USD (today's rate): the home page's revenue-mix bar
      budget_writes: canWriteBudgets(db, st.slug, deps.env || process.env),
    });
  }

  const at = withShopAds(liveUsd.orders ? withLive(main.all.totals, liveUsd) : main.all.totals, r2(shopUsd));
  let allRoas = { range: blendedRoas(at) };
  let allGoogle = null; let allServer = null; let allPoas = null;
  if (allWins) {
    const r = roasForSelection(allWins, allSingle);
    allGoogle = r.google; allServer = r.server; allPoas = r.poas;
    allRoas = allSingle ? { today: r.blended.d1, p3d: r.blended.d3, p7d: r.blended.d7 } : { range: r.blended.range };
  } else if (allSingle) allRoas = { today: blendedRoas(at), p3d: null, p7d: null };

  return {
    generated_at: nowIso,
    synced_at: main.synced_at,
    range: main.range,
    clock: main.clock,
    available_stores: getStores(db).map((s) => ({ slug: s.slug, name: db.prepare('SELECT name FROM stores WHERE slug = ?').get(s.slug)?.name || s.slug })),
    warnings: main.warnings,
    all: {
      currency: 'USD',
      ...metricBlock(at, allRoas, newAll.known ? blendedCac(at.ad_cost, newAll.main) : null),
      roas_mode: allSingle ? 'day' : 'range',
      google_roas: allGoogle,
      server_roas: allServer,
      poas: allPoas,
      avg_cpc: cpcAll.ok && cpcAll.clicks > 0 ? r2(cpcAll.usd / cpcAll.clicks) : null,
      google_clicks: cpcAll.clicks,
      new_customers: newAll.known ? r2(newAll.main) : null,
      moves,
      campaign_moves: campaignCounts,
      stores_included: main.all.stores_included,
      live_orders: liveUsd.orders,
      bridge: { ...main.all.totals, shop_ads: r2(shopUsd), profit: r2((main.all.totals.profit || 0) - shopUsd), live_revenue: r2(liveUsd.revenue), live_profit: r2(liveUsd.profit) },
    },
    stores,
    quick_access: quickAccess(db, { stores: main.stores.filter((s) => !s.error), nowMs: new Date(nowIso).getTime() }),
  };
}
