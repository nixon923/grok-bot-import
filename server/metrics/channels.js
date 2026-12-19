// R68: Per-channel metrics — Meta spend, channel rollups, ROAS by channel.
// New file; additive only.

import { getToken, metaFetch, redactToken } from '../meta/routes.js';
import { normalizeAdAccountId } from '../meta/plan.js';
import { findStoreConfig } from '../pnl/config.js';
import { fetchFxRates } from './sources.js';
import { getStoreInfo } from './entities.js';
import { dayInZone } from '../ads/shopify.js';

const round2 = (n) => Math.round(n * 100) / 100;

// ── Meta ad account ─────────────────────────────────────────────────────────

/** meta_launch_settings first, then PNL config; '' unless it is a valid act_<digits>. */
export function resolveMetaAdAccount(db, slug) {
  let raw = '';
  try {
    raw = db.prepare('SELECT ad_account_id FROM meta_launch_settings WHERE store_slug = ?').get(slug)?.ad_account_id || '';
  } catch { raw = ''; }
  if (!String(raw).trim()) raw = findStoreConfig(slug, db)?.metaAdAccountId || '';
  const id = normalizeAdAccountId(String(raw || '').trim());
  return /^act_\d+$/.test(id) ? id : '';
}

// ── Insights pagination (shared with entities.js) ───────────────────────────

export async function fetchInsightsAll(path, params, token, fetchImpl = fetch, { maxPages = 40 } = {}) {
  const out = [];
  let after = '';
  for (let page = 0; page < maxPages; page++) {
    const p = after ? { ...params, after } : { ...params };
    const data = await metaFetch(path, { method: 'GET', params: p }, token, fetchImpl);
    if (Array.isArray(data?.data)) out.push(...data.data);
    const next = data?.paging?.next;
    const cursor = data?.paging?.cursors?.after;
    if (!next || !cursor || cursor === after) break;
    after = cursor;
  }
  return out;
}

// ── FX maps per account currency ────────────────────────────────────────────

export async function buildFxMaps(db, currencies, storeCurrency, from, to, fxFetchImpl) {
  const maps = new Map();
  for (const cur of currencies) {
    if (maps.has(cur)) continue;
    let map;
    try {
      map = await fetchFxRates(db, cur, storeCurrency, from, to, { fetchImpl: fxFetchImpl });
    } catch {
      map = new Map();
    }
    maps.set(cur, map);
  }
  return maps;
}

// ── R97: Meta-reported purchases ────────────────────────────────────────────
// Insights `actions` / `action_values`. One purchase type is used, in this order,
// so the same purchase is never counted twice (omni_purchase already includes the rest).
const META_PURCHASE_TYPES = ['omni_purchase', 'purchase', 'offsite_conversion.fb_pixel_purchase'];

/** { purchases, value } from one Insights row; nulls when Meta sent no actions. Pure. */
export function metaReportedPurchases(row) {
  const pick = (list) => {
    if (!Array.isArray(list)) return null;
    for (const type of META_PURCHASE_TYPES) {
      const hit = list.find((a) => a && a.action_type === type);
      if (hit) return Number.parseFloat(hit.value) || 0;
    }
    return 0;
  };
  const purchases = pick(row?.actions);
  const value = pick(row?.action_values);
  return {
    purchases: purchases == null ? null : Math.round(purchases),
    value: value == null ? null : round2(value),
  };
}

// ── Meta spend ──────────────────────────────────────────────────────────────

export async function fetchMetaSpend(db, slug, from, to, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const fxFetchImpl = opts.fxFetchImpl || fetchImpl;
  try {
    const token = getToken(slug);
    if (!token) return { status: 'unavailable', reason: 'no_token' };

    const adAccountId = resolveMetaAdAccount(db, slug);
    if (!adAccountId) return { status: 'unavailable', reason: 'no_ad_account' };

    let rows;
    try {
      rows = await fetchInsightsAll(
        '/' + adAccountId + '/insights',
        {
          level: 'account',
          time_increment: '1',
          fields: 'spend,clicks,impressions,account_currency,actions,action_values',
          time_range: JSON.stringify({ since: from, until: to }),
          limit: '500',
        },
        token,
        fetchImpl,
      );
    } catch (err) {
      return { status: 'unavailable', reason: redactToken(String(err?.message || err)).slice(0, 200) };
    }

    const { currency: storeCurrency } = getStoreInfo(db, slug);
    const currencies = [...new Set(rows.map((r) => String(r.account_currency || 'USD').toUpperCase()))];
    const fxMaps = await buildFxMaps(db, currencies, storeCurrency, from, to, fxFetchImpl);

    const now = new Date().toISOString();
    const stmt = db.prepare(
      `INSERT INTO metrics_meta_spend_daily
         (store_slug, date, spend, currency, clicks, impressions, fetched_at, spend_store, store_currency, fx_rate,
          reported_purchases, reported_value, reported_value_store)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(store_slug, date) DO UPDATE SET spend=excluded.spend, currency=excluded.currency,
         clicks=excluded.clicks, impressions=excluded.impressions, fetched_at=excluded.fetched_at,
         spend_store=excluded.spend_store, store_currency=excluded.store_currency, fx_rate=excluded.fx_rate,
         reported_purchases=excluded.reported_purchases, reported_value=excluded.reported_value,
         reported_value_store=excluded.reported_value_store`,
    );
    const missing = new Set();
    let written = 0;
    db.exec('BEGIN');
    try {
      for (const row of rows) {
        const date = String(row.date_start || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
        const accCur = String(row.account_currency || 'USD').toUpperCase();
        const spend = Number.parseFloat(row.spend || 0) || 0;
        const fx = fxMaps.get(accCur)?.get(date);
        const rate = fx ? fx.rate : null;
        const spendStore = rate != null ? round2(spend * rate) : null;
        if (rate == null) missing.add(date);
        const reported = metaReportedPurchases(row);
        stmt.run(
          slug, date, spend, accCur,
          Number.parseInt(row.clicks || 0, 10) || 0,
          Number.parseInt(row.impressions || 0, 10) || 0,
          now, spendStore, storeCurrency, rate,
          reported.purchases, reported.value,
          reported.value != null && rate != null ? round2(reported.value * rate) : null,
        );
        written++;
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      return { status: 'unavailable', reason: redactToken(String(err?.message || err)).slice(0, 200) };
    }

    return {
      status: 'ok',
      days: written,
      rows: written,
      currency: currencies[0] || '',
      store_currency: storeCurrency,
      fx_missing_days: missing.size,
    };
  } catch (err) {
    return { status: 'unavailable', reason: redactToken(String(err?.message || err)).slice(0, 200) };
  }
}

// ── Load cached Meta spend ──────────────────────────────────────────────────

export function loadMetaSpend(db, slug, from, to) {
  return db.prepare(
    `SELECT date, spend, currency, clicks, impressions, spend_store, store_currency, fx_rate FROM metrics_meta_spend_daily
     WHERE store_slug = ? AND date >= ? AND date <= ? ORDER BY date`,
  ).all(slug, from, to);
}

/** Sum Meta spend in store currency; missing=true when a row had no store-currency value. */
export function sumMetaSpendStore(metaRows, storeCurrency) {
  let total = 0;
  let missing = false;
  for (const mr of metaRows || []) {
    if (mr.spend_store == null && mr.currency !== storeCurrency) missing = true;
    total += mr.spend_store ?? (mr.currency === storeCurrency ? (mr.spend || 0) : 0);
  }
  return { total, missing };
}

// ── Server-side Meta value (R79) ────────────────────────────────────────────

/** Meta-attributed (last paid click) order value per day minus refunds on those orders. */
export function loadServerMeta(db, slug, from, to, timezone) {
  const tz = timezone || 'UTC';
  const wideFrom = new Date(`${from}T00:00:00Z`).getTime() - 86_400_000;
  const wideTo = new Date(`${to}T00:00:00Z`).getTime() + 2 * 86_400_000;
  const byDay = new Map();
  const bucket = (date) => {
    let e = byDay.get(date);
    if (!e) { e = { orders: 0, value: 0, refunds: 0, net_value: 0 }; byDay.set(date, e); }
    return e;
  };
  const rows = db.prepare(
    `SELECT order_ts, value FROM tracking_order_attribution
     WHERE store_slug = ? AND last_paid_channel = 'meta' AND order_ts >= ? AND order_ts < ?`,
  ).all(slug, wideFrom, wideTo);
  for (const r of rows) {
    const date = dayInZone(new Date(r.order_ts).toISOString(), tz);
    if (date < from || date > to) continue;
    const e = bucket(date);
    e.orders++;
    e.value += Number(r.value) || 0;
  }
  const refundRows = db.prepare(
    `SELECT r.refunded_at, r.amount FROM tracking_refund_log r
     JOIN tracking_order_attribution a ON a.store_slug = r.store_slug AND a.order_id = r.order_id
     WHERE r.store_slug = ? AND a.last_paid_channel = 'meta' AND r.refunded_at BETWEEN ? AND ?`,
  ).all(slug, `${from}T00:00:00Z`, new Date(wideTo).toISOString());
  for (const r of refundRows) {
    if (!r.refunded_at) continue;
    const date = dayInZone(r.refunded_at, tz);
    if (date < from || date > to) continue;
    bucket(date).refunds += parseFloat(r.amount ?? 0) || 0;
  }
  for (const e of byDay.values()) {
    e.value = round2(e.value);
    e.refunds = round2(e.refunds);
    e.net_value = round2(e.value - e.refunds);
  }
  return byDay;
}

// ── Channel rollups from tracking_order_attribution ─────────────────────────

const CHANNELS = ['google', 'meta', 'email', 'organic', 'direct', 'shop_app', 'other'];
const EXTRA_CHANNELS = new Set(['tiktok', 'microsoft', 'pinterest', 'snapchat', 'reddit', 'x', 'linkedin']);

export function channelRollups(db, slug, from, to, timezone) {
  // Both models: last_click and last_paid_click
  // R92: widen the SQL scan by -1/+2 days, then bucket every row by the STORE's
  // calendar day so late-evening local orders never leak into the next UTC day.
  const tz = timezone || 'UTC';
  const scanned = db.prepare(
    `SELECT * FROM tracking_order_attribution
     WHERE store_slug = ? AND order_ts >= ? AND order_ts < ?`,
  ).all(slug, new Date(`${from}T00:00:00Z`).getTime() - 86_400_000, new Date(`${to}T00:00:00Z`).getTime() + 2 * 86_400_000);
  const rows = scanned.filter((row) => {
    const day = dayInZone(new Date(row.order_ts).toISOString(), tz);
    return day >= from && day <= to;
  });

  const result = { last_click: {}, last_paid_click: {} };
  for (const ch of CHANNELS) {
    result.last_click[ch] = { orders: 0, revenue: 0, new: 0, returning: 0 };
    result.last_paid_click[ch] = { orders: 0, revenue: 0, new: 0, returning: 0 };
  }

  for (const row of rows) {
    const lc = row.last_click_channel || 'other';
    const lpc = row.last_paid_channel || 'other';
    // R97: other ad platforms get their own bucket once an order uses them.
    for (const ch of [lc, lpc]) {
      if (EXTRA_CHANNELS.has(ch) && !result.last_click[ch]) {
        result.last_click[ch] = { orders: 0, revenue: 0, new: 0, returning: 0 };
        result.last_paid_click[ch] = { orders: 0, revenue: 0, new: 0, returning: 0 };
      }
    }
    const bucket = (ch) => result.last_click[ch] || result.last_click.other;
    const bucketP = (ch) => result.last_paid_click[ch] || result.last_paid_click.other;

    const b1 = bucket(lc);
    b1.orders++;
    b1.revenue += row.value || 0;
    if (row.is_returning) b1.returning++; else b1.new++;

    const b2 = bucketP(lpc);
    b2.orders++;
    b2.revenue += row.value || 0;
    if (row.is_returning) b2.returning++; else b2.new++;
  }

  // Round revenue to 2dp
  for (const model of ['last_click', 'last_paid_click']) {
    for (const ch of Object.keys(result[model])) {
      result[model][ch].revenue = Math.round(result[model][ch].revenue * 100) / 100;
    }
  }

  return result;
}

// ── Channel ROAS (never blended) ────────────────────────────────────────────

export function channelRoas(channelData, googleSpend, metaSpend) {
  const result = {};
  for (const model of ['last_click', 'last_paid_click']) {
    const g = channelData[model]?.google || { revenue: 0 };
    const m = channelData[model]?.meta || { revenue: 0 };
    result[model] = {
      google_server_roas: googleSpend > 0 ? Math.round((g.revenue / googleSpend) * 100) / 100 : null,
      meta_server_roas: metaSpend > 0 ? Math.round((m.revenue / metaSpend) * 100) / 100 : null,
    };
  }
  return result;
}

// ── Attribution endpoint data ───────────────────────────────────────────────

export function attributionSummary(db, slug, days = 7) {
  const sinceTs = Date.now() - days * 86_400_000;

  const channels = channelRollups(db, slug,
    new Date(sinceTs).toISOString().slice(0, 10),
    new Date().toISOString().slice(0, 10),
    'UTC',
  );

  // Top campaigns by utm_campaign / utm_id
  const topCampaigns = db.prepare(
    `SELECT utm_campaign, utm_id, channel, COUNT(*) as orders, SUM(value) as revenue
     FROM (
       SELECT a.last_paid_channel as channel, a.value,
              t.utm_campaign, t.utm_id
       FROM tracking_order_attribution a
       LEFT JOIN tracking_touchpoints t ON a.store_slug = t.store_slug
         AND t.client_id IN (SELECT client_id FROM tracking_identity WHERE store_slug = a.store_slug)
         AND t.ts = a.last_paid_ts
       WHERE a.store_slug = ? AND a.order_ts >= ?
     )
     WHERE utm_campaign != ''
     GROUP BY utm_campaign, utm_id, channel
     ORDER BY orders DESC LIMIT 20`,
  ).all(slug, sinceTs);

  // Latest 50 orders
  const recentOrders = db.prepare(
    `SELECT order_id, order_name, order_ts, value, currency,
            last_click_channel, last_paid_channel, is_returning, rule,
            path_json
     FROM tracking_order_attribution WHERE store_slug = ? AND order_ts >= ?
     ORDER BY order_ts DESC LIMIT 50`,
  ).all(slug, sinceTs);

  // Strip path_json to channel+time only
  const orders = recentOrders.map(r => {
    let shortPath = [];
    try {
      const path = JSON.parse(r.path_json || '[]');
      shortPath = path.map(t => ({ ts: t.ts, channel: t.channel }));
    } catch { /* ignore */ }
    return {
      order_id: r.order_id,
      order_name: r.order_name,
      order_ts: r.order_ts,
      value: r.value,
      currency: r.currency,
      last_click_channel: r.last_click_channel,
      last_paid_channel: r.last_paid_channel,
      is_returning: r.is_returning,
      rule: r.rule,
      path: shortPath,
    };
  });

  // Recovered count
  const recovered = db.prepare(
    `SELECT COUNT(*) as n FROM tracking_upload_queue
     WHERE store_slug = ? AND click_source = 'identity' AND created_at >= ?`,
  ).get(slug, new Date(sinceTs).toISOString())?.n || 0;

  return { channels, top_campaigns: topCampaigns, orders, recovered, days };
}
