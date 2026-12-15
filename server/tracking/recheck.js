// Re-check no_click_id / no_consent rows from local DB only (no Shopify/Google calls).
// Runs (a) when a checkout_completed pixel post arrives, and (b) every 15 min.
import { buildOrderCandidates, pickBestClick, hashEmail, isPaidLikely, resolveConsent } from './capture.js';
import { mergePixelClick, mergePixelHashes, latestClickForClient, latestClickForEmail, findPixelEvent } from './pixel.js';
import { findStoredGoogleClick, rowEvidenceKind, hasIdentifierHashes } from './googleEvidence.js';
import { trackingSlugs } from './schedule.js';

// Re-merge a single queue row from local DB data.
// Returns true if the row was promoted to 'queued', false otherwise.
export function recheckRow(db, row, store) {
  if (!row || !store) return false;
  const orderId = row.order_id;

  // Find pixel row by order_id or checkout_token
  let pixelRow = null;
  if (orderId) {
    pixelRow = db.prepare(
      `SELECT * FROM tracking_pixel_events WHERE store_slug = ? AND order_id = ?`,
    ).get(store.slug, orderId);
  }
  if (!pixelRow) {
    // Try to find by any checkout_token from pixel events
    pixelRow = db.prepare(
      `SELECT * FROM tracking_pixel_events WHERE store_slug = ? AND order_id = '' AND click_id != ''
       ORDER BY received_at DESC LIMIT 1`,
    ).get(store.slug);
    // This is too broad; stick to direct matches
    pixelRow = null;
  }

  // Build candidates from pixel data only (no Shopify calls)
  const candidates = [];
  if (pixelRow?.click_id && pixelRow?.click_id_type) {
    candidates.push({
      type: pixelRow.click_id_type, id: pixelRow.click_id,
      ts: Number(pixelRow.click_ts) || 0, source: 'pixel_order',
    });
  }
  // Client-id lookup
  if (pixelRow?.client_id) {
    const thirtyDaysMs = Date.now() - 30 * 86_400_000;
    const clientRow = latestClickForClient(db, store.slug, pixelRow.client_id, thirtyDaysMs);
    if (clientRow?.click_id && clientRow.id !== pixelRow?.id) {
      candidates.push({
        type: clientRow.click_id_type, id: clientRow.click_id,
        ts: Number(clientRow.click_ts) || 0, source: 'pixel_client',
      });
    }
  }

  if (!candidates.length) {
    // R68: Try identity-based recovery from attribution
    try {
      const attr = db.prepare(
        `SELECT last_paid_channel, last_paid_click_type, last_paid_click_id, last_paid_ts
         FROM tracking_order_attribution WHERE store_slug = ? AND order_id = ?`,
      ).get(store.slug, row.order_id);
      if (attr && attr.last_paid_channel === 'google' && attr.last_paid_click_id) {
        const googleTypes = new Set(['gclid', 'gbraid', 'wbraid']);
        if (googleTypes.has(attr.last_paid_click_type)) {
          const clickAge = attr.last_paid_ts ? (Date.now() - attr.last_paid_ts) : 0;
          if (clickAge < 90 * 86_400_000) {
            const now = new Date().toISOString();
            db.prepare(
              `UPDATE tracking_upload_queue SET
                 click_id_type=?, click_id=?, click_source='identity', click_ts=?,
                 capture_sources=?, status='queued', error='', retries=0, next_retry_at='', updated_at=?
               WHERE id=?`,
            ).run(
              attr.last_paid_click_type, attr.last_paid_click_id,
              attr.last_paid_ts ? String(attr.last_paid_ts) : '',
              JSON.stringify(['identity']),
              now, row.id,
            );
            return true;
          }
        }
      }
    } catch { /* attribution lookup failure — fall through */ }

    // R84: 90-day stored Google click for this visitor / customer / email / phone.
    const isEea = ['UK', 'DE', 'EU'].includes(String(store.market || '').toUpperCase());
    const consentBlocked = row.status === 'no_consent' || (isEea && row.consent_basis === 'none');
    let hashes = {};
    try { hashes = JSON.parse(row.user_data_hash_json || '{}') || {}; } catch { hashes = {}; }
    const orderTs = row.order_created_at ? new Date(row.order_created_at).getTime() : Date.now();
    const stored = findStoredGoogleClick(db, store.slug, {
      clientIds: pixelRow?.client_id ? [pixelRow.client_id] : [],
      visitorIds: pixelRow?.visitor_id ? [pixelRow.visitor_id] : [],
      customerId: pixelRow?.customer_id || '',
      emailHash: hashes.email || pixelRow?.hashed_email || '',
      phoneHash: hashes.phone || pixelRow?.hashed_phone || '',
      orderTs: Number.isNaN(orderTs) ? Date.now() : orderTs,
    });
    if (stored && !consentBlocked) {
      const now = new Date().toISOString();
      let sources = [];
      try { sources = JSON.parse(row.capture_sources || '[]'); } catch { sources = []; }
      if (!Array.isArray(sources)) sources = [];
      sources = [...sources.filter((x) => !String(x).startsWith('evidence:')), 'stored_click', 'evidence:stored_click'];
      db.prepare(
        `UPDATE tracking_upload_queue SET
           click_id_type=?, click_id=?, click_source='stored_click', click_ts=?,
           capture_sources=?, status='queued', error='', retries=0, next_retry_at='', updated_at=?
         WHERE id=?`,
      ).run(stored.type, stored.id, String(stored.ts || ''), JSON.stringify(sources), now, row.id);
      return true;
    }

    // Hashed-only: only with Google evidence recorded on the row (never organic/direct),
    // identifiers present and consent not denied — whatever hashed_only_fallback says.
    if (row.status === 'no_click_id' && rowEvidenceKind(row) && hasIdentifierHashes(row.user_data_hash_json)
      && row.consent_ad_user_data !== 'DENIED' && !consentBlocked) {
      const now = new Date().toISOString();
      db.prepare(
        `UPDATE tracking_upload_queue SET status='queued', error='', retries=0, next_retry_at='', updated_at=? WHERE id=?`,
      ).run(now, row.id);
      return true;
    }
    return false;
  }

  const orderTimeMs = row.order_created_at ? new Date(row.order_created_at).getTime() : Date.now();
  const pick = pickBestClick(candidates, orderTimeMs);
  if (!pick.click_id) return false;

  const now = new Date().toISOString();
  db.prepare(
    `UPDATE tracking_upload_queue SET
       click_id_type=?, click_id=?, click_source=?, click_ts=?,
       capture_sources=?, first_click_id=?, first_click_ts=?,
       status='queued', error='', retries=0, next_retry_at='', updated_at=?
     WHERE id=?`,
  ).run(
    pick.click_id_type, pick.click_id, pick.click_source, pick.click_ts ? String(pick.click_ts) : '',
    JSON.stringify(pick.sources_agreeing || []), pick.first_click_id || '', pick.first_click_ts ? String(pick.first_click_ts) : '',
    now, row.id,
  );
  return true;
}

// Re-check all no_click_id/no_consent rows within their recheck window.
// Makes no network calls (assert fetch not called in tests).
export function recheckNoClickRows(db, slug, now = new Date()) {
  const nowIso = now.toISOString();
  const store = db.prepare('SELECT * FROM stores WHERE slug = ?').get(slug);
  if (!store) return { checked: 0, promoted: 0 };

  const rows = db.prepare(
    `SELECT * FROM tracking_upload_queue
     WHERE store_slug = ? AND status IN ('no_click_id', 'no_consent')
       AND recheck_until > ?
     ORDER BY created_at ASC LIMIT 100`,
  ).all(slug, nowIso);

  let promoted = 0;
  for (const row of rows) {
    if (recheckRow(db, row, store)) promoted++;
  }
  return { checked: rows.length, promoted };
}

// Start the recheck timer (every 15 min, ON by default, skip in test/kill_switch).
export function startRecheckScheduler(db) {
  if (process.env.NODE_ENV === 'test') return { stop() {} };

  const INTERVAL_MS = 15 * 60 * 1000;

  async function tick() {
    for (const slug of trackingSlugs(db)) {
      try {
        // Respect kill_switch
        const config = db.prepare('SELECT kill_switch FROM tracking_config WHERE store_slug = ?').get(slug);
        if (config?.kill_switch) continue;
        recheckNoClickRows(db, slug);
      } catch (err) {
        console.error(`[tracking-recheck] failed for ${slug}:`, err?.message || err);
      }
    }
  }

  const timer = setInterval(tick, INTERVAL_MS);
  timer.unref?.();
  return { stop() { clearInterval(timer); } };
}
