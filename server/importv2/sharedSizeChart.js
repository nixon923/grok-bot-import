/**
 * Shared clothing size chart storage (R36).
 * One chart per listing source (same key as source_galleries).
 * Never deleted by job cleanup — chart belongs to the source, not the job.
 */
import { listingSourceKey } from './sharedGallery.js';

/**
 * Load the shared size chart for a job's listing source.
 * Returns { chart_html, image_url, shift_applied } or null.
 * shift_applied is null for legacy rows (before R77).
 */
export function loadSharedSizeChart(db, job) {
  const key = listingSourceKey(job);
  if (!key) return null;
  try {
    const row = db.prepare(
      'SELECT chart_html, image_url, shift_applied FROM source_size_charts WHERE listing_source_key = ?',
    ).get(key);
    if (!row || !row.chart_html) return null;
    return {
      chart_html: row.chart_html,
      image_url: row.image_url || '',
      shift_applied: row.shift_applied != null ? Number(row.shift_applied) : null,
    };
  } catch {
    // shift_applied column may not exist yet on old schema — retry without it
    try {
      const row = db.prepare(
        'SELECT chart_html, image_url FROM source_size_charts WHERE listing_source_key = ?',
      ).get(key);
      if (!row || !row.chart_html) return null;
      return { chart_html: row.chart_html, image_url: row.image_url || '', shift_applied: null };
    } catch {
      return null;
    }
  }
}

/**
 * Save (upsert) the shared size chart for a job's listing source.
 * @param {Object} db
 * @param {Object} job — must have url_key (and optionally offer_id/url/url_key)
 * @param {{ html: string, imageUrl?: string, shiftApplied?: number|null }} chart
 */
export function saveSharedSizeChart(db, job, { html, imageUrl = '', shiftApplied = null } = {}) {
  if (!html) return;
  const key = listingSourceKey(job);
  if (!key) return;
  try {
    db.prepare(`
      INSERT INTO source_size_charts (listing_source_key, chart_html, image_url, shift_applied, updated_by_job_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (listing_source_key) DO UPDATE SET
        chart_html = excluded.chart_html,
        image_url = excluded.image_url,
        shift_applied = excluded.shift_applied,
        updated_by_job_id = excluded.updated_by_job_id,
        updated_at = excluded.updated_at
    `).run(key, html, imageUrl || '', shiftApplied != null ? shiftApplied : null, job.id || '', new Date().toISOString());
  } catch {
    // If shift_applied column doesn't exist, fall back to old schema
    try {
      db.prepare(`
        INSERT INTO source_size_charts (listing_source_key, chart_html, image_url, updated_by_job_id, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (listing_source_key) DO UPDATE SET
          chart_html = excluded.chart_html,
          image_url = excluded.image_url,
          updated_by_job_id = excluded.updated_by_job_id,
          updated_at = excluded.updated_at
      `).run(key, html, imageUrl || '', job.id || '', new Date().toISOString());
    } catch { /* non-critical */ }
  }
}
