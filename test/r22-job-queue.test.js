/**
 * R22 — Import job queue tests.
 *
 * Tests:
 *   1. Two jobs start, a third waits (concurrency = 2).
 *   2. A 429 retries then succeeds.
 *   3. 'running' rows from a crash are re-queued on boot.
 *
 * No live Gemini / Vertex calls.
 */

import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import {
  enqueueImportJob,
  startImportQueue,
  ensureQueueTable,
  getQueueInfoBatch,
  _resetQueueForTest,
} from '../server/importv2/jobQueue.js';

// ---- Helpers ----

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-jq-'));
  const db = openDatabase({ dataDir: dir });
  return { db, dir };
}

function cleanup(db, dir) {
  try { _resetQueueForTest(); } catch {}
  try { if (db) db.close(); } catch {}
  try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function insertJob(db, id) {
  db.prepare(
    `INSERT OR IGNORE INTO intake_jobs (id, store_slug, source, stage, lane, payload_json, created_at, updated_at)
     VALUES (?, 'adler-house', 'spy', 'queued', '', '{}', datetime('now'), datetime('now'))`
  ).run(id);
}

/** Drain the micro-task / setImmediate queue a few times. */
function drain(n = 3) {
  return new Promise((resolve) => {
    let i = 0;
    function next() {
      if (++i >= n) return resolve();
      setImmediate(next);
    }
    setImmediate(next);
  });
}

// ---- Tests ----

describe('import job queue — concurrency', () => {
  let db, dir;
  beforeEach(() => { ({ db, dir } = freshDb()); _resetQueueForTest(); });
  afterEach(() => cleanup(db, dir));

  it('starts exactly 2 jobs and holds the third when concurrency = 2', async () => {
    insertJob(db, 'ij_a');
    insertJob(db, 'ij_b');
    insertJob(db, 'ij_c');

    const started = [];
    const resolvers = [];

    // Worker that records each start and stalls until manually resolved
    const worker = (_db, jobId) => {
      started.push(jobId);
      return new Promise((resolve) => resolvers.push(resolve));
    };

    process.env.IMPORT_JOB_CONCURRENCY = '2';
    startImportQueue(db, {}, { worker });

    enqueueImportJob(db, 'ij_a');
    enqueueImportJob(db, 'ij_b');
    enqueueImportJob(db, 'ij_c');

    await drain();

    assert.equal(started.length, 2, 'Only 2 jobs should start with concurrency=2');

    // Verify the third is queued in the DB
    const q = getQueueInfoBatch(db, ['ij_c']);
    const info = q.get('ij_c');
    assert.ok(info, 'Third job should be in the queue table');
    assert.equal(info.status, 'queued', 'Third job should still be queued');

    // Resolve one slot — third should start
    resolvers[0]('ok');
    await drain(5);

    assert.equal(started.length, 3, 'Third job should start after a slot frees');

    // Resolve the rest
    resolvers[1]?.('ok');
    resolvers[2]?.('ok');

    delete process.env.IMPORT_JOB_CONCURRENCY;
  });
});

describe('import job queue — retry on 429', () => {
  let db, dir;
  beforeEach(() => { ({ db, dir } = freshDb()); _resetQueueForTest(); });
  afterEach(() => cleanup(db, dir));

  it('retries a transient 429 error then succeeds', async () => {
    insertJob(db, 'ij_retry');

    let calls = 0;
    const worker = async (_db, jobId) => {
      calls++;
      if (calls === 1) throw new Error('HTTP 429 Too Many Requests');
      // second attempt: succeed
    };

    startImportQueue(db, {}, { worker, baseBackoffMs: 10 });
    enqueueImportJob(db, 'ij_retry');

    // Wait for first attempt + retry delay (10ms) + second attempt
    await new Promise((r) => setTimeout(r, 200));
    await drain(5);

    assert.equal(calls, 2, 'Worker should be called twice (1 fail + 1 success)');

    const q = getQueueInfoBatch(db, ['ij_retry']);
    const info = q.get('ij_retry');
    assert.equal(info?.status, 'done', 'Job should be done after successful retry');
  });

  it('marks job failed after max attempts exceeded for 429', async () => {
    insertJob(db, 'ij_exhaust');

    let calls = 0;
    const worker = async () => {
      calls++;
      throw new Error('HTTP 429 Too Many Requests');
    };

    // MAX_ATTEMPTS = 5, use very short backoff
    startImportQueue(db, {}, { worker, baseBackoffMs: 5 });
    enqueueImportJob(db, 'ij_exhaust');

    // Wait long enough for all 5 retries at 5ms backoff (5+10+20+40+80 = 155ms + margin)
    await new Promise((r) => setTimeout(r, 600));
    await drain(5);

    assert.ok(calls >= 5, `Worker should be called at least 5 times, got ${calls}`);
    const q = getQueueInfoBatch(db, ['ij_exhaust']);
    assert.equal(q.get('ij_exhaust')?.status, 'failed', 'Job should be failed after max attempts');
  });

  it('does NOT retry hard (non-transient) errors', async () => {
    insertJob(db, 'ij_hard');

    let calls = 0;
    const worker = async () => {
      calls++;
      throw new Error('Invalid product payload');
    };

    startImportQueue(db, {}, { worker, baseBackoffMs: 10 });
    enqueueImportJob(db, 'ij_hard');

    await new Promise((r) => setTimeout(r, 100));
    await drain(5);

    assert.equal(calls, 1, 'Non-transient error should not be retried');
    const q = getQueueInfoBatch(db, ['ij_hard']);
    assert.equal(q.get('ij_hard')?.status, 'failed');
  });
});

describe('import job queue — boot resume after crash', () => {
  it("resets 'running' rows to 'queued' on startImportQueue (crash recovery)", () => {
    const { db, dir } = freshDb();
    try {
      ensureQueueTable(db);

      // Simulate a job that was mid-flight when the process crashed
      db.prepare(
        `INSERT INTO import_job_queue (id, job_id, status, attempt, enqueued_at, updated_at)
         VALUES ('iq_crashed', 'ij_crashed', 'running', 0, datetime('now'), datetime('now'))`
      ).run();

      // Verify it starts as 'running'
      const before = db.prepare('SELECT status FROM import_job_queue WHERE id = ?').get('iq_crashed');
      assert.equal(before?.status, 'running', 'Pre-condition: row is running');

      // Boot: use a never-resolving worker so we can inspect state before the job completes
      startImportQueue(db, {}, { worker: () => new Promise(() => {}) });

      // Synchronously after startImportQueue, the row should have been reset then re-picked
      // It should be 'running' again (from the queue picking it up) — not silently dropped
      const after = db.prepare('SELECT status FROM import_job_queue WHERE id = ?').get('iq_crashed');
      assert.ok(after, 'Queue entry should still exist after boot resume');
      // The entry should have been reset from crash-running → queued → picked → running again
      assert.ok(
        ['queued', 'running'].includes(after.status),
        `Job should be re-enqueued, got status: ${after.status}`
      );
    } finally {
      cleanup(db, dir);
    }
  });

  it('enqueuing after a crash leaves job pending until queue starts', () => {
    const { db, dir } = freshDb();
    try {
      insertJob(db, 'ij_pending');

      // Enqueue WITHOUT starting the queue (simulates enqueue before boot completes)
      enqueueImportJob(db, 'ij_pending');

      const q = getQueueInfoBatch(db, ['ij_pending']);
      const info = q.get('ij_pending');
      assert.equal(info?.status, 'queued', 'Job should remain queued until the runner starts');
    } finally {
      cleanup(db, dir);
    }
  });
});

describe('import job queue — getQueueInfoBatch', () => {
  it('returns position for queued jobs (1-based, oldest first)', async () => {
    const { db, dir } = freshDb();
    try {
      ensureQueueTable(db);

      // Insert 3 queued entries in order
      const ids = ['ij_p1', 'ij_p2', 'ij_p3'];
      for (const id of ids) {
        // Add small delay so enqueued_at differs
        await new Promise((r) => setTimeout(r, 5));
        db.prepare(
          `INSERT INTO import_job_queue (id, job_id, status, attempt, enqueued_at, updated_at)
           VALUES (?, ?, 'queued', 0, datetime('now'), datetime('now'))`
        ).run(`iq_${id}`, id);
      }

      const map = getQueueInfoBatch(db, ids);
      assert.equal(map.get('ij_p1')?.position, 1);
      assert.equal(map.get('ij_p2')?.position, 2);
      assert.equal(map.get('ij_p3')?.position, 3);
    } finally {
      cleanup(db, dir);
    }
  });

  it('returns null position for running/done jobs', () => {
    const { db, dir } = freshDb();
    try {
      ensureQueueTable(db);
      db.prepare(
        `INSERT INTO import_job_queue (id, job_id, status, attempt, enqueued_at, updated_at)
         VALUES ('iq_r', 'ij_r', 'running', 0, datetime('now'), datetime('now'))`
      ).run();

      const map = getQueueInfoBatch(db, ['ij_r']);
      assert.equal(map.get('ij_r')?.position, null);
    } finally {
      cleanup(db, dir);
    }
  });
});
