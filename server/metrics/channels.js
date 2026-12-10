// R68: Per-channel metrics — Meta spend, channel rollups, ROAS by channel.
// New file; additive only.

import { getToken, metaFetch, redactToken } from '../meta/routes.js';
import { fetchFxRates } from './sources.js';

// ── Meta spend ──────────────────────────────────────────────────────────────

export async function fetchMetaSpend(db, slug, from, to, { fetchImpl = fetch } = {}) {
  const token = getToken(slug);
  if (!token) return { status: 'unavailable', reason: 'no_token' };

  const settings = db.prepare('SELECT ad_account_id FROM meta_launch_settings WHERE store_slug = ?').get(slug);
  const adAccountId = settings?.ad_account_id;
  if (!adAccountId) return { status: 'unavailable', reason: 'no_ad_account' };

  try {
    const res = await metaFetch(
      `/${adAccountId}/insights`,
      {
        method: 'GET',
        params: {
          level: 'account',
          time_increment: '1',
          fields: 'spend,clicks,impressions,account_currency',
          time_range: JSON.stringify({ since: from, until: to }),
        },
      },
      token,
      fetchImpl,
    );

    if (!res.ok) {
      const err = res.json ? await res.json().catch(() => ({})) : {};
      return { status: 'unavailable', reason: redactToken(err?.error?.message || `HTTP ${res.status}`).slice(0, 200) };
    }

    const data = res.json ? await res.json().catch(() => ({})) : {};
    const rows = data.data || [];

    const now = new Date().toISOString();
    for (const row of rows) {
      const date = row.date_start || '';
      if (!date) continue;
      db.prepare(
        `INSERT INTO metrics_meta_spend_daily (store_slug, date, spend, currency, clicks, impressions, fetched_at)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(store_slug, date) DO UPDATE SET spend=excluded.spend, currency=excluded.currency,
           clicks=excluded.clicks, impressions=excluded.impressions, fetched_at=excluded.fetched_at`,
      ).run(slug, date, parseFloat(row.spend || 0), row.account_currency || '', parseInt(row.clicks || 0), parseInt(row.impressions || 0), now);
    }

    return { status: 'ok', days: rows.length };
  } catch (err) {
    return { status: 'unavailable', reason: redactToken(String(err?.message || err)).slice(0, 200) };
  }
}

// ── Load cached Meta spend ──────────────────────────────────────────────────

export function loadMetaSpend(db, slug, from, to) {
  return db.prepare(
    `SELECT date, spend, currency, clicks, impressions FROM metrics_meta_spend_daily
     WHERE store_slug = ? AND date >= ? AND date <= ? ORDER BY date`,
  ).all(slug, from, to);
}

// ── Channel rollups from tracking_order_attribution ─────────────────────────

const CHANNELS = ['google', 'meta', 'email', 'organic', 'direct', 'shop_app', 'other'];

export function channelRollups(db, slug, from, to, timezone) {
  // Both models: last_click and last_paid_click
  const rows = db.prepare(
    `SELECT * FROM tracking_order_attribution
     WHERE store_slug = ? AND order_ts >= ? AND order_ts < ?`,
  ).all(slug, new Date(`${from}T00:00:00Z`).getTime(), new Date(`${to}T00:00:00Z`).getTime() + 86_400_000);

  const result = { last_click: {}, last_paid_click: {} };
  for (const ch of CHANNELS) {
    result.last_click[ch] = { orders: 0, revenue: 0, new: 0, returning: 0 };
    result.last_paid_click[ch] = { orders: 0, revenue: 0, new: 0, returning: 0 };
  }

  for (const row of rows) {
    const lc = row.last_click_channel || 'other';
    const lpc = row.last_paid_channel || 'other';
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
    for (const ch of CHANNELS) {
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
