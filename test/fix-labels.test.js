import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { statusLabel } from '../server/intake/run.js';

test('an approved job reads Draft in Shopify, never published', () => {
  assert.equal(statusLabel('done', { shopify_product_id: '10207749570807' }), 'Draft in Shopify');
  assert.equal(statusLabel('done', { shopify_product_id: '1', shopify_status: 'draft' }), 'Draft in Shopify');
  assert.equal(statusLabel('ready_for_review', { quote: { price: 49.99 } }), 'Ready');
  assert.equal(statusLabel('ready_for_review', { quote: { price: 59.99, needs_cost: true } }), 'Needs cost');
  assert.equal(statusLabel('ready_for_review', { quote: null }), 'Needs cost');
  const queue = fs.readFileSync(new URL('../src/QueuePage.jsx', import.meta.url), 'utf8');
  assert.match(queue, /'Draft in Shopify', groups\.done_today/);
  assert.doesNotMatch(queue, /Done today/);
  assert.doesNotMatch(queue, />\s*Published\s*</i);
});
