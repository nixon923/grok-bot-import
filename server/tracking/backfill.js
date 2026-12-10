// Read-only Shopify backfill: queue past paid orders for tracking.
// Does not upload to Google Ads. runQueue later decides validate-only vs live.
import { getStore } from '../db.js';
import { makeGraphql } from '../ads/shopify.js';
import { captureFromOrder, buildOrderCandidates, pickBestClick, buildUserDataHashes, resolveConsent, orderNetValue, onlineStoreSkipReason, parseClickIds, hashEmail, isPaidLikely, extractCartItems, extractNewCustomer } from './capture.js';
import { mergePixelClick, mergePixelHashes } from './pixel.js';
import { attributeAndStore } from './attribution.js';

export const BACKFILL_MAX_DAYS = 90;
export const BACKFILL_DEFAULT_DAYS = 7;

const BACKFILL_QUERY = `
query TrackingBackfill($cursor: String, $filter: String!) {
  orders(first: 50, after: $cursor, query: $filter) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      name
      processedAt
      createdAt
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
    }
  }
}`;

export function clampBackfillDays(days) {
  const n = Number(days);
  if (!Number.isFinite(n) || n <= 0) return BACKFILL_DEFAULT_DAYS;
  return Math.min(BACKFILL_MAX_DAYS, Math.max(1, Math.floor(n)));
}

export function backfillSinceDate(days, now = new Date()) {
  const window = clampBackfillDays(days);
  const d = new Date(now);
  d.setUTCDate(d.getUTCDate() - window);
  return d.toISOString().slice(0, 10);
}

export function backfillFilter(days, now = new Date()) {
  const since = backfillSinceDate(days, now);
  return `financial_status:paid created_at:>='${since}'`;
}

export function orderNumericId(order) {
  return String(order?.id || '').replace(/\D/g, '') || '';
}

export function clickTimeFromOrder(order, capture) {
  if (capture?.click_source === 'journey') {
    const journey = order?.customerJourneySummary;
    for (const visit of [journey?.firstVisit, journey?.lastVisit]) {
      if (!visit) continue;
      const hit = parseClickIds(visit.landingPage);
      if (hit && visit.occurredAt) {
        const d = new Date(visit.occurredAt);
        if (!Number.isNaN(d.getTime())) return d;
      }
    }
  }
  const fallback = order?.processedAt || order?.createdAt;
  if (!fallback) return null;
  const d = new Date(fallback);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function isClickTooOld(order, capture, now = Date.now(), maxDays = BACKFILL_MAX_DAYS) {
  const clickTime = clickTimeFromOrder(order, capture);
  if (!clickTime) return false;
  return (now - clickTime.getTime()) > maxDays * 86_400_000;
}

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
    const offset = (p.timeZoneName || 'UTC').replace('GMT', '').trim() || '+00:00';
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}${offset}`;
  } catch {
    return '';
  }
}

export function existingConversion(db, slug, orderId) {
  return db.prepare(
    `SELECT id, status FROM tracking_upload_queue WHERE store_slug = ? AND order_id = ? AND event_type = 'conversion'`,
  ).get(slug, orderId) || null;
}

export function ingestBackfillOrder(db, store, order, { now = Date.now() } = {}) {
  const orderId = orderNumericId(order);
  if (!orderId) {
    console.warn(`[tracking] skipped ${store?.slug || 'unknown'}/unknown: missing_order_id`);
    return 'skipped';
  }
  if (existingConversion(db, store.slug, orderId)) return 'already_in_queue';
  const channelReason = onlineStoreSkipReason(order);
  if (channelReason) {
    console.warn(`[tracking] skipped ${store.slug}/${orderId}: ${channelReason}`);
    return 'skipped';
  }
  const { value, currency } = orderNetValue(order);
  if (value <= 0) {
    console.warn(`[tracking] skipped ${store.slug}/${orderId}: zero_value`);
    return 'skipped';
  }

  // Build full candidate list and use pickBestClick
  const orderCandidates = buildOrderCandidates(order);
  const orderTimeMs = order.processedAt ? new Date(order.processedAt).getTime() : now;
  const capture = captureFromOrder(order);
  if (capture.click_id && isClickTooOld(order, capture, now)) return 'too_old';

  const orderEmail = order?.customer?.email || '';
  const emailHash = orderEmail ? hashEmail(orderEmail) : '';
  const pixelMerge = mergePixelClick(db, store, order, capture, { hashedEmail: emailHash });
  const pixelConsent = pixelMerge?.pixelConsent || null;

  // Combine candidates
  const allCandidates = [...orderCandidates];
  if (pixelMerge?.candidates) allCandidates.push(...pixelMerge.candidates);

  const pick = pickBestClick(allCandidates, orderTimeMs);
  if (pick.click_id && (!capture.click_id || pick.click_ts > (capture.click_ts || 0))) {
    capture.click_id = pick.click_id;
    capture.click_id_type = pick.click_id_type;
    capture.click_source = pick.click_source;
    capture.click_ts = pick.click_ts;
    capture.sources_agreeing = pick.sources_agreeing;
    capture.first_click_id = pick.first_click_id;
    capture.first_click_ts = pick.first_click_ts;
  }

  if (capture.click_id && isClickTooOld(order, capture, now)) return 'too_old';

  const market = String(store?.market || '').toUpperCase();
  const cookieSeen = pixelMerge?.pixelRow?.cookie_seen || '';
  const consent = resolveConsent(order, market, pixelConsent, { cookieSeen });
  const storeCountry = market === 'UK' ? 'GB' : market;
  let userDataHash = buildUserDataHashes(order, consent, storeCountry);
  if (consent.ad_user_data === 'DENIED') userDataHash = '{}';
  if (pixelMerge?.pixelRow && consent.ad_user_data !== 'DENIED') {
    userDataHash = mergePixelHashes(userDataHash, pixelMerge.pixelRow);
  }
  const conversionTime = toGoogleDateTime(order.processedAt, store.ads_time_zone || 'UTC');
  const consentBasis = consent.consent_basis || '';

  const pixelLandingParams = pixelMerge?.pixelRow?.landing_params || '';
  const paidLikely = isPaidLikely(order, capture, pixelLandingParams) ? 1 : 0;
  const orderCreatedAt = order.processedAt || order.createdAt || '';
  const recheckUntil = new Date(orderTimeMs + 72 * 3600_000).toISOString();

  let status;
  if (capture.click_id) {
    const isEea = market === 'UK' || market === 'DE' || market === 'EU';
    status = (isEea && consent.consent_basis === 'none') ? 'no_consent' : 'queued';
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
  const iso = new Date(now).toISOString();
  const captureSources = JSON.stringify(capture.sources_agreeing || []);
  const clickTsStr = capture.click_ts ? String(capture.click_ts) : '';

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
    status, '',
    clickTsStr, captureSources, capture.first_click_id || '', capture.first_click_ts ? String(capture.first_click_ts) : '',
    consentBasis, orderCreatedAt, paidLikely,
    (status === 'no_click_id' || status === 'no_consent') ? recheckUntil : '',
    (() => { const items = extractCartItems(order); return items.length ? JSON.stringify(items) : ''; })(),
    extractNewCustomer(order),
    iso, iso,
  );

  // R68: Attribution (try/catch — never blocks backfill)
  try {
    attributeAndStore(db, store, order, { pixelRow: pixelMerge?.pixelRow || null });
  } catch { /* attribution failure must not block backfill */ }

  return status;
}

export function formatBackfillLine(counts) {
  const days = counts.days ?? BACKFILL_DEFAULT_DAYS;
  const parts = [
    `${counts.queued || 0} added`,
    `${counts.already_in_queue || 0} already listed`,
    `${counts.no_click_id || 0} had no ad click`,
    `${counts.too_old || 0} ${counts.too_old === 1 ? 'was' : 'were'} older than 90 days`,
  ];
  if (counts.no_consent) parts.push(`${counts.no_consent} had no consent`);
  if (counts.skipped) parts.push(`${counts.skipped} skipped`);
  return `Found ${counts.found || 0} orders from the last ${days} days: ${parts.join(', ')}. Nothing was sent to Google — click Run queue now to test them.`;
}

export function emptyBackfillCounts(days) {
  return {
    found: 0,
    queued: 0,
    already_in_queue: 0,
    no_click_id: 0,
    no_consent: 0,
    too_old: 0,
    skipped: 0,
    days: clampBackfillDays(days),
    since: backfillSinceDate(days),
  };
}

export async function runBackfillWithStore(db, store, { days, fetchImpl = fetch, now = Date.now(), mock = false } = {}) {
  if (!store?.shopify_domain) {
    const err = new Error('This store has no Shopify domain configured.');
    err.code = 'NO_SHOP';
    throw err;
  }

  const windowDays = clampBackfillDays(days);
  const filter = backfillFilter(windowDays, new Date(now));
  const counts = emptyBackfillCounts(windowDays);
  counts.since = backfillSinceDate(windowDays, new Date(now));
  counts.filter = filter;

  const graphql = makeGraphql(db, store, { fetchImpl, mock });
  let cursor = null;
  for (;;) {
    const data = await graphql(BACKFILL_QUERY, { cursor, filter });
    const page = data.orders || { nodes: [], pageInfo: {} };
    for (const order of page.nodes || []) {
      counts.found += 1;
      const result = ingestBackfillOrder(db, store, order, { now });
      if (result === 'queued') counts.queued += 1;
      else if (result === 'already_in_queue') counts.already_in_queue += 1;
      else if (result === 'no_click_id') counts.no_click_id += 1;
      else if (result === 'no_consent') counts.no_consent += 1;
      else if (result === 'too_old') counts.too_old += 1;
      else counts.skipped += 1;
    }
    if (!page.pageInfo?.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
  }

  counts.message = formatBackfillLine(counts);
  return counts;
}

export async function runBackfill(db, slug, opts = {}) {
  const store = getStore(db, slug);
  if (!store) {
    const err = new Error(`Store "${slug}" not found.`);
    err.code = 'NOT_FOUND';
    throw err;
  }
  return runBackfillWithStore(db, store, opts);
}
