// R108: one plain-English tracking summary per store, for the person (top of the Tracking
// page), for Claude / Grok (the `brief` text and the MCP tool) and for the API.
// Reads only the local DB: zero Composio or Shopify calls.
import { composioUsage } from '../composioMeter.js';
import { unansweredConsentMode } from './ingest.js';
import { metaUnansweredMode } from './metaCapi.js';
import { effectiveMerchant } from './queue.js';

const DAY_MS = 86_400_000;

function safeGet(db, sql, ...args) {
  try { return db.prepare(sql).get(...args) || {}; } catch { return {}; }
}
function safeAll(db, sql, ...args) {
  try { return db.prepare(sql).all(...args); } catch { return []; }
}
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);

// Why a Google row was not sent, in words a person reads.
export const GOOGLE_REASON_TEXT = {
  no_click_id: 'No ad click and no email / phone to match',
  no_consent: 'Held for consent (older rule; Fix held orders re-sends)',
  rejected: 'Google refused it',
  expired: 'Too old to send (over 90 days)',
  retrying: 'Google asked us to try again later',
  queued: 'Waiting for the next batch',
  validated: 'Checked, waiting for Live',
};

export function trackingSummary(db, slug, { days = 7, now = Date.now() } = {}) {
  const since = new Date(now - days * DAY_MS).toISOString();
  const store = safeGet(db, 'SELECT slug, name, market, currency FROM stores WHERE slug = ?', slug);
  const cfg = safeGet(db, 'SELECT * FROM tracking_config WHERE store_slug = ?', slug);
  const meta = safeGet(db, 'SELECT * FROM tracking_meta_config WHERE store_slug = ?', slug);
  let metaDataset = meta.dataset_id || '';
  if (!metaDataset) metaDataset = safeGet(db, 'SELECT pixel_id FROM meta_launch_settings WHERE store_slug = ?', slug).pixel_id || '';

  // Google, last N days (one row per order).
  const byStatus = Object.fromEntries(safeAll(db,
    `SELECT status, COUNT(*) AS n FROM tracking_upload_queue
     WHERE store_slug = ? AND event_type = 'conversion' AND created_at >= ? GROUP BY status`, slug, since)
    .map((r) => [r.status, r.n]));
  const g = safeGet(db,
    `SELECT COUNT(*) AS orders,
            SUM(CASE WHEN click_id != '' THEN 1 ELSE 0 END) AS with_click,
            SUM(CASE WHEN status = 'accepted' AND click_id != '' THEN 1 ELSE 0 END) AS sent_click,
            SUM(CASE WHEN status = 'accepted' AND click_id = '' AND error != 'accepted_unmatched' THEN 1 ELSE 0 END) AS sent_hashed,
            SUM(CASE WHEN status = 'accepted' AND error = 'accepted_unmatched' THEN 1 ELSE 0 END) AS sent_unmatched,
            SUM(CASE WHEN status = 'accepted' THEN value ELSE 0 END) AS sent_value,
            SUM(CASE WHEN cart_json != '' THEN 1 ELSE 0 END) AS with_cart,
            SUM(CASE WHEN user_data_hash_json LIKE '%"email":"_%' OR user_data_hash_json LIKE '%"phone":"_%' THEN 1 ELSE 0 END) AS with_ids,
            MAX(CASE WHEN status = 'accepted' THEN updated_at ELSE '' END) AS last_sent
     FROM tracking_upload_queue WHERE store_slug = ? AND event_type = 'conversion' AND created_at >= ?`, slug, since);
  const orders = Number(g.orders || 0);
  const sent = Number(byStatus.accepted || 0);
  const notSent = Object.entries(byStatus)
    .filter(([s]) => s !== 'accepted')
    .map(([status, n]) => ({ status, n, why: GOOGLE_REASON_TEXT[status] || status }))
    .sort((a, b) => b.n - a.n);
  const topErrors = safeAll(db,
    `SELECT substr(error, 1, 140) AS error, COUNT(*) AS n FROM tracking_upload_queue
     WHERE store_slug = ? AND created_at >= ? AND status IN ('rejected', 'retrying') AND error != ''
     GROUP BY substr(error, 1, 140) ORDER BY n DESC LIMIT 3`, slug, since);

  // Meta, last N days.
  const mBy = Object.fromEntries(safeAll(db,
    `SELECT status, COUNT(*) AS n FROM tracking_meta_events
     WHERE store_slug = ? AND kind = 'order' AND created_at >= ? GROUP BY status`, slug, since)
    .map((r) => [r.status, r.n]));
  const metaOrders = Object.values(mBy).reduce((a, n) => a + n, 0);
  const metaSent = Number(mBy.sent || 0) + Number(mBy.test_sent || 0);

  const googleLive = Boolean(cfg.enabled) && cfg.live === 1 && cfg.kill_switch !== 1;
  const googleState = !cfg.enabled ? 'off' : cfg.kill_switch === 1 ? 'stopped' : cfg.live === 1 ? 'live' : 'test';
  const metaState = !meta.enabled && !meta.live ? 'off' : meta.live ? 'live' : 'test';

  // Only things a person can fix, most important first.
  const fixes = [];
  if (googleState === 'off') fixes.push('Google: turn tracking on (Setup).');
  else if (googleState === 'stopped') fixes.push('Google: the kill switch is on, nothing is being sent.');
  else if (googleState === 'test') fixes.push('Google: switch Live on so orders count for bidding.');
  if (cfg.enabled && !cfg.conversion_action_id) fixes.push('Google: add the conversion action (Setup step).');
  const merchant = effectiveMerchant(db, slug, cfg);
  if (cfg.enabled && !merchant.merchant_id) fixes.push('Google: add the Merchant Center ID so Google learns which product sold.');
  if (cfg.enabled && merchant.merchant_id && !cfg.send_cart_data) fixes.push('Google: turn on "Send cart data" so Google learns which product sold.');
  if (Number(byStatus.rejected || 0) > 0) fixes.push(`Google refused ${byStatus.rejected} order(s): see the Upload Log.`);
  if (orders >= 5 && googleLive && sent === 0) fixes.push('Google: nothing sent in the last 7 days. Check the Upload Log.');
  if (metaState === 'off') fixes.push('Meta: turn on Meta CAPI (Meta tab).');
  else if (!metaDataset) fixes.push('Meta: add the dataset / pixel id (Meta tab).');
  if (Number(mBy.skipped_no_ua || 0) > 0) fixes.push(`Meta: ${mBy.skipped_no_ua} order(s) had no browser data. Check the pixel is installed on the store.`);
  const usage = composioUsage(db, new Date(now));
  if (usage.projected > usage.budget) fixes.push(`Composio: on track for ${usage.projected} calls this month (limit ${usage.budget}). Uploads now wait longer between batches.`);

  const summary = {
    store: slug,
    name: store.name || slug,
    market: store.market || '',
    days,
    google: {
      state: googleState,
      orders,
      sent,
      sent_pct: pct(sent, orders),
      sent_with_click: Number(g.sent_click || 0),
      sent_email_phone_only: Number(g.sent_hashed || 0),
      sent_not_matched: Number(g.sent_unmatched || 0),
      sent_value: Math.round(Number(g.sent_value || 0) * 100) / 100,
      click_match_pct: pct(Number(g.with_click || 0), orders),
      with_email_or_phone_pct: pct(Number(g.with_ids || 0), orders),
      with_products_pct: pct(Number(g.with_cart || 0), orders),
      merchant_center: Boolean(merchant.merchant_id),
      merchant_source: merchant.source,
      uk_no_answer: unansweredConsentMode(cfg),
      last_sent: g.last_sent || '',
      not_sent: notSent,
      top_errors: topErrors,
    },
    meta: {
      state: metaState,
      orders: metaOrders,
      sent: metaSent,
      sent_pct: pct(metaSent, metaOrders),
      by_status: mBy,
      uk_no_answer: metaUnansweredMode(db, slug),
    },
    composio: usage,
    fixes,
  };
  summary.brief = briefText(summary);
  return summary;
}

// Plain text for Claude / Grok: every number and rule in one block.
export function briefText(s) {
  const g = s.google;
  const m = s.meta;
  const c = s.composio;
  const lines = [
    `Tracking brief: ${s.name} (${s.store}, ${s.market}), last ${s.days} days`,
    `Google: ${g.state}. ${g.sent}/${g.orders} orders sent (${g.sent_pct}%), value ${g.sent_value}.`,
    `  with ad click ${g.sent_with_click}, email/phone only ${g.sent_email_phone_only}, sent but Google found no ad ${g.sent_not_matched}.`,
    `  click match ${g.click_match_pct}% · email/phone on ${g.with_email_or_phone_pct}% · products on ${g.with_products_pct}% · Merchant Center ${g.merchant_center ? 'yes' : 'no'}.`,
    `  rules: every paid order is sent (any channel: Google, Meta, Shop app, organic) with consent GRANTED and hashed email/phone (R102/R103); only orders with no click and no email/phone are kept back.`,
    `  last sent ${g.last_sent || 'never'}.`,
  ];
  if (g.not_sent.length) lines.push(`  not sent: ${g.not_sent.map((x) => `${x.n} ${x.status} (${x.why})`).join('; ')}.`);
  if (g.top_errors.length) lines.push(`  top errors: ${g.top_errors.map((e) => `${e.n}× ${e.error}`).join(' | ')}.`);
  lines.push(`Meta: ${m.state}. ${m.sent}/${m.orders} orders sent (${m.sent_pct}%). UK with no cookie answer: ${m.uk_no_answer}. statuses ${JSON.stringify(m.by_status)}.`);
  lines.push(`Composio ${c.month}: ${c.used}/${c.budget} calls (${c.pct}%), projected ${c.projected}. by source ${JSON.stringify(c.by_source)}.`);
  lines.push(s.fixes.length ? `To fix: ${s.fixes.join(' ')}` : 'To fix: nothing.');
  return lines.join('\n');
}

export function trackingSummaryAll(db, opts = {}) {
  const slugs = safeAll(db, 'SELECT store_slug FROM tracking_config ORDER BY store_slug').map((r) => r.store_slug);
  const stores = slugs.map((slug) => trackingSummary(db, slug, opts));
  return { stores, composio: composioUsage(db), brief: stores.map((s) => s.brief).join('\n\n') };
}
