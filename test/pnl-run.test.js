import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { PnlStoreMismatch, assertStore, buildClients } from '../server/pnl/clients.js';
import { classifyOrder } from '../server/pnl/shopify.js';
import { isDayFinished } from '../server/pnl/run.js';

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-pnl-run-'));
  return openDatabase({ dataDir: dir });
}

// ── assertStore ───────────────────────────────────────────────────────────────

test('assertStore: throws PnlStoreMismatch on domain mismatch', async () => {
  const mockGraphql = async () => ({
    shop: {
      myshopifyDomain: 'wrong-domain.myshopify.com',
      ianaTimezone: 'America/Vancouver',
      currencyCode: 'USD',
    },
  });
  const cfg = {
    slug: 'adler-house',
    shopifyDomain: 'mijgiu-xs.myshopify.com',
    currency: 'USD',
    timezone: 'America/Vancouver',
  };
  await assert.rejects(
    () => assertStore(mockGraphql, cfg),
    (err) => {
      assert.ok(err instanceof PnlStoreMismatch, `expected PnlStoreMismatch, got ${err.constructor.name}`);
      assert.ok(err.message.includes('domain'), `expected domain in message: ${err.message}`);
      return true;
    },
  );
});

test('assertStore: throws PnlStoreMismatch on currency mismatch', async () => {
  const mockGraphql = async () => ({
    shop: {
      myshopifyDomain: 'mijgiu-xs.myshopify.com',
      ianaTimezone: 'America/Vancouver',
      currencyCode: 'GBP', // wrong
    },
  });
  const cfg = {
    slug: 'adler-house',
    shopifyDomain: 'mijgiu-xs.myshopify.com',
    currency: 'USD',
    timezone: 'America/Vancouver',
  };
  await assert.rejects(
    () => assertStore(mockGraphql, cfg),
    (err) => {
      assert.ok(err instanceof PnlStoreMismatch);
      assert.ok(err.message.includes('currency'));
      return true;
    },
  );
});

test('assertStore: timezone mismatch logs warning and returns live timezone (no throw)', async () => {
  const mockGraphql = async () => ({
    shop: {
      myshopifyDomain: 'mijgiu-xs.myshopify.com',
      ianaTimezone: 'America/Toronto', // different from config
      currencyCode: 'USD',
    },
  });
  const cfg = {
    slug: 'adler-house',
    shopifyDomain: 'mijgiu-xs.myshopify.com',
    currency: 'USD',
    timezone: 'America/Vancouver',
  };
  // R62 fix: no longer throws — logs a warning and uses the live timezone
  const result = await assertStore(mockGraphql, cfg);
  assert.equal(result.shopTimezone, 'America/Toronto', 'should return live timezone on mismatch');
});

test('assertStore: succeeds and returns shopTimezone', async () => {
  const mockGraphql = async () => ({
    shop: {
      myshopifyDomain: 'mijgiu-xs.myshopify.com',
      ianaTimezone: 'America/Vancouver',
      currencyCode: 'USD',
    },
  });
  const cfg = {
    slug: 'adler-house',
    shopifyDomain: 'mijgiu-xs.myshopify.com',
    currency: 'USD',
    timezone: 'America/Vancouver',
  };
  const result = await assertStore(mockGraphql, cfg);
  assert.equal(result.shopTimezone, 'America/Vancouver');
});

test('assertStore: null cfg timezone accepted, returns live timezone', async () => {
  const mockGraphql = async () => ({
    shop: {
      myshopifyDomain: 'dbsn1p-tm.myshopify.com',
      ianaTimezone: 'Europe/London',
      currencyCode: 'GBP',
    },
  });
  const cfg = {
    slug: 'adler-bay',
    shopifyDomain: 'dbsn1p-tm.myshopify.com',
    currency: 'GBP',
    timezone: null,
  };
  const result = await assertStore(mockGraphql, cfg);
  assert.equal(result.shopTimezone, 'Europe/London');
});

// ── Mutation guard in graphql wrapper ────────────────────────────────────────

test('buildClients: graphql wrapper blocks mutation strings', async () => {
  const db = tempDb();
  const cfg = {
    slug: 'adler-house',
    shopifyDomain: 'mijgiu-xs.myshopify.com',
    currency: 'USD',
    timezone: 'America/Vancouver',
    adsCustomerId: '5957841942',
    adsCurrency: 'CAD',
    metaAdAccountId: null,
    sheetId: null,
    cogsPctFallback: 0.33,
    mbFeePct: 0.10,
    cadToStoreFxFallback: 0.71,
  };

  const { graphql } = buildClients(db, cfg);

  await assert.rejects(
    () => graphql('mutation { productUpdate(input: {}) { product { id } } }'),
    (err) => {
      assert.ok(err.message.includes('mutation') || err.message.includes('PNL'));
      return true;
    },
  );
});

// ── DB unique constraint: double live-ok run ──────────────────────────────────

test('DB unique constraint prevents double live-ok run for same store+date', () => {
  const db = tempDb();

  db.prepare(`
    INSERT INTO pnl_runs (store, date, mode, status, row_json, recap_text, error, started_at, finished_at)
    VALUES ('adler-house', '2026-11-20', 'live', 'ok', '{}', '', '', '', '')
  `).run();

  assert.throws(
    () => {
      db.prepare(`
        INSERT INTO pnl_runs (store, date, mode, status, row_json, recap_text, error, started_at, finished_at)
        VALUES ('adler-house', '2026-11-20', 'live', 'ok', '{}', '', '', '', '')
      `).run();
    },
    /UNIQUE/i,
    'Second live-ok insert for same store+date should throw UNIQUE constraint error',
  );
});

test('DB allows multiple dry runs for same store+date', () => {
  const db = tempDb();

  db.prepare(`
    INSERT INTO pnl_runs (store, date, mode, status, row_json, recap_text, error, started_at, finished_at)
    VALUES ('adler-house', '2026-11-20', 'dry', 'ok', '{}', '', '', '', '')
  `).run();

  // Should not throw
  db.prepare(`
    INSERT INTO pnl_runs (store, date, mode, status, row_json, recap_text, error, started_at, finished_at)
    VALUES ('adler-house', '2026-11-20', 'dry', 'ok', '{}', '', '', '', '')
  `).run();

  const count = db.prepare(`SELECT COUNT(*) AS n FROM pnl_runs WHERE mode='dry'`).get();
  assert.equal(count.n, 2);
});

test('DB allows live-error then live-ok (error does not block ok)', () => {
  const db = tempDb();

  db.prepare(`
    INSERT INTO pnl_runs (store, date, mode, status, row_json, recap_text, error, started_at, finished_at)
    VALUES ('adler-house', '2026-11-20', 'live', 'error', '{}', '', 'some error', '', '')
  `).run();

  // Should not throw — unique index is partial (mode=live AND status=ok)
  assert.doesNotThrow(() => {
    db.prepare(`
      INSERT INTO pnl_runs (store, date, mode, status, row_json, recap_text, error, started_at, finished_at)
      VALUES ('adler-house', '2026-11-20', 'live', 'ok', '{}', '', '', '', '')
    `).run();
  });
});

// ── Cancelled order subtraction logic ────────────────────────────────────────

test('classifyOrder: cancelled order classification still works (not skipped before classify)', () => {
  // classifyOrder itself doesn't know about cancellation — that's handled in fetchDayRevenue
  // But we can verify the journey is read correctly
  const order = {
    cancelledAt: '2026-11-20T10:00:00Z',
    customerJourneySummary: {
      lastVisit: { utmParameters: { source: 'google' }, landingPage: '', referrerUrl: '' },
      firstVisit: null,
    },
  };
  // Even cancelled orders have classifiable journeys
  assert.equal(classifyOrder(order), 'google');
});

// ── isDayFinished ─────────────────────────────────────────────────────────────

test('isDayFinished: a past date is always finished', () => {
  assert.equal(isDayFinished('2020-01-01', 'America/Vancouver'), true);
});

test('isDayFinished: no timezone returns true (permissive)', () => {
  assert.equal(isDayFinished('2026-11-20', null), true);
});

test('isDayFinished: future date is not finished', () => {
  // Far future date
  assert.equal(isDayFinished('2099-12-31', 'America/Vancouver'), false);
});

// ── pnl_writes table ─────────────────────────────────────────────────────────

test('pnl_writes references pnl_runs', () => {
  const db = tempDb();

  const runResult = db.prepare(`
    INSERT INTO pnl_runs (store, date, mode, status, row_json, recap_text, error, started_at, finished_at)
    VALUES ('adler-house', '2026-11-20', 'dry', 'ok', '{}', '', '', '', '')
  `).run();

  db.prepare(`
    INSERT INTO pnl_writes (run_id, tab, cell, old_val, new_val)
    VALUES (?, 'DEC 26', 'C2', '', '244.97')
  `).run(runResult.lastInsertRowid);

  const write = db.prepare(`SELECT * FROM pnl_writes WHERE run_id = ?`).get(runResult.lastInsertRowid);
  assert.equal(write.tab, 'DEC 26');
  assert.equal(write.cell, 'C2');
  assert.equal(write.new_val, '244.97');
});
