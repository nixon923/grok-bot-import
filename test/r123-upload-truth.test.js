/**
 * R123 — an upload is only "accepted" when Google confirms it; permanent refusals are rejected
 * at once with Google's error; re-sends are recognised; the log shows the Google Ads click day.
 */
import assert from 'node:assert/strict';
import { describe, it, beforeEach } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ensureTrackingSchema } from '../server/tracking/schema.js';
import { runQueue, partialFailureByIndex, confirmedRows } from '../server/tracking/queue.js';
import { googleClickDays } from '../server/tracking/health.js';
import express from 'express';
import { mountTracking } from '../server/tracking/routes.js';

process.env.NODE_ENV = 'test';
const OK = { conversion_action: 'customers/1/conversionActions/2' };
const HASH = JSON.stringify({ email: 'e'.repeat(64) });

function makeDb() {
  const db = new DatabaseSync(':memory:');
  ensureTrackingSchema(db);
  db.exec(`CREATE TABLE IF NOT EXISTS ads_accounts (
    store_slug TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'google', customer_id TEXT NOT NULL DEFAULT '',
    composio_connected_account_id TEXT NOT NULL DEFAULT '', composio_user_id TEXT NOT NULL DEFAULT '',
    composio_googleads_account TEXT NOT NULL DEFAULT '', login_customer_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY(store_slug, channel))`);
  const now = new Date().toISOString();
  db.prepare(`INSERT OR REPLACE INTO tracking_config (store_slug, enabled, live, kill_switch, ads_customer_id, conversion_action_id, created_at, updated_at)
    VALUES ('adler-bay', 1, 1, 0, '1234567890', '999', ?, ?)`).run(now, now);
  db.prepare(`INSERT INTO ads_accounts (store_slug, channel, customer_id, composio_googleads_account) VALUES ('adler-bay', 'google', '1234567890', 'adler_bay')`).run();
  return db;
}
let seq = 0;
function addRow(db, { hashes = '{}' } = {}) {
  seq += 1;
  const now = new Date().toISOString();
  return Number(db.prepare(`INSERT INTO tracking_upload_queue
    (store_slug, order_id, order_name, event_type, click_id, click_id_type, conversion_time, value, currency, status,
     user_data_hash_json, consent_ad_user_data, capture_sources, created_at, updated_at)
    VALUES ('adler-bay', ?, ?, 'conversion', ?, 'gclid', '2026-12-31 12:13:48-07:00', 36.99, 'GBP', 'queued', ?, 'GRANTED', '["evidence:click_id"]', ?, ?)`)
    .run(String(seq), `#T${seq}`, `gclid_${seq}`, hashes, now, now).lastInsertRowid);
}
function google(respond) {
  const calls = [];
  const f = async (_u, init) => {
    const args = JSON.parse(init.body).params.arguments.tools[0].arguments;
    calls.push(args.conversions);
    const data = respond(args.conversions);
    return { ok: true, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text',
      text: JSON.stringify({ successful: true, data: { results: [{ response: { data } }] } }) }] } }) };
  };
  f.calls = calls;
  return f;
}
const at = (i, code, message = 'm') => ({ errorCode: { conversionUploadError: code }, message, location: { fieldPathElements: [{ fieldName: 'conversions', index: i }] } });
const failure = (...errors) => ({ message: 'Multiple errors', details: [{ errors }] });
const get = (db, id) => db.prepare('SELECT * FROM tracking_upload_queue WHERE id = ?').get(id);
const run = async (db, f) => {
  const w = console.warn, l = console.log;
  console.warn = () => {}; console.log = () => {};
  try { return await runQueue(db, 'adler-bay', { fetchImpl: f }); } finally { console.warn = w; console.log = l; }
};

describe('R123 upload truth', () => {
  beforeEach(() => { process.env.COMPOSIO_API_KEY = 'ck_r123'; delete process.env.COMPOSIO_TRANSPORT; });

  for (const code of ['UNPARSEABLE_GCLID', 'EXPIRED_EVENT', 'INVALID_CUSTOMER_FOR_CLICK', 'NO_CONVERSION_ACTION_FOUND', 'INVALID_CONVERSION_ACTION_TYPE']) {
    it(`${code} → rejected at once with Google's error, the good row stays accepted`, async () => {
      const db = makeDb();
      const good = addRow(db);
      const bad = addRow(db);
      const f = google(() => ({ results: [OK, {}], partial_failure_error: failure(at(1, code, 'why')) }));
      const r = await run(db, f);
      assert.equal(f.calls.length, 1);
      assert.equal(r.rejected, 1);
      assert.equal(get(db, good).status, 'accepted');
      assert.equal(get(db, bad).status, 'rejected');
      assert.match(get(db, bad).error, new RegExp(`${code}: why`));
    });
  }

  it('TOO_RECENT_EVENT is still retried', async () => {
    const db = makeDb();
    const id = addRow(db);
    await run(db, google(() => ({ results: [{}], partial_failure_error: failure(at(0, 'TOO_RECENT_EVENT')) })));
    assert.equal(get(db, id).status, 'retrying');
  });

  it('a dead gclid gets one hashed-only try; a consent refusal never does', async () => {
    const db = makeDb();
    const dead = addRow(db, { hashes: HASH });
    const att = addRow(db, { hashes: HASH });
    await run(db, google(() => ({ results: [{}, {}], partial_failure_error: failure(
      at(0, 'EXPIRED_EVENT'), at(1, 'CONVERSION_NOT_COMPLIANT_WITH_ATT_POLICY')) })));
    assert.equal(get(db, dead).status, 'queued');
    assert.equal(get(db, dead).fallback_done, 1);
    assert.equal(get(db, att).status, 'rejected');
    assert.equal(get(db, att).fallback_done, 0);
  });

  for (const code of ['ORDER_ID_ALREADY_IN_USE', 'CLICK_CONVERSION_ALREADY_EXISTS']) {
    it(`re-send answered ${code} → accepted (duplicate)`, async () => {
      const db = makeDb();
      const id = addRow(db);
      await run(db, google(() => ({ results: [{}], partial_failure_error: failure(at(0, code)) })));
      assert.equal(get(db, id).status, 'accepted');
      assert.equal(get(db, id).error, 'duplicate');
    });
  }

  it('an error that names no row: the unconfirmed row is sent alone and gets its real status', async () => {
    const db = makeDb();
    const a = addRow(db);
    const b = addRow(db);
    const c = addRow(db);
    const noRow = { errorCode: { conversionUploadError: 'UNPARSEABLE_GCLID' }, message: 'bad click' };
    const f = google((conv) => (conv.length === 3
      ? { results: [OK, {}, {}], partial_failure_error: failure(at(1, 'EXPIRED_EVENT'), noRow) }
      : { results: [{}], partial_failure_error: failure(noRow) }));
    await run(db, f);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[1][0].gclid, get(db, c).click_id);
    assert.equal(get(db, a).status, 'accepted');
    assert.equal(get(db, b).status, 'rejected');
    assert.equal(get(db, c).status, 'rejected');
    assert.match(get(db, c).error, /UNPARSEABLE_GCLID/);
  });

  it('an empty result next to filled ones is not accepted on a guess', async () => {
    const db = makeDb();
    const a = addRow(db);
    const b = addRow(db);
    const f = google((conv) => (conv.length === 2 ? { results: [OK, {}] } : { results: [OK] }));
    await run(db, f);
    assert.equal(f.calls.length, 2);
    assert.equal(get(db, a).status, 'accepted');
    assert.equal(get(db, b).status, 'accepted');
  });

  it('no result and no error at all → retrying, never accepted', async () => {
    const db = makeDb();
    const id = addRow(db);
    const f = google(() => ({}));
    await run(db, f);
    assert.equal(f.calls.length, 1);
    assert.equal(get(db, id).status, 'retrying');
    assert.match(get(db, id).error, /no_confirmation/);
  });

  it('helpers: camelCase field names, result list', () => {
    const e = { message: 'x', location: { fieldPathElements: [{ fieldName: 'conversionAdjustments', index: 2 }] } };
    assert.equal(partialFailureByIndex({ partialFailureError: { details: [{ errors: [e] }] } }, 'conversion_adjustments').map.get(2), 'x');
    assert.deepEqual(confirmedRows({ results: [OK, {}] }), [true, false]);
    assert.equal(confirmedRows({}), null);
  });

  it('Google Ads day = first time the click was seen (ABAY2600 case)', () => {
    const db = makeDb();
    const id = addRow(db);
    const row = get(db, id);
    const visit = db.prepare(`INSERT INTO tracking_touchpoints (store_slug, client_id, ts, click_type, click_id) VALUES ('adler-bay', 'c', ?, 'gclid', ?)`);
    for (const t of ['2026-12-27T17:15:46Z', '2026-12-28T23:14:20Z', '2026-12-31T19:13:08Z']) visit.run(Date.parse(t), row.click_id);
    const days = googleClickDays(db, 'adler-bay', [{ ...row, click_ts: String(Date.parse('2026-12-31T19:13:08Z')) }], 'America/Vancouver');
    assert.equal(days.get(id), '2026-12-27');
    assert.equal(googleClickDays(db, 'adler-bay', []).size, 0);
  });

  it('GET /tracking/log shows the Google Ads day and never the raw click id', async () => {
    const db = makeDb();
    const id = addRow(db);
    const clickId = get(db, id).click_id;
    db.prepare(`INSERT INTO tracking_touchpoints (store_slug, client_id, ts, click_type, click_id) VALUES ('adler-bay', 'c', ?, 'gclid', ?)`)
      .run(Date.parse('2026-12-27T17:15:46Z'), clickId);
    const app = express();
    const api = express.Router();
    mountTracking(api, db);
    app.use(api);
    const server = app.listen(0);
    try {
      const text = await (await fetch(`http://127.0.0.1:${server.address().port}/tracking/log/adler-bay`)).text();
      assert.equal(JSON.parse(text).rows[0].google_day, '2026-12-27');
      assert.ok(!text.includes(clickId));
    } finally { server.close(); }
  });
});
