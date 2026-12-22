// True-profit Shopify fetchers.
// Fetches for a single store-local day:
//   - Orders created on target date (gross, discounts, line items for COGS)
//   - Refunds processed on target date (from any order age via updated_at window)
//   - Shopify Payments order-transaction fees
//   - balanceTransactions (SP fees, disputes, adjustments)
//   - ShopifyQL net_sales for reconciliation
//
// All amounts in store currency (USD for Adler House).
import { dayInZone } from '../../ads/shopify.js';

// ── COGS snapshot helpers ─────────────────────────────────────────────────────

/**
 * Look up unit cost for a variant, using the DB cache.
 * On first encounter: stores in pnl_variant_costs (never reprice).
 * Returns { unitCost, currency, fromCache, fallback }
 */
export function lookupVariantCost(db, cfg, variantId, liveUnitCost, liveCostCurrency) {
  if (!variantId) return { unitCost: null, currency: null, fallback: true };

  // Try cache first
  const cached = db.prepare(
    `SELECT unit_cost, currency FROM pnl_variant_costs WHERE store = ? AND variant_id = ?`,
  ).get(cfg.slug, variantId);
  if (cached) {
    return { unitCost: cached.unit_cost, currency: cached.currency, fromCache: true, fallback: false };
  }

  // Snapshot live cost if available
  if (liveUnitCost != null && liveUnitCost > 0) {
    const cost = parseFloat(liveUnitCost) || 0;
    const currency = liveCostCurrency || cfg.currency;
    db.prepare(
      `INSERT OR IGNORE INTO pnl_variant_costs (store, variant_id, unit_cost, currency, source, created_at)
       VALUES (?, ?, ?, ?, 'live', datetime('now'))`,
    ).run(cfg.slug, variantId, cost, currency);
    return { unitCost: cost, currency, fromCache: false, fallback: false };
  }

  // No cost available — will use fallback
  return { unitCost: null, currency: null, fallback: true };
}

// ── GraphQL query fragments ───────────────────────────────────────────────────

const LINE_ITEMS_FRAGMENT = `
  lineItems(first: 50) {
    nodes {
      id
      variantId
      quantity
      originalTotalSet { shopMoney { amount } }
      discountedTotalSet { shopMoney { amount } }
      variant {
        inventoryItem {
          unitCost { amount currencyCode }
        }
      }
    }
  }
`;

const REFUNDS_FRAGMENT = `
  refunds {
    id
    createdAt
    totalRefundedSet { shopMoney { amount } }
    refundLineItems(first: 50) {
      nodes {
        quantity
        restockType
        lineItem {
          variantId
          originalTotalSet { shopMoney { amount } }
          quantity
          variant {
            inventoryItem {
              unitCost { amount currencyCode }
            }
          }
        }
      }
    }
  }
`;

const TRANSACTIONS_FRAGMENT = `
  transactions(first: 20) {
    kind
    status
    processedAt
    amountSet { shopMoney { amount } }
    fees {
      type
      rateName
      amount { amount currencyCode }
      flatFee { amount currencyCode }
      taxAmount { amount currencyCode }
    }
  }
`;

const ORDERS_FOR_DAY_QUERY = `
  query TrueOrdersDay($cursor: String, $q: String!) {
    orders(first: 50, after: $cursor, query: $q) {
      nodes {
        id
        name
        test
        cancelledAt
        createdAt
        sourceName
        app { name }
        currentTotalPriceSet { shopMoney { amount } }
        subtotalPriceSet { shopMoney { amount } }
        totalDiscountsSet { shopMoney { amount } }
        ${LINE_ITEMS_FRAGMENT}
        ${REFUNDS_FRAGMENT}
        ${TRANSACTIONS_FRAGMENT}
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

// Query for orders updated recently (to find cross-period refunds)
const ORDERS_UPDATED_QUERY = `
  query TrueOrdersUpdated($cursor: String, $q: String!) {
    orders(first: 50, after: $cursor, query: $q) {
      nodes {
        id
        name
        test
        createdAt
        ${REFUNDS_FRAGMENT}
        ${TRANSACTIONS_FRAGMENT}
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

const SHOPIFY_QL_TRUE = (date) =>
  `FROM sales SHOW gross_sales, discounts, returns, net_sales ` +
  `SINCE ${date} UNTIL ${date}`;

// ── Paginators ────────────────────────────────────────────────────────────────

async function paginateOrders(graphql, queryStr, queryVars, maxPages = 100) {
  const orders = [];
  let cursor = null;
  let page = 0;
  do {
    page++;
    if (page > maxPages) {
      console.warn('[pnl/true/shopify] pagination safety limit reached');
      break;
    }
    const data = await graphql(queryStr, { cursor, q: queryVars });
    const conn = data.orders;
    orders.push(...conn.nodes);
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);
  return orders;
}

// ── SP fee extraction ─────────────────────────────────────────────────────────

/**
 * Sum Shopify Payments transaction fees for successful SALE/CAPTURE transactions
 * processed on `date` (store-local via processedAt).
 * Falls back to transaction.fees flat+rate when balanceTransactions unavailable.
 *
 * Returns { total, hasConversionFee, conversionFeeAmount }
 * hasConversionFee is true when a fee with type PAYOUT_CONVERSION_FEE is found.
 */
function extractSpFees(order, date, timezone) {
  let total = 0;
  let conversionFeeAmount = 0;
  let hasConversionFee = false;

  // Order.transactions is a plain list (older fixtures used { nodes }).
  const txns = (Array.isArray(order.transactions) ? order.transactions : order.transactions?.nodes) || [];
  for (const txn of txns) {
    const kind = (txn.kind || '').toUpperCase();
    const status = (txn.status || '').toUpperCase();
    if (!['SALE', 'CAPTURE'].includes(kind)) continue;
    if (status !== 'SUCCESS') continue;
    const processedDay = txn.processedAt ? dayInZone(txn.processedAt, timezone) : null;
    if (processedDay && processedDay !== date) continue;

    const fees = txn.fees || [];
    for (const fee of fees) {
      // TransactionFee.amount is the whole fee; rateFee (old fixtures) is not a real field.
      const flat = parseFloat(fee.flatFee?.amount ?? 0) || 0;
      const rate = parseFloat(fee.rateFee?.amount ?? 0) || 0;
      const feeTotal = (fee.amount?.amount != null ? parseFloat(fee.amount.amount) || 0 : flat + rate) + (parseFloat(fee.taxAmount?.amount ?? 0) || 0);
      total += feeTotal;
      const feeType = `${fee.type || ''} ${fee.rateName || ''}`.toUpperCase();
      if (/CONVERSION|PAYOUT|CURRENCY/.test(feeType)) {
        hasConversionFee = true;
        conversionFeeAmount += feeTotal;
      }
    }
  }
  return { total, hasConversionFee, conversionFeeAmount };
}

// ── Main day fetch ────────────────────────────────────────────────────────────

/**
 * Fetch all true-profit data for a single store-local day.
 *
 * @param {Function} graphql    - Shopify Admin GraphQL (read-only)
 * @param {object}   db         - SQLite DB (for variant cost cache)
 * @param {object}   cfg        - store config
 * @param {string}   date       - 'YYYY-MM-DD' in store-local time
 * @param {string}   timezone   - IANA timezone
 * @param {object}   [opts]
 * @param {boolean}  [opts.hasReadAllOrders=false] - true if read_all_orders scope available
 * @param {number}   [opts.updatedWindowDays=7]    - days back for updated_at window
 * @returns {Promise<TrueDayResult>}
 */
export async function fetchTrueDay(graphql, db, cfg, date, timezone, opts = {}) {
  const { hasReadAllOrders = false, updatedWindowDays = hasReadAllOrders ? 90 : 7 } = opts;
  const warnings = [];
  const flags = [];

  if (!hasReadAllOrders) {
    warnings.push('read_all_orders scope not confirmed; refunds from orders older than the update window may be missed');
  }

  // ── 1. Orders created on this day ──────────────────────────────────────────
  const createdQ = `created_at:>='${date}T00:00:00-00:00' created_at:<='${date}T23:59:59-00:00' -test_mode:true`;
  const createdOrders = await paginateOrders(graphql, ORDERS_FOR_DAY_QUERY, createdQ);

  // ── 2. Orders updated recently (for cross-period refunds) ──────────────────
  // Calculate cutoff: date minus updatedWindowDays
  const dateParts = date.split('-').map(Number);
  const cutoffDate = new Date(Date.UTC(dateParts[0], dateParts[1] - 1, dateParts[2]));
  cutoffDate.setUTCDate(cutoffDate.getUTCDate() - updatedWindowDays);
  const cutoff = cutoffDate.toISOString().slice(0, 10);

  const updatedQ = `updated_at:>='${cutoff}T00:00:00-00:00' updated_at:<='${date}T23:59:59-00:00' -test_mode:true -created_at:>='${date}T00:00:00-00:00'`;
  let updatedOrders = [];
  try {
    updatedOrders = await paginateOrders(graphql, ORDERS_UPDATED_QUERY, updatedQ);
  } catch (err) {
    if (!hasReadAllOrders) {
      warnings.push(`Could not fetch updated orders (scope may be missing): ${err.message}`);
      flags.push('REFUNDS_INCOMPLETE:missing_read_all_orders');
    } else {
      throw err;
    }
  }

  // ── 3. ShopifyQL reconciliation ────────────────────────────────────────────
  let shopifyQLNet = null;
  let shopifyQLGross = null;
  let shopifyQLDiscounts = null;
  let shopifyQLReturns = null;
  try {
    const qlData = await graphql(
      `query TruePnlQL($q: String!) {
        shopifyqlQuery(query: $q) {
          parseErrors
          tableData { columns { name } rows }
        }
      }`,
      { q: SHOPIFY_QL_TRUE(date) },
    );
    const ql = qlData.shopifyqlQuery;
    const cols = (ql.tableData?.columns || []).map((c) => c.name);
    const rows = ql.tableData?.rows || [];
    // parseErrors is a scalar (String) in API 2026-07; normalise to array for compat
    const rawPe = ql.parseErrors;
    const peArr = Array.isArray(rawPe) ? rawPe : (rawPe ? [rawPe] : []);
    if (peArr.length) {
      warnings.push(`ShopifyQL parse errors: ${JSON.stringify(peArr)}`);
    }
    // Sum all channels — rows may be arrays (index) or objects (column name)
    const iGross = cols.indexOf('gross_sales');
    const iDisc = cols.indexOf('discounts');
    const iRet = cols.indexOf('returns');
    const iNet = cols.indexOf('net_sales');
    const getCell = (row, i, name) => Array.isArray(row) ? row[i] : row[name];
    let gross = 0, disc = 0, ret = 0, net = 0;
    for (const row of rows) {
      gross += parseFloat(getCell(row, iGross, 'gross_sales') ?? 0) || 0;
      disc += Math.abs(parseFloat(getCell(row, iDisc, 'discounts') ?? 0) || 0);
      ret += Math.abs(parseFloat(getCell(row, iRet, 'returns') ?? 0) || 0);
      net += parseFloat(getCell(row, iNet, 'net_sales') ?? 0) || 0;
    }
    shopifyQLGross = gross;
    shopifyQLDiscounts = disc;
    shopifyQLReturns = ret;
    shopifyQLNet = net;
  } catch (err) {
    warnings.push(`ShopifyQL query failed: ${err.message}`);
  }

  // ── 4. Process created-day orders ─────────────────────────────────────────
  let grossRev = 0;
  let discounts = 0;
  let spFeesOnDate = 0;
  let cogsOnDate = 0;
  let cogsFallbackUnits = 0;
  const cogsFallbackFlags = [];
  let orderCount = 0;
  const processedOrderIds = new Set();

  for (const order of createdOrders) {
    // Filter to store-local date
    const createdDay = order.createdAt ? dayInZone(order.createdAt, timezone) : null;
    if (createdDay && createdDay !== date) continue;
    // Drop cancelled orders
    if (order.cancelledAt) continue;
    // Drop test orders
    if (order.test) continue;

    processedOrderIds.add(order.id);
    orderCount++;

    // Gross = subtotal (before refunds)
    const subtotal = parseFloat(order.subtotalPriceSet?.shopMoney?.amount ?? 0) || 0;
    grossRev += subtotal;

    // Discounts
    const disc = parseFloat(order.totalDiscountsSet?.shopMoney?.amount ?? 0) || 0;
    discounts += disc;

    // SP fees for transactions on this date
    const spFeesResult = extractSpFees(order, date, timezone);
    spFeesOnDate += spFeesResult.total;

    // COGS from line items
    for (const item of order.lineItems?.nodes || []) {
      const qty = item.quantity || 0;
      const variantId = item.variantId || null;
      const liveUnitCost = item.variant?.inventoryItem?.unitCost?.amount;
      const liveCostCcy = item.variant?.inventoryItem?.unitCost?.currencyCode;

      const { unitCost, fallback } = lookupVariantCost(db, cfg, variantId, liveUnitCost, liveCostCcy);

      if (fallback || unitCost == null) {
        // Fallback: cogs_pct_fallback × discounted line total
        const lineTotal = parseFloat(item.discountedTotalSet?.shopMoney?.amount ?? 0) || 0;
        cogsOnDate += lineTotal * cfg.cogsPctFallback;
        cogsFallbackUnits += qty;
        if (variantId) cogsFallbackFlags.push(variantId);
        flags.push(`COGS_FALLBACK:variant=${variantId || 'unknown'}`);
      } else {
        cogsOnDate += qty * unitCost;
      }
    }
  }

  // ── 5. Process refunds on this date (from all orders) ─────────────────────
  let refundsOnDate = 0;
  let cogsReversalsOnDate = 0; // COGS reversed for restocked refunds

  const allRefundOrders = [...createdOrders, ...updatedOrders];

  for (const order of allRefundOrders) {
    if (order.test) continue;
    for (const refund of order.refunds || []) {
      const refundDay = refund.createdAt ? dayInZone(refund.createdAt, timezone) : null;
      if (refundDay !== date) continue;

      // Refund amount on this date
      const refundAmt = parseFloat(refund.totalRefundedSet?.shopMoney?.amount ?? 0) || 0;
      refundsOnDate += refundAmt;

      // COGS reversal for restocked line items
      for (const rli of refund.refundLineItems?.nodes || []) {
        const restockType = (rli.restockType || '').toUpperCase();
        // RETURN or CANCEL → reverse COGS
        if (restockType !== 'RETURN' && restockType !== 'CANCEL') continue;

        const qty = rli.quantity || 0;
        const variantId = rli.lineItem?.variantId || null;
        const liveUnitCost = rli.lineItem?.variant?.inventoryItem?.unitCost?.amount;
        const liveCostCcy = rli.lineItem?.variant?.inventoryItem?.unitCost?.currencyCode;

        const { unitCost, fallback } = lookupVariantCost(db, cfg, variantId, liveUnitCost, liveCostCcy);
        if (fallback || unitCost == null) {
          const lineTotal = parseFloat(rli.lineItem?.originalTotalSet?.shopMoney?.amount ?? 0) || 0;
          const originalQty = rli.lineItem?.quantity || 1;
          cogsReversalsOnDate += (lineTotal / originalQty) * qty * cfg.cogsPctFallback;
        } else {
          cogsReversalsOnDate += qty * unitCost;
        }
      }
    }
  }

  // ── 6. Net revenue ─────────────────────────────────────────────────────────
  // For daily runs: grossRev is from orders created today (without refunds)
  // netRev = grossRev - discounts - refundsOnDate
  const netRev = grossRev - discounts - refundsOnDate;

  // ── 7. Reconciliation check ────────────────────────────────────────────────
  let reconciliationFlag = false;
  if (shopifyQLNet != null) {
    const diff = Math.abs(netRev - shopifyQLNet);
    if (diff > 0.01) {
      reconciliationFlag = true;
      flags.push(
        `RECONCILIATION_MISMATCH:computed=${netRev.toFixed(2)},shopifyQL=${shopifyQLNet.toFixed(2)},diff=${diff.toFixed(2)}`,
      );
      warnings.push(
        `Net revenue reconciliation mismatch: computed ${netRev.toFixed(2)} vs ShopifyQL ${shopifyQLNet.toFixed(2)} (diff ${diff.toFixed(2)})`,
      );
    }
  }

  return {
    grossRev,
    discounts,
    refundsOnDate,
    netRev,
    cogsOnDate,
    cogsReversalsOnDate,
    cogsFallbackFlags: [...new Set(cogsFallbackFlags)],
    spFeesOnDate,
    orderCount,
    shopifyQLNet,
    shopifyQLGross,
    shopifyQLDiscounts,
    shopifyQLReturns,
    reconciliationFlag,
    warnings,
    flags,
  };
}
