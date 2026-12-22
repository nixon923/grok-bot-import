/**
 * server/metrics/refunds.js — R105
 *
 * One refund source for every metrics day (live or final): Admin API order refunds.
 * Counts money actually refunded, including amount-only refunds (no line items) and
 * Ethoca / chargeback auto-prevention refunds. Bucketed by refund createdAt in shop tz.
 * Online Store refunds → `online`; Shop-app refunds → `shop`.
 */

import { dayInZone } from '../ads/shopify.js';
import { isOnlineStore } from '../pnl/shopify.js';

export const REFUND_PAGE_CAP = 40;

function dateAdd(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const REFUND_ORDERS_QUERY = `
query RefundOrders($cursor: String, $q: String!) {
  orders(first: 50, after: $cursor, query: $q) {
    pageInfo { hasNextPage endCursor }
    nodes {
      name
      sourceName
      app { name }
      tags
      refunds {
        id
        createdAt
        note
        totalRefundedSet { shopMoney { amount } }
        transactions(first: 20) { nodes { kind status amountSet { shopMoney { amount } } } }
        refundLineItems(first: 1) { nodes { id } }
      }
    }
  }
}`;

function num(v) {
  const n = parseFloat(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Amount of one refund: totalRefundedSet, else the sum of SUCCESS REFUND transactions.
 * Never derived from line items (amount-only refunds have none).
 */
export function refundAmount(refund) {
  const total = num(refund?.totalRefundedSet?.shopMoney?.amount);
  if (total > 0) return total;
  const txs = refund?.transactions?.nodes || refund?.transactions || [];
  let sum = 0;
  for (const t of Array.isArray(txs) ? txs : []) {
    if (String(t.kind).toUpperCase() === 'REFUND' && String(t.status).toUpperCase() === 'SUCCESS') {
      sum += num(t.amountSet?.shopMoney?.amount);
    }
  }
  return sum;
}

/**
 * @returns {Promise<{online: object[], shop: object[], online_total: number, shop_total: number}>}
 * Throws if the Admin API read fails (callers keep previous values).
 */
export async function fetchRefundsForDay(graphql, date, shopTz) {
  const from = dateAdd(date, -1);
  const to = dateAdd(date, 4); // refunds can complete / orders be edited days later
  const q = `updated_at:>='${from}T00:00:00Z' updated_at:<='${to}T23:59:59Z' test:false`;
  const online = [];
  const shop = [];
  let cursor = null;
  let page = 0;

  do {
    page++;
    if (page > REFUND_PAGE_CAP) {
      console.warn(`[metrics/refunds] ${date}: ${REFUND_PAGE_CAP}-page cap hit, refunds may be incomplete`);
      break;
    }
    const data = await graphql(REFUND_ORDERS_QUERY, { cursor, q });
    const conn = data.orders;
    for (const order of conn.nodes || []) {
      for (const refund of order.refunds || []) {
        if (dayInZone(refund.createdAt, shopTz || 'UTC') !== date) continue;
        const amount = refundAmount(refund);
        if (!(amount > 0)) continue;
        const entry = {
          order: order.name,
          refund_created_at: refund.createdAt,
          amount,
          channel: order.sourceName || 'web',
          note: refund.note || null,
        };
        if (isOnlineStore(order.sourceName, order.app?.name)) online.push(entry);
        else shop.push(entry);
      }
    }
    cursor = conn.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);

  const sum = (l) => l.reduce((s, e) => s + e.amount, 0);
  return { online, shop, online_total: sum(online), shop_total: sum(shop) };
}
