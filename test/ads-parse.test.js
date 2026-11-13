import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parseGaqlRow, parseItemId } from '../server/ads/composio.js';

const fixture = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'ads', 'gaql-day.json'), 'utf8'),
);

test('camelCase and snake_case GAQL rows both parse, string numbers coerced', () => {
  const camel = parseGaqlRow(fixture.data.results[0]);
  assert.equal(camel.item_id, 'shopify_us_1001_2001');
  assert.equal(camel.title, 'Sample Quilted Vest - Black / M');
  assert.equal(camel.impressions, 185); // "185" coerced
  assert.equal(camel.clicks, 6);
  assert.equal(camel.cost_micros, 3540000);
  assert.equal(camel.conversions, 0.5);
  assert.equal(camel.conversions_value, 49.99);

  const snake = parseGaqlRow(fixture.data.results[1]);
  assert.equal(snake.item_id, 'SHOPIFY_US_1002_2010');
  assert.equal(snake.title, 'Sample Snow Boot - 9');
  assert.equal(snake.impressions, 14);
  assert.equal(snake.clicks, 1);
  assert.equal(snake.cost_micros, 1168000);
  assert.equal(snake.conversions, 0);
  assert.equal(snake.conversions_value, 0);
});

test('item id parsing is case-insensitive', () => {
  assert.deepEqual(parseItemId('shopify_us_1001_2001'), { product_id: '1001', variant_id: '2001' });
  assert.deepEqual(parseItemId('SHOPIFY_US_1002_2010'), { product_id: '1002', variant_id: '2010' });
  assert.deepEqual(parseItemId('Shopify_CA_7_8'), { product_id: '7', variant_id: '8' });
});

test('non-matching item ids go to the Unmapped bucket', () => {
  assert.equal(parseItemId('custom_feed_123'), null);
  assert.equal(parseItemId(''), null);
  assert.equal(parseItemId('online:en:US:1234'), null);
  assert.equal(parseItemId('shopify_us_12'), null); // missing variant part
});

test('per-product sums plus Unmapped equal the account total', () => {
  const rows = fixture.data.results.map(parseGaqlRow);
  const total = rows.reduce((sum, row) => sum + row.cost_micros, 0);
  const perProduct = new Map();
  let unmapped = 0;
  for (const row of rows) {
    const parsed = parseItemId(row.item_id);
    if (!parsed) unmapped += row.cost_micros;
    else perProduct.set(parsed.product_id, (perProduct.get(parsed.product_id) || 0) + row.cost_micros);
  }
  const mapped = [...perProduct.values()].reduce((sum, value) => sum + value, 0);
  assert.equal(unmapped, 120000, 'unmapped bucket holds the custom_feed row');
  assert.equal(mapped + unmapped, total);
});
