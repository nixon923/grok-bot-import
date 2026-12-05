// Daily reconciliation: compare Shopify paid orders with the tracker for a given date.
// runRecon(db, slug, date, opts) is the main entry point.
import { getStore } from '../db.js';
import { getStoreConfig } from '../pnl/config.js';
import { getAccount } from '../ads/sync.js';
import { dayInZone } from '../ads/shopify.js';
import { makeGraphql } from '../ads/shopify.js';
import { onlineStoreSkipReason, orderNetValue } from './capture.js';

// Minimal query — reuses BACKFILL_QUERY fields minus customer PII.
// We only need enough to identify orders and check skip reasons + refunds.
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
    }
  }
}`;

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

/**
 * Run daily reconciliation for a store/date.
 * @param {object} db
 * @param {string} slug
 * @param {string} date - YYYY-MM-DD
 * @param {object} opts - { graphql?, fetchImpl? }
 * @returns {object} recon row
 */
export async function runRecon(db, slug, date, { graphql: graphqlFn, fetchImpl } = {}) {
  const now = new Date().toISOString();

  // Get store + timezone
  const store = getStore(db, slug);
  const cfg = getStoreConfig(slug);
  const account = getAccount(db, slug);
  const adsTz = account?.ads_time_zone || cfg?.timezone || 'America/Vancouver';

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
      status: 'error', error: shopifyError, refunds_synced_through: '',
      created_at: now,
    };
    upsertReconRow(db, errorRow);
    return errorRow;
  }

  // Get tracker conversion rows for this date
  const trackerRows = db.prepare(
    `SELECT order_id, click_id, status, paid_likely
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

  const capturePct = paidLikely > 0
    ? Math.round((paidLikelyWithClick / paidLikely) * 10000) / 100
    : null;

  const status = missing.length > 0 || (paidLikely > 0 && capturePct != null && capturePct < 90)
    ? 'warn' : 'ok';

  // Refund sweep — sync last 30 days of refunds into tracking_refund_log
  let refundsSyncedThrough = '';
  if (gql) {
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
    status, error: '',
    refunds_synced_through: refundsSyncedThrough,
    created_at: now,
  };

  upsertReconRow(db, reconRow);

  // Post webhook alert if warn
  if (status === 'warn') {
    const webhookUrl = (process.env.PNL_RECAP_WEBHOOK_URL || '').trim();
    if (webhookUrl) {
      const text = `${slug} ${date}: Shopify ${shopifyOrders.length} · tracker ${trackerForDate.length} · click ${withClick} · capture ${capturePct ?? '?'}%`;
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
        status, error, refunds_synced_through, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.store_slug, row.date, row.shopify_orders, row.tracker_orders,
    row.missing_from_tracker, row.missing_order_names_json,
    row.with_click, row.paid_likely, row.paid_likely_with_click,
    row.capture_pct, row.accepted, row.uploaded_pending,
    row.rejected, row.no_consent, row.no_click_id,
    row.status, row.error, row.refunds_synced_through, row.created_at,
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

      // Online store orders only
      if (onlineStoreSkipReason(order) !== null) continue;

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
