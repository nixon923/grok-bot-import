// Shopify webhook handling for server-side tracking.
// HMAC verification, deduplication, and queue ingestion.
// Registers webhooks via Shopify Admin REST API.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { shopifyAdminFetch } from '../shopifyAuth.js';
import { SHOPIFY_API_VERSION } from '../shopifyVersion.js';
import { getStore } from '../db.js';
import { captureFromOrder, buildOrderCandidates, pickBestClick, buildUserDataHashes, resolveConsent, orderNetValue, orderRestatementValue, onlineStoreSkipReason, hashEmail, isPaidLikely, parseClickIds, extractCartItems, extractNewCustomer } from './capture.js';
import { mergePixelClick, mergePixelHashes } from './pixel.js';

const WEBHOOK_TOPICS = ['orders/paid', 'refunds/create', 'orders/cancelled'];
// write_orders dropped — only read_orders required.
export const REQUIRED_SCOPES = ['read_orders'];

// HMAC-SHA256 of raw request body. Returns true if signature matches.
export function verifyHmac(rawBody, signatureHeader, secret) {
  if (!rawBody || !signatureHeader || !secret) return false;
  const expected = createHmac('sha256', secret)
    .update(typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8'))
    .digest('base64');
  try {
    return timingSafeEqual(Buffer.from(signatureHeader), Buffer.from(expected));
  } catch {
    return false;
  }
}

// Fetch full order detail from Shopify (includes customerJourneySummary, customer, etc.)
const FULL_ORDER_QUERY = `
query OrderDetail($id: ID!) {
  order(id: $id) {
    id
    name
    processedAt
    test
    cancelledAt
    displayFinancialStatus
    currencyCode
    taxesIncluded
    customerAcceptsMarketing
    sourceName
    app { name }
    currentSubtotalPriceSet { shopMoney { amount currencyCode } }
    currentTotalTaxSet       { shopMoney { amount } }
    customAttributes { key value }
    customerJourneySummary {
      firstVisit { landingPage occurredAt utmParameters { source medium campaign } }
      lastVisit  { landingPage occurredAt utmParameters { source medium campaign } }
    }
    lineItems(first: 50) {
      nodes {
        quantity
        sku
        discountedTotalSet { shopMoney { amount } }
        taxLines { priceSet { shopMoney { amount } } }
        product { legacyResourceId }
        variant { legacyResourceId }
      }
    }
    customer {
      email phone firstName lastName
      numberOfOrders
      emailMarketingConsent { marketingState }
      smsMarketingConsent   { marketingState }
      defaultAddress { country zip }
    }
    refunds(first: 50) {
      id
      createdAt
      refundLineItems(first: 100) {
        nodes {
          subtotalSet          { shopMoney { amount } }
          totalTaxSet          { shopMoney { amount } }
        }
      }
      refundShippingLines(first: 10) {
        nodes {
          subtotalAmountSet    { shopMoney { amount } }
          taxAmountSet         { shopMoney { amount } }
        }
      }
    }
  }
}`;

async function fetchOrderDetail(db, store, shopifyOrderId, fetchImpl = fetch) {
  const domain = String(store.shopify_domain || '').trim();
  if (!domain) return null;
  const url = `https://${domain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;

  const res = await shopifyAdminFetch(db, store, url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: FULL_ORDER_QUERY, variables: { id: `gid://shopify/Order/${shopifyOrderId}` } }),
  }, { fetchImpl });

  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.errors?.length) {
    console.warn(`[tracking] order detail fetch failed ${store?.slug}/${shopifyOrderId}: ${res.status} ${(json.errors || []).map((e) => e.message).join('; ').slice(0, 300)}`);
    return null;
  }
  return json.data?.order || null;
}

// Convert Shopify processedAt ISO string to Google Ads conversion_date_time format.
// Google requires 'YYYY-MM-DD HH:MM:SS+ZZ:ZZ' with timezone.
function toGoogleDateTime(iso, storeTimeZone = 'UTC') {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    const tz = storeTimeZone || 'UTC';
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      timeZoneName: 'longOffset',
    }).formatToParts(d);
    const p = Object.fromEntries(parts.map((pt) => [pt.type, pt.value]));
    // e.g. '2024-01-15 14:30:00+00:00'
    const offset = (p.timeZoneName || 'UTC').replace('GMT', '').trim() || '+00:00';
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}${offset}`;
  } catch {
    return iso.slice(0, 19).replace('T', ' ') + '+00:00';
  }
}

function getStoreMarket(store) {
  return String(store?.market || '').toUpperCase();
}

function logTrackingSkip(slug, orderId, reason) {
  console.warn(`[tracking] skipped ${slug || 'unknown'}/${orderId || 'unknown'}: ${reason}`);
}

// Enqueue a conversion for an orders/paid event.
// Returns 'queued', 'no_click_id', 'skipped' (dup/filtered), or throws.
export async function processOrderPaid(db, store, webhookOrder, webhookRowId, { fetchImpl } = {}) {
  const orderId = String(webhookOrder.id || '').replace(/\D/g, '') || String(webhookOrder.id || '');
  if (!orderId) {
    logTrackingSkip(store?.slug, '', 'missing_order_id');
    return 'skipped';
  }

  // R68: Meta CAPI — ingest before Google idempotency check (each in try/catch)
  try {
    const { ingestMetaOrder } = await import('./metaCapi.js');
    const { findPixelEvent } = await import('./pixel.js');
    const pixelRow = findPixelEvent(db, store.slug, '', orderId);
    ingestMetaOrder(db, store, webhookOrder, { pixelRow, source: 'webhook' });
  } catch (metaErr) {
    console.warn(`[tracking] meta ingest failed ${store?.slug}/${orderId}:`, metaErr?.message);
  }
  try {
    const { runMetaQueue } = await import('./metaCapi.js');
    await runMetaQueue(db, store.slug, { fetchImpl });
  } catch (metaQErr) {
    console.warn(`[tracking] meta queue failed ${store?.slug}:`, metaQErr?.message);
  }

  // Check idempotency: already queued this conversion?
  const existing = db.prepare(
    `SELECT id, status FROM tracking_upload_queue WHERE store_slug = ? AND order_id = ? AND event_type = 'conversion'`,
  ).get(store.slug, orderId);
  if (existing && existing.status !== 'rejected') {
    logTrackingSkip(store.slug, orderId, `already_queued:${existing.status}`);
    return 'skipped';
  }

  // Fetch full order detail (need customerJourneySummary etc.)
  const order = await fetchOrderDetail(db, store, orderId, fetchImpl);
  if (!order) {
    logTrackingSkip(store.slug, orderId, 'order_detail_fetch_failed');
    return 'skipped';
  }
  // Pass REST webhook fields to the order object for capture
  if (!order.checkoutToken && webhookOrder.checkout_token) order.checkoutToken = String(webhookOrder.checkout_token);
  if (!order.landingSite && webhookOrder.landing_site) order.landingSite = String(webhookOrder.landing_site);
  if (!order.referringSite && webhookOrder.referring_site) order.referringSite = String(webhookOrder.referring_site);
  if (!order.cartToken && webhookOrder.cart_token) order.cartToken = String(webhookOrder.cart_token);
  if (!order.noteAttributes && webhookOrder.note_attributes) order.noteAttributes = webhookOrder.note_attributes;
  if (!order.webhookEmail && webhookOrder.email) order.webhookEmail = String(webhookOrder.email);
  if (!order.webhookPhone && webhookOrder.phone) order.webhookPhone = String(webhookOrder.phone);
  if (!order.webhookSourceName && webhookOrder.source_name) order.webhookSourceName = String(webhookOrder.source_name);
  const channelReason = onlineStoreSkipReason(order);
  if (channelReason) {
    logTrackingSkip(store.slug, orderId, channelReason);
    return 'skipped';
  }
  if (order.test) {
    logTrackingSkip(store.slug, orderId, 'test_order');
    return 'skipped';
  }

  const { value, currency } = orderNetValue(order);
  if (value <= 0) {
    logTrackingSkip(store.slug, orderId, 'zero_value');
    return 'skipped';
  }

  // Build the full candidate list from all sources
  const orderCandidates = buildOrderCandidates(order);
  const orderTimeMs = order.processedAt ? new Date(order.processedAt).getTime() : Date.now();
  const market = getStoreMarket(store);

  // Hash the order email for pixel email lookup
  const orderEmail = order?.customer?.email || order?.webhookEmail || '';
  const emailHash = orderEmail ? hashEmail(orderEmail) : '';

  // Merge pixel click (extended join: order_id → checkout_token → cart_token → email)
  const capture = captureFromOrder(order);
  const pixelMerge = mergePixelClick(db, store, order, capture, { hashedEmail: emailHash });

  // Combine all candidates: order sources + pixel sources
  const allCandidates = [...orderCandidates];
  if (pixelMerge?.candidates) allCandidates.push(...pixelMerge.candidates);
  // Add pixel email lookup as last resort
  if (pixelMerge?.pixelRow?.click_id && !allCandidates.some(c => c.source === 'pixel_email')) {
    // pixel_order already added above
  }

  const pick = pickBestClick(allCandidates, orderTimeMs);
  // Use the pick if it's better than captureFromOrder's result
  if (pick.click_id && (!capture.click_id || pick.click_ts > (capture.click_ts || 0))) {
    capture.click_id = pick.click_id;
    capture.click_id_type = pick.click_id_type;
    capture.click_source = pick.click_source;
    capture.click_ts = pick.click_ts;
    capture.sources_agreeing = pick.sources_agreeing;
    capture.first_click_id = pick.first_click_id;
    capture.first_click_ts = pick.first_click_ts;
  }

  const pixelConsent = pixelMerge?.pixelConsent || null;
  const cookieSeen = pixelMerge?.pixelRow?.cookie_seen || '';
  const consent = resolveConsent(order, market, pixelConsent, { cookieSeen });
  const storeCountry = market === 'UK' ? 'GB' : market;
  let userDataHash = buildUserDataHashes(order, consent, storeCountry);
  // Drop hashes for DENIED rows
  if (consent.ad_user_data === 'DENIED') userDataHash = '{}';
  if (pixelMerge?.pixelRow && consent.ad_user_data !== 'DENIED') {
    userDataHash = mergePixelHashes(userDataHash, pixelMerge.pixelRow);
  }
  const conversionTime = toGoogleDateTime(order.processedAt, store.ads_time_zone || 'UTC');
  const consentBasis = consent.consent_basis || '';

  // Determine paid_likely and landing_params from pixel row
  const pixelLandingParams = pixelMerge?.pixelRow?.landing_params || '';
  const paidLikely = isPaidLikely(order, capture, pixelLandingParams) ? 1 : 0;
  const orderCreatedAt = order.processedAt || order.createdAt || '';
  const recheckUntil = new Date(orderTimeMs + 72 * 3600_000).toISOString();

  // Determine status: UK + no consent evidence → no_consent (not uploaded)
  let status;
  if (capture.click_id) {
    const isEea = market === 'UK' || market === 'DE' || market === 'EU';
    if (isEea && consent.consent_basis === 'none') {
      status = 'no_consent';
    } else {
      status = 'queued';
    }
  } else {
    // R57 §6: hashed_only_fallback — queue click-less orders when user hashes exist
    const hasHashes = userDataHash !== '{}' && Object.keys(JSON.parse(userDataHash || '{}')).length > 0;
    const trackingCfg = db.prepare('SELECT hashed_only_fallback FROM tracking_config WHERE store_slug = ?').get(store.slug);
    if (hasHashes && trackingCfg?.hashed_only_fallback) {
      status = 'queued';
    } else {
      status = 'no_click_id';
    }
  }
  const now = new Date().toISOString();

  const captureSources = JSON.stringify(capture.sources_agreeing || []);
  const clickTsStr = capture.click_ts ? String(capture.click_ts) : '';
  const firstClickId = capture.first_click_id || '';
  const firstClickTs = capture.first_click_ts ? String(capture.first_click_ts) : '';

  // R57: cart items and customer type
  const cartItems = extractCartItems(order);
  const cartJson = cartItems.length ? JSON.stringify(cartItems) : '';
  const newCustomer = extractNewCustomer(order);

  if (existing) {
    db.prepare(
      `UPDATE tracking_upload_queue SET
         click_id_type=?, click_id=?, click_source=?, conversion_time=?,
         value=?, currency=?, consent_ad_user_data=?, consent_ad_personalization=?,
         user_data_hash_json=?, status=?, error='', retries=0, next_retry_at='',
         click_ts=?, capture_sources=?, first_click_id=?, first_click_ts=?,
         consent_basis=?, order_created_at=?, paid_likely=?, recheck_until=?,
         cart_json=?, new_customer=?, updated_at=?
       WHERE store_slug=? AND order_id=? AND event_type='conversion'`,
    ).run(
      capture.click_id_type, capture.click_id, capture.click_source, conversionTime,
      value, currency, consent.ad_user_data, consent.ad_personalization,
      userDataHash, status,
      clickTsStr, captureSources, firstClickId, firstClickTs,
      consentBasis, orderCreatedAt, paidLikely,
      (status === 'no_click_id' || status === 'no_consent') ? recheckUntil : '',
      cartJson, newCustomer,
      now, store.slug, orderId,
    );
  } else {
    db.prepare(
      `INSERT INTO tracking_upload_queue
         (store_slug, order_id, order_name, event_type, click_id_type, click_id, click_source,
          conversion_time, value, currency, consent_ad_user_data, consent_ad_personalization,
          user_data_hash_json, status, webhook_id,
          click_ts, capture_sources, first_click_id, first_click_ts,
          consent_basis, order_created_at, paid_likely, recheck_until,
          cart_json, new_customer,
          created_at, updated_at)
       VALUES (?,?,?,'conversion',?,?,?,?,?,?,?,?,?,?,?, ?,?,?,?, ?,?,?,?, ?,?, ?,?)`,
    ).run(
      store.slug, orderId, order.name || '',
      capture.click_id_type, capture.click_id, capture.click_source,
      conversionTime, value, currency,
      consent.ad_user_data, consent.ad_personalization, userDataHash,
      status, webhookRowId,
      clickTsStr, captureSources, firstClickId, firstClickTs,
      consentBasis, orderCreatedAt, paidLikely,
      (status === 'no_click_id' || status === 'no_consent') ? recheckUntil : '',
      cartJson, newCustomer,
      now, now,
    );
  }

  // R68: Attribution (try/catch — never blocks Google path)
  let attrResult = null;
  try {
    const { attributeAndStore } = await import('./attribution.js');
    const pixelMergeRow = pixelMerge?.pixelRow || null;
    attrResult = attributeAndStore(db, store, order, { pixelRow: pixelMergeRow });
  } catch (attrErr) {
    console.warn(`[tracking] attribution failed ${store?.slug}/${orderId}:`, attrErr?.message);
  }

  // R68 D1: Returning-customer recovery via identity
  if (attrResult && !capture.click_id && attrResult.last_paid_channel === 'google' && attrResult.last_paid_click_id) {
    const googleTypes = new Set(['gclid', 'gbraid', 'wbraid']);
    if (googleTypes.has(attrResult.last_paid_click_type)) {
      // Check click is not too old
      const { isClickTooOld } = await import('./backfill.js');
      const fakeCapture = { click_source: 'identity' };
      const fakeOrder = { processedAt: order.processedAt || '', createdAt: order.createdAt || '' };
      // Use the click timestamp for age check
      const clickAge = attrResult.last_paid_ts ? (Date.now() - attrResult.last_paid_ts) : 0;
      if (clickAge < 90 * 86_400_000) {
        // Consent still applies
        const isEea2 = market === 'UK' || market === 'DE' || market === 'EU';
        if (!(isEea2 && consent.consent_basis === 'none')) {
          const recoveryNow = new Date().toISOString();
          const recoveryClickTs = attrResult.last_paid_ts ? String(attrResult.last_paid_ts) : '';
          const newSources = JSON.stringify([...(capture.sources_agreeing || []), 'identity']);
          db.prepare(
            `UPDATE tracking_upload_queue SET
               click_id_type=?, click_id=?, click_source=?, click_ts=?,
               capture_sources=?, status='queued', error='', retries=0, next_retry_at='',
               updated_at=?
             WHERE store_slug=? AND order_id=? AND event_type='conversion'
               AND status IN ('no_click_id')`,
          ).run(
            attrResult.last_paid_click_type, attrResult.last_paid_click_id, 'identity', recoveryClickTs,
            newSources, recoveryNow, store.slug, orderId,
          );
        }
      }
    }
  }

  // R68 D2: Google upload scope — attributed_only
  if (attrResult && capture.click_id && status === 'queued') {
    const trackingCfg2 = db.prepare('SELECT google_upload_scope FROM tracking_config WHERE store_slug = ?').get(store.slug);
    if (trackingCfg2?.google_upload_scope === 'attributed_only' && attrResult.last_paid_channel === 'meta') {
      db.prepare(
        `UPDATE tracking_upload_queue SET status='other_channel', updated_at=?
         WHERE store_slug=? AND order_id=? AND event_type='conversion' AND status='queued'`,
      ).run(new Date().toISOString(), store.slug, orderId);
      status = 'other_channel';
    }
  }

  if (webhookRowId) {
    db.prepare('UPDATE tracking_webhooks SET processed = 1 WHERE id = ?').run(webhookRowId);
  }

  return status;
}

// Enqueue an adjustment for a refund event.
// Full refund → RETRACTION; partial refund → RESTATEMENT.
// Idempotency is per (store_slug, refund_id, event_type).
export async function processRefund(db, store, webhookOrder, refundData, webhookRowId, { fetchImpl } = {}) {
  const orderId = String(webhookOrder.id || '').replace(/\D/g, '') || String(webhookOrder.id || '');
  if (!orderId) return 'skipped';

  // Only adjust if we have a conversion upload for this order (any status — for refund log).
  const conversion = db.prepare(
    `SELECT id, value, status, click_id FROM tracking_upload_queue
     WHERE store_slug = ? AND order_id = ? AND event_type = 'conversion'`,
  ).get(store.slug, orderId);
  if (!conversion) return 'skipped'; // no conversion to adjust

  // R57: Record refund in tracking_refund_log BEFORE the accepted-only gate.
  // This ensures server ROAS accounts for all refunds, not just those with accepted uploads.
  const refundId = String(refundData?.id || '').replace(/\D/g, '') || String(refundData?.id || '');
  if (refundId && conversion.click_id) {
    try {
      // Fetch order to compute accurate refund amount
      let refundAmount = 0;
      let refundOrder = null;
      try {
        refundOrder = await fetchOrderDetail(db, store, orderId, fetchImpl);
      } catch { /* fallback below */ }

      if (refundOrder) {
        const taxesIncl = Boolean(refundOrder.taxesIncluded);
        const refundList = Array.isArray(refundOrder.refunds) ? refundOrder.refunds : (refundOrder.refunds?.nodes ?? []);
        // Find this specific refund
        const thisRefund = refundList.find((r) => String(r.id || '').replace(/\D/g, '') === refundId);
        if (thisRefund) {
          const lines = thisRefund.refundLineItems?.nodes ?? [];
          refundAmount = lines.reduce((s, line) => {
            const sub = parseFloat(line?.subtotalSet?.shopMoney?.amount || 0);
            const tax = parseFloat(line?.totalTaxSet?.shopMoney?.amount || 0);
            return s + (taxesIncl ? sub - tax : sub);
          }, 0);
        }
      }
      if (refundAmount <= 0) {
        // Fallback: sum refund line items from webhook data
        const refundLines = refundData?.refund_line_items || [];
        refundAmount = refundLines.reduce((sum, line) => sum + parseFloat(line?.subtotal || 0), 0);
      }

      const refundedAt = refundData?.created_at || new Date().toISOString();
      db.prepare(
        `INSERT OR IGNORE INTO tracking_refund_log (store_slug, order_id, refund_id, refunded_at, amount, kind)
         VALUES (?, ?, ?, ?, ?, 'refund')`,
      ).run(store.slug, orderId, refundId, refundedAt, Math.max(0, refundAmount));
    } catch (err) {
      console.warn(`[tracking] refund log write failed for ${store.slug}/${orderId}:`, err?.message);
    }
  }

  // Skip adjustment if the conversion row is not accepted.
  if (conversion.status !== 'accepted') return 'skipped';

  // Fetch full order detail to compute accurate restatement value.
  let order;
  try {
    order = await fetchOrderDetail(db, store, orderId, fetchImpl);
  } catch {
    order = null; // Shopify error — use fallback
  }

  // Compute net value after all refunds so far.
  const originalValue = conversion.value;

  // Fallback: original value minus SUM of all existing refund rows for this order
  let newValue;
  let eventType;

  if (order) {
    newValue = orderRestatementValue(order, originalValue);
    eventType = newValue <= 0 ? 'retraction' : 'restatement';
  } else {
    // Fallback: use the LATEST restatement value as the current net, then subtract this refund.
    // The latest restatement.value already represents the net after all prior refunds.
    const latestRestatement = db.prepare(
      `SELECT value FROM tracking_upload_queue
       WHERE store_slug = ? AND order_id = ? AND event_type = 'restatement'
       ORDER BY id DESC LIMIT 1`,
    ).get(store.slug, orderId);
    const currentNet = latestRestatement ? latestRestatement.value : originalValue;
    const refundLines = refundData?.refund_line_items || [];
    const thisRefund = refundLines.reduce((sum, line) => sum + parseFloat(line?.subtotal || 0), 0);
    newValue = Math.max(0, currentNet - thisRefund);
    eventType = newValue <= 0 ? 'retraction' : 'restatement';
  }

  const now = new Date().toISOString();
  const adjustmentTime = toGoogleDateTime(refundData?.created_at || now);

  const market = getStoreMarket(store);
  const consent = order ? resolveConsent(order, market) : { ad_user_data: 'UNSPECIFIED', ad_personalization: 'UNSPECIFIED' };

  // Insert a new row per refund (not upsert) keyed by (store_slug, refund_id, event_type).
  // Skip if this exact refund_id + event_type already has a row.
  if (refundId) {
    const dup = db.prepare(
      `SELECT id FROM tracking_upload_queue WHERE store_slug = ? AND refund_id = ? AND event_type = ?`,
    ).get(store.slug, refundId, eventType);
    if (dup) return 'skipped';
  }

  db.prepare(
    `INSERT INTO tracking_upload_queue
       (store_slug, order_id, order_name, event_type, refund_id, click_id_type, click_id, click_source,
        conversion_time, value, currency, consent_ad_user_data, consent_ad_personalization,
        user_data_hash_json, status, webhook_id, created_at, updated_at)
     SELECT store_slug, order_id, order_name, ?, ?, click_id_type, click_id, click_source,
            ?, ?, currency, ?, ?, user_data_hash_json, 'queued', ?, ?, ?
     FROM tracking_upload_queue WHERE store_slug = ? AND order_id = ? AND event_type = 'conversion'`,
  ).run(
    eventType, refundId || '', adjustmentTime, newValue,
    consent.ad_user_data, consent.ad_personalization,
    webhookRowId, now, now,
    store.slug, orderId,
  );

  if (webhookRowId) {
    db.prepare('UPDATE tracking_webhooks SET processed = 1 WHERE id = ?').run(webhookRowId);
  }

  return eventType;
}

// Enqueue a RETRACTION for a cancelled order.
export async function processOrderCancelled(db, store, webhookOrder, webhookRowId, { fetchImpl } = {}) {
  const orderId = String(webhookOrder.id || '').replace(/\D/g, '') || String(webhookOrder.id || '');
  if (!orderId) return 'skipped';

  const conversion = db.prepare(
    `SELECT id, value, status, click_id FROM tracking_upload_queue WHERE store_slug = ? AND order_id = ? AND event_type = 'conversion'`,
  ).get(store.slug, orderId);
  if (!conversion) return 'skipped';

  // R57: Record cancel in tracking_refund_log BEFORE the accepted-only gate
  if (conversion.click_id) {
    try {
      const cancelledAt = webhookOrder.cancelled_at || webhookOrder.cancelledAt || new Date().toISOString();
      db.prepare(
        `INSERT OR IGNORE INTO tracking_refund_log (store_slug, order_id, refund_id, refunded_at, amount, kind)
         VALUES (?, ?, ?, ?, ?, 'cancel')`,
      ).run(store.slug, orderId, `cancel_${orderId}`, cancelledAt, conversion.value || 0);
    } catch (err) {
      console.warn(`[tracking] refund log cancel write failed for ${store.slug}/${orderId}:`, err?.message);
    }
  }

  if (conversion.status !== 'accepted') return 'skipped';

  const existing = db.prepare(
    `SELECT id, status FROM tracking_upload_queue WHERE store_slug = ? AND order_id = ? AND event_type = 'retraction'`,
  ).get(store.slug, orderId);
  if (existing?.status === 'accepted') return 'skipped';

  const now = new Date().toISOString();
  const cancelledAt = webhookOrder.cancelled_at || webhookOrder.cancelledAt || now;
  const adjustmentTime = toGoogleDateTime(cancelledAt);

  if (existing) {
    db.prepare(
      `UPDATE tracking_upload_queue SET conversion_time=?, status='queued', error='', retries=0, next_retry_at='', updated_at=? WHERE id=?`,
    ).run(adjustmentTime, now, existing.id);
  } else {
    db.prepare(
      `INSERT INTO tracking_upload_queue
         (store_slug, order_id, order_name, event_type, refund_id, click_id_type, click_id, click_source,
          conversion_time, value, currency, consent_ad_user_data, consent_ad_personalization,
          user_data_hash_json, status, webhook_id, created_at, updated_at)
       SELECT store_slug, order_id, order_name, 'retraction', '', click_id_type, click_id, click_source,
              ?, 0, currency, consent_ad_user_data, consent_ad_personalization,
              user_data_hash_json, 'queued', ?, ?, ?
       FROM tracking_upload_queue WHERE store_slug = ? AND order_id = ? AND event_type = 'conversion'`,
    ).run(adjustmentTime, webhookRowId, now, now, store.slug, orderId);
  }

  if (webhookRowId) {
    db.prepare('UPDATE tracking_webhooks SET processed = 1 WHERE id = ?').run(webhookRowId);
  }

  return 'retraction';
}

// Record the incoming webhook and return the dedup row (or null if already seen).
export function recordWebhook(db, slug, topic, webhookId, orderId) {
  if (!webhookId) {
    // No Shopify-Webhook-Id header — still record but no dedup
    const now = new Date().toISOString();
    const result = db.prepare(
      `INSERT INTO tracking_webhooks (store_slug, topic, shopify_webhook_id, order_id, received_at) VALUES (?, ?, ?, ?, ?)`,
    ).run(slug, topic, '', String(orderId || ''), now);
    return db.prepare('SELECT * FROM tracking_webhooks WHERE id = ?').get(result.lastInsertRowid);
  }

  const existing = db.prepare(
    'SELECT * FROM tracking_webhooks WHERE store_slug = ? AND topic = ? AND shopify_webhook_id = ?',
  ).get(slug, topic, String(webhookId));
  if (existing) return null; // duplicate

  const now = new Date().toISOString();
  const result = db.prepare(
    `INSERT OR IGNORE INTO tracking_webhooks (store_slug, topic, shopify_webhook_id, order_id, received_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(slug, topic, String(webhookId), String(orderId || ''), now);

  if (!result.changes) return null; // race condition, already inserted
  return db.prepare('SELECT * FROM tracking_webhooks WHERE id = ?').get(result.lastInsertRowid);
}

// Register or verify webhooks for a store via Shopify Admin REST API.
// Returns { registered: [], existing: [], errors: [] }
export async function registerWebhooksForStore(db, store, callbackBaseUrl, { fetchImpl = fetch } = {}) {
  const domain = String(store?.shopify_domain || '').trim();
  if (!domain) throw new Error('Store Shopify domain is not configured.');
  if (!callbackBaseUrl) throw new Error('TRACKING_BASE_URL is required for webhook registration.');

  const listUrl = `https://${domain}/admin/api/${SHOPIFY_API_VERSION}/webhooks.json?limit=250`;
  const listRes = await shopifyAdminFetch(db, store, listUrl, { method: 'GET' }, { fetchImpl });
  const listJson = await listRes.json().catch(() => ({}));
  const existing = (listJson.webhooks || []).map((wh) => ({ topic: wh.topic, address: wh.address, id: wh.id }));

  const registered = [];
  const errors = [];
  const alreadyExisting = [];

  for (const topic of WEBHOOK_TOPICS) {
    const topicSlug = topic.replace('/', '_');
    const address = `${callbackBaseUrl}/webhooks/tracking/${topicSlug}`;
    const alreadyRegistered = existing.find((wh) => wh.topic === topic && wh.address === address);

    if (alreadyRegistered) {
      alreadyExisting.push({ topic, address, id: alreadyRegistered.id });
      continue;
    }

    try {
      const createUrl = `https://${domain}/admin/api/${SHOPIFY_API_VERSION}/webhooks.json`;
      const createRes = await shopifyAdminFetch(db, store, createUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ webhook: { topic, address, format: 'json' } }),
      }, { fetchImpl });
      const createJson = await createRes.json().catch(() => ({}));
      if (!createRes.ok || !createJson.webhook) {
        errors.push({ topic, error: createJson?.errors?.join(', ') || `HTTP ${createRes.status}` });
      } else {
        registered.push({ topic, address, id: createJson.webhook.id });
      }
    } catch (err) {
      errors.push({ topic, error: String(err?.message || err) });
    }
  }

  return { registered, existing: alreadyExisting, errors };
}

// Read-only: list tracking webhooks already registered for this store. Never creates.
export async function listTrackingWebhooks(db, store, callbackBaseUrl, { fetchImpl = fetch } = {}) {
  const domain = String(store?.shopify_domain || '').trim();
  if (!domain) throw new Error('Store Shopify domain is not configured.');
  const base = String(callbackBaseUrl || '').replace(/\/$/, '');
  if (!base) throw new Error('TRACKING_BASE_URL is required to check webhook registration.');

  const listUrl = `https://${domain}/admin/api/${SHOPIFY_API_VERSION}/webhooks.json?limit=250`;
  const listRes = await shopifyAdminFetch(db, store, listUrl, { method: 'GET' }, { fetchImpl });
  const listJson = await listRes.json().catch(() => ({}));
  if (!listRes.ok) {
    const err = new Error(listJson?.errors?.join?.(', ') || `HTTP ${listRes.status}`);
    err.code = 'SHOPIFY_LIST_FAILED';
    throw err;
  }
  const existing = (listJson.webhooks || []).map((wh) => ({ topic: wh.topic, address: wh.address, id: wh.id }));
  const webhooks = [];
  const missing = [];
  for (const topic of WEBHOOK_TOPICS) {
    const topicSlug = topic.replace('/', '_');
    const address = `${base}/webhooks/tracking/${topicSlug}`;
    const found = existing.find((wh) => wh.topic === topic && wh.address === address);
    if (found) webhooks.push({ topic, address, id: found.id });
    else missing.push({ topic, address });
  }
  return { webhooks, missing, ok: missing.length === 0, expected: [...WEBHOOK_TOPICS] };
}
