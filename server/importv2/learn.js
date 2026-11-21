/**
 * Import v2 — Learning loop.
 *
 * Doubt answers with "remember" → learn_rules.
 * Variant renames → learn_rules(kind='alias').
 * Edit events → recorded for weekly distillation.
 */
import { randomBytes } from 'node:crypto';

function randomId() {
  return randomBytes(6).toString('hex');
}

function now() {
  return new Date().toISOString();
}

/**
 * Answer a doubt and optionally save as a learn rule.
 * @param {Object} db
 * @param {string} doubtId
 * @param {Object} params
 * @param {string} params.answer — the chosen answer text
 * @param {boolean} params.remember — save as a learn_rule (default true)
 * @param {string} params.answered_by — 'owner' or 'bot'
 * @returns {Object} — updated doubt row
 */
export function answerDoubt(db, doubtId, { answer, remember = true, answered_by = 'owner' } = {}) {
  const doubt = db.prepare('SELECT * FROM import_doubts WHERE id = ?').get(doubtId);
  if (!doubt) throw new Error(`Doubt not found: ${doubtId}`);
  if (doubt.status === 'answered') throw new Error(`Doubt already answered: ${doubtId}`);

  const stamp = now();
  db.prepare(`
    UPDATE import_doubts SET answer = ?, remember = ?, answered_by = ?, status = 'answered', answered_at = ?
    WHERE id = ?
  `).run(answer, remember ? 1 : 0, answered_by, stamp, doubtId);

  // Save as learn rule if remember is on
  if (remember && answer) {
    const ruleText = doubtToRuleText(doubt, answer);
    if (ruleText) {
      db.prepare(`
        INSERT INTO learn_rules (id, store_slug, scope, kind, text, source, created_at)
        VALUES (?, ?, ?, 'rule', ?, 'answer', ?)
      `).run(`lr_${randomId()}`, doubt.store_slug, scopeFromDoubtKind(doubt.kind), ruleText, stamp);
    }
  }

  const updatedDoubt = db.prepare('SELECT * FROM import_doubts WHERE id = ?').get(doubtId);

  if (doubt.intake_job_id && /women|men/i.test(String(answer))) {
    const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(doubt.intake_job_id);
    if (job?.payload_json) {
      try {
        const payload = JSON.parse(job.payload_json);
        const tags = Array.isArray(payload.tags) ? payload.tags.filter((t) => !/^(WOMEN|MEN)$/i.test(t)) : [];
        const genderTag = /^men/i.test(answer) ? 'MEN' : (/^women/i.test(answer) ? 'WOMEN' : null);
        if (genderTag) {
          tags.unshift(genderTag);
          payload.tags = tags;
          db.prepare('UPDATE intake_jobs SET payload_json = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(payload), stamp, doubt.intake_job_id);
        }
      } catch { /* ignore bad payload */ }
    }
  }

  // After answering, if no open doubts remain for this job, move it out of doubt lane
  const jobLane = promoteJobIfDoubtsResolved(db, doubt.intake_job_id);

  return { doubt: updatedDoubt, job_lane: jobLane };
}

/**
 * If a job has no remaining open doubts and is in lane='doubt', move it to 'check'.
 * Returns the job's current lane after any change.
 */
export function promoteJobIfDoubtsResolved(db, jobId) {
  const job = db.prepare('SELECT id, lane FROM intake_jobs WHERE id = ?').get(jobId);
  if (!job) return null;

  if (job.lane !== 'doubt') return job.lane;

  const openCount = db.prepare(
    "SELECT COUNT(*) as n FROM import_doubts WHERE intake_job_id = ? AND status = 'open'"
  ).get(jobId).n;

  if (openCount === 0) {
    db.prepare("UPDATE intake_jobs SET lane = 'check' WHERE id = ?").run(jobId);
    return 'check';
  }
  return 'doubt';
}

/**
 * Convert a doubt + answer into a short rule text.
 */
function doubtToRuleText(doubt, answer) {
  switch (doubt.kind) {
    case 'missing_cost':
      return answer.startsWith('Yes') ? `Use page cost when supplier cost is missing` : null;
    case 'no_size_chart':
      return answer === 'Yes' ? 'Continue without size chart for apparel' : null;
    case 'few_images':
      return answer.startsWith('Yes') ? 'Allow products with fewer than 3 images' : null;
    case 'chinese_text':
      return answer.startsWith('Remove') ? 'Always remove images with Chinese text' : 'Keep images even if they contain Chinese text';
    default:
      return `${doubt.question} → ${answer}`;
  }
}

/**
 * Map doubt kind to learn_rule scope.
 */
function scopeFromDoubtKind(kind) {
  switch (kind) {
    case 'missing_cost': return 'variant';
    case 'no_size_chart': return 'variant';
    case 'few_images': return 'image';
    case 'chinese_text': return 'image';
    default: return 'rule';
  }
}

/**
 * Record a variant rename as a learn_rule alias.
 * @param {Object} db
 * @param {string} storeSlug
 * @param {string} before — original variant name
 * @param {string} after — new variant name
 */
export function learnVariantAlias(db, storeSlug, before, after) {
  if (!before || !after || before === after) return null;
  const stamp = now();
  const id = `lr_${randomId()}`;
  db.prepare(`
    INSERT INTO learn_rules (id, store_slug, scope, kind, text, before, after, source, created_at)
    VALUES (?, ?, 'variant', 'alias', ?, ?, ?, 'edit', ?)
  `).run(id, storeSlug, `${before} → ${after}`, before, after, stamp);
  return id;
}

/**
 * Record an edit event (title, description, SEO changes in review).
 * @param {Object} db
 * @param {Object} params
 * @param {string} params.intake_job_id
 * @param {string} params.store_slug
 * @param {string} params.field — 'title', 'description', 'seo_title', etc.
 * @param {string} params.before
 * @param {string} params.after
 * @param {string} params.edited_by — 'owner' or 'bot'
 */
export function recordEditEvent(db, { intake_job_id, store_slug, field, before, after }) {
  if (before === after) return null;
  const stamp = now();
  const id = `ee_${randomId()}`;
  db.prepare(`
    INSERT INTO edit_events (id, intake_job_id, store_slug, field, before, after, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, intake_job_id, store_slug, field, before || '', after || '', stamp);
  return id;
}

/** Shared WHERE clause: this store, global '*', or NULL slug. */
export const ACTIVE_LEARN_RULES_WHERE = "(store_slug = ? OR store_slug = '*' OR store_slug IS NULL) AND active = 1";

/**
 * List active learn rules for a store (includes '*' global rules).
 * @param {Object} db
 * @param {string} storeSlug
 * @returns {Object[]}
 */
export function listLearnRules(db, storeSlug) {
  return db.prepare(`
    SELECT * FROM learn_rules
    WHERE ${ACTIVE_LEARN_RULES_WHERE}
    ORDER BY hits DESC, created_at DESC
  `).all(storeSlug);
}

/** Active rules for Understand/Write prompts (global '*' + this store). Capped at 12. */
export function listActiveLearnRulesForPrompt(db, storeSlug) {
  return db.prepare(`
    SELECT * FROM learn_rules
    WHERE ${ACTIVE_LEARN_RULES_WHERE}
    ORDER BY hits DESC LIMIT 12
  `).all(storeSlug);
}

/**
 * Toggle a learn rule active/inactive.
 */
export function toggleLearnRule(db, ruleId, active) {
  db.prepare('UPDATE learn_rules SET active = ? WHERE id = ?').run(active ? 1 : 0, ruleId);
  return db.prepare('SELECT * FROM learn_rules WHERE id = ?').get(ruleId);
}

/**
 * Delete a learn rule.
 */
export function deleteLearnRule(db, ruleId) {
  db.prepare('DELETE FROM learn_rules WHERE id = ?').run(ruleId);
}

/**
 * List open doubts, optionally by store.
 */
export function listOpenDoubts(db, { store, job, limit = 20 } = {}) {
  const where = ["d.status = 'open'"];
  const params = [];
  if (store) {
    where.push('d.store_slug = ?');
    params.push(store);
  }
  if (job) {
    where.push('d.intake_job_id = ?');
    params.push(job);
  }
  params.push(limit);
  const rows = db.prepare(`
    SELECT d.*, j.payload_json AS _job_payload
    FROM import_doubts d
    LEFT JOIN intake_jobs j ON j.id = d.intake_job_id
    WHERE ${where.join(' AND ')}
    ORDER BY d.created_at ASC LIMIT ?
  `).all(...params);
  return rows.map((r) => {
    let title = '';
    let image = '';
    try {
      const p = JSON.parse(r._job_payload || '{}');
      const copy = p.copy || {};
      title = copy.title || p.title_en || p.title || '';
      const imgs = p.images || [];
      image = (imgs[0]?.url || (typeof imgs[0] === 'string' ? imgs[0] : ''));
    } catch {}
    const { _job_payload, ...rest } = r;
    return { ...rest, product_title: title, product_image: image };
  });
}
