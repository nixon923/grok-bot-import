// Daily reconciliation: compare Shopify paid orders with the tracker for a given date.
// runRecon(db, slug, date, opts) is the main entry point.
import { getStore } from '../db.js';
import { getStoreConfig } from '../pnl/config.js';
import { getAccount } from '../ads/sync.js';
import { dayInZone } from '../ads/shopify.js';
import { makeGraphql } from '../ads/shopify.js';
import { onlineStoreSkipReason, orderNetValue, hasOrderGoogleSignal, isShopAppReason } from './capture.js';
import { rowHasGoogleEvidence, hasGoogleReferrer } from './googleEvidence.js';

// Minimal query — reuses BACKFILL_QUERY fields minus customer PII.
// R84: + customAttributes / customerJourneySummary for click IDs and Google evidence.
const RECON_ORDER_QUERY = `
query ReconOrders($cursor: String, $filter: String!) {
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
      sourceName
      app { name }
      currentSubtotalPriceSet { shopMoney { amount currencyCode } }
      currentTotalTaxSet       { shopMoney { amount } }
      customAttributes { key value }
      customerJourneySummary {
        firstVisit { landingPage referrerUrl occurredAt utmParameters { source medium campaign } }
        lastVisit  { landingPage referrerUrl occurredAt utmParameters { source medium campaign } }
      }
    }
  }
}`;

const PENDING_STATUSES = new Set(['queued', 'validated', 'retrying']);

/**
 * R84: classify one Shopify order against its queue row (pure).
 * Returns { evidence, uploaded, accepted, missed, reason }.
 * Reasons: gbraid_retrying | wbraid_retrying | retrying | shop_app_skipped | not_in_tracker |
 *          no_click_id | no_consent | no_evidence | rejected: <google error> | not_live | pending |
 *          expired | other_channel.
 */
export function classifyReconOrder(order, row, { live = false, allowReferrer = false } = {}) {
  let evidence = Boolean((row && rowHasGoogleEvidence(row)) || hasOrderGoogleSignal(order));
  const weakReferrer = !evidence && hasGoogleReferrer(order, null);
  if (weakReferrer && allowReferrer) evidence = true;
  const accepted = row?.status === 'accepted';
  const uploaded = Boolean(row && (accepted || PENDING_STATUSES.has(row.status)));
  if (accepted || (!evidence && !weakReferrer)) return { evidence, uploaded, accepted, missed: false, reason: '' };
  // R103: no click, sent (or queued) by hashed email / phone — not a miss.
  if (row && !row.click_id && (row.status === 'queued' || row.status === 'validated')) {
    return { evidence, uploaded, accepted, missed: false, reason: 'hashed_only' };
  }
  if (!evidence) return { evidence, uploaded, accepted, missed: true, reason: 'no_evidence' };

  let reason;
  if (!row) {
    reason = isShopAppReason(onlineStoreSkipReason(order)) ? 'shop_app_skipped' : 'not_in_tracker';
  } else {
    switch (row.status) {
      case 'retrying':
        reason = (row.click_id_type === 'gbraid' || row.click_id_type === 'wbraid') ? `${row.click_id_type}_retrying` : 'retrying';
        break;
      case 'rejected': reason = `rejected: ${String(row.error || 'unknown').slice(0, 160)}`; break;
      case 'queued': case 'validated': reason = live ? 'pending' : 'not_live'; break;
      case 'no_consent': reason = 'no_consent'; break;
      case 'no_click_id': reason = 'no_click_id'; break;
      default: reason = row.status || 'unknown';
    }
  }
  return { evidence, uploaded, accepted, missed: true, reason };
}

// Refund sweep query — orders updated in last 30 days that have been refunded/cancelled.
const REFUND_SWEEP_QUERY = `
query RefundSweep($cursor: String, $filter: String!) {
  orders(first: 50, after: $cursor, query: $filter) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      name
      taxesIncluded
      refunds(first: 50) {
        id
        createdAt
        refundLineItems(first: 100) {
          nodes {
            subtotalSet  { shopMoney { amount } }
            totalTaxSet  { shopMoney { amount } }
          }
        }
      }
    }
  }
}`;

// R85: time zone for any store. ads tz → PNL config (if the store is in it) → Vancouver.
export function storeTimeZone(slug, account = null, db = null) {
  if (account?.ads_time_zone) return account.ads_time_zone;
  try { return getStoreConfig(slug, db)?.timezone || 'America/Vancouver'; } catch { return 'America/Vancouver'; }
}

/**
 * Run daily reconciliation for a store/date.
 * @param {object} db
 * @param {string} slug
 * @param {string} date - YYYY-MM-DD
 * @param {object} opts - { graphql?, fetchImpl? }
 * @returns {object} recon row
 */
export async function runRecon(db, slug, date, { graphql: graphqlFn, fetchImpl, skipRefundSweep = false } = {}) {
  const now = new Date().toISOString();

  // Get store + timezone
  const store = getStore(db, slug);
  const account = getAccount(db, slug);
  const adsTz = storeTimeZone(slug, account, db);

  // Build graphql function if not injected
  const gql = graphqlFn || (store ? makeGraphql(db, store, { fetchImpl }) : null);

  let shopifyOrders = [];
  let shopifyError = null;

  if (gql) {
    try {
      shopifyOrders = await fetchPaidOrders(gql, date, adsTz);
    } catch (err) {
      shopifyError = String(err?.message || err).slice(0, 200);
    }
  } else {
    shopifyError = 'no_shopify_connection';
  }

  if (shopifyError) {
    const errorRow = {
      store_slug: slug, date,
      shopify_orders: 0, tracker_orders: 0, missing_from_tracker: 0,
      missing_order_names_json: '[]',
      with_click: 0, paid_likely: 0, paid_likely_with_click: 0,
      capture_pct: null, accepted: 0, uploaded_pending: 0,
      rejected: 0, no_consent: 0, no_click_id: 0,
      with_evidence: 0, uploaded: 0, missed: 0, missed_json: '[]',
      status: 'error', error: shopifyError, refunds_synced_through: '',
      created_at: now,
    };
    upsertReconRow(db, errorRow);
    return errorRow;
  }

  // Get tracker conversion rows for this date
  const trackerRows = db.prepare(
    `SELECT order_id, click_id, click_id_type, status, paid_likely, error, capture_sources
     FROM tracking_upload_queue
     WHERE store_slug = ? AND event_type = 'conversion'`,
  ).all(slug);

  // Build a set of tracker order IDs
  const trackerByOrderId = new Map();
  for (const row of trackerRows) {
    trackerByOrderId.set(row.order_id, row);
  }

  // Compare
  const shopifyOrderIds = shopifyOrders.map((o) => numericId(o.id));
  const missing = [];
  const missingNames = [];

  for (const order of shopifyOrders) {
    const oid = numericId(order.id);
    if (!trackerByOrderId.has(oid)) {
      missing.push(oid);
      missingNames.push(order.name || `#${oid}`);
    }
  }

  // Status counts from tracker for this store's conversion rows on this date
  const trackerForDate = [];
  for (const order of shopifyOrders) {
    const oid = numericId(order.id);
    const row = trackerByOrderId.get(oid);
    if (row) trackerForDate.push(row);
  }

  let withClick = 0, paidLikely = 0, paidLikelyWithClick = 0;
  let accepted = 0, uploadedPending = 0, rejected = 0, noConsent = 0, noClickId = 0;

  for (const row of trackerForDate) {
    const hasClick = row.click_id && row.click_id !== '';
    if (hasClick) withClick++;
    if (row.paid_likely) {
      paidLikely++;
      if (hasClick) paidLikelyWithClick++;
    }
    switch (row.status) {
      case 'accepted': accepted++; break;
      case 'queued': case 'validated': case 'retrying':
        if (hasClick) uploadedPending++;
        break;
      case 'rejected': rejected++; break;
      case 'no_consent': noConsent++; break;
      case 'no_click_id': noClickId++; break;
    }
  }

  // R84: Google evidence / uploaded / accepted / missed (+ reason per missed order).
  const tcfg = db.prepare('SELECT live, kill_switch, allow_google_referrer_evidence FROM tracking_config WHERE store_slug = ?').get(slug) || {};
  const live = tcfg.live === 1 && tcfg.kill_switch !== 1;
  const allowReferrer = Boolean(tcfg.allow_google_referrer_evidence);
  let withEvidence = 0, uploadedCount = 0;
  const missedList = [];
  for (const order of shopifyOrders) {
    const row = trackerByOrderId.get(numericId(order.id)) || null;
    const c = classifyReconOrder(order, row, { live, allowReferrer });
    if (c.evidence) withEvidence++;
    if (c.uploaded) uploadedCount++;
    if (c.missed) missedList.push({ name: order.name || `#${numericId(order.id)}`, reason: c.reason });
  }

  const capturePct = paidLikely > 0
    ? Math.round((paidLikelyWithClick / paidLikely) * 10000) / 100
    : null;

  // R88: warn too when any Google-evidence order was not accepted by Google.
  const status = missing.length > 0 || (paidLikely > 0 && capturePct != null && capturePct < 90)
    || missedList.length > 0
    ? 'warn' : 'ok';

  // Refund sweep — sync last 30 days of refunds into tracking_refund_log
  let refundsSyncedThrough = '';
  if (gql && !skipRefundSweep) {
    try {
      refundsSyncedThrough = await runRefundSweep(db, slug, gql, trackerByOrderId);
    } catch (err) {
      // Non-fatal — log but don't fail recon
      console.warn(`[recon] refund sweep failed for ${slug}:`, err?.message);
    }
  }

  const reconRow = {
    store_slug: slug, date,
    shopify_orders: shopifyOrders.length,
    tracker_orders: trackerForDate.length,
    missing_from_tracker: missing.length,
    missing_order_names_json: JSON.stringify(missingNames.slice(0, 50)),
    with_click: withClick,
    paid_likely: paidLikely,
    paid_likely_with_click: paidLikelyWithClick,
    capture_pct: capturePct,
    accepted, uploaded_pending: uploadedPending,
    rejected, no_consent: noConsent, no_click_id: noClickId,
    with_evidence: withEvidence, uploaded: uploadedCount,
    missed: missedList.length, missed_json: JSON.stringify(missedList.slice(0, 50)),
    status, error: '',
    refunds_synced_through: refundsSyncedThrough,
    created_at: now,
  };

  upsertReconRow(db, reconRow);

  // Post webhook alert if warn
  if (status === 'warn') {
    const webhookUrl = (process.env.PNL_RECAP_WEBHOOK_URL || '').trim();
    if (webhookUrl) {
      const text = `${slug} ${date}: Shopify ${shopifyOrders.length} · tracker ${trackerForDate.length} · click ${withClick} · capture ${capturePct ?? '?'}% · sent ${accepted} · missed ${missedList.length}`;
      try {
        const f = fetchImpl || globalThis.fetch;
        await f(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ store: slug, text }),
        });
      } catch { /* fire and forget */ }
    }
  }

  return reconRow;
}

function numericId(gid) {
  return String(gid || '').replace(/\D/g, '') || String(gid || '');
}

function upsertReconRow(db, row) {
  db.prepare(
    `INSERT OR REPLACE INTO tracking_recon_daily
       (store_slug, date, shopify_orders, tracker_orders, missing_from_tracker,
        missing_order_names_json, with_click, paid_likely, paid_likely_with_click,
        capture_pct, accepted, uploaded_pending, rejected, no_consent, no_click_id,
        status, error, refunds_synced_through, created_at,
        with_evidence, uploaded, missed, missed_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.store_slug, row.date, row.shopify_orders, row.tracker_orders,
    row.missing_from_tracker, row.missing_order_names_json,
    row.with_click, row.paid_likely, row.paid_likely_with_click,
    row.capture_pct, row.accepted, row.uploaded_pending,
    row.rejected, row.no_consent, row.no_click_id,
    row.status, row.error, row.refunds_synced_through, row.created_at,
    row.with_evidence || 0, row.uploaded || 0, row.missed || 0, row.missed_json || '[]',
  );
}

/**
 * Fetch paid orders from Shopify for a given date (in ads timezone).
 * Uses cursor-based pagination. Filters in JS by processedAt in the ads tz,
 * onlineStoreSkipReason === null, not test, value > 0.
 */
async function fetchPaidOrders(graphql, date, adsTz) {
  // Widen query by ±1 day to account for timezone differences
  const before = new Date(new Date(`${date}T00:00:00Z`).getTime() - 86400000).toISOString().slice(0, 10);
  const after = new Date(new Date(`${date}T00:00:00Z`).getTime() + 2 * 86400000).toISOString().slice(0, 10);
  const filter = `financial_status:paid created_at:>='${before}' created_at:<='${after}'`;

  const orders = [];
  let cursor = null;
  let pages = 0;
  const MAX_PAGES = 20;

  while (pages < MAX_PAGES) {
    pages++;
    const data = await graphql(RECON_ORDER_QUERY, { cursor, filter });
    const page = data.orders || { nodes: [], pageInfo: {} };

    for (const order of page.nodes || []) {
      // Filter: processedAt falls on the target date in ads tz
      const ts = order.processedAt || order.createdAt;
      if (!ts) continue;
      const orderDate = dayInZone(ts, adsTz);
      if (orderDate !== date) continue;

      // Online store orders only (R84: + Shop-app orders that carry a Google click / paid params)
      if (onlineStoreSkipReason(order, { allowShopWithGoogle: true }) !== null) continue;

      // Not test
      if (order.test) continue;

      // Value > 0
      const { value } = orderNetValue(order);
      if (value <= 0) continue;

      orders.push(order);
    }

    if (!page.pageInfo?.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
  }

  return orders;
}

/**
 * Refund sweep: query orders refunded/cancelled in last 30 days,
 * upsert into tracking_refund_log for orders that are in the tracker with a click ID.
 */
async function runRefundSweep(db, slug, graphql, trackerByOrderId) {
  const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const filter = `(financial_status:refunded OR financial_status:partially_refunded OR status:cancelled) updated_at:>='${thirtyDaysAgo}'`;

  let cursor = null;
  let pages = 0;
  const MAX_PAGES = 20;
  let syncedThrough = '';

  while (pages < MAX_PAGES) {
    pages++;
    const data = await graphql(REFUND_SWEEP_QUERY, { cursor, filter });
    const page = data.orders || { nodes: [], pageInfo: {} };

    for (const order of page.nodes || []) {
      const orderId = numericId(order.id);
      const trackerRow = trackerByOrderId.get(orderId);
      if (!trackerRow || !trackerRow.click_id) continue;

      const taxesIncl = Boolean(order.taxesIncluded);
      const refunds = Array.isArray(order.refunds) ? order.refunds : [];

      for (const refund of refunds) {
        const refundId = numericId(refund.id);
        if (!refundId) continue;

        const lines = refund.refundLineItems?.nodes ?? [];
        const amount = lines.reduce((s, line) => {
          const sub = parseFloat(line?.subtotalSet?.shopMoney?.amount || 0);
          const tax = parseFloat(line?.totalTaxSet?.shopMoney?.amount || 0);
          return s + (taxesIncl ? sub - tax : sub);
        }, 0);

        const refundedAt = refund.createdAt || '';
        if (refundedAt > syncedThrough) syncedThrough = refundedAt;

        db.prepare(
          `INSERT OR IGNORE INTO tracking_refund_log (store_slug, order_id, refund_id, refunded_at, amount, kind)
           VALUES (?, ?, ?, ?, ?, 'refund')`,
        ).run(slug, orderId, refundId, refundedAt, Math.max(0, amount));
      }
    }

    if (!page.pageInfo?.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
  }

  return syncedThrough;
}
