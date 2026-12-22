// R84: one evaluator for an order → Google upload row, shared by the webhook,
// the backfill and the repair. Decides click ID, Google evidence, consent, hashes
// and status. No network calls. readOnly = true never writes (repair dry run).
import {
  captureFromOrder, buildOrderCandidates, pickBestClick, buildUserDataHashes, resolveConsent,
  orderNetValue, onlineStoreSkipReason, isShopAppReason, hashEmail, isPaidLikely,
  extractCartItems, extractNewCustomer, isValidClickId, orderConsentChoice,
} from './capture.js';
import { mergePixelClick, mergePixelHashes } from './pixel.js';
import { googleEvidence, orderIdentityKeys, findStoredGoogleClick, hasIdentifierHashes, GOOGLE_CLICK_TYPES } from './googleEvidence.js';

const EEA_MARKETS = new Set(['UK', 'DE', 'EU']);

export function isEeaMarket(market) {
  return EEA_MARKETS.has(String(market || '').toUpperCase());
}

// R102: every order with a Google click id (gclid / gbraid / wbraid) is queued for Google
// with consent GRANTED and its hashed email / phone, cart and new-customer flag. Braid-only
// uploads still carry no identifiers (composio.js drops them). Meta keeps its own rules.
export const GOOGLE_CLICK_BASIS = 'google_click';
export const GOOGLE_CLICK_CONSENT = Object.freeze({ ad_user_data: 'GRANTED', ad_personalization: 'GRANTED' });
// R103: every paid order with no Google click but a hashed email / phone is queued as a
// hashed-only upload (organic, direct, Shop app, email, Meta, any channel), consent GRANTED,
// whatever the cookie choice. Google credits only what it can match to an ad. Attribution
// labels are not touched. No click and no hashed identifier → stays no_click_id.
export const GOOGLE_ALL_ORDERS_BASIS = 'all_orders';

// R100 (superseded for Google clicks by R102, kept for the settings API): what to do with a UK/EEA order that has a Google click but no cookie answer.
// 'click_only' (default): upload click id + value only, consent DENIED, no hashed identifiers.
// 'hold': keep it as no_consent. The old upload_without_consent flag maps onto this
// (the API writes both); an explicit decline is never uploaded in either mode.
export const UNANSWERED_MODES = ['hold', 'click_only'];
export function unansweredConsentMode(cfg) {
  const m = String(cfg?.unanswered_consent_mode || '').trim().toLowerCase();
  if (UNANSWERED_MODES.includes(m)) return m;
  return 'click_only';
}
export function storeUnansweredMode(db, slug) {
  if (!db || !slug) return 'click_only';
  try {
    return unansweredConsentMode(db.prepare('SELECT unanswered_consent_mode, upload_without_consent FROM tracking_config WHERE store_slug = ?').get(slug));
  } catch { return 'click_only'; }
}

// Shopify processedAt → Google 'YYYY-MM-DD HH:MM:SS+ZZ:ZZ' in the ads time zone.
export function toGoogleDateTime(iso, storeTimeZone = 'UTC') {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: storeTimeZone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      timeZoneName: 'longOffset',
    }).formatToParts(d);
    const p = Object.fromEntries(parts.map((pt) => [pt.type, pt.value]));
    const offset = (p.timeZoneName || 'UTC').replace('GMT', '').trim() || '+00:00';
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}${offset}`;
  } catch {
    return String(iso).slice(0, 19).replace('T', ' ') + '+00:00';
  }
}

function orderTimeOf(order, fallback = Date.now()) {
  const t = new Date(order?.processedAt || order?.createdAt || '').getTime();
  return Number.isNaN(t) ? fallback : t;
}

/**
 * Channel check with the R84 Shop-app rule: a Shop-app order is kept when it carries
 * a Google click / paid params, or when DB evidence (stored click) exists.
 * Returns { reason, evidence, shopApp } (reason null = track it).
 * R103: evaluateOrder no longer skips a Shop-app order here (it is kept with { shopApp: true }
 * and skipped later only when it has neither a click nor a hashed email / phone).
 */
export function googleSkipReason(db, store, order, pixelRow = null) {
  const reason = onlineStoreSkipReason(order, { allowShopWithGoogle: true });
  if (!reason || !isShopAppReason(reason)) return { reason, evidence: null, shopApp: false };
  const ev = db ? googleEvidence(db, store, order, pixelRow) : null;
  if (ev?.strong) return { reason: null, evidence: ev, shopApp: false };
  return { reason, evidence: null, shopApp: true };
}

/**
 * Evaluate one Shopify order for a Google conversion row.
 * Returns { result: 'skipped'|'too_old'|'ok', reason, orderId, status, evidence, fields, pixelRow }.
 * `fields` maps 1:1 to tracking_upload_queue columns.
 */
export function evaluateOrder(db, store, order, { now = Date.now(), readOnly = false, tooOldCheck = null } = {}) {
  const orderId = String(order?.id || '').replace(/\D/g, '');
  if (!orderId) return { result: 'skipped', reason: 'missing_order_id', orderId: '' };

  const { reason: skip, shopApp } = googleSkipReason(db, store, order);
  // R103: a Shop-app order without Google evidence is kept for now (decided below).
  if (skip && !shopApp) return { result: 'skipped', reason: skip, orderId };

  const { value, currency } = orderNetValue(order);
  if (value <= 0) return { result: 'skipped', reason: 'zero_value', orderId };

  const orderTimeMs = orderTimeOf(order, now);
  const capture = captureFromOrder(order);
  if (tooOldCheck && capture.click_id && tooOldCheck(order, capture, now)) return { result: 'too_old', reason: 'too_old', orderId };

  const orderEmail = order?.customer?.email || order?.email || order?.webhookEmail || '';
  const emailHash = orderEmail ? hashEmail(orderEmail) : '';
  const pixelMerge = mergePixelClick(db, store, order, capture, { hashedEmail: emailHash, readOnly });
  const pixelRow = pixelMerge?.pixelRow || null;

  const allCandidates = [...buildOrderCandidates(order)];
  if (pixelMerge?.candidates) allCandidates.push(...pixelMerge.candidates);
  const pick = pickBestClick(allCandidates, orderTimeMs);
  if (pick.click_id && (!capture.click_id || pick.click_ts > (capture.click_ts || 0))) {
    Object.assign(capture, {
      click_id: pick.click_id, click_id_type: pick.click_id_type, click_source: pick.click_source,
      click_ts: pick.click_ts, sources_agreeing: pick.sources_agreeing,
      first_click_id: pick.first_click_id, first_click_ts: pick.first_click_ts,
    });
  }
  if (tooOldCheck && capture.click_id && tooOldCheck(order, capture, now)) return { result: 'too_old', reason: 'too_old', orderId };

  const extraSources = [];
  // Length / charset validation stays on for uploads: a malformed braid is never queued.
  if (capture.click_id && (!isValidClickId(capture.click_id) || !GOOGLE_CLICK_TYPES.includes(capture.click_id_type))) {
    extraSources.push('invalid_click_id');
    Object.assign(capture, { click_id: '', click_id_type: '', click_source: '', click_ts: 0 });
  }

  // 90-day recovery: an earlier Google click for this visitor / customer / email / phone.
  let evidence = null;
  if (!capture.click_id) {
    const stored = findStoredGoogleClick(db, store.slug, { ...orderIdentityKeys(store, order, pixelRow), orderTs: orderTimeMs });
    if (stored) {
      Object.assign(capture, { click_id: stored.id, click_id_type: stored.type, click_source: 'stored_click', click_ts: stored.ts });
      capture.sources_agreeing = ['stored_click'];
      evidence = { kind: 'stored_click', strong: true, click: stored };
    }
  }
  if (capture.click_id && !evidence) evidence = { kind: 'click_id', strong: true };
  if (!evidence) evidence = googleEvidence(db, store, order, pixelRow, { orderTs: orderTimeMs });

  const market = String(store?.market || '').toUpperCase();
  const pixelConsent = pixelMerge?.pixelConsent || null;
  const choice = orderConsentChoice(order, pixelRow);
  const consent = resolveConsent(order, market, pixelConsent, {
    cookieSeen: pixelRow?.cookie_seen || '', decision: choice.decision, decisionSource: choice.source,
  });
  const storeCountry = market === 'UK' ? 'GB' : market;
  // R102: a Google-click order is always sent to Google with the full data we have,
  // whatever the cookie choice (granted, unanswered, declined, US opt-out / GPC).
  // R103: the same for an order with no click: hashed email / phone, consent GRANTED.
  // The shopper's choice is still recorded in consent_decision / consent_source.
  const googleClick = Boolean(capture.click_id);
  const sendConsent = GOOGLE_CLICK_CONSENT;
  let userDataHash = buildUserDataHashes(order, sendConsent, storeCountry);
  if (pixelRow) userDataHash = mergePixelHashes(userDataHash, pixelRow);
  const hasIds = hasIdentifierHashes(userDataHash);

  // R103: a Shop-app order is skipped only when there is nothing to send (no click, no hash).
  if (shopApp && !googleClick && !hasIds) return { result: 'skipped', reason: skip, orderId };

  let status;
  let statusReason = '';
  if (googleClick) {
    status = 'queued';
  } else if (hasIds) {
    // R103: no click → hashed-only enhanced conversion, any channel, with or without evidence.
    status = 'queued';
  } else {
    // Nothing to match on: no click and no hashed email / phone. Never invent identifiers.
    status = 'no_click_id';
    statusReason = evidence ? 'no_identifiers' : 'no_evidence';
  }

  const sources = [...(capture.sources_agreeing || []), ...extraSources];
  if (evidence) sources.push(`evidence:${evidence.kind}`);
  if (!googleClick && status === 'queued') sources.push('hashed_only');
  if (shopApp) sources.push('shop_app');
  const paidLikely = isPaidLikely(order, capture, pixelRow?.landing_params || '') ? 1 : 0;
  const cartItems = extractCartItems(order);

  return {
    result: 'ok',
    orderId,
    status,
    reason: statusReason,
    evidence,
    pixelRow,
    // R103: a Shop-app order kept only for the Google upload. Attribution / Meta skip it as before.
    shopApp: Boolean(shopApp),
    fields: {
      order_name: order?.name || '',
      click_id_type: capture.click_id_type || '',
      click_id: capture.click_id || '',
      click_source: capture.click_source || '',
      conversion_time: toGoogleDateTime(order?.processedAt, store?.ads_time_zone || 'UTC'),
      value,
      currency,
      consent_ad_user_data: sendConsent.ad_user_data,
      consent_ad_personalization: sendConsent.ad_personalization,
      user_data_hash_json: userDataHash,
      status,
      click_ts: capture.click_ts ? String(capture.click_ts) : '',
      capture_sources: JSON.stringify(sources),
      first_click_id: capture.first_click_id || '',
      first_click_ts: capture.first_click_ts ? String(capture.first_click_ts) : '',
      consent_basis: googleClick ? GOOGLE_CLICK_BASIS : (status === 'queued' ? GOOGLE_ALL_ORDERS_BASIS : (consent.consent_basis || '')),
      consent_decision: consent.decision || '',
      consent_source: consent.decision_source || '',
      order_created_at: order?.processedAt || order?.createdAt || '',
      paid_likely: paidLikely,
      recheck_until: (status === 'no_click_id' || status === 'no_consent')
        ? new Date(orderTimeMs + 72 * 3600_000).toISOString() : '',
      cart_json: cartItems.length ? JSON.stringify(cartItems) : '',
      new_customer: extractNewCustomer(order),
    },
  };
}

const FIELD_COLUMNS = [
  'order_name', 'click_id_type', 'click_id', 'click_source', 'conversion_time', 'value', 'currency',
  'consent_ad_user_data', 'consent_ad_personalization', 'user_data_hash_json', 'status',
  'click_ts', 'capture_sources', 'first_click_id', 'first_click_ts', 'consent_basis',
  'order_created_at', 'paid_likely', 'recheck_until', 'cart_json', 'new_customer',
  'consent_decision', 'consent_source',
];

// Insert a new conversion row from an evaluation.
export function insertEvaluation(db, store, ev, { webhookId = null, nowIso = new Date().toISOString() } = {}) {
  const cols = ['store_slug', 'order_id', 'event_type', ...FIELD_COLUMNS, 'webhook_id', 'created_at', 'updated_at'];
  const vals = [store.slug, ev.orderId, 'conversion', ...FIELD_COLUMNS.map((c) => ev.fields[c]), webhookId, nowIso, nowIso];
  db.prepare(`INSERT INTO tracking_upload_queue (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...vals);
}

// Re-write an existing (never accepted) conversion row in place: reset retries + fallback.
export function updateEvaluation(db, store, ev, { nowIso = new Date().toISOString() } = {}) {
  const sets = FIELD_COLUMNS.filter((c) => c !== 'order_name' || ev.fields.order_name).map((c) => `${c} = ?`);
  const vals = FIELD_COLUMNS.filter((c) => c !== 'order_name' || ev.fields.order_name).map((c) => ev.fields[c]);
  return db.prepare(
    `UPDATE tracking_upload_queue SET ${sets.join(', ')}, error = '', retries = 0, next_retry_at = '',
       fallback_done = 0, google_response = '', updated_at = ?
     WHERE store_slug = ? AND order_id = ? AND event_type = 'conversion' AND status != 'accepted'`,
  ).run(...vals, nowIso, store.slug, ev.orderId);
}
