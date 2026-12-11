/**
 * R70 Part A — wiring test.
 * Verifies that createApp passes makeGraphql through buildMetricsDeps,
 * and that the GET /metrics/v1/adler-house response includes disputes (non-null).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { openDatabase } from '../server/db.js';
import { ensureTrackingSchema } from '../server/tracking/schema.js';
import { ensurePnlSchema } from '../server/pnl/schema.js';
import { createApp } from '../server/app.js';
import { buildMetricsDeps } from '../server/metrics/routes.js';

process.env.METRICS_API_TOKEN = 'wiring-test-token';
process.env.NODE_ENV = 'test';

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r70-wiring-'));
  const db = openDatabase({ dataDir: dir });
  ensureTrackingSchema(db);
  ensurePnlSchema(db);
  return db;
}

async function listenApp(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function call(server, method, urlPath, headers = {}) {
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}${urlPath}`;
  const res = await fetch(url, { method, headers });
  const body = await res.json();
  return { status: res.status, body };
}

test('buildMetricsDeps exports a function', () => {
  const deps = buildMetricsDeps();
  assert.equal(typeof deps.makeGraphql, 'function', 'makeGraphql should be a function');
});

test('buildMetricsDeps: overrides are merged', () => {
  const fakeFetch = () => {};
  const deps = buildMetricsDeps({ fetchImpl: fakeFetch });
  assert.equal(typeof deps.makeGraphql, 'function');
  assert.equal(deps.fetchImpl, fakeFetch);
});

test('createApp accepts opts.metricsDeps', () => {
  const db = freshDb();
  let makeGraphqlCalled = false;

  const fakeMakeGraphql = (db, store, opts) => {
    makeGraphqlCalled = true;
    return async (query) => {
      // Return minimal valid response for all queries
      if (query.includes('shopifyPaymentsAccount')) {
        return { data: { shopifyPaymentsAccount: { disputes: { nodes: [] } } }, errors: [] };
      }
      if (query.includes('orders')) {
        return { orders: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } };
      }
      return {};
    };
  };

  const app = createApp(db, { metricsDeps: { makeGraphql: fakeMakeGraphql, fetchImpl: () => Promise.resolve({ ok: false }) } });
  assert.ok(app, 'createApp with metricsDeps should not throw');
  db.close();
});

test('GET /metrics/v1/adler-house: disputes field is non-null in response', async () => {
  const db = freshDb();

  // Seed FX rates so the request can proceed
  const now = new Date().toISOString();
  for (let d = 1; d <= 10; d++) {
    const dd = String(d).padStart(2, '0');
    try {
      db.prepare(
        `INSERT OR IGNORE INTO fx_daily (base, quote, date, rate, source, fetched_at) VALUES ('CAD', 'USD', ?, 0.73, 'test', ?)`,
      ).run(`2026-12-${dd}`, now);
    } catch { /* skip if table doesn't exist */ }
  }

  let makeGraphqlCallCount = 0;
  const fakeMakeGraphql = (_db, _store, _opts) => {
    makeGraphqlCallCount++;
    return async (query) => {
      if (query.includes('shopifyPaymentsAccount')) {
        return { data: { shopifyPaymentsAccount: { disputes: { nodes: [] } } }, errors: [] };
      }
      if (query.includes('orders')) {
        return { orders: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } };
      }
      if (query.includes('customer')) {
        // GAQL-style (but we use fetchImpl for that)
        return { data: [] };
      }
      return {};
    };
  };

  const app = createApp(db, {
    metricsDeps: {
      makeGraphql: fakeMakeGraphql,
      fetchImpl: async () => ({
        ok: false,
        status: 503,
        json: async () => ({ error: 'mock' }),
      }),
    },
  });

  const server = await listenApp(app);
  try {
    const r = await call(server, 'GET',
      '/metrics/v1/adler-house?from=2026-12-03&to=2026-12-03',
      { Authorization: 'Bearer wiring-test-token' },
    );

    assert.equal(r.status, 200, `expected 200, got ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);
    assert.ok(r.body.disputes !== null && r.body.disputes !== undefined,
      'disputes field must not be null (R70 wiring fix)');
    assert.ok(typeof r.body.disputes === 'object', 'disputes must be an object');
    assert.ok(Array.isArray(r.body.disputes.list), 'disputes.list must be an array');
    assert.ok('amounts_available' in r.body.disputes, 'amounts_available must be present');
  } finally {
    server.close();
    db.close();
  }
});
