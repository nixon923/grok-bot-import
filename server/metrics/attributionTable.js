// R80 Attribution table: Channel → Campaign → Ad set → Ad with spend, funnel and
// attributed purchases for one store or All Stores (USD). Read-only; no AI.
// R113: every ID or name is resolved to the platform's own campaign (campaignMap.js), and
// campaigns carry their current budget + status (ads_entity_settings).
import { getStores } from '../pnl/config.js';
import { dayInZone } from '../ads/shopify.js';
import { fetchFxRates } from './sources.js';
import { getStoreInfo } from './entities.js';
import { RANGE_PRESETS, resolveRange, CommandQueryError, dayStartMs } from './commandSummary.js';
import { dateAdd, daysBetween, dateRange } from './storeDays.js';
import { readSnapshots, latestSyncedAt } from './snapshots.js';
import { EFFECTIVE_CAMPAIGN } from '../tracking/funnelMaintenance.js';
import { loadCampaignMap, resolvePath } from '../tracking/campaignMap.js';
import { controlState } from '../ads/adControl.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CACHE_MS = 20_000;
const DAY_MS = 86_400_000;
const MODELS = ['last_paid', 'last_click', 'first_click'];
const CHANNEL_ORDER = ['google', 'meta', 'tiktok', 'microsoft', 'pinterest', 'snapchat', 'reddit', 'x', 'linkedin',
  'email', 'organic', 'direct', 'shop_app', 'other', 'unattributed'];
const CHANNEL_LABELS = {
  google: 'Google Ads', meta: 'Meta Ads', email: 'Email', organic: 'Organic', direct: 'Direct',
  shop_app: 'Shop App', other: 'Other', unattributed: 'Unattributed',
  // R97: other ad platforms
  tiktok: 'TikTok Ads', microsoft: 'Microsoft Ads', pinterest: 'Pinterest Ads', snapchat: 'Snapchat Ads',
  reddit: 'Reddit Ads', x: 'X Ads', linkedin: 'LinkedIn Ads',
};
const ENTITY_TABLES = { google: 'metrics_google_entities_daily', meta: 'metrics_meta_entities_daily' };
const LEVELS = ['campaign', 'adset', 'ad'];
const LEVEL_NAMES = { campaign: 'Campaign', adset: 'Ad set', ad: 'Ad' };
const SYNTH_NAMES = { campaign: '(no campaign)', adset: '(no ad set)', ad: '(no ad)' };
const UNALLOCATED = '(unallocated spend)';
const FIELDS = ['spend', 'clicks', 'platform_value', 'platform_purchases', 'sessions', 'atc', 'ic', 'purchases', 'revenue', 'refunds'];

export { CommandQueryError };

const r2 = (n) => (n == null ? null : Math.round(n * 100) / 100);
const r4 = (n) => (n == null ? null : Math.round(n * 10000) / 10000);
const ratio = (n, d) => (Number.isFinite(n) && Number.isFinite(d) && d > 0 ? n / d : null);
const str = (v) => String(v ?? '').trim();
const isPaid = (ch) => ch === 'google' || ch === 'meta';

// ── Query ────────────────────────────────────────────────────────────────────

export function parseAttributionQuery(query = {}, db = null) {
  const { range, from, to, store, model, currency, nocache } = query;
  let preset = null; let cFrom = null; let cTo = null;
  if (from != null || to != null) {
    if (!from || !to) throw new CommandQueryError('from and to are both required');
    if (!DATE_RE.test(from) || !DATE_RE.test(to)) throw new CommandQueryError('from and to must be YYYY-MM-DD');
    if (from > to) throw new CommandQueryError('from must be <= to');
    if (daysBetween(from, to) > 62) throw new CommandQueryError('Date range exceeds 62 days');
    cFrom = from; cTo = to;
  } else {
    preset = range || 'today';
    if (!RANGE_PRESETS.includes(preset)) throw new CommandQueryError(`range must be one of ${RANGE_PRESETS.join(', ')}`);
  }
  const storeSel = store || 'all';
  if (storeSel !== 'all' && !getStores(db).some((s) => s.slug === storeSel)) throw new CommandQueryError(`Unknown store: ${storeSel}`);
  const m = model || 'last_paid';
  if (!MODELS.includes(m)) throw new CommandQueryError(`model must be one of ${MODELS.join(', ')}`);
  const cur = String(currency || 'native').toLowerCase();
  if (cur !== 'native' && cur !== 'usd') throw new CommandQueryError('currency must be native or USD');
  return {
    preset, from: cFrom, to: cTo, store: storeSel, model: m,
    currency: storeSel === 'all' ? 'USD' : (cur === 'usd' ? 'USD' : 'native'),
    nocache: nocache === '1' || nocache === 'true',
  };
}

// ── Accumulators / nodes ─────────────────────────────────────────────────────

const newAcc = () => Object.fromEntries(FIELDS.map((k) => [k, null]));
function addAcc(acc, delta) {
  for (const k of FIELDS) {
    const v = delta[k];
    if (v != null && Number.isFinite(v)) acc[k] = (acc[k] ?? 0) + v;
  }
}

function makeNode(ctx, { level, channel, id, name, parent, unmatched = false, unattributed = false }) {
  const key = level === 'channel'
    ? channel
    : `${parent.key}/${level === 'campaign' ? `${ctx.slug}|` : ''}${level}:${id}`;
  const node = { key, level, channel, store: level === 'channel' ? null : ctx.slug, id, name, unmatched, unattributed, acc: newAcc(), children: new Map() };
  if (parent) parent.children.set(key, node);
  return node;
}

function fallbackName(level, id) {
  return /^\d+$/.test(id) ? `${LEVEL_NAMES[level]} ${id}` : id;
}

function channelNode(ctx, channel) {
  let n = ctx.channels.get(channel);
  if (!n) { n = makeNode(ctx, { level: 'channel', channel, id: channel, name: CHANNEL_LABELS[channel] || channel }); ctx.channels.set(channel, n); }
  return n;
}

function entityNode(ctx, channel, level, id, parent) {
  const idx = `${channel}|${level}|${id}`;
  let n = ctx.index.get(idx);
  if (!n) {
    // Known from an earlier day or the settings sync: use its name. Else it is unmatched.
    const known = ctx.maps?.[channel]?.[level]?.get(id)?.name;
    n = makeNode(ctx, { level, channel, id, name: known || fallbackName(level, id), parent, unmatched: !known });
    ctx.index.set(idx, n);
  }
  return n;
}

function synthNode(ctx, channel, level, parent) {
  const idx = `${parent.key}|synth|${level}`;
  let n = ctx.index.get(idx);
  if (!n) {
    n = makeNode(ctx, { level, channel, id: '', name: SYNTH_NAMES[level], parent, unattributed: true });
    ctx.index.set(idx, n);
  }
  return n;
}

/** Add `delta` to the channel node and each level of the (campaign, adset, ad) path. */
function addAtPath(ctx, channel, campaign, adset, ad, delta) {
  const ch = channelNode(ctx, channel);
  addAcc(ch.acc, delta);
  if (isPaid(channel)) {
    const c = str(campaign);
    const cn = c ? entityNode(ctx, channel, 'campaign', c, ch) : synthNode(ctx, channel, 'campaign', ch);
    addAcc(cn.acc, delta);
    if (!c) return;
    const a = str(adset);
    const an = a ? entityNode(ctx, channel, 'adset', a, cn) : synthNode(ctx, channel, 'adset', cn);
    addAcc(an.acc, delta);
    if (!a || channel !== 'meta') return;
    const d = str(ad);
    const dn = d ? entityNode(ctx, channel, 'ad', d, an) : synthNode(ctx, channel, 'ad', an);
    addAcc(dn.acc, delta);
    return;
  }
  const c = str(campaign);
  if (!c) return;
  const idx = `${channel}|campaign|${c}`;
  let cn = ctx.index.get(idx);
  if (!cn) {
    cn = makeNode(ctx, { level: 'campaign', channel, id: c, name: c, parent: ch });
    ctx.index.set(idx, cn);
  }
  addAcc(cn.acc, delta);
}

/**
 * R92: channel spend must equal Command Center spend to the penny. The canonical daily
 * spend lives in metrics_daily_snapshot; any gap versus the entity rows (days before the
 * entity sync, campaigns without entity rows) becomes an "(unallocated spend)" child.
 */
function reconcileSpendWithSnapshots(db, slug, from, to, ctx, rateFor) {
  const snaps = readSnapshots(db, slug, from, to);
  if (!snaps.length) return;
  for (const [channel, field] of [['google', 'google_spend'], ['meta', 'meta_spend']]) {
    let target = 0;
    for (const r of snaps) {
      const rate = rateFor(r.date);
      if (rate == null) continue;
      // Campaign rows keep Google's own day; the snapshot's google_spend can be the shop's
      // day (R118), so compare against the Ads-day spend when the snapshot has it.
      const adsDay = field === 'google_spend' && r.google_spend_ads != null && r.ads_fx_rate > 0 ? r.google_spend_ads * r.ads_fx_rate : null;
      target += (adsDay ?? (r[field] || 0)) * rate;
    }
    const ch = ctx.channels.get(channel);
    const have = ch?.acc.spend || 0;
    const diff = target - have;
    if (diff <= 0.004) continue;
    const node = ch || channelNode(ctx, channel);
    const key = `${node.key}/unallocated`;
    const child = makeNode(ctx, { level: 'campaign', channel, id: '', name: UNALLOCATED, parent: node, unattributed: true });
    node.children.delete(child.key);
    child.key = `${key}|${slug}`;
    node.children.set(child.key, child);
    child.unallocated = true;
    addAcc(child.acc, { spend: diff });
    addAcc(node.acc, { spend: diff });
  }
}

/** Earliest tracked order day (store tz) across stores, or null. */
function earliestTrackedDay(db, slugs) {
  let best = null;
  for (const slug of slugs) {
    try {
      const row = db.prepare('SELECT MIN(order_ts) m FROM tracking_order_attribution WHERE store_slug = ?').get(slug);
      if (!row?.m) continue;
      const day = dayInZone(new Date(row.m).toISOString(), getStoreInfo(db, slug).timezone);
      if (best == null || day < best) best = day;
    } catch { /* skip */ }
  }
  return best;
}

// ── Per-store build ──────────────────────────────────────────────────────────

function pickAttribution(o, model, counters) {
  const legacy = () => (o.last_click_channel === o.last_paid_channel
    ? [o.last_click_channel, o.attr_campaign, o.attr_adset, o.attr_ad]
    : [o.last_click_channel, '', '', '']);
  if (model === 'last_paid') return [o.last_paid_channel, o.attr_campaign, o.attr_adset, o.attr_ad];
  if (model === 'last_click') {
    if (o.attr_v2 === 1) return [o.last_click_channel, o.last_click_campaign, o.last_click_adset, o.last_click_ad];
    return legacy();
  }
  if (o.attr_v2 === 1) return [o.first_click_channel, o.first_click_campaign, o.first_click_adset, o.first_click_ad];
  counters.pending++;
  return legacy();
}

function loadEntities(db, slug, from, to, ctx, rateFor, warn) {
  for (const channel of ['google', 'meta']) {
    let rows = [];
    try {
      rows = db.prepare(
        `SELECT date, level, entity_id, parent_id, name, spend, currency, spend_store, store_currency,
                clicks, platform_conv, platform_value, platform_value_store
         FROM ${ENTITY_TABLES[channel]} WHERE store_slug = ? AND date BETWEEN ? AND ? ORDER BY date ASC`,
      ).all(slug, from, to);
    } catch { rows = []; }
    if (rows.length) ctx.entityChannels.add(channel);
    const meta = new Map();
    for (const r of rows) {
      const id = str(r.entity_id);
      const k = `${r.level}|${id}`;
      let m = meta.get(k);
      if (!m) { m = { level: r.level, id, name: '', parent: '', rows: [] }; meta.set(k, m); }
      if (str(r.name)) m.name = str(r.name);
      m.parent = str(r.parent_id);
      m.rows.push(r);
    }
    const ch = rows.length ? channelNode(ctx, channel) : null;
    for (const level of LEVELS) {
      for (const m of meta.values()) {
        if (m.level !== level || !m.id) continue;
        let parent = ch;
        if (level === 'adset') parent = entityNode(ctx, channel, 'campaign', m.parent, ch);
        if (level === 'ad') {
          const adsetParent = ctx.index.get(`${channel}|adset|${m.parent}`);
          parent = adsetParent || entityNode(ctx, channel, 'adset', m.parent, ch);
        }
        if (level !== 'campaign' && !m.parent) parent = ch;
        const idx = `${channel}|${level}|${m.id}`;
        let node = ctx.index.get(idx);
        if (!node) {
          node = makeNode(ctx, { level, channel, id: m.id, name: m.name || fallbackName(level, m.id), parent });
          ctx.index.set(idx, node);
        } else {
          node.unmatched = false;
          if (m.name) node.name = m.name;
        }
        if (m.name) node.name = m.name;
        for (const r of m.rows) {
          const rate = rateFor(r.date);
          const sameCur = !r.currency || r.currency === r.store_currency;
          const spendStore = r.spend_store ?? (sameCur ? r.spend : null);
          const valueStore = r.platform_value_store ?? (sameCur ? r.platform_value : null);
          const delta = { clicks: Number(r.clicks) || 0, platform_purchases: Number(r.platform_conv) || 0 };
          if (spendStore == null || rate == null) warn('entity_fx_missing'); else delta.spend = spendStore * rate;
          if (valueStore != null && rate != null) delta.platform_value = valueStore * rate;
          addAcc(node.acc, delta);
          if (level === 'campaign') addAcc(ch.acc, delta);
        }
      }
    }
  }
}

/**
 * R113: current budget + status. Active campaigns stay on the page with zero spend, so a
 * budget can always be reached; anything else only decorates rows that are already there.
 */
function loadSettings(db, slug, ctx) {
  let rows = [];
  try { rows = db.prepare("SELECT * FROM ads_entity_settings WHERE store_slug = ? ORDER BY level = 'adset'").all(slug); } catch { return; }
  for (const r of rows) {
    if (!isPaid(r.channel)) continue;
    let node = ctx.index.get(`${r.channel}|${r.level}|${r.entity_id}`);
    if (!node && r.status === 'active') {
      if (r.level === 'campaign') node = entityNode(ctx, r.channel, 'campaign', r.entity_id, channelNode(ctx, r.channel));
      else {
        const parent = ctx.index.get(`${r.channel}|campaign|${r.parent_id}`);
        if (parent?.settings?.status === 'active') node = entityNode(ctx, r.channel, 'adset', r.entity_id, parent);
      }
    }
    if (!node) continue;
    node.unmatched = false;
    if (r.name) node.name = r.name;
    node.settings = {
      status: r.status, budget: r.budget, budget_kind: r.budget_kind, budget_currency: r.currency,
      budget_shared: Boolean(r.shared), target_roas: r.target_roas,
    };
  }
}

/** Sum of the active daily budgets below a row; null unless every one is in the same currency and not shared. */
function childBudget(children) {
  const live = children.filter((c) => c.status === 'active' && c.budget != null);
  if (!live.length || live.some((c) => c.budget_shared || c.budget_kind !== 'daily' || c.budget_currency !== live[0].budget_currency)) return null;
  return { budget: r2(live.reduce((t, c) => t + c.budget, 0)), budget_kind: 'daily', budget_currency: live[0].budget_currency, budget_sum: true };
}

function loadFunnel(db, slug, tz, from, to, today, ctx) {
  try {
    const sel = db.prepare(
      `SELECT channel, utm_campaign c, utm_term t, utm_content n, SUM(sessions) sessions, SUM(atc) atc, SUM(ic) ic
       FROM tracking_funnel_daily WHERE store_slug = ? AND date BETWEEN ? AND ?
       GROUP BY channel, utm_campaign, utm_term, utm_content`,
    );
    const rows = [];
    const pastTo = to < today ? to : dateAdd(today, -1);
    if (from <= pastTo) rows.push(...sel.all(slug, from, pastTo));
    if (from <= today && today <= to) {
      const a = dayStartMs(today, tz);
      const b = dayStartMs(dateAdd(today, 1), tz);
      for (const r of db.prepare(
        `SELECT channel, ${EFFECTIVE_CAMPAIGN('tracking_touchpoints')} c, utm_term t, utm_content n, COUNT(*) sessions FROM tracking_touchpoints
         WHERE store_slug = ? AND ts >= ? AND ts < ? GROUP BY channel, c, utm_term, utm_content`,
      ).all(slug, a, b)) rows.push({ ...r, atc: 0, ic: 0 });
      for (const r of db.prepare(
        `SELECT channel, ${EFFECTIVE_CAMPAIGN('tracking_funnel_events')} c, utm_term t, utm_content n, event, COUNT(*) cnt FROM tracking_funnel_events
         WHERE store_slug = ? AND ts >= ? AND ts < ? AND event IN ('atc','ic') GROUP BY event, channel, c, utm_term, utm_content`,
      ).all(slug, a, b)) rows.push({ channel: r.channel, c: r.c, t: r.t, n: r.n, sessions: 0, atc: r.event === 'atc' ? r.cnt : 0, ic: r.event === 'ic' ? r.cnt : 0 });
    }
    for (const r of rows) {
      const channel = str(r.channel) || 'unattributed';
      const delta = { sessions: Number(r.sessions) || 0, atc: Number(r.atc) || 0, ic: Number(r.ic) || 0 };
      // Google: campaign=utm_campaign, ad group=utm_content. Meta: campaign / ad set=utm_term / ad=utm_content.
      const path = channel === 'google' ? [r.c, r.n, ''] : [r.c, r.t, r.n];
      addAtPath(ctx, channel, ...(ctx.maps[channel] ? resolvePath(ctx.maps[channel], channel, ...path) : path), delta);
    }
  } catch { /* funnel tables missing — zeros */ }
}

async function buildStore(db, slug, q, deps, nowIso) {
  const info = getStoreInfo(db, slug);
  const tz = info.timezone;
  const today = dayInZone(nowIso, tz);
  const { from, to } = resolveRange(q.preset, q.from, q.to, today);
  const warnings = [];
  const warn = (code) => { if (!warnings.includes(code)) warnings.push(code); };
  const days = dateRange(from, to);

  let currency = info.currency;
  let rates = null;
  const wantUsd = q.currency === 'USD' && info.currency !== 'USD';
  if (wantUsd) {
    const fx = await fetchFxRates(db, info.currency, 'USD', from, to, { fetchImpl: deps.fxFetchImpl ?? deps.fetchImpl });
    if (days.every((d) => fx.get(d)?.rate > 0)) {
      rates = new Map(days.map((d) => [d, fx.get(d).rate]));
      currency = 'USD';
    } else if (q.store === 'all') {
      const err = new Error('usd_fx_missing'); err.code = 'usd_fx_missing'; throw err;
    } else warn('usd_fx_missing');
  }
  const rateFor = (date) => (rates ? (rates.get(date) ?? null) : 1);

  const ctx = {
    slug, channels: new Map(), index: new Map(), entityChannels: new Set(),
    maps: { google: loadCampaignMap(db, slug, 'google'), meta: loadCampaignMap(db, slug, 'meta') },
  };
  loadEntities(db, slug, from, to, ctx, rateFor, warn);
  reconcileSpendWithSnapshots(db, slug, from, to, ctx, rateFor);

  // Orders (order-cohort basis; refunds regardless of refund date)
  const lo = new Date(`${from}T00:00:00Z`).getTime() - DAY_MS;
  const hi = new Date(`${to}T00:00:00Z`).getTime() + 2 * DAY_MS;
  const orders = db.prepare(
    `SELECT order_id, order_ts, value, last_click_channel, last_paid_channel, attr_campaign, attr_adset, attr_ad,
            last_click_campaign, last_click_adset, last_click_ad, first_click_channel, first_click_campaign,
            first_click_adset, first_click_ad, attr_v2
     FROM tracking_order_attribution WHERE store_slug = ? AND order_ts >= ? AND order_ts < ?`,
  ).all(slug, lo, hi);
  const refunds = new Map();
  try {
    for (const r of db.prepare(
      `SELECT r.order_id, SUM(r.amount) amount FROM tracking_refund_log r
       JOIN tracking_order_attribution a ON a.store_slug = r.store_slug AND a.order_id = r.order_id
       WHERE a.store_slug = ? AND a.order_ts >= ? AND a.order_ts < ? GROUP BY r.order_id`,
    ).all(slug, lo, hi)) refunds.set(String(r.order_id), Number(r.amount) || 0);
  } catch { /* no refund log */ }
  // The refund log only holds Google-click orders. The P&L ledger knows every other refund.
  try {
    for (const r of db.prepare(
      `SELECT r.order_id, SUM(r.amount) amount FROM pnl_order_refunds r
       JOIN tracking_order_attribution a ON a.store_slug = r.store_slug AND a.order_id = r.order_id
       WHERE a.store_slug = ? AND a.order_ts >= ? AND a.order_ts < ? GROUP BY r.order_id`,
    ).all(slug, lo, hi)) if (!refunds.has(String(r.order_id))) refunds.set(String(r.order_id), Number(r.amount) || 0);
  } catch { /* no ledger */ }
  const counters = { pending: 0 };
  const match = { orders: 0, matched: 0 };
  const paidOrderChannels = new Set();
  for (const o of orders) {
    const day = dayInZone(new Date(o.order_ts).toISOString(), tz);
    if (day < from || day > to) continue;
    const rate = rateFor(day);
    if (rate == null) continue;
    let [chRaw, c, a, d] = pickAttribution(o, q.model, counters);
    const channel = str(chRaw) || 'unattributed';
    if (isPaid(channel)) {
      paidOrderChannels.add(channel);
      [c, a, d] = resolvePath(ctx.maps[channel], channel, c, a, d);
      match.orders++;
      if (c) match.matched++;
    }
    const ref = refunds.get(String(o.order_id)) || 0;
    const value = Number(o.value) || 0;
    addAtPath(ctx, channel, c, a, d, {
      purchases: 1, revenue: Math.max(0, value - ref) * rate, refunds: ref * rate,
    });
  }
  if (counters.pending) warn('first_click_backfill_pending');
  for (const ch of paidOrderChannels) if (!ctx.entityChannels.has(ch)) warn('paid_orders_without_entities');

  // Funnel: dates before today from the daily rollup, today from raw rows.
  // Funnel counts are not money, so no FX is applied.
  loadFunnel(db, slug, tz, from, to, today, ctx);
  loadSettings(db, slug, ctx);

  return { slug, currency, channels: ctx.channels, warnings, match, range: { from, to, today } };
}

// ── Finalize ─────────────────────────────────────────────────────────────────

function hasActivity(acc) {
  return ['spend', 'clicks', 'sessions', 'atc', 'ic', 'purchases'].some((k) => (acc[k] || 0) !== 0);
}

function finalize(node) {
  const children = [...node.children.values()].map(finalize).filter(Boolean);
  if (!hasActivity(node.acc) && !children.length && node.settings?.status !== 'active') return null;
  const a = node.acc;
  const googleAdLevel = node.channel === 'google' && node.level === 'ad';
  const out = {
    key: node.key, level: node.level, channel: node.channel, channel_label: CHANNEL_LABELS[node.channel] || node.channel,
    store: node.store, id: node.id, name: node.name,
  };
  if (node.unmatched) out.unmatched = true;
  if (node.unattributed) out.unattributed = true;
  if (node.unallocated) out.unallocated = true;
  if (node.settings) Object.assign(out, node.settings);
  // Budgets on the ad sets (Meta), and the channel's total: shown, not editable.
  if (out.budget == null && (node.level === 'channel' || node.level === 'campaign')) Object.assign(out, childBudget(children) || {});
  Object.assign(out, {
    spend: r2(a.spend), clicks: a.clicks, cpc: r2(ratio(a.spend, a.clicks)),
    sessions: googleAdLevel ? null : a.sessions, atc: googleAdLevel ? null : a.atc, ic: googleAdLevel ? null : a.ic,
    purchases: googleAdLevel ? null : a.purchases, revenue: googleAdLevel ? null : r2(a.revenue),
    cpa: a.spend > 0 ? r2(ratio(a.spend, a.purchases)) : null, server_roas: r4(ratio(a.revenue, a.spend)),
    platform_roas: r4(ratio(a.platform_value, a.spend)),
    platform_purchases: a.platform_purchases, platform_value: r2(a.platform_value), refunds: googleAdLevel ? null : r2(a.refunds),
    children,
  });
  return out;
}

function buildTotals(channelNodes) {
  const t = Object.fromEntries(FIELDS.map((k) => [k, 0]));
  let paidRevenue = 0; let paidPlatform = 0;
  for (const n of channelNodes) {
    for (const k of FIELDS) t[k] += n.acc[k] || 0;
    if (isPaid(n.channel)) { paidRevenue += n.acc.revenue || 0; paidPlatform += n.acc.platform_value || 0; }
  }
  return {
    spend: r2(t.spend), clicks: t.clicks, cpc: r2(ratio(t.spend, t.clicks)), sessions: t.sessions, atc: t.atc, ic: t.ic,
    purchases: t.purchases, revenue: r2(t.revenue), cpa: t.spend > 0 ? r2(ratio(t.spend, t.purchases)) : null,
    server_roas: r4(ratio(paidRevenue, t.spend)), platform_roas: r4(ratio(paidPlatform, t.spend)),
    platform_purchases: t.platform_purchases, platform_value: r2(t.platform_value), refunds: r2(t.refunds),
    paid_revenue: r2(paidRevenue),
  };
}

// ── Public ───────────────────────────────────────────────────────────────────

const caches = new WeakMap();
/** After a budget or status change, the next read must show it. */
export function clearAttributionCache(db) { caches.delete(db); }

export async function buildAttributionTable(db, query = {}, deps = {}) {
  const q = parseAttributionQuery(query, db);
  const nowIso = typeof deps.nowIso === 'function' ? deps.nowIso() : (deps.nowIso || new Date().toISOString());
  const key = JSON.stringify({ ...q, nocache: undefined, nowIso: deps.nowIso ? nowIso : undefined });
  let cache = caches.get(db);
  if (!cache) { cache = new Map(); caches.set(db, cache); }
  if (!q.nocache) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  }

  const slugs = q.store === 'all' ? getStores(db).map((s) => s.slug) : [q.store];
  const settled = await Promise.allSettled(slugs.map((slug) => buildStore(db, slug, q, deps, nowIso)));
  const warnings = [];
  const addW = (w) => { if (!warnings.includes(w)) warnings.push(w); };
  const included = []; const excluded = []; const perStore = {}; const controls = {};
  const match = { orders: 0, matched: 0 };
  const merged = new Map();
  let currency = q.store === 'all' ? 'USD' : null;
  settled.forEach((res, i) => {
    const slug = slugs[i];
    if (res.status === 'rejected') {
      const reason = res.reason?.code || String(res.reason?.message || res.reason || 'error').slice(0, 200);
      excluded.push({ slug, reason });
      if (reason === 'usd_fx_missing') addW(`${slug}:usd_fx_missing`);
      return;
    }
    const s = res.value;
    included.push(slug);
    perStore[slug] = s.range;
    controls[slug] = controlState(db, slug, deps.adControl?.env || process.env);
    match.orders += s.match.orders; match.matched += s.match.matched;
    if (q.store !== 'all') currency = s.currency;
    for (const w of s.warnings) addW(q.store === 'all' ? `${slug}:${w}` : w);
    for (const [ch, node] of s.channels) {
      const target = merged.get(ch);
      if (!target) { merged.set(ch, node); continue; }
      addAcc(target.acc, node.acc);
      for (const [k, child] of node.children) target.children.set(k, child);
    }
  });

  const channelNodes = CHANNEL_ORDER.filter((c) => merged.has(c)).map((c) => merged.get(c));
  for (const [c, n] of merged) if (!CHANNEL_ORDER.includes(c)) channelNodes.push(n);
  const rows = channelNodes.map(finalize).filter(Boolean);

  const names = {};
  const available = getStores(db).map((s) => {
    let name = s.slug;
    try { name = db.prepare('SELECT name FROM stores WHERE slug = ?').get(s.slug)?.name || s.slug; } catch { /* fallback */ }
    names[s.slug] = name;
    return { slug: s.slug, name, currency: s.currency };
  });

  let coverageWarning = null;
  const earliest = earliestTrackedDay(db, included);
  const rangeFrom = Object.values(perStore).map((r) => r.from).sort()[0];
  if (earliest && rangeFrom && rangeFrom < earliest) {
    coverageWarning = `Tracked orders start ${earliest} — earlier days in this range have spend only`;
  }

  const value = {
    generated_at: nowIso,
    synced_at: latestSyncedAt(db, included),
    coverage_warning: coverageWarning,
    store: q.store,
    model: q.model,
    currency: currency || (q.currency === 'USD' ? 'USD' : (getStoreInfo(db, q.store).currency)),
    range: { preset: q.preset, ...(q.preset ? {} : { from: q.from, to: q.to }), per_store: perStore },
    warnings,
    stores_included: included,
    stores_excluded: excluded,
    available_stores: available,
    controls,
    match,
    totals: { ...buildTotals(channelNodes), ...(childBudget(rows.map((r) => ({ ...r, status: 'active' }))) || {}) },
    rows,
  };
  cache.set(key, { at: Date.now(), value });
  return value;
}
