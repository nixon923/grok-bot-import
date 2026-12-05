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
function isOnlineStore(sourceName, appName) {
  const s = (sourceName || '').toLowerCase();
  const a = (appName || '').toLowerCase();
  if (s === 'shop_app' || a.includes('shop app') || a === 'shop') return false;
  // web / null / '' / 'online_store' / 'unknown' → Online Store
  return s === 'web' || s === '' || s === 'online_store' || s === 'unknown';
}

// ── ShopifyQL revenue query ───────────────────────────────────────────────────

const SHOPIFY_QL_QUERY = (date) =>
  `FROM sales SHOW gross_sales, returns, net_sales, orders ` +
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
 * Returns { onlineNet, onlineOrders, shopNet, shopOrders, returns, parseErrors }
 */
async function runShopifyQL(graphql, date) {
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
  const iReturns = colIndex(cols, 'returns');
  const iNet = colIndex(cols, 'net_sales');
  const iOrders = colIndex(cols, 'orders');

  let onlineNet = 0;
  let onlineOrders = 0;
  let shopNet = 0;
  let shopOrders = 0;
  let totalReturns = 0;

  for (const row of rows) {
    const channel = String(cell(row, iChannel, 'sales_channel') ?? '').toLowerCase();
    const net = parseFloat(cell(row, iNet, 'net_sales') ?? 0) || 0;
    const returns = parseFloat(cell(row, iReturns, 'returns') ?? 0) || 0;
    const orders = parseInt(cell(row, iOrders, 'orders') ?? 0, 10) || 0;
    totalReturns += Math.abs(returns);
    if (channel === 'online store' || channel === 'online_store') {
      onlineNet += net;
      onlineOrders += orders;
    } else if (channel === 'shop' || channel === 'shop app') {
      shopNet += net;
      shopOrders += orders;
    }
  }

  return { onlineNet, onlineOrders, shopNet, shopOrders, returns: totalReturns, parseErrors };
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
        refunds { totalRefundedSet { shopMoney { amount } } }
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
 *   shopNet, shopOrders       — Shop channel
 *   returns                   — total returns/refunds amount (absolute)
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
    onlineOrders,
    shopNet: ql.shopNet,
    shopOrders: ql.shopOrders,
    returns: ql.returns,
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
