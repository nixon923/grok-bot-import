// Shopify data fetchers for P&L: ShopifyQL revenue totals + per-order journey classification.
import { dayInZone } from '../ads/shopify.js';

// ── Channel classifier ────────────────────────────────────────────────────────

const META_REFERRER_HOSTS = [
  'facebook.com', 'l.facebook.com', 'm.facebook.com',
  'instagram.com', 'l.instagram.com',
];

/** Determine if a Shopify order visit looks "direct" (no meaningful signals at all). */
function isDirect(visit) {
  if (!visit) return true;
  const utm = visit.utmParameters || {};
  const src = ((utm.source) || visit.source || '').toLowerCase();
  const medium = (utm.medium || '').toLowerCase();
  const landing = (visit.landingPage || '').toLowerCase();
  const referrer = (visit.referrerUrl || '').toLowerCase();

  // Any of these signals means NOT direct
  if (medium && medium !== 'none' && medium !== '(none)') return false;
  if (landing.includes('gclid=') || landing.includes('fbclid=')) return false;
  if (referrer.includes('gclid=') || referrer.includes('fbclid=')) return false;
  if (META_REFERRER_HOSTS.some((h) => referrer.includes(h))) return false;

  // Source-based check
  return !src || src === 'direct' || src === 'none' || src === '(direct)' || src === '(none)';
}

/**
 * Pure function. Classify an online-store order as 'meta', 'google', or 'other'.
 * Last touch wins; if lastVisit is direct/null, falls back to firstVisit.
 * Google wins over Meta on a tie.
 *
 * @param {object} order - Shopify order with customerJourneySummary
 * @returns {'meta'|'google'|'other'}
 */
export function classifyOrder(order) {
  const journey = order.customerJourneySummary;
  if (!journey) return 'other';

  let visit = journey.lastVisit;
  if (!visit || isDirect(visit)) visit = journey.firstVisit;
  if (!visit) return 'other';

  const utm = visit.utmParameters || {};
  const utmSrc = (utm.source || visit.source || '').toLowerCase();
  const utmMedium = (utm.medium || '').toLowerCase();
  const landing = (visit.landingPage || '').toLowerCase();
  const referrer = (visit.referrerUrl || '').toLowerCase();

  const hasGclid = landing.includes('gclid=') || referrer.includes('gclid=');
  const isGoogle =
    ['google', 'cpc'].includes(utmSrc) || utmMedium === 'cpc' || hasGclid;

  const metaSrcs = new Set(['facebook', 'fb', 'instagram', 'ig', 'meta']);
  const metaHosts = [
    'facebook.com',
    'l.facebook.com',
    'instagram.com',
    'l.instagram.com',
    'm.facebook.com',
  ];
  const isMeta =
    metaSrcs.has(utmSrc) ||
    landing.includes('fbclid=') ||
    metaHosts.some((h) => referrer.includes(h));

  if (isGoogle) return 'google';
  if (isMeta) return 'meta';
  return 'other';
}

/** Returns true if sourceName looks like Online Store (web checkout). */
export function isOnlineStore(sourceName, appName) {
  const s = (sourceName || '').toLowerCase();
  const a = (appName || '').toLowerCase();
  if (s === 'shop_app' || a.includes('shop app') || a === 'shop') return false;
  // web / null / '' / 'online_store' / 'unknown' → Online Store
  return s === 'web' || s === '' || s === 'online_store' || s === 'unknown';
}

// ── ShopifyQL revenue query ───────────────────────────────────────────────────

// R67: added gross_sales to split returns per channel
const SHOPIFY_QL_QUERY = (date) =>
  `FROM sales SHOW gross_sales, discounts, returns, net_sales, orders ` +
  `GROUP BY sales_channel SINCE ${date} UNTIL ${date}`;

/** Map ShopifyQL column names to indices. */
function colIndex(columns, name) {
  return columns.findIndex((c) => c.name === name);
}

/** Read a cell from a row that may be an array (index) or object (column name). */
function cell(row, index, name) {
  return Array.isArray(row) ? row[index] : row[name];
}

/**
 * Run ShopifyQL and return totals by channel.
 * R67: Returns separate onlineReturns and shopReturns (channel-split).
 * Returns { onlineGross, onlineNet, onlineOrders, onlineReturns,
 *           shopGross, shopNet, shopOrders, shopReturns, parseErrors }
 */
export async function runShopifyQL(graphql, date) {
  const data = await graphql(
    `query PnlQL($q: String!) {
      shopifyqlQuery(query: $q) {
        parseErrors
        tableData {
          columns { name dataType }
          rows
        }
      }
    }`,
    { q: SHOPIFY_QL_QUERY(date) },
  );

  const ql = data.shopifyqlQuery;
  // parseErrors is a scalar (String) in API 2026-07; normalise to array for compat
  const rawPe = ql.parseErrors;
  const parseErrors = Array.isArray(rawPe) ? rawPe : (rawPe ? [rawPe] : []);
  if (parseErrors.length) {
    console.warn('[pnl/shopify] ShopifyQL parse errors:', parseErrors);
  }

  const cols = ql.tableData?.columns || [];
  const rows = ql.tableData?.rows || [];
  const iChannel = colIndex(cols, 'sales_channel');
  const iGross = colIndex(cols, 'gross_sales');
  const iDiscount = colIndex(cols, 'discounts'); // R71: parse discounts per channel
  const iReturns = colIndex(cols, 'returns');
  const iNet = colIndex(cols, 'net_sales');
  const iOrders = colIndex(cols, 'orders');

  let onlineGross = 0;
  let onlineNet = 0;
  let onlineOrders = 0;
  let onlineReturns = 0; // R67: Online Store returns only
  let onlineDiscounts = 0; // R71: Online Store discounts (ShopifyQL sign, normally negative)
  let shopGross = 0;
  let shopNet = 0;
  let shopOrders = 0;
  let shopReturns = 0; // R67: Shop channel returns only
  let shopDiscounts = 0; // R71: Shop channel discounts

  for (const row of rows) {
    const channel = String(cell(row, iChannel, 'sales_channel') ?? '').toLowerCase();
    const gross = parseFloat(cell(row, iGross, 'gross_sales') ?? 0) || 0;
    const discounts = parseFloat(cell(row, iDiscount, 'discounts') ?? 0) || 0; // R71
    const net = parseFloat(cell(row, iNet, 'net_sales') ?? 0) || 0;
    const returns = parseFloat(cell(row, iReturns, 'returns') ?? 0) || 0;
    const orders = parseInt(cell(row, iOrders, 'orders') ?? 0, 10) || 0;

    if (channel === 'online store' || channel === 'online_store') {
      onlineGross += gross;
      onlineDiscounts += discounts; // R71: retain ShopifyQL sign (negative)
      onlineNet += net;
      onlineOrders += orders;
      onlineReturns += Math.abs(returns); // R67: Online-only returns
    } else if (channel === 'shop' || channel === 'shop app') {
      shopGross += gross;
      shopDiscounts += discounts; // R71
      shopNet += net;
      shopOrders += orders;
      shopReturns += Math.abs(returns); // R67: Shop-only returns (excluded from online net)
    }
  }

  return {
    onlineGross, onlineDiscounts, onlineNet, onlineOrders, onlineReturns,
    shopGross, shopDiscounts, shopNet, shopOrders, shopReturns,
    parseErrors,
  };
}

// ── Per-order fetch (for channel classification + cancellation) ───────────────

const ORDERS_QUERY = `
  query PnlOrders($cursor: String, $q: String!) {
    orders(first: 50, after: $cursor, query: $q) {
      nodes {
        name
        createdAt
        cancelledAt
        sourceName
        app { name }
        subtotalPriceSet { shopMoney { amount } }
        currentSubtotalPriceSet { shopMoney { amount } }
        refunds {
          createdAt
          totalRefundedSet { shopMoney { amount } }
        }
        customerJourneySummary {
          firstVisit { landingPage referrerUrl source utmParameters { source medium campaign } }
          lastVisit { landingPage referrerUrl source utmParameters { source medium campaign } }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

/**
 * Fetch all orders for a date in the store's timezone.
 * Returns { orders, journeyMissing }
 */
async function fetchOrders(graphql, date, storeTimezone) {
  // Widen the query window by one day on each side so that orders whose UTC
  // timestamp lands on an adjacent calendar day but whose store-local date
  // matches are still fetched.  The timezone filter below keeps only the
  // orders that actually fall on `date` in the store timezone.
  const [y, m, d] = date.split('-').map(Number);
  const dayBefore = new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
  const dayAfter  = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  const q = `created_at:>='${dayBefore}T00:00:00-00:00' created_at:<='${dayAfter}T23:59:59-00:00'`;
  const allOrders = [];
  let cursor = null;
  let journeyMissing = 0;
  let page = 0;
  do {
    page++;
    if (page > 40) {
      console.warn('[pnl/shopify] fetchOrders: hit 40-page safety limit');
      break;
    }
    const data = await graphql(ORDERS_QUERY, { cursor, q });
    const conn = data.orders;
    for (const order of conn.nodes) {
      // Filter to this day in store timezone
      const created = order.createdAt || order.updatedAt;
      if (storeTimezone && created) {
        const orderDay = dayInZone(created, storeTimezone);
        if (orderDay !== date) continue;
      }
      if (!order.customerJourneySummary) journeyMissing++;
      allOrders.push(order);
    }
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);

  return { orders: allOrders, journeyMissing };
}

// ── Main export ───────────────────────────────────────────────────────────────

/**
 * Fetch all Shopify revenue data for a single finished day.
 *
 * Returns:
 *   onlineNet, onlineOrders   — Online Store channel (ShopifyQL, after cancellation)
 *   onlineGross               — Online Store gross_sales (before returns)
 *   onlineReturns             — Online Store returns only (R67: channel-split)
 *   shopNet, shopOrders       — Shop channel
 *   shopReturns               — Shop channel returns
 *   returns                   — SAME AS onlineReturns (R67 fix: was all-channel)
 *   metaRev, metaOrders       — Online Store orders attributed to Meta
 *   googleRev, googleOrders   — Online Store orders attributed to Google
 *   journeyMissing            — count of orders missing customerJourneySummary
 *   cancelledSubtracted       — amount subtracted for cancelled orders
 *   reconciliationWarn        — true if per-order sum vs ShopifyQL differ >1%
 *   parseErrors               — ShopifyQL parse errors if any
 */
export async function fetchDayRevenue(graphql, date, storeTimezone) {
  // 1. ShopifyQL totals
  const ql = await runShopifyQL(graphql, date);

  // 2. All orders for the day (for classification + cancelled subtraction)
  const { orders, journeyMissing } = await fetchOrders(graphql, date, storeTimezone);

  // 3. Process orders
  let cancelledSubtracted = 0;
  let metaRev = 0;
  let metaOrders = 0;
  let googleRev = 0;
  let googleOrders = 0;
  let perOrderOnlineSum = 0;
  let cancelledOnlineNet = 0;

  for (const order of orders) {
    const isOnline = isOnlineStore(order.sourceName, order.app?.name);
    const alreadyRefunded = (order.refunds || []).reduce((sum, r) => {
      return sum + (parseFloat(r.totalRefundedSet?.shopMoney?.amount ?? 0) || 0);
    }, 0);

    if (order.cancelledAt) {
      // Amount still outstanding after any refunds
      const subtotal = parseFloat(order.subtotalPriceSet?.shopMoney?.amount ?? 0) || 0;
      const toSubtract = Math.max(0, subtotal - alreadyRefunded);
      cancelledSubtracted += toSubtract;
      if (isOnline) cancelledOnlineNet += toSubtract;
      continue; // skip for attribution
    }

    // Non-cancelled order
    const current = parseFloat(order.currentSubtotalPriceSet?.shopMoney?.amount ?? 0) || 0;
    if (isOnline) {
      perOrderOnlineSum += current;
      const channel = classifyOrder(order);
      if (channel === 'meta') {
        metaRev += current;
        metaOrders++;
      } else if (channel === 'google') {
        googleRev += current;
        googleOrders++;
      }
    }
  }

  // 4. Apply cancellation to ShopifyQL totals
  const onlineNet = Math.max(0, ql.onlineNet - cancelledOnlineNet);
  const onlineOrders = Math.max(0, ql.onlineOrders - orders.filter((o) => o.cancelledAt && isOnlineStore(o.sourceName, o.app?.name)).length);

  // 5. Reconciliation warning
  let reconciliationWarn = false;
  if (onlineNet > 0) {
    const diff = Math.abs(perOrderOnlineSum - onlineNet);
    if (diff / onlineNet > 0.01) {
      reconciliationWarn = true;
      console.warn(
        `[pnl/shopify] Reconciliation warning for ${date}: ShopifyQL onlineNet=${onlineNet.toFixed(2)} vs per-order sum=${perOrderOnlineSum.toFixed(2)}`,
      );
    }
  }

  return {
    onlineNet,
    onlineGross: ql.onlineGross,     // R67: gross before returns
    onlineOrders,
    onlineReturns: ql.onlineReturns, // R67: Online Store returns only
    shopNet: ql.shopNet,
    shopOrders: ql.shopOrders,
    shopReturns: ql.shopReturns,     // R67: Shop channel returns
    returns: ql.onlineReturns,       // R67 FIX: was ql.returns (all channels) — now Online Store only
    metaRev,
    metaOrders,
    googleRev,
    googleOrders,
    journeyMissing,
    cancelledSubtracted,
    reconciliationWarn,
    parseErrors: ql.parseErrors,
  };
}

// ── Admin API live read (real-time, no ShopifyQL lag) ─────────────────────────

const ADMIN_ORDERS_QUERY = `
query AdminOrdersDay($cursor: String, $q: String!) {
  orders(first: 50, after: $cursor, query: $q) {
    pageInfo { hasNextPage endCursor }
    nodes {
      name createdAt cancelledAt sourceName
      app { name }
      subtotalPriceSet { shopMoney { amount } }
      refunds {
        createdAt
        totalRefundedSet { shopMoney { amount } }
      }
    }
  }
}`;

/**
 * Live Admin API read for a single day — real-time, no ShopifyQL lag.
 * Used by metrics sources.js when pnl_runs data is missing for recent days.
 *
 * F5 fixes:
 *   - Uses subtotalPriceSet (before refunds) instead of currentSubtotalPriceSet (after)
 *   - Includes cancelled orders in pass 1 (gross), then deducts unrefunded outstanding
 *   - Skips test orders (test:false in query)
 *
 * Returns { onlineGross, onlineNet, onlineOrders, onlineReturns,
 *           shopGross, shopOrders, shopReturns, source: 'admin_live' }
 */
export async function fetchDayRevenueAdmin(graphql, date, storeTimezone) {
  const [y, m, d] = date.split('-').map(Number);
  const dayBefore = new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
  const dayAfter = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);

  let onlineGross = 0;
  let onlineOrders = 0;
  let shopGross = 0;
  let shopOrders = 0;
  let cancelledOutstandingOnline = 0;
  let cancelledOutstandingShop = 0;

  // Pass 1: orders created on date (revenue) — wide window filtered by store tz
  // Include cancelled orders; use subtotalPriceSet (before refunds); skip test orders
  const q1 = `created_at:>='${dayBefore}T00:00:00Z' created_at:<='${dayAfter}T23:59:59Z' test:false`;
  let cursor = null;
  let page = 0;
  do {
    page++;
    if (page > 40) {
      console.warn('[pnl/shopify] fetchDayRevenueAdmin pass1: 40-page limit');
      break;
    }
    const data = await graphql(ADMIN_ORDERS_QUERY, { cursor, q: q1 });
    const conn = data.orders;
    for (const order of conn.nodes) {
      const orderDay = dayInZone(order.createdAt, storeTimezone);
      if (orderDay !== date) continue;
      const online = isOnlineStore(order.sourceName, order.app?.name);
      const subtotal = parseFloat(order.subtotalPriceSet?.shopMoney?.amount ?? 0) || 0;

      if (order.cancelledAt) {
        // Track already-refunded on this order (all refunds, any date)
        const alreadyRefunded = (order.refunds || []).reduce(
          (s, r) => s + (parseFloat(r.totalRefundedSet?.shopMoney?.amount ?? 0) || 0), 0,
        );
        const outstanding = Math.max(0, subtotal - alreadyRefunded);
        // Add full subtotal to gross, then track outstanding to deduct later
        if (online) {
          onlineGross += subtotal;
          cancelledOutstandingOnline += outstanding;
          // Don't count cancelled orders in onlineOrders
        } else {
          shopGross += subtotal;
          cancelledOutstandingShop += outstanding;
        }
        continue;
      }

      if (online) { onlineGross += subtotal; onlineOrders++; }
      else { shopGross += subtotal; shopOrders++; }
    }
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);

  // Apply cancelled outstanding deductions
  onlineGross = Math.max(0, onlineGross - cancelledOutstandingOnline);
  shopGross = Math.max(0, shopGross - cancelledOutstandingShop);

  // Pass 2: refunds processed on date — use updated_at window to find orders with refunds on date
  let onlineReturns = 0;
  let shopReturns = 0;
  const q2 = `updated_at:>='${dayBefore}T00:00:00Z' updated_at:<='${dayAfter}T23:59:59Z' test:false`;
  cursor = null;
  page = 0;
  do {
    page++;
    if (page > 40) {
      console.warn('[pnl/shopify] fetchDayRevenueAdmin pass2: 40-page limit');
      break;
    }
    const data = await graphql(ADMIN_ORDERS_QUERY, { cursor, q: q2 });
    const conn = data.orders;
    for (const order of conn.nodes) {
      const online = isOnlineStore(order.sourceName, order.app?.name);
      for (const refund of order.refunds || []) {
        const refundDay = dayInZone(refund.createdAt, storeTimezone);
        if (refundDay !== date) continue;
        const amount = parseFloat(refund.totalRefundedSet?.shopMoney?.amount ?? 0) || 0;
        if (online) onlineReturns += amount;
        else shopReturns += amount;
      }
    }
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);

  const onlineNet = Math.max(0, onlineGross - onlineReturns);
  return {
    onlineGross,
    onlineNet,
    onlineOrders,
    onlineReturns,
    shopGross,
    shopOrders,
    shopReturns,
    source: 'admin_live',
  };
}
