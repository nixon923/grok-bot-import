// R113: put purchases on the right Google campaign when the URL did not say which one.
// Google's click log (click_view) knows the campaign of every gclid for 90 days, Performance
// Max included. One GAQL read covers one whole day of clicks, so a store costs at most a few
// Composio calls per run and nothing when every click is already matched. Read-only.
import { dayInZone } from '../ads/shopify.js';
import { searchGaql } from '../ads/composio.js';
import { getAccount } from '../ads/sync.js';
import { adsMockEnabled } from '../ads/mock.js';
import { getStoreInfo, writeSyncState } from '../metrics/entities.js';

const DAY_MS = 86_400_000;
const LOOKBACK_DAYS = 88; // click_view keeps 90 days
const MAX_TRIES = 3;
const GCLID_RE = /^[A-Za-z0-9_-]{20,300}$/;

/** gclids with no campaign yet: orders first, then visits. [{ click_id, ts, tries, order }] */
export function unmatchedClicks(db, slug, sinceTs) {
  const log = new Map(db.prepare('SELECT click_id, status, tries FROM tracking_click_campaigns WHERE store_slug = ?').all(slug).map((r) => [r.click_id, r]));
  const out = new Map();
  const add = (id, ts, exact, order) => {
    if (!GCLID_RE.test(String(id || '')) || out.has(id)) return;
    const seen = log.get(id);
    if (seen && (seen.status === 'found' || seen.tries >= MAX_TRIES)) return;
    const tries = seen?.tries || 0;
    // Click time unknown: start at the order's day, then step back a day per try.
    out.set(id, { click_id: id, ts: exact ? ts : ts - tries * DAY_MS, tries, order });
  };
  for (const r of db.prepare(
    `SELECT a.order_ts, a.last_paid_ts, a.last_paid_click_id cid, a.last_paid_click_type ctype, q.click_id qid, q.click_id_type qtype, q.click_ts qts
     FROM tracking_order_attribution a
     LEFT JOIN tracking_upload_queue q ON q.store_slug = a.store_slug AND q.order_id = a.order_id AND q.event_type = 'conversion'
     WHERE a.store_slug = ? AND a.last_paid_channel = 'google' AND a.attr_campaign = '' AND a.order_ts >= ? ORDER BY a.order_ts DESC`,
  ).all(slug, sinceTs)) {
    if (r.cid) { if (r.ctype === 'gclid') add(r.cid, r.last_paid_ts || r.order_ts, r.last_paid_ts > 0, true); }
    else if (r.qtype === 'gclid') add(r.qid, Number(r.qts) || r.order_ts, Number(r.qts) > 0, true);
  }
  for (const r of db.prepare(
    `SELECT click_id, MIN(ts) ts FROM tracking_touchpoints
     WHERE store_slug = ? AND click_type = 'gclid' AND ts >= ? GROUP BY click_id HAVING MAX(utm_campaign) = '' AND MAX(utm_id) = ''`,
  ).all(slug, sinceTs)) add(r.click_id, r.ts, true, false);
  return [...out.values()];
}

/** Write what the click log knows onto orders that still have no campaign. Fills blanks only. */
export function applyClickCampaigns(db, slug) {
  const blank = db.prepare(
    `SELECT a.order_id, a.last_paid_channel, a.last_click_channel, a.first_click_channel, a.first_click_ts,
            a.attr_campaign, a.last_click_campaign, a.first_click_campaign,
            COALESCE(NULLIF(a.last_paid_click_id, ''), q.click_id, '') click_id
     FROM tracking_order_attribution a
     LEFT JOIN tracking_upload_queue q ON q.store_slug = a.store_slug AND q.order_id = a.order_id AND q.event_type = 'conversion'
     WHERE a.store_slug = ? AND ((a.last_paid_channel = 'google' AND a.attr_campaign = '')
       OR (a.last_click_channel = 'google' AND a.last_click_campaign = '')
       OR (a.first_click_channel = 'google' AND a.first_click_campaign = ''))`,
  ).all(slug);
  const find = db.prepare("SELECT campaign_id, adset_id FROM tracking_click_campaigns WHERE store_slug = ? AND click_id = ? AND status = 'found'");
  const firstClick = db.prepare("SELECT click_id FROM tracking_touchpoints WHERE store_slug = ? AND ts = ? AND click_type = 'gclid' LIMIT 1");
  let updated = 0;
  for (const r of blank) {
    const hit = r.click_id ? find.get(slug, r.click_id) : null;
    const set = (cols, v) => {
      db.prepare(`UPDATE tracking_order_attribution SET ${cols[0]} = ?, ${cols[1]} = ?${cols[2] ? `, ${cols[2]} = 'click_log'` : ''} WHERE store_slug = ? AND order_id = ?`)
        .run(v.campaign_id, v.adset_id, slug, r.order_id);
      updated++;
    };
    if (hit && r.last_paid_channel === 'google' && !r.attr_campaign) set(['attr_campaign', 'attr_adset', 'attr_match'], hit);
    if (hit && r.last_click_channel === 'google' && !r.last_click_campaign) set(['last_click_campaign', 'last_click_adset'], hit);
    if (r.first_click_channel === 'google' && !r.first_click_campaign) {
      const id = r.first_click_ts ? firstClick.get(slug, r.first_click_ts)?.click_id : r.click_id;
      const f = id ? find.get(slug, id) : null;
      if (f) set(['first_click_campaign', 'first_click_adset'], f);
    }
  }
  return updated;
}

/**
 * Orders saved as direct / organic / email although the order itself carried a Google click
 * inside the attribution window (recorded on the upload row). Last PAID click is Google.
 */
export function creditMissedClicks(db, slug) {
  const rows = db.prepare(
    `SELECT a.order_id, a.order_ts, a.window_days, q.click_id, q.click_id_type, q.click_ts
     FROM tracking_order_attribution a
     JOIN tracking_upload_queue q ON q.store_slug = a.store_slug AND q.order_id = a.order_id AND q.event_type = 'conversion'
     WHERE a.store_slug = ? AND a.last_paid_channel IN ('direct', 'organic', 'email') AND a.rule != 'shop_app'
       AND q.click_id != '' AND q.click_id_type IN ('gclid', 'gbraid', 'wbraid')`,
  ).all(slug);
  let updated = 0;
  for (const r of rows) {
    const ts = Number(r.click_ts) || 0;
    // Only a dated click can be checked against the window.
    if (!ts || ts > r.order_ts + 60_000 || r.order_ts - ts > (r.window_days || 7) * DAY_MS) continue;
    db.prepare(
      `UPDATE tracking_order_attribution SET last_paid_channel = 'google', last_paid_click_type = ?, last_paid_click_id = ?,
         last_paid_ts = ?, rule = 'order_click', attr_campaign = '', attr_adset = '', attr_ad = '', attr_match = ''
       WHERE store_slug = ? AND order_id = ?`,
    ).run(r.click_id_type, r.click_id, ts, slug, r.order_id);
    updated++;
  }
  return updated;
}

/** One store: read the click log for the days that have unmatched clicks, then fill orders. Never throws. */
export async function syncClickCampaigns(db, slug, { searchGaqlImpl, fetchImpl, adsMock, maxDays = 3, nowIso = new Date().toISOString() } = {}) {
  const out = { ok: true, status: 'ok', credited: 0, found: 0, updated: 0, queries: 0 };
  try {
    out.credited = creditMissedClicks(db, slug);
    let account = null;
    try { account = getAccount(db, slug); } catch { account = null; }
    if (!account?.enabled || !String(account.customer_id || '').trim() || (adsMock ?? adsMockEnabled())) {
      out.status = 'skipped';
      out.updated = applyClickCampaigns(db, slug);
      return out;
    }
    const tz = account.ads_time_zone || getStoreInfo(db, slug).timezone;
    const day = (ms) => dayInZone(new Date(ms).toISOString(), tz);
    const now = Date.parse(nowIso);
    const today = day(now);
    const oldest = day(now - LOOKBACK_DAYS * DAY_MS);
    const byDay = new Map();
    for (const c of unmatchedClicks(db, slug, now - LOOKBACK_DAYS * DAY_MS)) {
      const d = day(c.ts);
      if (d < oldest || d > today) continue;
      if (!byDay.has(d)) byDay.set(d, { orders: 0, clicks: [] });
      const b = byDay.get(d);
      b.clicks.push(c);
      if (c.order) b.orders++;
    }
    // Days with purchases first, newest first.
    const days = [...byDay.keys()].sort((a, b) => (byDay.get(b).orders > 0) - (byDay.get(a).orders > 0) || (a < b ? 1 : -1)).slice(0, maxDays);
    const save = db.prepare(
      `INSERT INTO tracking_click_campaigns (store_slug, click_id, campaign_id, adset_id, status, tries, checked_at) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(store_slug, click_id) DO UPDATE SET campaign_id = excluded.campaign_id, adset_id = excluded.adset_id,
         status = excluded.status, tries = excluded.tries, checked_at = excluded.checked_at`,
    );
    for (const d of days) {
      out.queries++;
      const rows = await (searchGaqlImpl || searchGaql)(
        `SELECT click_view.gclid, campaign.id, ad_group.id, segments.date FROM click_view WHERE segments.date = '${d}'`,
        account, fetchImpl || fetch,
      );
      const log = new Map();
      for (const r of rows || []) {
        const id = (r.clickView || r.click_view)?.gclid;
        const group = String((r.adGroup || r.ad_group)?.id ?? '');
        if (id && r.campaign?.id != null) log.set(String(id), [String(r.campaign.id), group === '0' ? '' : group]);
      }
      for (const c of byDay.get(d).clicks) {
        const hit = log.get(c.click_id);
        if (hit) { save.run(slug, c.click_id, hit[0], hit[1], 'found', c.tries + 1, nowIso); out.found++; }
        else if (d < today) save.run(slug, c.click_id, '', '', 'missing', c.tries + 1, nowIso); // today's log is still filling
      }
    }
    out.updated = applyClickCampaigns(db, slug);
    writeSyncState(db, slug, 'click_campaigns', { status: 'ok', detail: days.join(' '), rows: out.found });
  } catch (err) {
    out.ok = false; out.status = 'error'; out.reason = String(err?.message || err).slice(0, 200);
    writeSyncState(db, slug, 'click_campaigns', { status: 'error', detail: out.reason });
  }
  return out;
}
