/**
 * Import v2 — Persistent import job queue.
 *
 * Concurrency-limited (default 2, env IMPORT_JOB_CONCURRENCY).
 * Retries on HTTP 429 / 5xx / resource-exhausted with exponential backoff.
 * Queue survives process restarts — persisted in SQLite.
 *
 * Usage:
 *   startImportQueue(db, { vertex, geminiPool, kiePool })   ← once at boot
 *   enqueueImportJob(db, jobId, { mock: true })             ← per job
 */

import { randomBytes } from 'node:crypto';

// ---- Module-level state (single queue per process) ----
let _db = null;
let _globalOptions = {};
let _running = 0;
let _worker = null;        // override for tests
let _baseBackoffMs = 2_000;

const MAX_ATTEMPTS = 5;

// ---- Helpers ----

function stamp() { return new Date().toISOString(); }
function newId() { return `iq_${randomBytes(6).toString('hex')}`; }

export function getImportQueueConcurrency() {
  return Math.max(1, Number(process.env.IMPORT_JOB_CONCURRENCY) || 2);
}

function isTransientError(err) {
  const msg = String(err?.message || '');
  // Rate-limit / quota signals from Gemini, Vertex, and plain HTTP
  if (/429|resource[\s_-]?exhausted|quota.*exceed|rate[\s_-]?limit|too[\s_-]?many[\s_-]?request/i.test(msg)) return true;
  // Generic 5xx
  if (/\b5[0-9]{2}\b|service[\s_-]?unavailable|internal[\s_-]?server[\s_-]?error|bad[\s_-]?gateway|gateway[\s_-]?timeout/i.test(msg)) return true;
  return false;
}

// ---- Schema ----

export function ensureQueueTable(db) {
  db.prepare(`
    CREATE TABLE IF NOT EXISTS import_job_queue (
      id           TEXT PRIMARY KEY,
      job_id       TEXT NOT NULL UNIQUE,
      status       TEXT NOT NULL DEFAULT 'queued',
      attempt      INTEGER NOT NULL DEFAULT 0,
      next_retry_at TEXT,
      options_json TEXT DEFAULT '{}',
      enqueued_at  TEXT NOT NULL,
      updated_at   TEXT NOT NULL
    )
  `).run();
  try {
    db.prepare(
      `CREATE INDEX IF NOT EXISTS idx_import_job_queue_pick ON import_job_queue(status, enqueued_at)`
    ).run();
  } catch { /* index may already exist */ }
}

// ---- Public API ----

/**
 * Add an import job to the queue.
 * - Idempotent: a job already queued/running/retrying is not re-added.
 * - A done/failed queue entry is reset for re-run.
 *
 * @param {Object} db
 * @param {string} jobId — intake_jobs.id
 * @param {Object} [opts] — per-job serialisable options (e.g. { mock: true })
 */
export function enqueueImportJob(db, jobId, opts = {}) {
  ensureQueueTable(db);
  const now = stamp();
  const existing = db.prepare('SELECT id, status FROM import_job_queue WHERE job_id = ?').get(jobId);
  if (existing) {
    if (existing.status === 'queued' || existing.status === 'running' || existing.status === 'retrying') {
      // Already in-flight — no-op
      return;
    }
    // done or failed: reset for re-run
    db.prepare(
      `UPDATE import_job_queue SET status = 'queued', attempt = 0, next_retry_at = NULL,
       options_json = ?, enqueued_at = ?, updated_at = ? WHERE job_id = ?`
    ).run(JSON.stringify(opts), now, now, jobId);
  } else {
    db.prepare(
      `INSERT INTO import_job_queue (id, job_id, status, attempt, next_retry_at, options_json, enqueued_at, updated_at)
       VALUES (?, ?, 'queued', 0, NULL, ?, ?, ?)`
    ).run(newId(), jobId, JSON.stringify(opts), now, now);
  }
  // Kick the runner (no-op if _db not yet set — boot calls startImportQueue separately)
  if (_db) tick();
}

/**
 * Start the queue runner. Call once at app boot, after creating AI pools.
 *
 * @param {Object} db
 * @param {Object} globalOptions — vertex, geminiPool, kiePool, etc.
 * @param {Object} [internalOpts]
 * @param {Function} [internalOpts.worker] — override processV2Job for tests
 * @param {number}  [internalOpts.baseBackoffMs] — override retry delay for tests
 */
export function startImportQueue(db, globalOptions = {}, { worker, baseBackoffMs } = {}) {
  _db = db;
  _globalOptions = globalOptions;
  if (worker !== undefined) _worker = worker;
  if (baseBackoffMs !== undefined) _baseBackoffMs = baseBackoffMs;
  ensureQueueTable(db);
  // Resume: rows that were 'running' when the process crashed — re-queue them.
  db.prepare(
    `UPDATE import_job_queue SET status = 'queued', updated_at = ? WHERE status = 'running'`
  ).run(stamp());
  tick();
}

/**
 * Batch queue-info lookup for the job list API.
 * Returns Map<jobId, { status, attempt, position, next_retry_at }>.
 */
export function getQueueInfoBatch(db, jobIds) {
  const result = new Map();
  if (!jobIds?.length) return result;
  try {
    ensureQueueTable(db);
    const rows = db.prepare(
      `SELECT job_id, status, attempt, next_retry_at, enqueued_at
       FROM import_job_queue WHERE job_id IN (${jobIds.map(() => '?').join(',')})`
    ).all(...jobIds);

    // Build position map for all 'queued' rows in the whole queue (not just the requested page)
    const positionMap = new Map();
    const hasQueued = rows.some((r) => r.status === 'queued');
    if (hasQueued) {
      db.prepare(
        `SELECT job_id FROM import_job_queue WHERE status = 'queued' ORDER BY enqueued_at ASC`
      ).all().forEach((r, idx) => positionMap.set(r.job_id, idx + 1));
    }

    for (const r of rows) {
      result.set(r.job_id, {
        status: r.status,
        attempt: r.attempt,
        position: r.status === 'queued' ? (positionMap.get(r.job_id) ?? null) : null,
        next_retry_at: r.next_retry_at || null,
      });
    }
  } catch { /* table may not exist in very old DBs — degrade gracefully */ }
  return result;
}

// ---- Internal runner ----

function tick() {
  if (!_db) return;
  const concurrency = getImportQueueConcurrency();
  while (_running < concurrency) {
    const row = pickNext(_db);
    if (!row) break;
    _running++;
    // Mark running synchronously (before any await) so pickNext never double-picks
    _db.prepare(
      `UPDATE import_job_queue SET status = 'running', updated_at = ? WHERE id = ?`
    ).run(stamp(), row.id);
    runJob(_db, row).finally(() => {
      _running--;
      tick();
    });
  }
}

function pickNext(db) {
  const now = stamp();
  return db.prepare(`
    SELECT * FROM import_job_queue
    WHERE status = 'queued'
      OR (status = 'retrying' AND (next_retry_at IS NULL OR next_retry_at <= ?))
    ORDER BY enqueued_at ASC
    LIMIT 1
  `).get(now);
}

async function runJob(db, row) {
  let opts;
  try { opts = JSON.parse(row.options_json || '{}'); } catch { opts = {}; }
  const merged = { ..._globalOptions, ...opts };

  try {
    const fn = _worker ?? (await import('./pipeline.js')).processV2Job;
    await fn(db, row.job_id, merged);
    db.prepare(`UPDATE import_job_queue SET status = 'done', updated_at = ? WHERE id = ?`).run(stamp(), row.id);
  } catch (err) {
    const attempt = (row.attempt || 0) + 1;
    if (isTransientError(err) && attempt < MAX_ATTEMPTS) {
      const delayMs = _baseBackoffMs * Math.pow(2, attempt - 1); // 2 s, 4 s, 8 s, 16 s
      const retryAt = new Date(Date.now() + delayMs).toISOString();
      db.prepare(
        `UPDATE import_job_queue SET status = 'retrying', attempt = ?, next_retry_at = ?, updated_at = ? WHERE id = ?`
      ).run(attempt, retryAt, stamp(), row.id);
      setTimeout(() => tick(), delayMs + 50);
    } else {
      // Hard failure (non-transient, or exhausted attempts)
      db.prepare(
        `UPDATE import_job_queue SET status = 'failed', attempt = ?, updated_at = ? WHERE id = ?`
      ).run(attempt, stamp(), row.id);
      try {
        const safeMsg = String(err?.message || 'queue_error').replace(/key[^\s]*/gi, '[key]').slice(0, 120);
        db.prepare(
          `UPDATE intake_jobs SET lane = 'failed', stage = 'failed', flags_json = ?, updated_at = ?
           WHERE id = ? AND lane != 'done'`
        ).run(JSON.stringify([{ type: 'hard', code: 'pipeline_error', message: safeMsg }]), stamp(), row.job_id);
      } catch { /* ignore */ }
    }
  }
}

// ---- Test helpers (not used in production) ----

/** Reset all in-process state. Call between tests. */
export function _resetQueueForTest() {
  _db = null;
  _globalOptions = {};
  _running = 0;
  _worker = null;
  _baseBackoffMs = 2_000;
}
