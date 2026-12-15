import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { ensureAdsSchema } from '../server/ads/schema.js';

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-ads-schema-'));
  return openDatabase({ dataDir: dir });
}

function tableInfo(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((col) => `${col.name}:${col.type}:${col.notnull}:${col.dflt_value}`);
}

test('ads schema migrates twice cleanly and leaves existing tables unchanged', () => {
  const db = tempDb();
  const before = {
    stores: tableInfo(db, 'stores'),
    candidates: tableInfo(db, 'candidates'),
    jobs: tableInfo(db, 'jobs'),
  };

  // migrate() already ran ensureAdsSchema once inside openDatabase; run it again twice.
  ensureAdsSchema(db);
  ensureAdsSchema(db);

  assert.deepEqual(tableInfo(db, 'stores'), before.stores);
  assert.deepEqual(tableInfo(db, 'candidates'), before.candidates);
  assert.deepEqual(tableInfo(db, 'jobs'), before.jobs);

  for (const table of ['ads_accounts', 'ads_daily', 'ads_shop_daily', 'ads_products', 'fx_daily', 'ads_sync_runs', 'ads_saved_filters', 'ads_actions']) {
    const row = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table);
    assert.ok(row, `${table} exists`);
  }
});

test('ads schema seeds adler-house once with customer 5957841942 / CAD', () => {
  const db = tempDb();
  ensureAdsSchema(db);
  ensureAdsSchema(db);
  const rows = db.prepare(`SELECT * FROM ads_accounts WHERE store_slug = 'adler-house'`).all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].customer_id, '5957841942');
  assert.equal(rows[0].ads_currency, 'CAD');
  assert.equal(rows[0].channel, 'google');
  assert.equal(rows[0].exclude_label_index, 4);
  assert.equal(rows[0].exclude_label_value, 'exclude');
  // R86: every other store only gets an empty row (no customer, no Composio login).
  const others = db.prepare(`SELECT * FROM ads_accounts WHERE store_slug != 'adler-house'`).all();
  for (const row of others) assert.equal(row.customer_id, '', 'no other customer is seeded');
});
