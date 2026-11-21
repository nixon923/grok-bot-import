/**
 * Shared copy/price patch for Import v2 jobs (desk + bot).
 */
import { recordEditEvent } from './learn.js';

function coerceMoney(value) {
  if (value === '' || value == null) return '';
  const n = Number(value);
  return Number.isFinite(n) ? n : value;
}

export function patchImportItem(db, jobId, fields = {}) {
  const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(jobId);
  if (!job) return { error: 'Job not found', status: 404 };

  let payload;
  try { payload = JSON.parse(job.payload_json || '{}'); } catch { payload = {}; }
  const copy = { ...(payload.copy || {}) };
  const edits = [];

  function setCopy(field, after, copyKey = field) {
    if (after === undefined) return;
    const before = copy[copyKey];
    if (String(before ?? '') === String(after ?? '')) return;
    edits.push({ field, before, after });
    copy[copyKey] = after;
  }

  setCopy('title', fields.title);
  setCopy('seo_title', fields.seo_title);
  if (fields.description !== undefined) setCopy('description', fields.description, 'description_html');
  if (fields.price !== undefined) setCopy('price', coerceMoney(fields.price));
  if (fields.compare_at !== undefined) setCopy('compare_at', coerceMoney(fields.compare_at));
  if (fields.keywords !== undefined) copy.keyword_phrase = fields.keywords;
  if (fields.tags !== undefined) payload.tags = fields.tags;
  if (fields.variants !== undefined) payload.variants = fields.variants;

  payload.copy = copy;

  for (const edit of edits) {
    recordEditEvent(db, { intake_job_id: job.id, store_slug: job.store_slug, ...edit });
  }

  const stamp = new Date().toISOString();
  db.prepare('UPDATE intake_jobs SET payload_json = ?, title = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(payload), copy.title || job.title || '', stamp, job.id);

  return { ok: true, edits: edits.length, payload };
}
