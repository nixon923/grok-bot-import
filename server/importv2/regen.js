/**
 * Import v2 — Per-field regeneration and copy versions.
 */

import { randomBytes } from 'node:crypto';
import { runWrite, regenDescriptionAtAngle, normalizeDescriptionAngle, DESCRIPTION_ANGLES } from './copyV2.js';
import { listActiveLearnRulesForPrompt } from './learn.js';
import { generateBrandName, loadRecentBrands, recordBrandUsage } from './brandName.js';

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
    if (field === 'description' && version.tone) {
      const angle = normalizeDescriptionAngle(version.tone);
      if (angle) {
        payload.copy.description_angle = angle;
        payload.copy.description_tone = angle;
      }
    }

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
  const learnRules = listActiveLearnRulesForPrompt(db, storeSlug);
  const examples = db.prepare('SELECT title, seo_title, keyword_phrase FROM example_listings WHERE store_slug=? ORDER BY created_at DESC LIMIT 3').all(storeSlug);
  const toneRows = db.prepare('SELECT tone, SUM(count) as total FROM tone_stats WHERE store_slug=? AND category=? GROUP BY tone').all(storeSlug, stage1.category || 'unisex-other');
  const toneStats = Object.fromEntries(toneRows.map((r) => [r.tone, r.total]));
  const houseRules = storeRules.return_note || '';
  const brandName = existingCopy.brand_name || 'Elara';
  let copyPrompts = {};
  try {
    const cpRows = db.prepare('SELECT id, system_prompt, user_prompt FROM copy_prompts WHERE store_slug = ?').all(storeSlug);
    copyPrompts = Object.fromEntries(cpRows.map((r) => [r.id, r]));
  } catch { /* ok */ }
  const productType = existingCopy.product_type || payload.product_type || '';

  // Add hint to house rules as an extra instruction
  const houseRulesWithHint = hint ? `${houseRules}\nHINT: ${hint}`.trim() : houseRules;

  let body;
  let tone = '';

  if (field === 'description') {
    const angle = normalizeDescriptionAngle(existingCopy.description_angle || existingCopy.description_tone) || 'Persuasive';
    const desc = await regenDescriptionAtAngle({
      stage1,
      store,
      storeRules,
      brandName,
      angle,
      hint: houseRulesWithHint !== houseRules ? houseRulesWithHint : hint,
      vertex,
      geminiPool,
    });
    body = desc.description_html || '';
    tone = desc.description_angle || angle;
    if (!payload.copy) payload.copy = {};
    payload.copy.description_html = body;
    payload.copy.description_angle = tone;
    payload.copy.description_tone = tone;
    db.prepare('UPDATE intake_jobs SET payload_json=?, updated_at=? WHERE id=?')
      .run(JSON.stringify(payload), now(), jobId);
    recordToneChoice(db, jobId, tone);
  } else {
    const result = await runWrite({
      stage1,
      payload,
      productType,
      store,
      storeRules,
      brandName,
      learnRules,
      examples,
      toneStats,
      houseRules: houseRulesWithHint,
      copyPrompts,
      vertex,
      geminiPool,
    });
    if (field === 'title') {
      body = result.title || '';
    } else if (field === 'seo_title') {
      body = result.seo_title || '';
    } else {
      throw new Error(`Unknown field for regen: ${field}`);
    }
  }

  const versionId = saveVersion(db, { jobId, field, body, tone, hint });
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

  const angle = normalizeDescriptionAngle(tone);
  if (!angle || !DESCRIPTION_ANGLES.includes(angle)) {
    throw new Error(`tone must be one of: ${DESCRIPTION_ANGLES.join(', ')}`);
  }

  let payload;
  try { payload = JSON.parse(job.payload_json || '{}'); } catch { payload = {}; }

  const stage1 = payload.stage1 || {};
  const storeSlug = job.store_slug;
  const store = db.prepare('SELECT * FROM stores WHERE slug=?').get(storeSlug) || { name: storeSlug, market: 'US' };
  const storeRules = db.prepare('SELECT * FROM store_rules WHERE store_slug=?').get(storeSlug) || {};
  const brandName = payload.copy?.brand_name || 'Elara';

  const desc = await regenDescriptionAtAngle({
    stage1,
    store,
    storeRules,
    brandName,
    angle,
    hint,
    vertex,
    geminiPool,
  });
  const body = desc.description_html || '';

  if (!payload.copy) payload.copy = {};
  payload.copy.description_html = body;
  payload.copy.description_angle = desc.description_angle || angle;
  payload.copy.description_tone = payload.copy.description_angle;
  db.prepare('UPDATE intake_jobs SET payload_json=?, updated_at=? WHERE id=?')
    .run(JSON.stringify(payload), now(), jobId);
  recordToneChoice(db, jobId, payload.copy.description_angle);

  const versionId = saveVersion(db, { jobId, field: 'description', body, tone: payload.copy.description_angle, hint });
  return { versionId, body, description_angle: payload.copy.description_angle };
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
  const current = payload.copy?.brand_name || '';
  const gender = (payload.tags || []).find((t) => /^(women|men)$/i.test(t))?.toLowerCase() || 'unisex';
  const recentBrands = loadRecentBrands(db, storeSlug);
  const avoid = [...recentBrands, current].filter(Boolean);
  const next = generateBrandName({
    gender,
    avoid,
    tags: payload.tags,
    productType: payload.copy?.product_type || payload.product_type,
    category: payload.stage1?.category,
  });

  if (!payload.copy) payload.copy = {};

  // Replace brand everywhere in payload
  const old = current;
  if (old && payload.copy.title && payload.copy.title.includes(old)) {
    payload.copy.title = payload.copy.title.replace(old, next);
  }
  if (old && payload.copy.description_html && payload.copy.description_html.includes(old)) {
    payload.copy.description_html = payload.copy.description_html.split(old).join(next);
  }
  if (old && payload.copy.seo_title && payload.copy.seo_title.includes(old)) {
    payload.copy.seo_title = payload.copy.seo_title.replace(old, next);
  }
  payload.copy.brand_name = next;

  recordBrandUsage(db, storeSlug, next);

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
