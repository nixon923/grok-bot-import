// Re-check no_click_id / no_consent rows from local DB only (no Shopify/Google calls).
// Runs (a) when a checkout_completed pixel post arrives, and (b) every 15 min.
import { buildOrderCandidates, pickBestClick, hashEmail, isPaidLikely, resolveConsent, orderConsentChoice, normalizeConsentDecision } from './capture.js';
import { mergePixelClick, mergePixelHashes, latestClickForClient, latestClickForEmail, findPixelEvent } from './pixel.js';
import { findStoredGoogleClick, hasIdentifierHashes } from './googleEvidence.js';
import { trackingSlugs } from './schedule.js';
import { isEeaMarket, storeUnansweredMode, GOOGLE_CLICK_BASIS, GOOGLE_ALL_ORDERS_BASIS } from './ingest.js';

/**
 * R100: may this held / no-click row be queued, and with which consent? Uses the row's stored
 * choice plus the latest pixel row (consent can arrive after the order). Never allows a decline.
 * Returns { allow, clickOnly, granted, consent, decision, source }.
 */
export function recheckConsentGate(db, row, store, pixelRow) {
  const market = String(store?.market || '').toUpperCase();
  const eea = isEeaMarket(market);
  const stored = normalizeConsentDecision(row.consent_decision);
  const fromPixel = orderConsentChoice(null, pixelRow);
  let decision = stored;
  let source = row.consent_source || '';
  if (stored === 'declined' || fromPixel.decision === 'declined') {
    decision = 'declined';
    source = stored === 'declined' ? source : fromPixel.source;
  } else if (fromPixel.decision === 'granted' || (!stored && fromPixel.decision)) {
    decision = fromPixel.decision;
    source = fromPixel.source;
  }
  const pixelConsent = pixelRow?.consent_ad_user_data
    ? { ad_user_data: pixelRow.consent_ad_user_data, ad_personalization: pixelRow.consent_ad_personalization || pixelRow.consent_ad_user_data }
    : (row.consent_ad_user_data === 'GRANTED' || row.consent_ad_user_data === 'DENIED'
      ? { ad_user_data: row.consent_ad_user_data, ad_personalization: row.consent_ad_personalization || row.consent_ad_user_data } : null);
  const consent = resolveConsent(null, market, pixelConsent, { cookieSeen: pixelRow?.cookie_seen || '', decision, decisionSource: source });
  if (consent.decision === 'declined') return { allow: false, clickOnly: false, granted: false, consent, decision: 'declined', source: consent.decision_source };
  if (consent.ad_user_data === 'GRANTED') return { allow: true, clickOnly: false, granted: true, consent, decision: consent.decision, source: consent.decision_source };
  if (eea && consent.consent_basis === 'none') {
    const clickOnly = storeUnansweredMode(db, store.slug) === 'click_only';
    return { allow: clickOnly, clickOnly, granted: false, consent, decision: consent.decision || 'unanswered', source: consent.decision_source };
  }
  // Non-EEA, no decline: unchanged (queued with whatever consent was resolved).
  return { allow: true, clickOnly: false, granted: false, consent, decision: consent.decision, source: consent.decision_source };
}

/**
 * R102: a row with (or about to get) a Google click is queued whatever the cookie choice,
 * with consent GRANTED and its identifiers. The shopper's recorded choice is kept.
 */
export function googleClickGate(gate) {
  return {
    allow: true, clickOnly: false, granted: true, google: true,
    consent: { ad_user_data: 'GRANTED', ad_personalization: 'GRANTED', consent_basis: GOOGLE_CLICK_BASIS },
    decision: gate?.decision || '', source: gate?.source || '',
  };
}

/**
 * R103: a row with no Google click but a hashed email / phone is queued hashed-only, any
 * channel, whatever the cookie choice, consent GRANTED. The recorded choice is kept.
 */
export function allOrdersGate(gate) {
  return {
    allow: true, clickOnly: false, granted: true, google: true,
    consent: { ad_user_data: 'GRANTED', ad_personalization: 'GRANTED', consent_basis: GOOGLE_ALL_ORDERS_BASIS },
    decision: gate?.decision || '', source: gate?.source || '',
  };
}

// Write a promotion: status queued + the consent the gate resolved (click-only rows carry no identifiers).
function promote(db, row, gate, setSql = '', setVals = []) {
  const now = new Date().toISOString();
  let hashes = row.user_data_hash_json || '{}';
  if (gate.clickOnly || gate.consent.ad_user_data === 'DENIED') hashes = '{}';
  const basis = gate.clickOnly ? 'click_only' : (gate.consent.consent_basis || row.consent_basis || '');
  db.prepare(
    `UPDATE tracking_upload_queue SET ${setSql ? `${setSql}, ` : ''}
       status='queued', error='', retries=0, next_retry_at='',
       consent_ad_user_data=?, consent_ad_personalization=?, consent_basis=?,
       consent_decision=?, consent_source=?, user_data_hash_json=?,
       cart_json = CASE WHEN ? = 1 THEN '' ELSE cart_json END,
       new_customer = CASE WHEN ? = 1 THEN NULL ELSE new_customer END,
       updated_at=?
     WHERE id=?`,
  ).run(
    ...setVals,
    gate.consent.ad_user_data, gate.consent.ad_personalization, basis,
    gate.decision || '', gate.source || '', hashes,
    gate.clickOnly ? 1 : 0, gate.clickOnly ? 1 : 0, now, row.id,
  );
  return true;
}

// R103: hashed-only for every order with a hashed email / phone (organic, direct, Shop app,
// Meta…), with or without Google evidence, whatever the cookie choice. Nothing to match on → false.
function promoteHashedOnly(db, row, gate) {
  if (row.click_id || !hasIdentifierHashes(row.user_data_hash_json)) return false;
  let sources = [];
  try { sources = JSON.parse(row.capture_sources || '[]'); } catch { sources = []; }
  if (!Array.isArray(sources)) sources = [];
  if (!sources.includes('hashed_only')) sources.push('hashed_only');
  return promote(db, row, allOrdersGate(gate), 'capture_sources=?', [JSON.stringify(sources)]);
}

// Re-merge a single queue row from local DB data.
// Returns true if the row was promoted to 'queued', false otherwise.
export function recheckRow(db, rowIn, store) {
  let row = rowIn;
  if (!row || !store) return false;
  if (row.status !== 'no_click_id' && row.status !== 'no_consent') return false;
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

  // R100 consent rule — R102: it only still applies to hashed-only rows (no Google click).
  const gate = recheckConsentGate(db, row, store, pixelRow);
  const clickGate = googleClickGate(gate);
  // Fill identifiers from the pixel (held rows were stored without them).
  if (pixelRow) row = { ...row, user_data_hash_json: mergePixelHashes(row.user_data_hash_json || '{}', pixelRow) };
  // R102: a held row that already has its Google click is queued with full data.
  if (row.click_id) return promote(db, row, clickGate);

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
            return promote(db, row, clickGate,
              `click_id_type=?, click_id=?, click_source='identity', click_ts=?, capture_sources=?`,
              [attr.last_paid_click_type, attr.last_paid_click_id,
                attr.last_paid_ts ? String(attr.last_paid_ts) : '', JSON.stringify(['identity'])]);
          }
        }
      }
    } catch { /* attribution lookup failure — fall through */ }

    // R84: 90-day stored Google click for this visitor / customer / email / phone.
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
    if (stored) {
      let sources = [];
      try { sources = JSON.parse(row.capture_sources || '[]'); } catch { sources = []; }
      if (!Array.isArray(sources)) sources = [];
      sources = [...sources.filter((x) => !String(x).startsWith('evidence:')), 'stored_click', 'evidence:stored_click'];
      return promote(db, row, clickGate,
        `click_id_type=?, click_id=?, click_source='stored_click', click_ts=?, capture_sources=?`,
        [stored.type, stored.id, String(stored.ts || ''), JSON.stringify(sources)]);
    }

    return promoteHashedOnly(db, row, gate);
  }

  const orderTimeMs = row.order_created_at ? new Date(row.order_created_at).getTime() : Date.now();
  const pick = pickBestClick(candidates, orderTimeMs);
  if (!pick.click_id) return promoteHashedOnly(db, row, gate);

  return promote(db, row, clickGate,
    `click_id_type=?, click_id=?, click_source=?, click_ts=?, capture_sources=?, first_click_id=?, first_click_ts=?`,
    [pick.click_id_type, pick.click_id, pick.click_source, pick.click_ts ? String(pick.click_ts) : '',
      JSON.stringify(pick.sources_agreeing || []), pick.first_click_id || '', pick.first_click_ts ? String(pick.first_click_ts) : '']);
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
