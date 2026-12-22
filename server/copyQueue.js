// Claude copy queue (session drafting, like the support queue).
//
// When "Claude writes copy" is on, a new import parks before its copy step
// (stage 'awaiting_claude'). A Claude session on the owner's plan pulls the
// brief through the MOAR Desk MCP tools and posts the copy back. The import
// then finishes as normal (pricing stays in code, photos stay on Kie).
// After the wait window (default 24 h, 0 = never) the import falls back to the
// normal Vertex/Gemini copy so nothing sits forever.
//
// Nothing here publishes, approves, or changes prices.
import sharp from 'sharp';
import { getSetting, setSetting } from './db.js';

export const DEFAULT_WAIT_MINUTES = 24 * 60;
const MAX_WAIT_MINUTES = 14 * 24 * 60;
const PIPELINES = new Set(['v2', 'intake']);

const iso = (ms) => new Date(ms).toISOString();

export function ensureCopyQueueTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS copy_queue (
      job_id        TEXT PRIMARY KEY,
      pipeline      TEXT NOT NULL,
      store_slug    TEXT NOT NULL,
      title         TEXT NOT NULL DEFAULT '',
      status        TEXT NOT NULL DEFAULT 'pending',
      brief_json    TEXT NOT NULL DEFAULT '{}',
      requested_at  TEXT NOT NULL,
      deadline_at   TEXT,
      claimed_at    TEXT,
      finished_at   TEXT,
      note          TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_copy_queue_status ON copy_queue(status, requested_at);
  `);
}

// ---- Settings ----

export function copyQueueEnabled(db) {
  return getSetting(db, 'claude_copy_queue') === '1';
}

/** Minutes to wait for Claude before falling back to Vertex. 0 = wait forever. */
export function copyQueueWaitMinutes(db) {
  const raw = getSetting(db, 'claude_copy_wait_minutes');
  if (raw === '' || raw == null) return DEFAULT_WAIT_MINUTES;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_WAIT_MINUTES;
  return Math.min(MAX_WAIT_MINUTES, Math.round(n));
}

export function applyCopyQueueSettings(db, body = {}) {
  const warnings = [];
  if (body.claude_copy_wait_hours !== undefined) {
    const hours = Number(body.claude_copy_wait_hours);
    if (!Number.isFinite(hours) || hours < 0) throw new Error('Wait time must be 0 or more hours.');
    setSetting(db, 'claude_copy_wait_minutes', String(Math.min(MAX_WAIT_MINUTES, Math.round(hours * 60))));
  }
  if (body.claude_copy_queue !== undefined) {
    const on = body.claude_copy_queue === true || body.claude_copy_queue === '1';
    const wasOn = copyQueueEnabled(db);
    setSetting(db, 'claude_copy_queue', on ? '1' : '');
    if (wasOn && !on) {
      const released = releaseCopyQueue(db, { reason: 'Claude copy turned off.' });
      if (released) warnings.push(`${released} waiting import${released === 1 ? '' : 's'} sent to Vertex.`);
    }
  }
  return warnings;
}

export function presentCopyQueueSettings(db) {
  const minutes = copyQueueWaitMinutes(db);
  return {
    claude_copy_queue: copyQueueEnabled(db),
    claude_copy_wait_hours: Math.round((minutes / 60) * 100) / 100,
    claude_copy_waiting: countPending(db),
  };
}

// ---- Queue ----

/** Cancel waiting rows whose import was deleted or moved on (retried, removed). */
export function pruneCopyQueue(db, { now = Date.now() } = {}) {
  ensureCopyQueueTable(db);
  const hasJobs = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'intake_jobs'").get();
  if (!hasJobs) return 0;
  return db.prepare(`
    UPDATE copy_queue SET status = 'cancelled', finished_at = ?, note = 'Import no longer waiting.'
    WHERE status = 'pending' AND job_id NOT IN (SELECT id FROM intake_jobs WHERE stage = 'awaiting_claude')
  `).run(iso(now)).changes;
}

function countPending(db) {
  pruneCopyQueue(db);
  return db.prepare("SELECT COUNT(*) AS n FROM copy_queue WHERE status = 'pending'").get().n;
}

/** True when this job should park for Claude now. */
export function shouldHoldForClaude(db, jobId, options = {}) {
  if (options.skipClaudeQueue || options.mock || options.claudeCopy) return false;
  if (!copyQueueEnabled(db)) return false;
  ensureCopyQueueTable(db);
  const row = db.prepare('SELECT status FROM copy_queue WHERE job_id = ?').get(jobId);
  // A job that already fell back (or was released) never parks again.
  if (row && (row.status === 'fallback' || row.status === 'released')) return false;
  return true;
}

/** Park a job for Claude. Re-holding a job resets its window. */
export function holdForClaude(db, { jobId, pipeline, storeSlug, title = '', brief = {}, now = Date.now() }) {
  if (!PIPELINES.has(pipeline)) throw new Error(`Unknown pipeline ${pipeline}.`);
  ensureCopyQueueTable(db);
  const wait = copyQueueWaitMinutes(db);
  const deadline = wait > 0 ? iso(now + wait * 60_000) : null;
  db.prepare(`
    INSERT INTO copy_queue (job_id, pipeline, store_slug, title, status, brief_json, requested_at, deadline_at, claimed_at, finished_at, note)
    VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, NULL, NULL, '')
    ON CONFLICT(job_id) DO UPDATE SET
      pipeline = excluded.pipeline, store_slug = excluded.store_slug, title = excluded.title,
      status = 'pending', brief_json = excluded.brief_json, requested_at = excluded.requested_at,
      deadline_at = excluded.deadline_at, claimed_at = NULL, finished_at = NULL, note = ''
  `).run(jobId, pipeline, storeSlug, String(title).slice(0, 300), JSON.stringify(brief), iso(now), deadline);
  return { job_id: jobId, deadline_at: deadline };
}

function rowOut(row) {
  return {
    job_id: row.job_id,
    pipeline: row.pipeline,
    store: row.store_slug,
    title: row.title,
    status: row.status,
    requested_at: row.requested_at,
    deadline_at: row.deadline_at,
    claimed_at: row.claimed_at,
  };
}

export function getCopyQueueRow(db, jobId) {
  ensureCopyQueueTable(db);
  const row = db.prepare('SELECT * FROM copy_queue WHERE job_id = ?').get(String(jobId));
  return row ? { ...row } : null;
}

/** Waiting imports, oldest first. Summaries only; get the brief with getCopyTask. */
export function listPendingCopy(db, { store, limit = 20 } = {}) {
  pruneCopyQueue(db);
  const n = Math.max(1, Math.min(50, Number(limit) || 20));
  const rows = store
    ? db.prepare("SELECT * FROM copy_queue WHERE status = 'pending' AND store_slug = ? ORDER BY requested_at ASC LIMIT ?").all(store, n)
    : db.prepare("SELECT * FROM copy_queue WHERE status = 'pending' ORDER BY requested_at ASC LIMIT ?").all(n);
  return {
    total_waiting: countPending(db),
    wait_hours: Math.round((copyQueueWaitMinutes(db) / 60) * 100) / 100,
    items: rows.map(rowOut),
    how: 'For each item call copy_get_task(job_id), write the copy as the task says, then copy_submit(job_id, ...). Never publish.',
  };
}

/** The full brief for one waiting import. Marks it claimed (still pending). */
export function getCopyTask(db, jobId, { now = Date.now() } = {}) {
  const row = getCopyQueueRow(db, jobId);
  if (!row) throw new Error('No copy task for that job.');
  if (row.status !== 'pending') throw new Error(`This import is no longer waiting (${row.status}).`);
  db.prepare('UPDATE copy_queue SET claimed_at = ? WHERE job_id = ?').run(iso(now), row.job_id);
  let brief = {};
  try { brief = JSON.parse(row.brief_json || '{}'); } catch { brief = {}; }
  return { ...rowOut(row), brief };
}

async function resume(db, row, options) {
  if (row.pipeline === 'v2') {
    const { enqueueImportJob } = await import('./importv2/jobQueue.js');
    enqueueImportJob(db, row.job_id, options);
    return;
  }
  const { resumeIntakeJob } = await import('./intake/run.js');
  resumeIntakeJob(db, row.job_id, options);
}

/**
 * Save Claude's copy for one waiting import and let the import finish.
 * Throws with a list of problems when the copy does not pass the same checks Vertex copy gets.
 */
export async function submitClaudeCopy(db, jobId, body, { now = Date.now() } = {}) {
  const row = getCopyQueueRow(db, jobId);
  if (!row) throw new Error('No copy task for that job.');
  if (row.status !== 'pending') throw new Error(`This import is no longer waiting (${row.status}).`);
  let brief = {};
  try { brief = JSON.parse(row.brief_json || '{}'); } catch { brief = {}; }
  let accepted;
  if (row.pipeline === 'v2') {
    const { acceptClaudeV2Copy } = await import('./importv2/pipeline.js');
    accepted = acceptClaudeV2Copy(db, row.job_id, body, brief);
  } else {
    const { acceptClaudeIntakeCopy } = await import('./intake/run.js');
    accepted = acceptClaudeIntakeCopy(db, row.job_id, body, brief);
  }
  db.prepare("UPDATE copy_queue SET status = 'submitted', finished_at = ?, note = '' WHERE job_id = ?").run(iso(now), row.job_id);
  await resume(db, row, accepted.resumeOptions);
  return { job_id: row.job_id, saved: true, title: accepted.title, warnings: accepted.warnings || [], next: 'The import finishes on its own and waits for review. Nothing was published.' };
}

/** Send waiting imports to the normal Vertex copy now. Returns how many. */
export function releaseCopyQueue(db, { jobId, reason = 'Sent to Vertex.', status = 'released', now = Date.now() } = {}) {
  ensureCopyQueueTable(db);
  const rows = jobId
    ? db.prepare("SELECT * FROM copy_queue WHERE status = 'pending' AND job_id = ?").all(String(jobId))
    : db.prepare("SELECT * FROM copy_queue WHERE status = 'pending'").all();
  for (const row of rows) {
    db.prepare('UPDATE copy_queue SET status = ?, finished_at = ?, note = ? WHERE job_id = ?').run(status, iso(now), reason, row.job_id);
    resume(db, row, { skipClaudeQueue: true }).catch((error) => console.error(`copy queue resume failed: ${error.message}`));
  }
  return rows.length;
}

/** Fall back every import whose wait window has passed. */
export function sweepCopyQueue(db, { now = Date.now() } = {}) {
  pruneCopyQueue(db, { now });
  const due = db.prepare("SELECT job_id FROM copy_queue WHERE status = 'pending' AND deadline_at IS NOT NULL AND deadline_at <= ?").all(iso(now));
  let n = 0;
  for (const { job_id } of due) n += releaseCopyQueue(db, { jobId: job_id, status: 'fallback', reason: 'Claude did not write it in time.', now });
  return n;
}

let sweeper = null;
export function startCopyQueueSweeper(db, { everyMs = 60_000 } = {}) {
  if (sweeper) clearInterval(sweeper);
  ensureCopyQueueTable(db);
  sweeper = setInterval(() => {
    try { sweepCopyQueue(db); } catch (error) { console.error(`copy queue sweep failed: ${error.message}`); }
  }, everyMs);
  sweeper.unref?.();
  return () => { clearInterval(sweeper); sweeper = null; };
}

/**
 * Fetch a task's product photos as small JPEGs (base64) so the Claude session can see them.
 * Missing or blocked photos are skipped.
 */
export async function fetchTaskImages(urls = [], { fetchImpl = fetch, max = 4, maxEdge = 768 } = {}) {
  const out = [];
  for (const url of urls.slice(0, max)) {
    if (!/^https?:\/\//i.test(String(url || ''))) continue;
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(12_000), headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!response?.ok) continue;
      const bytes = Buffer.from(await response.arrayBuffer());
      const jpeg = await sharp(bytes, { failOn: 'none' })
        .resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 75 })
        .toBuffer();
      out.push({ url, mimeType: 'image/jpeg', data: jpeg.toString('base64') });
    } catch { /* skip this photo */ }
  }
  return out;
}
