/**
 * Automatic retry for imports that failed on a passing problem.
 *
 * A model rate limit or outage (429, 5xx, timeout, network), a Shopify hiccup, or a
 * restart in the middle of a push leaves a job in Failed. The person used to press
 * Retry on each one. This sweeper retries those jobs on its own, a few times, spaced out
 * (5 min, 30 min, 2 h after the failure), with the same rules as the Retry button:
 * a push failure retries only the push (a saved draft is fixed, never duplicated),
 * a pipeline failure reprocesses and reuses the steps that already worked.
 *
 * Failures that need a person (bad data, a verify mismatch on a created draft, a
 * missing store) are left alone. Nothing here approves or publishes: a push retry
 * only re-runs a push the person already approved, and it stays a draft.
 */

export const AUTO_RETRY_DELAYS_MIN = [5, 30, 120];

const TRANSIENT = /\b(429|5\d\d)\b|timed? ?out|timeout|aborted|fetch failed|network|socket|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|resource[\s_-]?exhausted|rate[\s_-]?limit|quota|unavailable|overloaded|throttl|interrupted by a restart|failed after retries/i;
// A draft exists and its read-back did not match: a person should look, not a loop.
const NEEDS_PERSON = /Draft created in Shopify, check:|Store not found|not found|already exists|invalid|scope|access denied|unauthori[sz]ed|forbidden|\b40[0134]\b/i;

function stamp(ms = Date.now()) { return new Date(ms).toISOString(); }

export function ensureAutoRetryTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS import_auto_retry (
      job_id      TEXT NOT NULL,
      kind        TEXT NOT NULL,
      attempts    INTEGER NOT NULL DEFAULT 0,
      last_at     TEXT,
      last_error  TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (job_id, kind)
    )
  `);
}

function flagsOf(job) {
  try { return JSON.parse(job.flags_json || '[]') || []; } catch { return []; }
}

/**
 * R87: what a reprocess of a FAILED job may reuse. AI images are always kept (handled in the pipeline).
 * stage1/copy/gallery are reused only when the failed step came after them.
 */
export function reprocessReuse(job) {
  if (job.lane !== 'failed') return null;
  const codes = flagsOf(job).map((f) => f?.code).filter(Boolean);
  const text = `${job.flags_json || ''} ${job.shopify_push_error || ''}`;
  if (codes.includes('understand_failed') || codes.includes('pipeline_error')) return null;
  if (codes.includes('write_failed')) return { stage1: true };
  const imageFailed = /sharp is not defined|image_pipeline_failed/i.test(text);
  return { stage1: true, copy: true, gallery: !imageFailed };
}

/**
 * Which retry a failed job gets, the same split as the Retry button:
 * 'push' | 'reprocess' | null (needs a person, or not failed).
 */
export function autoRetryKind(job) {
  if (!job || job.lane !== 'failed') return null;
  const pushError = String(job.shopify_push_error || '');
  if (pushError || job.shopify_product_id) {
    if (!pushError || NEEDS_PERSON.test(pushError) || !TRANSIENT.test(pushError)) return null;
    return 'push';
  }
  const messages = flagsOf(job)
    .filter((f) => f && (f.type === 'hard' || ['understand_failed', 'write_failed', 'pipeline_error'].includes(f.code)))
    .map((f) => String(f.message || ''))
    .join(' ');
  if (!messages || !TRANSIENT.test(messages)) return null;
  return 'reprocess';
}

/**
 * One sweep. Retries every failed job whose next wait has passed.
 * @param {{ reprocess: (job, reuseWork) => void, retryPush: (job) => void }} handlers
 * @returns {{ retried: Array<{ id, kind, attempt }> }}
 */
export function runAutoRetry(db, handlers, { now = Date.now(), delaysMin = AUTO_RETRY_DELAYS_MIN } = {}) {
  ensureAutoRetryTable(db);
  const retried = [];
  let rows = [];
  try {
    rows = db.prepare("SELECT * FROM intake_jobs WHERE lane = 'failed' ORDER BY updated_at ASC LIMIT 200").all();
  } catch { return { retried }; }
  // Counted per job and per kind: a pipeline that recovered may still get its own push retries.
  const getState = db.prepare('SELECT * FROM import_auto_retry WHERE job_id = ? AND kind = ?');
  const save = db.prepare(`
    INSERT INTO import_auto_retry (job_id, kind, attempts, last_at, last_error)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(job_id, kind) DO UPDATE SET attempts = excluded.attempts, last_at = excluded.last_at,
      last_error = excluded.last_error
  `);
  for (const job of rows) {
    const kind = autoRetryKind(job);
    if (!kind) continue;
    const state = getState.get(job.id, kind);
    const attempts = Number(state?.attempts || 0);
    if (attempts >= delaysMin.length) continue;
    const failedAt = Date.parse(job.updated_at || '') || 0;
    if (now - failedAt < delaysMin[attempts] * 60_000) continue;
    const error = String(job.shopify_push_error || flagsOf(job).map((f) => f?.message).filter(Boolean).join('; ')).slice(0, 300);
    save.run(job.id, kind, attempts + 1, stamp(now), error);
    try {
      if (kind === 'push') handlers.retryPush(job);
      else handlers.reprocess(job, reprocessReuse(job));
      retried.push({ id: job.id, kind, attempt: attempts + 1 });
    } catch (err) {
      console.warn(`[auto-retry] ${job.id}: ${String(err?.message || err).slice(0, 160)}`);
    }
  }
  return { retried };
}

let timer = null;
export function startAutoRetry(db, handlers, { everyMs = 2 * 60_000 } = {}) {
  if (process.env.IMPORT_AUTO_RETRY === '0' || process.env.IMPORT_V2_MOCK === '1') {
    return () => {};
  }
  if (timer) clearInterval(timer);
  ensureAutoRetryTable(db);
  timer = setInterval(() => {
    try {
      const { retried } = runAutoRetry(db, handlers);
      if (retried.length) console.log(`[auto-retry] retried ${retried.map((r) => `${r.id}:${r.kind}#${r.attempt}`).join(', ')}`);
    } catch (err) {
      console.warn(`[auto-retry] sweep failed: ${String(err?.message || err).slice(0, 160)}`);
    }
  }, everyMs);
  timer.unref?.();
  return () => { clearInterval(timer); timer = null; };
}
