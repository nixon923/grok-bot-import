import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { openDatabase } from '../server/db.js';
import { mockFetch } from '../server/ads/mock.js';
import { syncStore } from '../server/ads/sync.js';

process.env.ADS_MOCK = '1';

// Pin the clock like the other ads tests: mock data is seeded per (product:date).
mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-12T12:00:00-05:00').getTime() });

const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-ads-routes-')) });
await syncStore(db, 'adler-house', { backfill: true, fetchImpl: mockFetch });

const { createApp } = await import('../server/app.js');
const app = createApp(db);
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());

async function call(method, pathname, body) {
  const response = await fetch(base + pathname, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
}

test('GET /api/ads/accounts lists the account and never leaks secrets', async () => {
  const { status, body } = await call('GET', '/api/ads/accounts');
  assert.equal(status, 200);
  assert.equal(typeof body.composio_key_set, 'boolean');
  assert.equal(body.mock, true);
  const account = body.accounts.find((row) => row.store_slug === 'adler-house');
  assert.ok(account);
  assert.equal(account.channel, 'google');
  const text = JSON.stringify(body);
  assert.ok(!/api[-_]?key/i.test(text), 'no key field anywhere in the payload');
});

test('PUT /api/ads/accounts validates digits-only IDs and normalizes spacing', async () => {
  const bad = await call('PUT', '/api/ads/accounts/adler-house', { customer_id: 'abc123' });
  assert.equal(bad.status, 400);
  const spaced = await call('PUT', '/api/ads/accounts/adler-house', { customer_id: '595 784-1942' });
  assert.equal(spaced.status, 200);
  assert.equal(spaced.body.account.customer_id, '5957841942');
  assert.equal(spaced.body.account.store_slug, 'adler-house');
});

test('POST /api/ads/setup-check returns the checklist in mock mode', async () => {
  const { status, body } = await call('POST', '/api/ads/setup-check/adler-house', {});
  assert.equal(status, 200);
  assert.equal(body.mock, true);
  const byId = Object.fromEntries(body.checks.map((check) => [check.id, check]));
  assert.equal(byId.composio_key.state, 'ok', 'mock counts as ok');
  assert.equal(byId.account.state, 'ok');
  assert.match(byId.account.detail, /Sample Ads Account/);
  assert.equal(byId.campaigns.state, 'ok');
  assert.match(byId.campaigns.detail, /1 PMax · 1 Shopping/);
  assert.equal(byId.label.state, 'ok', '"include" on the label is not a stranger value');
  assert.equal(byId.exclusion_rule.state, 'ok');
  assert.match(byId.exclusion_rule.detail, /found in 1 of 2 campaigns/);
  assert.equal(byId.shopify_scope.state, 'ok');
  // The check stored the account currency and time zone.
  const account = db.prepare(`SELECT ads_currency, ads_time_zone FROM ads_accounts WHERE store_slug = 'adler-house'`).get();
  assert.equal(account.ads_currency, 'CAD');
  assert.equal(account.ads_time_zone, 'America/Toronto');
});

test('setup check fails soft when no customer id is configured', async () => {
  db.prepare(`INSERT OR IGNORE INTO ads_accounts (store_slug, channel, created_at, updated_at) VALUES ('adler-bay', 'google', ?, ?)`)
    .run(new Date().toISOString(), new Date().toISOString());
  const { status, body } = await call('POST', '/api/ads/setup-check/adler-bay', {});
  assert.equal(status, 200);
  const customer = body.checks.find((check) => check.id === 'customer');
  assert.equal(customer.state, 'fail');
  assert.match(customer.detail, /customer ID/i);
});

test('POST /api/ads/sync accepts backfill and logs the run kind', async () => {
  const { status, body } = await call('POST', '/api/ads/sync/adler-house', { backfill: true });
  assert.equal(status, 200);
  assert.equal(body.run.kind, 'backfill');
  for (let i = 0; i < 100; i += 1) {
    const poll = await call('GET', '/api/ads/sync/adler-house');
    if (!poll.body.running) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const runs = (await call('GET', '/api/ads/sync/adler-house')).body.runs;
  assert.equal(runs[0].status, 'ok');
});
