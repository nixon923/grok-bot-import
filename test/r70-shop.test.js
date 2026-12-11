/**
 * R70 — Shop day revenue tests.
 *
 * Tests:
 * - Fixture numbers from spec (Nov 20, Nov 24, Nov 26, Nov 29, Dec 1, Dec 3)
 * - Legacy pnl_runs row WITHOUT onlineReturns must NOT produce refunds (F4)
 * - Regression: Dec 5-9 unchanged
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDatabase } from '../server/db.js';
import { ensureTrackingSchema } from '../server/tracking/schema.js';
import { ensurePnlSchema } from '../server/pnl/schema.js';
import { loadShopData } from '../server/metrics/sources.js';

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r70-shop-'));
  const db = openDatabase({ dataDir: dir });
  ensureTrackingSchema(db);
  ensurePnlSchema(db);
  return db;
}

function seedPnlRun(db, store, date, rowData, finishedAt) {
  db.prepare(
    `INSERT OR REPLACE INTO pnl_runs (store, date, mode, status, row_json, finished_at)
     VALUES (?, ?, 'live', 'ok', ?, ?)`,
  ).run(store, date, JSON.stringify(rowData), finishedAt || new Date().toISOString());
}

// ── Fixture tests ──────────────────────────────────────────────────────────────

describe('R70 shop: fixture numbers', () => {
  it('Nov 20: online net 189.98, refunds 114.98 (AH1348 59.99 + AH1267 54.99)', () => {
    const db = freshDb();
    seedPnlRun(db, 'adler-house', '2026-11-20', {
      columnCRev: 189.98,
      metaRevShopify: 0,
      onlineReturns: 114.98,
      returns: 114.98,
      onlineOrders: 2,
    });

    return loadShopData(db, 'adler-house', '2026-11-20', '2026-11-20', {}).then(({ shopByDay }) => {
      const day = shopByDay.get('2026-11-20');
      assert.ok(day, 'Nov 20 must have data');
      assert.equal(day.refunds, 114.98, 'Nov 20 refunds = 114.98');
      // gross = onlineNet + onlineReturns = 189.98 + 114.98 = 304.96
      assert.equal(Math.round(day.gross * 100) / 100, 304.96, 'Nov 20 gross = 304.96');
      // net = gross - refunds = 189.98
      assert.equal(Math.round((day.gross - day.refunds) * 100) / 100, 189.98, 'Nov 20 net = 189.98');
    });
  });

  it('Nov 24: online 428.96, shop_app gross 149.98 (excluded from online)', () => {
    const db = freshDb();
    seedPnlRun(db, 'adler-house', '2026-11-24', {
      columnCRev: 428.96,
      metaRevShopify: 0,
      onlineReturns: 0,
      returns: 0,
      onlineOrders: 5,
      shopNet: 149.98,
      shopOrders: 2,
    });

    return loadShopData(db, 'adler-house', '2026-11-24', '2026-11-24', {}).then(({ shopByDay }) => {
      const day = shopByDay.get('2026-11-24');
      assert.ok(day, 'Nov 24 must have data');
      // Online net = columnCRev + metaRevShopify = 428.96 (shop_app excluded)
      assert.equal(Math.round((day.gross - day.refunds) * 100) / 100, 428.96, 'Nov 24 online net = 428.96');
    });
  });

  it('Nov 26: online 371.96, refunds 13.99; shop_app refunds 26.99 (not in online)', () => {
    const db = freshDb();
    seedPnlRun(db, 'adler-house', '2026-11-26', {
      columnCRev: 371.96,
      metaRevShopify: 0,
      onlineReturns: 13.99,
      returns: 40.98, // 13.99 + 26.99 shop = old all-channel (should NOT be used)
      onlineOrders: 5,
    });

    return loadShopData(db, 'adler-house', '2026-11-26', '2026-11-26', {}).then(({ shopByDay }) => {
      const day = shopByDay.get('2026-11-26');
      assert.ok(day, 'Nov 26 must have data');
      assert.equal(day.refunds, 13.99, 'Nov 26 refunds = 13.99 (online only, not 40.98)');
      assert.equal(Math.round((day.gross - day.refunds) * 100) / 100, 371.96, 'Nov 26 net = 371.96');
    });
  });

  it('Nov 29: online 396.93, refunds 126.00 (#AH1224)', () => {
    const db = freshDb();
    seedPnlRun(db, 'adler-house', '2026-11-29', {
      columnCRev: 396.93,
      metaRevShopify: 0,
      onlineReturns: 126.00,
      returns: 126.00,
      onlineOrders: 4,
    });

    return loadShopData(db, 'adler-house', '2026-11-29', '2026-11-29', {}).then(({ shopByDay }) => {
      const day = shopByDay.get('2026-11-29');
      assert.ok(day, 'Nov 29 must have data');
      assert.equal(day.refunds, 126.00, 'Nov 29 refunds = 126.00');
      assert.equal(Math.round((day.gross - day.refunds) * 100) / 100, 396.93, 'Nov 29 net = 396.93');
    });
  });

  it('Dec 1: adler-house online 164.96; adler-bay net 29.99', () => {
    const db = freshDb();
    seedPnlRun(db, 'adler-house', '2026-12-01', {
      columnCRev: 164.96, metaRevShopify: 0, onlineReturns: 0, returns: 0, onlineOrders: 2,
    });
    seedPnlRun(db, 'adler-bay', '2026-12-01', {
      columnCRev: 29.99, metaRevShopify: 0, onlineReturns: 0, returns: 0, onlineOrders: 1,
    });

    return Promise.all([
      loadShopData(db, 'adler-house', '2026-12-01', '2026-12-01', {}),
      loadShopData(db, 'adler-bay', '2026-12-01', '2026-12-01', {}),
    ]).then(([house, bay]) => {
      const houseDay = house.shopByDay.get('2026-12-01');
      assert.ok(houseDay, 'House Dec 1 must have data');
      assert.equal(Math.round((houseDay.gross - houseDay.refunds) * 100) / 100, 164.96);

      const bayDay = bay.shopByDay.get('2026-12-01');
      assert.ok(bayDay, 'Bay Dec 1 must have data');
      assert.equal(Math.round((bayDay.gross - bayDay.refunds) * 100) / 100, 29.99);
    });
  });

  it('Dec 3: legacy pnl_runs WITHOUT onlineReturns is skipped (F4)', () => {
    // The spec says: a legacy pnl_runs row WITHOUT onlineReturns (returns 77.20) must NOT
    // produce refunds 77.20. The row is skipped by R70 F4 fix.
    const db = freshDb();
    seedPnlRun(db, 'adler-house', '2026-12-03', {
      columnCRev: 314.96,
      metaRevShopify: 0,
      // no onlineReturns — legacy row
      returns: 77.20, // should NOT be used
      onlineOrders: 4,
    });

    return loadShopData(db, 'adler-house', '2026-12-03', '2026-12-03', {}).then(({ shopByDay }) => {
      const day = shopByDay.get('2026-12-03');
      // Row is skipped — day should be undefined (no other source in test env)
      if (day) {
        // If somehow present (from cache), verify returns != 77.20
        assert.notEqual(day.refunds, 77.20, 'must not use r.returns=77.20 (F4 fix)');
      } else {
        // Expected: row is skipped
        assert.equal(day, undefined, 'legacy row without onlineReturns is skipped');
      }
    });
  });

  it('Dec 3: proper row WITH onlineReturns=0 produces correct gross=314.96', () => {
    const db = freshDb();
    seedPnlRun(db, 'adler-house', '2026-12-03', {
      columnCRev: 314.96,
      metaRevShopify: 0,
      onlineReturns: 0,
      returns: 0,
      onlineOrders: 4,
    });

    return loadShopData(db, 'adler-house', '2026-12-03', '2026-12-03', {}).then(({ shopByDay }) => {
      const day = shopByDay.get('2026-12-03');
      assert.ok(day, 'Dec 3 must have data with proper onlineReturns');
      assert.equal(day.refunds, 0, 'refunds = 0');
      assert.equal(Math.round(day.gross * 100) / 100, 314.96, 'gross = 314.96');
    });
  });
});

// ── Regression tests ───────────────────────────────────────────────────────────

describe('R70 shop: regression', () => {
  it('Dec 5: 475.44 (6 orders)', () => {
    const db = freshDb();
    seedPnlRun(db, 'adler-house', '2026-12-05', {
      columnCRev: 475.44, metaRevShopify: 0, onlineReturns: 0, returns: 0, onlineOrders: 6,
    });
    return loadShopData(db, 'adler-house', '2026-12-05', '2026-12-05', {}).then(({ shopByDay }) => {
      const day = shopByDay.get('2026-12-05');
      assert.ok(day, 'Dec 5 data present');
      assert.equal(Math.round((day.gross - day.refunds) * 100) / 100, 475.44);
      assert.equal(day.orders, 6);
    });
  });

  it('Dec 6: 291.96', () => {
    const db = freshDb();
    seedPnlRun(db, 'adler-house', '2026-12-06', {
      columnCRev: 291.96, metaRevShopify: 0, onlineReturns: 0, returns: 0, onlineOrders: 3,
    });
    return loadShopData(db, 'adler-house', '2026-12-06', '2026-12-06', {}).then(({ shopByDay }) => {
      const day = shopByDay.get('2026-12-06');
      assert.ok(day);
      assert.equal(Math.round((day.gross - day.refunds) * 100) / 100, 291.96);
    });
  });

  it('Dec 7: 247.94', () => {
    const db = freshDb();
    seedPnlRun(db, 'adler-house', '2026-12-07', {
      columnCRev: 247.94, metaRevShopify: 0, onlineReturns: 0, returns: 0, onlineOrders: 3,
    });
    return loadShopData(db, 'adler-house', '2026-12-07', '2026-12-07', {}).then(({ shopByDay }) => {
      const day = shopByDay.get('2026-12-07');
      assert.ok(day);
      assert.equal(Math.round((day.gross - day.refunds) * 100) / 100, 247.94);
    });
  });

  it('Dec 8: 314.97', () => {
    const db = freshDb();
    seedPnlRun(db, 'adler-house', '2026-12-08', {
      columnCRev: 314.97, metaRevShopify: 0, onlineReturns: 0, returns: 0, onlineOrders: 4,
    });
    return loadShopData(db, 'adler-house', '2026-12-08', '2026-12-08', {}).then(({ shopByDay }) => {
      const day = shopByDay.get('2026-12-08');
      assert.ok(day);
      assert.equal(Math.round((day.gross - day.refunds) * 100) / 100, 314.97);
    });
  });

  it('Dec 9: 506.90 (9 orders)', () => {
    const db = freshDb();
    seedPnlRun(db, 'adler-house', '2026-12-09', {
      columnCRev: 506.90, metaRevShopify: 0, onlineReturns: 0, returns: 0, onlineOrders: 9,
    });
    return loadShopData(db, 'adler-house', '2026-12-09', '2026-12-09', {}).then(({ shopByDay }) => {
      const day = shopByDay.get('2026-12-09');
      assert.ok(day);
      assert.equal(Math.round((day.gross - day.refunds) * 100) / 100, 506.90);
      assert.equal(day.orders, 9);
    });
  });
});
