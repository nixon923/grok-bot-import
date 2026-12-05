// R57 Step 5 tests: cart_data + customer_type bidding signals.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildConversionPayload } from '../server/tracking/composio.js';
import { extractCartItems, extractNewCustomer } from '../server/tracking/capture.js';

// Isolate from host env
process.env.COMPOSIO_TRANSPORT = 'rest';
delete process.env.COMPOSIO_API_KEY;

function makeRow(overrides = {}) {
  return {
    click_id_type: 'gclid',
    click_id: 'CjABC123def456789012345678901234',
    value: 100,
    currency: 'USD',
    conversion_time: '2026-12-03 10:00:00-08:00',
    order_id: '12345',
    user_data_hash_json: '{}',
    consent_ad_user_data: 'UNSPECIFIED',
    consent_ad_personalization: 'UNSPECIFIED',
    cart_json: '',
    new_customer: null,
    ...overrides,
  };
}

function makeConfig(overrides = {}) {
  return {
    ads_customer_id: '5957841942',
    conversion_action_id: '123456789',
    store_currency: 'USD',
    merchant_id: '12345678',
    feed_country_code: 'US',
    feed_language_code: 'en',
    merchant_item_id_format: 'shopify_{country}_{product_id}_{variant_id}',
    send_cart_data: 1,
    send_customer_type: 1,
    ...overrides,
  };
}

const CART_ITEMS = [
  { product_id: '6856369832023', variant_id: '40112111124567', sku: 'SKU-A', quantity: 2, unit_price: 29.99 },
  { product_id: '6856369832024', variant_id: '40112111124568', sku: 'SKU-B', quantity: 1, unit_price: 19.99 },
];

// ── payload with merchant set has the exact cart_data shape and id format ──

test('payload with merchant has cart_data with correct shape and id format', () => {
  const row = makeRow({ cart_json: JSON.stringify(CART_ITEMS), new_customer: 1 });
  const config = makeConfig();
  const payload = buildConversionPayload(row, config);
  const conv = payload.conversions[0];

  assert.ok(conv.cart_data, 'cart_data present');
  assert.equal(conv.cart_data.merchant_id, 12345678);
  assert.equal(conv.cart_data.feed_country_code, 'US');
  assert.equal(conv.cart_data.feed_language_code, 'en');
  assert.equal(conv.cart_data.items.length, 2);

  // Check ID format: shopify_US_{product_id}_{variant_id}
  assert.equal(conv.cart_data.items[0].product_id, 'shopify_US_6856369832023_40112111124567');
  assert.equal(conv.cart_data.items[0].quantity, 2);
  assert.equal(conv.cart_data.items[0].unit_price, 29.99);
  assert.equal(conv.cart_data.items[1].product_id, 'shopify_US_6856369832024_40112111124568');

  // customer_type
  assert.equal(conv.customer_type, 'NEW');
});

// ── no merchant → no cart_data ──

test('no merchant_id → no cart_data in payload', () => {
  const row = makeRow({ cart_json: JSON.stringify(CART_ITEMS) });
  const config = makeConfig({ merchant_id: '' });
  const payload = buildConversionPayload(row, config);
  const conv = payload.conversions[0];
  assert.equal(conv.cart_data, undefined, 'no cart_data without merchant_id');
});

// ── braid-only → no cart_data but customer_type present ──

test('gbraid → no cart_data but customer_type present', () => {
  const row = makeRow({
    click_id_type: 'gbraid',
    click_id: 'GbraidABC1234567890123456',
    cart_json: JSON.stringify(CART_ITEMS),
    new_customer: 0,
  });
  const config = makeConfig();
  const payload = buildConversionPayload(row, config);
  const conv = payload.conversions[0];

  assert.equal(conv.cart_data, undefined, 'no cart_data for gbraid');
  assert.equal(conv.customer_type, 'RETURNING', 'customer_type works with gbraid');
});

// ── custom id format ──

test('custom merchant_item_id_format uses sku', () => {
  const row = makeRow({ cart_json: JSON.stringify(CART_ITEMS) });
  const config = makeConfig({ merchant_item_id_format: 'custom_{sku}_{country}' });
  const payload = buildConversionPayload(row, config);
  const conv = payload.conversions[0];

  assert.equal(conv.cart_data.items[0].product_id, 'custom_SKU-A_US');
  assert.equal(conv.cart_data.items[1].product_id, 'custom_SKU-B_US');
});

// ── tax-inclusive price math ──

test('extractCartItems: tax-inclusive price backs out tax', () => {
  const order = {
    taxesIncluded: true,
    lineItems: {
      nodes: [{
        quantity: 2,
        sku: 'TEST',
        discountedTotalSet: { shopMoney: { amount: '50.00' } },
        taxLines: [{ priceSet: { shopMoney: { amount: '5.00' } } }],
        product: { legacyResourceId: '111' },
        variant: { legacyResourceId: '222' },
      }],
    },
  };

  const items = extractCartItems(order);
  assert.equal(items.length, 1);
  // unit_price = (50 - 5) / 2 = 22.5
  assert.equal(items[0].unit_price, 22.5);
  assert.equal(items[0].product_id, '111');
});

// ── extractNewCustomer ──

test('extractNewCustomer: 1 order = new, 2+ = returning', () => {
  assert.equal(extractNewCustomer({ customer: { numberOfOrders: '1' } }), 1);
  assert.equal(extractNewCustomer({ customer: { numberOfOrders: '0' } }), 1);
  assert.equal(extractNewCustomer({ customer: { numberOfOrders: '2' } }), 0);
  assert.equal(extractNewCustomer({ customer: { numberOfOrders: '5' } }), 0);
  assert.equal(extractNewCustomer({ customer: {} }), null);
  assert.equal(extractNewCustomer({}), null);
});

// ── adjustments unchanged (no cart_data or customer_type) ──

test('adjustment payloads have no cart_data or customer_type', async () => {
  const { buildAdjustmentPayload } = await import('../server/tracking/composio.js');
  const row = {
    event_type: 'restatement',
    click_id_type: 'gclid',
    click_id: 'CjABC123def456789012345678901234',
    value: 50,
    currency: 'USD',
    conversion_time: '2026-12-04 10:00:00-08:00',
    order_id: '12345',
    consent_ad_user_data: 'UNSPECIFIED',
    consent_ad_personalization: 'UNSPECIFIED',
  };
  const config = makeConfig();
  const payload = buildAdjustmentPayload(row, config);
  const adj = payload.conversion_adjustments?.[0];
  assert.ok(adj, 'adjustment present');
  assert.equal(adj.cart_data, undefined, 'no cart_data on adjustment');
  assert.equal(adj.customer_type, undefined, 'no customer_type on adjustment');
});
