/**
 * Import v2 — Per-field regeneration and copy versions.
 */

import { randomBytes } from 'node:crypto';
import { runWrite, expandToneV2 } from './copyV2.js';

function randomId() {
  return randomBytes(6).toString('hex');
}

function now() {
  return new Date().toISOString();
}

// ── Copy versions ─────────────────────────────────────────────────────────────

/**
 * Save a new copy version for a job field. Trims to 5 newest per (jobId, field).
 * @param {Object} db
 * @param {Object} params
 * @param {string} params.jobId
 * @param {string} params.field
 * @param {string} params.body
 * @param {string} [params.tone]
 * @param {string} [params.hint]
 * @returns {string} new version id
 */
export function saveVersion(db, { jobId, field, body, tone = '', hint = '' }) {
  const id = `cv_${randomId()}`;
  db.prepare(`
    INSERT INTO copy_versions (id, job_id, field, body, tone, hint, chosen, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?)
  `).run(id, jobId, field, body, tone, hint, now());

  // Trim to newest 5
  const all = db.prepare(`
    SELECT id FROM copy_versions WHERE job_id=? AND field=? ORDER BY created_at DESC, rowid DESC
  `).all(jobId, field);
  if (all.length > 5) {
    const toDelete = all.slice(5).map((r) => r.id);
    for (const oldId of toDelete) {
      db.prepare('DELETE FROM copy_versions WHERE id=?').run(oldId);
    }
  }

  return id;
}

/**
 * List versions for a job+field, newest first.
 * @param {Object} db
 * @param {string} jobId
 * @param {string} field
 * @returns {Object[]}
 */
export function listVersions(db, jobId, field) {
  return db.prepare(`
    SELECT * FROM copy_versions WHERE job_id=? AND field=? ORDER BY created_at DESC, rowid DESC
  `).all(jobId, field).map((r) => ({ ...r }));
}

/**
 * Choose a version — sets chosen=1, all others for same (jobId, field) set to 0.
 * Also updates intake_jobs.payload_json copy[field] with this version's body.
 * @param {Object} db
 * @param {string} versionId
 * @param {string} jobId
 * @param {string} field
 * @returns {{ ok: boolean, body: string }}
 */
export function chooseVersion(db, versionId, jobId, field) {
  const version = db.prepare('SELECT * FROM copy_versions WHERE id=? AND job_id=? AND field=?').get(versionId, jobId, field);
  if (!version) throw new Error(`Version not found: ${versionId}`);

  // Update chosen flags
  db.prepare('UPDATE copy_versions SET chosen=0 WHERE job_id=? AND field=?').run(jobId, field);
  db.prepare('UPDATE copy_versions SET chosen=1 WHERE id=?').run(versionId);

  // Update payload_json
  const job = db.prepare('SELECT payload_json FROM intake_jobs WHERE id=?').get(jobId);
  if (job) {
    let payload;
    try { payload = JSON.parse(job.payload_json || '{}'); } catch { payload = {}; }
    if (!payload.copy) payload.copy = {};

    // Map field names to payload_json copy keys
    const fieldKey = field === 'description' ? 'description_html' : field;
    payload.copy[fieldKey] = version.body;

    db.prepare('UPDATE intake_jobs SET payload_json=?, updated_at=? WHERE id=?')
      .run(JSON.stringify(payload), now(), jobId);
  }

  return { ok: true, body: version.body };
}

// ── Regenerate a field ────────────────────────────────────────────────────────

/**
 * Regenerate a single copy field (title, description, seo_title) using AI.
 * @param {Object} db
 * @param {string} jobId
 * @param {string} field  — 'title' | 'description' | 'seo_title'
 * @param {string} [hint]
 * @param {Object} options
 * @param {Object|null} options.vertex
 * @param {Object|null} options.geminiPool
 * @returns {Promise<{ versionId: string, body: string }>}
 */
export async function regenField(db, jobId, field, hint = '', { vertex, geminiPool }) {
  const job = db.prepare('SELECT * FROM intake_jobs WHERE id=?').get(jobId);
  if (!job) throw new Error(`Job not found: ${jobId}`);

  let payload;
  try { payload = JSON.parse(job.payload_json || '{}'); } catch { payload = {}; }

  const stage1 = payload.stage1 || {};
  const existingCopy = payload.copy || {};

  // Build store context
  const storeSlug = job.store_slug;
  const store = db.prepare('SELECT * FROM stores WHERE slug=?').get(storeSlug) || { name: storeSlug, market: 'US' };
  const storeRules = db.prepare('SELECT * FROM store_rules WHERE store_slug=?').get(storeSlug) || {};
  const learnRules = db.prepare('SELECT * FROM learn_rules WHERE (store_slug=? OR store_slug IS NULL) AND active=1 ORDER BY hits DESC LIMIT 12').all(storeSlug);
  const examples = db.prepare('SELECT title, seo_title, keyword_phrase FROM example_listings WHERE store_slug=? ORDER BY created_at DESC LIMIT 3').all(storeSlug);
  const toneRows = db.prepare('SELECT tone, SUM(count) as total FROM tone_stats WHERE store_slug=? AND category=? GROUP BY tone').all(storeSlug, stage1.category || 'unisex-other');
  const toneStats = Object.fromEntries(toneRows.map((r) => [r.tone, r.total]));
  const houseRules = storeRules.return_note || '';
  const brandName = existingCopy.brand_name || 'Elara';

  // Add hint to house rules as an extra instruction
  const houseRulesWithHint = hint ? `${houseRules}\nHINT: ${hint}`.trim() : houseRules;

  const result = await runWrite({
    stage1,
    store,
    storeRules,
    brandName,
    learnRules,
    examples,
    toneStats,
    houseRules: houseRulesWithHint,
    vertex,
    geminiPool,
  });

  // Extract the specific field
  let body;
  if (field === 'title') {
    body = result.title || '';
  } else if (field === 'description') {
    body = result.description_html || '';
  } else if (field === 'seo_title') {
    body = result.seo_title || '';
  } else {
    throw new Error(`Unknown field for regen: ${field}`);
  }

  const versionId = saveVersion(db, { jobId, field, body, hint });
  return { versionId, body };
}

// ── Expand tone hook ──────────────────────────────────────────────────────────

/**
 * Expand a tone hook into a full description using AI.
 * @param {Object} db
 * @param {string} jobId
 * @param {string} tone
 * @param {string} [hint]
 * @param {Object} options
 * @param {Object|null} options.vertex
 * @param {Object|null} options.geminiPool
 * @returns {Promise<{ versionId: string, body: string }>}
 */
export async function expandTone(db, jobId, tone, hint = '', { vertex, geminiPool }) {
  const job = db.prepare('SELECT * FROM intake_jobs WHERE id=?').get(jobId);
  if (!job) throw new Error(`Job not found: ${jobId}`);

  let payload;
  try { payload = JSON.parse(job.payload_json || '{}'); } catch { payload = {}; }

  const stage1 = payload.stage1 || {};
  const storeSlug = job.store_slug;
  const store = db.prepare('SELECT * FROM stores WHERE slug=?').get(storeSlug) || { name: storeSlug, market: 'US' };
  const storeRules = db.prepare('SELECT * FROM store_rules WHERE store_slug=?').get(storeSlug) || {};

  const body = await expandToneV2({
    stage1,
    store,
    storeRules,
    tone,
    hint,
    vertex,
    geminiPool,
  });

  const versionId = saveVersion(db, { jobId, field: 'description', body, tone, hint });
  return { versionId, body };
}

// ── Shuffle brand ─────────────────────────────────────────────────────────────

/**
 * Pick a different brand name from the store's brand pool.
 * @param {Object} db
 * @param {string} jobId
 * @returns {{ brand_name: string }}
 */
export function shuffleBrand(db, jobId) {
  const job = db.prepare('SELECT * FROM intake_jobs WHERE id=?').get(jobId);
  if (!job) throw new Error(`Job not found: ${jobId}`);

  let payload;
  try { payload = JSON.parse(job.payload_json || '{}'); } catch { payload = {}; }

  const storeSlug = job.store_slug;
  const brandRow = db.prepare('SELECT * FROM brands WHERE store_slug=? LIMIT 1').get(storeSlug);
  const brandNames = brandRow ? (JSON.parse(brandRow.names_json || '[]')) : [];
  const pool = brandNames.length ? brandNames : ['Elara', 'Velory', 'Noven', 'Lumae', 'Calyx', 'Daven', 'Oriel', 'Fenne'];

  const current = payload.copy?.brand_name || '';
  const candidates = pool.filter((n) => n !== current);
  const next = candidates.length ? candidates[Math.floor(Math.random() * candidates.length)] : (pool[0] || 'Elara');

  if (!payload.copy) payload.copy = {};
  payload.copy.brand_name = next;

  db.prepare('UPDATE intake_jobs SET payload_json=?, updated_at=? WHERE id=?')
    .run(JSON.stringify(payload), now(), jobId);

  return { brand_name: next };
}

// ── Tone choice recording ─────────────────────────────────────────────────────

/**
 * Record a tone choice in tone_stats.
 * @param {Object} db
 * @param {string} jobId
 * @param {string} tone
 */
export function recordToneChoice(db, jobId, tone) {
  const job = db.prepare('SELECT * FROM intake_jobs WHERE id=?').get(jobId);
  if (!job) return;

  let payload;
  try { payload = JSON.parse(job.payload_json || '{}'); } catch { payload = {}; }

  const storeSlug = job.store_slug;
  const category = payload.stage1?.category || 'unisex-other';

  db.prepare(`
    INSERT INTO tone_stats (store_slug, category, tone, count)
    VALUES (?, ?, ?, 1)
    ON CONFLICT(store_slug, category, tone) DO UPDATE SET count = count + 1
  `).run(storeSlug, category, tone);
}
