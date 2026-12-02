import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Shopify Admin GraphQL Order has no checkoutToken field; requesting it fails the whole query.
for (const f of ['server/tracking/webhooks.js', 'server/tracking/backfill.js']) {
  test(`${f} order queries do not request checkoutToken`, () => {
    const src = readFileSync(f, 'utf8');
    const queries = src.match(/`[\s\S]*?query [\s\S]*?`/g) || [];
    assert.ok(queries.length > 0);
    for (const q of queries) assert.ok(!/^\s*checkoutToken\s*$/m.test(q), 'checkoutToken in GraphQL query');
  });
}
