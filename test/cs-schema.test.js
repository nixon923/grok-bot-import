import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { ensureCsSchema, getCsStore, listCsStores } from '../server/cs/schema.js';
import { AGENT_NAMES, defaultSignature, pickAgentName } from '../server/cs/names.js';

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-cs-schema-'));
  return openDatabase({ dataDir: dir });
}

function tableInfo(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((col) => `${col.name}:${col.type}:${col.notnull}:${col.dflt_value}`);
}

test('cs schema migrates twice cleanly and leaves existing tables unchanged', () => {
  const db = tempDb();
  const before = {
    stores: tableInfo(db, 'stores'),
    candidates: tableInfo(db, 'candidates'),
    jobs: tableInfo(db, 'jobs'),
    ads_accounts: tableInfo(db, 'ads_accounts'),
    ads_daily: tableInfo(db, 'ads_daily'),
  };

  // migrate() already ran ensureCsSchema once inside openDatabase; run it again twice.
  ensureCsSchema(db);
  ensureCsSchema(db);

  assert.deepEqual(tableInfo(db, 'stores'), before.stores);
  assert.deepEqual(tableInfo(db, 'candidates'), before.candidates);
  assert.deepEqual(tableInfo(db, 'jobs'), before.jobs);
  assert.deepEqual(tableInfo(db, 'ads_accounts'), before.ads_accounts);
  assert.deepEqual(tableInfo(db, 'ads_daily'), before.ads_daily);

  for (const table of ['cs_stores', 'cs_gmail_accounts', 'cs_tickets', 'cs_messages', 'cs_drafts', 'cs_reviews', 'cs_runs', 'cs_events']) {
    const row = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table);
    assert.ok(row, `${table} exists`);
  }
});

test('cs schema seeds adler-house and adler-bay once, with correct markets', () => {
  const db = tempDb();
  ensureCsSchema(db);
  ensureCsSchema(db);
  const stores = listCsStores(db);
  assert.equal(stores.length, 2, 'exactly two seeded stores');

  const house = getCsStore(db, 'adler-house');
  assert.equal(house.currency, 'USD');
  assert.equal(house.jurisdiction, 'US');
  assert.match(house.return_address, /4144 St George St/);
  assert.equal(house.refund_policy_url, 'https://adler.house/policies/refund-policy');
  assert.equal(house.delay_code, 'THANKS15OFF');
  assert.ok(AGENT_NAMES.includes(house.agent_name), 'agent name comes from the list');
  assert.equal(house.signature, defaultSignature(house.agent_name, 'Adler House'));
  assert.match(house.ships_from_statement, /^Adler House is based in Vancouver, Canada\./);

  const bay = getCsStore(db, 'adler-bay');
  assert.equal(bay.currency, 'GBP', 'Adler Bay is GBP, not the old USD typo');
  assert.equal(bay.jurisdiction, 'UK');
  assert.match(bay.return_address, /329 Howe St/);
  assert.ok(AGENT_NAMES.includes(bay.agent_name));
});

test('seeded store rows are not overwritten on re-migrate', () => {
  const db = tempDb();
  db.prepare(`UPDATE cs_stores SET agent_name = 'Custom', signature = 'Custom | Adler House Customer Support' WHERE store_slug = 'adler-house'`).run();
  ensureCsSchema(db);
  assert.equal(getCsStore(db, 'adler-house').agent_name, 'Custom');
});

test('pickAgentName only returns a name from the list', () => {
  for (let i = 0; i < 200; i += 1) {
    assert.ok(AGENT_NAMES.includes(pickAgentName()));
  }
  assert.equal(pickAgentName(() => 0), AGENT_NAMES[0]);
  assert.equal(pickAgentName(() => 0.999999), AGENT_NAMES[AGENT_NAMES.length - 1]);
  assert.equal(pickAgentName(() => 1), AGENT_NAMES[AGENT_NAMES.length - 1]);
});
