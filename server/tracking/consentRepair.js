// R100: repair UK/EEA orders held as no_consent under the old rule. DB only — no Shopify or
// Google calls; queued rows upload on the next queue run (Google dedupes by order id).
// Dry run first (nothing written), then confirm. Explicit declines always stay held.
import { getStore } from '../db.js';
import { orderConsentChoice, normalizeConsentDecision } from './capture.js';
import { mergePixelHashes } from './pixel.js';
import { isEeaMarket, storeUnansweredMode } from './ingest.js';

const DAY_MS = 86_400_000;
const CLICK_WINDOW_DAYS = 90;

/**
 * Classify one held row. Old rows cannot tell "declined" from "unanswered": they count as
 * unanswered unless an explicit decline is recorded (row, pixel decision or opt-out of sale).
 * Returns { decision, source }.
 */
export function heldRowDecision(row, pixelRow) {
  const stored = normalizeConsentDecision(row?.consent_decision);
  const pix = orderConsentChoice(null, pixelRow);
  if (stored === 'declined') return { decision: 'declined', source: row.consent_source || 'stored' };
  if (pix.decision === 'declined') return { decision: 'declined', source: pix.source };
  if (stored === 'granted') return { decision: 'granted', source: row.consent_source || 'stored' };
  if (pix.decision === 'granted') return { decision: 'granted', source: pix.source };
  return { decision: 'unanswered', source: stored ? (row.consent_source || 'stored') : (pixelRow ? pix.source : 'no_pixel') };
}

function clickTooOld(row, now) {
  const clickTs = Number(row.click_ts) || 0;
  const orderTs = new Date(row.order_created_at || row.created_at || '').getTime();
  const ts = clickTs || (Number.isNaN(orderTs) ? 0 : orderTs);
  return ts > 0 && now - ts > CLICK_WINDOW_DAYS * DAY_MS;
}

export function runConsentRepair(db, slug, { days = 90, dryRun = true, now = Date.now() } = {}) {
  const store = getStore(db, slug);
  if (!store) {
    const err = new Error(`Store "${slug}" not found.`);
    err.code = 'NOT_FOUND';
    throw err;
  }
  const windowDays = Math.min(90, Math.max(1, parseInt(days, 10) || 90));
  const since = new Date(now - windowDays * DAY_MS).toISOString();
  const mode = storeUnansweredMode(db, slug);
  const eea = isEeaMarket(store.market);
  const rows = db.prepare(
    `SELECT * FROM tracking_upload_queue
     WHERE store_slug = ? AND event_type = 'conversion' AND status = 'no_consent' AND click_id != ''
       AND COALESCE(NULLIF(order_created_at, ''), created_at) >= ?
     ORDER BY COALESCE(NULLIF(order_created_at, ''), created_at) DESC`,
  ).all(slug, since);

  const counts = { held: rows.length, declined: 0, unanswered: 0, granted: 0, too_old: 0, queue_click_only: 0, queue_granted: 0, keep_held: 0 };
  const orders = [];
  const nowIso = new Date(now).toISOString();
  for (const row of rows) {
    const pixelRow = db.prepare('SELECT * FROM tracking_pixel_events WHERE store_slug = ? AND order_id = ?').get(slug, row.order_id) || null;
    const { decision, source } = heldRowDecision(row, pixelRow);
    counts[decision] += 1;
    let action = 'keep_held';
    let why = decision === 'declined' ? 'declined' : '';
    if (decision !== 'declined' && clickTooOld(row, now)) { action = 'keep_held'; why = 'too_old'; counts.too_old += 1; }
    else if (decision === 'granted') action = 'queue_granted';
    else if (decision === 'unanswered') {
      if (!eea) why = 'not_eea';
      else if (mode === 'click_only') action = 'queue_click_only';
      else why = 'hold_mode';
    }
    counts[action] += 1;
    orders.push({
      order_id: row.order_id, order_name: row.order_name,
      order_date: String(row.order_created_at || row.created_at || '').slice(0, 10),
      value: row.value, currency: row.currency, click_id_type: row.click_id_type,
      decision, source, action, reason: why,
    });
    if (dryRun || action === 'keep_held') continue;
    const granted = action === 'queue_granted';
    const hashes = granted ? mergePixelHashes('{}', pixelRow) : '{}';
    db.prepare(
      `UPDATE tracking_upload_queue SET status = 'queued', error = '', retries = 0, next_retry_at = '',
         fallback_done = 0, google_response = '', recheck_until = '',
         consent_ad_user_data = ?, consent_ad_personalization = ?, consent_basis = ?,
         consent_decision = ?, consent_source = ?, user_data_hash_json = ?,
         cart_json = CASE WHEN ? = 1 THEN '' ELSE cart_json END,
         new_customer = CASE WHEN ? = 1 THEN NULL ELSE new_customer END,
         updated_at = ?
       WHERE id = ? AND status = 'no_consent'`,
    ).run(
      granted ? 'GRANTED' : 'DENIED', granted ? 'GRANTED' : 'DENIED', granted ? 'pixel_marketing' : 'click_only',
      decision, source, hashes, granted ? 0 : 1, granted ? 0 : 1, nowIso, row.id,
    );
  }
  const eligible = counts.queue_click_only + counts.queue_granted;
  return { store: slug, days: windowDays, dry_run: dryRun, mode, eea, counts, eligible, orders };
}
