/**
 * R63 — ShopifyQL `rows` field fix for P&L shop sync.
 * Verifies that fetchDayRevenue handles both row shapes returned by the API:
 *   - array rows  (each row is an ordered array)
 *   - object rows (each row is a key→value map)
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const COLUMNS = [
  { name: 'sales_channel', dataType: 'string' },
  { name: 'gross_sales',   dataType: 'number' },
  { name: 'returns',       dataType: 'number' },
  { name: 'net_sales',     dataType: 'number' },
  { name: 'orders',        dataType: 'number' },
];

function makeGraphql(rows) {
  return async (query) => {
    if (query.includes('shopifyqlQuery')) {
      return {
        shopifyqlQuery: {
          parseErrors: [],
          tableData: { columns: COLUMNS, rows },
        },
      };
    }
    return { orders: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } };
  };
}

describe('r63 — ShopifyQL rows field', () => {
  it('array rows: sums online store net and orders correctly', async () => {
    const { fetchDayRevenue } = await import('../server/pnl/shopify.js');
    // row: [channel, gross, returns, net, orders]
    const rows = [
      ['Online Store', '150.00', '0',    '150.00', '3'],
      ['Shop',          '50.00', '0',     '50.00', '1'],
    ];
    const result = await fetchDayRevenue(makeGraphql(rows), '2026-12-01', 'America/New_York');
    assert.equal(result.onlineNet,    150, 'array rows: onlineNet');
    assert.equal(result.onlineOrders,   3, 'array rows: onlineOrders');
    assert.equal(result.shopNet,       50, 'array rows: shopNet');
    assert.equal(result.shopOrders,     1, 'array rows: shopOrders');
    assert.equal(result.parseErrors.length, 0);
  });

  it('object rows: sums online store net and orders correctly', async () => {
    const { fetchDayRevenue } = await import('../server/pnl/shopify.js');
    // row: keyed by column name
    const rows = [
      { sales_channel: 'Online Store', gross_sales: '200.00', returns: '-10.00', net_sales: '190.00', orders: '5' },
      { sales_channel: 'Shop',         gross_sales:  '30.00', returns:    '0',   net_sales:  '30.00', orders: '2' },
    ];
    const result = await fetchDayRevenue(makeGraphql(rows), '2026-12-01', 'America/New_York');
    assert.equal(result.onlineNet,    190, 'object rows: onlineNet');
    assert.equal(result.onlineOrders,   5, 'object rows: onlineOrders');
    assert.equal(result.shopNet,       30, 'object rows: shopNet');
    assert.equal(result.shopOrders,     2, 'object rows: shopOrders');
    assert.equal(result.returns,       10, 'object rows: returns');
    assert.equal(result.parseErrors.length, 0);
  });
});
