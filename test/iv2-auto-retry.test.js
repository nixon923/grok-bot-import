/**
 * Failed imports on a passing error retry on their own (5 min, 30 min, 2 h), with the
 * same split as the Retry button. Failures that need a person are left alone.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { autoRetryKind, reprocessReuse, runAutoRetry } from '../server/importv2/autoRetry.js';

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-autoretry-'));
  process.env.DATA_DIR = dir;
  return openDatabase({ dataDir: dir });
}

const MIN = 60_000;
const T0 = Date.parse('2026-12-01T10:00:00Z');

function addJob(db, id, { flags = [], pushError = '', productId = '', lane = 'failed', at = T0 } = {}) {
  const stamp = new Date(at).toISOString();
  db.prepare(`INSERT INTO intake_jobs (id, source, store_slug, url, url_key, stage, lane, payload_json, flags_json, shopify_push_error, shopify_product_id, created_at, updated_at)
    VALUES (?, 'plugin', 'adler-house', '', ?, 'failed', ?, '{}', ?, ?, ?, ?, ?)`).run(id, id, lane, JSON.stringify(flags), pushError, productId, stamp, stamp);
}

function recorder() {
  const calls = [];
  return {
    calls,
    handlers: {
      reprocess: (job, reuse) => calls.push({ id: job.id, kind: 'reprocess', reuse }),
      retryPush: (job) => calls.push({ id: job.id, kind: 'push' }),
    },
  };
}

test('kind: transient model and push errors retry; person-needed ones do not', () => {
  const hard = (code, message) => ({ lane: 'failed', flags_json: JSON.stringify([{ type: 'hard', code, message }]) });
  assert.equal(autoRetryKind(hard('understand_failed', 'Vertex 429: RESOURCE_EXHAUSTED')), 'reprocess');
  assert.equal(autoRetryKind(hard('write_failed', 'Gemini 503 unavailable')), 'reprocess');
  assert.equal(autoRetryKind(hard('pipeline_error', 'fetch failed')), 'reprocess');
  assert.equal(autoRetryKind(hard('understand_failed', 'No JSON found in model reply')), null);
  assert.equal(autoRetryKind({ lane: 'failed', shopify_push_error: 'Push was interrupted by a restart — press Retry' }), 'push');
  assert.equal(autoRetryKind({ lane: 'failed', shopify_push_error: 'Shopify GQL 502: bad gateway' }), 'push');
  assert.equal(autoRetryKind({ lane: 'failed', shopify_push_error: 'Push timed out at uploading media' }), 'push');
  assert.equal(autoRetryKind({ lane: 'failed', shopify_push_error: 'Draft created in Shopify, check: price mismatch' }), null);
  assert.equal(autoRetryKind({ lane: 'failed', shopify_push_error: 'Shopify GQL 403: access denied' }), null);
  assert.equal(autoRetryKind({ lane: 'review', flags_json: JSON.stringify([{ type: 'hard', code: 'write_failed', message: '429' }]) }), null);
});

test('waits 5 / 30 / 120 min after each failure, then stops', () => {
  const db = freshDb();
  addJob(db, 'ij_a', { flags: [{ type: 'hard', code: 'write_failed', message: 'Vertex 429 rate limit' }] });
  const { calls, handlers } = recorder();
  assert.equal(runAutoRetry(db, handlers, { now: T0 + 4 * MIN }).retried.length, 0);
  assert.equal(runAutoRetry(db, handlers, { now: T0 + 5 * MIN }).retried.length, 1);
  assert.deepEqual(calls[0], { id: 'ij_a', kind: 'reprocess', reuse: { stage1: true } });

  // fails again at T1: the next wait is 30 min from then
  const T1 = T0 + 10 * MIN;
  db.prepare('UPDATE intake_jobs SET updated_at = ? WHERE id = ?').run(new Date(T1).toISOString(), 'ij_a');
  assert.equal(runAutoRetry(db, handlers, { now: T1 + 29 * MIN }).retried.length, 0);
  assert.equal(runAutoRetry(db, handlers, { now: T1 + 30 * MIN }).retried.length, 1);
  const T2 = T1 + 40 * MIN;
  db.prepare('UPDATE intake_jobs SET updated_at = ? WHERE id = ?').run(new Date(T2).toISOString(), 'ij_a');
  assert.equal(runAutoRetry(db, handlers, { now: T2 + 120 * MIN }).retried.length, 1);
  const T3 = T2 + 200 * MIN;
  db.prepare('UPDATE intake_jobs SET updated_at = ? WHERE id = ?').run(new Date(T3).toISOString(), 'ij_a');
  assert.equal(runAutoRetry(db, handlers, { now: T3 + 1000 * MIN }).retried.length, 0, 'three tries, then a person');
  assert.equal(calls.length, 3);
  db.close();
});

test('push failures retry only the push; data problems are never retried', () => {
  const db = freshDb();
  addJob(db, 'ij_push', { pushError: 'Push was interrupted by a restart — press Retry', productId: 'gid://shopify/Product/1' });
  addJob(db, 'ij_verify', { pushError: 'Draft created in Shopify, check: variant count', productId: 'gid://shopify/Product/2' });
  addJob(db, 'ij_bad', { flags: [{ type: 'hard', code: 'understand_failed', message: 'No JSON found' }] });
  addJob(db, 'ij_ok', { lane: 'review' });
  const { calls, handlers } = recorder();
  runAutoRetry(db, handlers, { now: T0 + 6 * MIN });
  assert.deepEqual(calls, [{ id: 'ij_push', kind: 'push' }]);
  db.close();
});

test('reuse keeps the steps that worked, same as the Retry button', () => {
  const job = (code) => ({ lane: 'failed', flags_json: JSON.stringify([{ type: 'hard', code, message: 'x' }]) });
  assert.equal(reprocessReuse(job('understand_failed')), null);
  assert.deepEqual(reprocessReuse(job('write_failed')), { stage1: true });
  assert.deepEqual(reprocessReuse({ lane: 'failed', flags_json: '[]' }), { stage1: true, copy: true, gallery: true });
});
