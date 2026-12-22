/**
 * R108 — batched Google uploads (fewer Composio calls), per-row partial failures,
 * batch wait for the scheduler, and the Composio call meter.
 */
import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ensureTrackingSchema } from '../server/tracking/schema.js';
import { runQueue, partialFailureByIndex } from '../server/tracking/queue.js';
import { setComposioMeterDb, composioUsage, sourceForSlug } from '../server/composioMeter.js';

process.env.NODE_ENV = 'test';

function makeDb() {
  const db = new DatabaseSync(':memory:');
  ensureTrackingSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS ads_accounts (
      store_slug TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'google',
      customer_id TEXT NOT NULL DEFAULT '', composio_connected_account_id TEXT NOT NULL DEFAULT '',
      composio_user_id TEXT NOT NULL DEFAULT '', composio_googleads_account TEXT NOT NULL DEFAULT '',
      login_customer_id TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(store_slug, channel)
    );
  `);
  const now = new Date().toISOString();
  db.prepare(`INSERT OR REPLACE INTO tracking_config (store_slug, enabled, live, kill_switch, ads_customer_id, conversion_action_id, merchant_id, send_cart_data, created_at, updated_at)
    VALUES ('adler-bay', 1, 1, 0, '1234567890', 'ca_test', '555', 1, ?, ?)`).run(now, now);
  db.prepare(`INSERT OR REPLACE INTO ads_accounts (store_slug, channel, customer_id, composio_googleads_account, created_at, updated_at)
    VALUES ('adler-bay', 'google', '1234567890', 'adler_bay', ?, ?)`).run(now, now);
  return db;
}

let seq = 0;
function addRow(db, overrides = {}) {
  seq += 1;
  const now = overrides.created_at || new Date().toISOString();
  db.prepare(`INSERT INTO tracking_upload_queue
    (store_slug, order_id, order_name, event_type, click_id, click_id_type, click_source, conversion_time, value, currency,
     status, retries, next_retry_at, user_data_hash_json, consent_ad_user_data, consent_ad_personalization, cart_json,
     google_response, error, created_at, updated_at)
    VALUES ('adler-bay', ?, ?, 'conversion', ?, 'gclid', 'journey', '2026-12-20 10:00:00+00:00', 50, 'GBP',
     'queued', ?, '', '{}', 'GRANTED', 'GRANTED', ?, '', '', ?, ?)`)
    .run(String(9000 + seq), `#${9000 + seq}`, overrides.click_id ?? `gclid_${seq}`, overrides.retries ?? 0,
      overrides.cart_json ?? JSON.stringify([{ product_id: '1', variant_id: '2', quantity: 1, unit_price: 50 }]), now, now);
  return db.prepare('SELECT last_insert_rowid() AS id').get().id;
}

// Fake Composio MCP. `respond(conversions, validateOnly)` returns the tool's data.
function fakeFetch(respond = () => ({ results: [{}] })) {
  const calls = [];
  const f = async (_url, init) => {
    const rpc = JSON.parse(init.body);
    const tool = rpc.params.arguments.tools[0];
    calls.push(tool.arguments);
    const data = respond(tool.arguments.conversions || tool.arguments.conversion_adjustments || [], tool.arguments.validate_only);
    return {
      ok: true,
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text',
        text: JSON.stringify({ successful: true, data: { results: [{ response: { data } }] } }) }] } }),
    };
  };
  f.calls = calls;
  return f;
}

const status = (db, id) => db.prepare('SELECT status, error FROM tracking_upload_queue WHERE id = ?').get(id);

describe('R108 batched uploads', () => {
  beforeEach(() => { process.env.COMPOSIO_API_KEY = 'ck_r108'; delete process.env.COMPOSIO_TRANSPORT; delete process.env.TRACKING_BATCH_WAIT_MIN; });
  afterEach(() => setComposioMeterDb(null));

  it('sends 30 orders in ONE live call (was 60 calls)', async () => {
    const db = makeDb();
    const ids = Array.from({ length: 30 }, () => addRow(db));
    const f = fakeFetch();
    const r = await runQueue(db, 'adler-bay', { fetchImpl: f });
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].conversions.length, 30);
    assert.equal(f.calls[0].validate_only, false);
    assert.equal(f.calls[0].partial_failure, true);
    assert.equal(r.accepted, 30);
    assert.equal(r.calls_saved, 59);
    for (const id of ids) assert.equal(status(db, id).status, 'accepted');
  });

  it('maps Google per-row errors to the right orders', async () => {
    const db = makeDb();
    const ids = [addRow(db), addRow(db), addRow(db), addRow(db)];
    const err = (i, code, message) => ({ errorCode: { conversionUploadError: code }, message, location: { fieldPathElements: [{ fieldName: 'conversions', index: i }] } });
    const f = fakeFetch(() => ({ results: [{}, {}, {}, {}], partial_failure_error: { message: 'errors', details: [{ errors: [
      err(1, 'DUPLICATE_ORDER_ID', 'dup'), err(2, 'TOO_RECENT_CLICK', 'too recent'), err(3, 'INVALID_ARGUMENT', 'bad gclid'),
    ] }] } }));
    await runQueue(db, 'adler-bay', { fetchImpl: f });
    assert.equal(f.calls.length, 1);
    assert.equal(status(db, ids[0]).status, 'accepted');
    assert.equal(status(db, ids[1]).status, 'accepted');
    assert.equal(status(db, ids[1]).error, 'duplicate');
    assert.equal(status(db, ids[2]).status, 'retrying');
    assert.equal(status(db, ids[3]).status, 'rejected');
  });

  it('a refused cart field on one row re-sends only that row without cart data (one extra call)', async () => {
    const db = makeDb();
    const a = addRow(db);
    const b = addRow(db);
    const f = fakeFetch((conv) => (conv.length === 2
      ? { partial_failure_error: 'cart_data merchant not linked, at conversions[1].cart_data' }
      : { results: [{}] }));
    await runQueue(db, 'adler-bay', { fetchImpl: f });
    assert.equal(f.calls.length, 2);
    assert.ok(f.calls[0].conversions[1].cart_data, 'first send had cart data');
    assert.equal(f.calls[1].conversions.length, 1);
    assert.equal(f.calls[1].conversions[0].cart_data, undefined);
    assert.equal(status(db, a).status, 'accepted');
    assert.equal(status(db, b).status, 'accepted');
    assert.equal(status(db, b).error, 'optional_fields_dropped');
  });

  it('scheduler waits for a batch; sends once old enough', async () => {
    const db = makeDb();
    addRow(db);
    addRow(db);
    const f = fakeFetch();
    const r = await runQueue(db, 'adler-bay', { fetchImpl: f, batchWait: true });
    assert.equal(r.reason, 'batching');
    assert.equal(f.calls.length, 0);
    const old = new Date(Date.now() - 4 * 3600_000).toISOString();
    db.prepare('UPDATE tracking_upload_queue SET created_at = ?, updated_at = ?').run(old, old);
    const r2 = await runQueue(db, 'adler-bay', { fetchImpl: f, batchWait: true });
    assert.equal(f.calls.length, 1);
    assert.equal(r2.accepted, 2);
  });

  it('validate-only mode batches validate calls', async () => {
    const db = makeDb();
    db.prepare("UPDATE tracking_config SET live = 0 WHERE store_slug = 'adler-bay'").run();
    addRow(db); addRow(db); addRow(db);
    const f = fakeFetch();
    const r = await runQueue(db, 'adler-bay', { fetchImpl: f });
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].validate_only, true);
    assert.equal(r.validated, 3);
  });

  it('counts every Composio call in the monthly meter', async () => {
    const db = makeDb();
    setComposioMeterDb(db);
    addRow(db); addRow(db);
    await runQueue(db, 'adler-bay', { fetchImpl: fakeFetch() });
    const u = composioUsage(db);
    assert.equal(u.used, 1);
    assert.equal(u.by_source.tracking_upload, 1);
    assert.equal(u.budget, 10000);
    assert.equal(sourceForSlug('GOOGLEADS_SEARCH_STREAM_GAQL'), 'google_ads_reports');
  });

  it('parses the text form of partial failures', () => {
    const { map } = partialFailureByIndex({ partial_failure_error: 'Too recent, at conversions[0].gclid, Duplicate, at conversions[2]' });
    assert.match(map.get(0), /Too recent/);
    assert.match(map.get(2), /^Duplicate/);
  });
});

describe('R108 summary and pixel prune', () => {
  it('summary: plain numbers, fixes and an AI brief, zero external calls', async () => {
    const { trackingSummary } = await import('../server/tracking/summary.js');
    const db = makeDb();
    const a = addRow(db);
    addRow(db, { click_id: '' });
    db.prepare("UPDATE tracking_upload_queue SET status = 'accepted' WHERE id = ?").run(a);
    const s = trackingSummary(db, 'adler-bay');
    assert.equal(s.google.state, 'live');
    assert.equal(s.google.orders, 2);
    assert.equal(s.google.sent, 1);
    assert.equal(s.google.click_match_pct, 50);
    assert.equal(s.meta.uk_no_answer, 'send');
    assert.match(s.brief, /Google: live\. 1\/2 orders sent/);
    assert.match(s.brief, /Composio/);
  });

  it('prunes raw pixel rows older than 120 days, keeps recent ones', async () => {
    const { pruneRawFunnel } = await import('../server/tracking/funnelMaintenance.js');
    const db = makeDb();
    const old = new Date(Date.now() - 130 * 86_400_000).toISOString();
    const fresh = new Date().toISOString();
    db.prepare("INSERT INTO tracking_pixel_events (store_slug, received_at) VALUES ('adler-bay', ?), ('adler-bay', ?)").run(old, fresh);
    pruneRawFunnel(db, { rollupImpl: () => {} });
    const left = db.prepare('SELECT received_at FROM tracking_pixel_events').all();
    assert.equal(left.length, 1);
    assert.equal(left[0].received_at, fresh);
  });
});
