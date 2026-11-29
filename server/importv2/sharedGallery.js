/**
 * Cross-store gallery copy (R22).
 * When a 1688 listing's gallery is finalized, offer to apply it to sibling jobs
 * (same group_id) that are still in review. Copies only: gallery, crops, thumbs, image order.
 * Does NOT copy: title, SEO title, description, SEO description, shoe sizes.
 */
import { adoptPipelineFiles } from './sharedFiles.js';

/**
 * Find sibling jobs in review for the same group.
 * @returns {Object[]} rows with { id, store_slug }
 */
export function findSiblingReviewJobs(db, jobId, groupId) {
  if (!groupId) return [];
  return db.prepare(`
    SELECT id, store_slug FROM intake_jobs
    WHERE group_id = ? AND id != ? AND lane IN ('review', 'ready')
    ORDER BY store_slug
  `).all(groupId, jobId);
}

/**
 * Copy gallery (image_pipeline subset) from source job to target job.
 * Preserves target's copy fields and shoe sizes.
 * Uses adoptPipelineFiles to avoid cross-job file deletion.
 *
 * @param {Object} db - better-sqlite3 db
 * @param {string} sourceJobId
 * @param {string} targetJobId
 * @param {string} [dataDir]
 * @returns {{ ok: boolean, error?: string }}
 */
export function applyGalleryToJob(db, sourceJobId, targetJobId, dataDir) {
  const srcRow = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(sourceJobId);
  const dstRow = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(targetJobId);
  if (!srcRow || !dstRow) return { error: 'Job not found' };

  let srcPayload, dstPayload;
  try { srcPayload = JSON.parse(srcRow.payload_json || '{}'); } catch { return { error: 'Bad source JSON' }; }
  try { dstPayload = JSON.parse(dstRow.payload_json || '{}'); } catch { return { error: 'Bad dest JSON' }; }

  const srcPipeline = srcPayload.image_pipeline;
  if (!srcPipeline) return { error: 'Source has no image_pipeline' };

  // Adopt files so target has its own copies
  const adoptedPipeline = adoptPipelineFiles(dstPayload, srcPipeline, targetJobId, dataDir);

  // Copy only gallery-related fields; leave copy fields alone
  dstPayload.image_pipeline = {
    ...(dstPayload.image_pipeline || {}),
    gallery: adoptedPipeline.gallery || [],
    supplier_tray: adoptedPipeline.supplier_tray || dstPayload.image_pipeline?.supplier_tray || [],
    image_order: adoptedPipeline.image_order || null,
    variantImages: adoptedPipeline.variantImages || dstPayload.image_pipeline?.variantImages,
  };

  // Copy variant thumbnails (from shopifyOptions colour values) but NOT size values
  const srcColourOpt = (srcPayload.shopifyOptions || []).find((o) => /color|colour|颜色/i.test(o.name || ''));
  const dstColourOpt = (dstPayload.shopifyOptions || []).find((o) => /color|colour|颜色/i.test(o.name || ''));
  if (srcColourOpt && dstColourOpt) {
    const srcThumbMap = new Map(
      (srcColourOpt.values || []).map((v) => [
        String(v.name || v.value || '').toLowerCase().trim(),
        v.imageUrl,
      ]).filter(([, url]) => url),
    );
    dstColourOpt.values = dstColourOpt.values.map((v) => {
      const key = String(v.name || v.value || '').toLowerCase().trim();
      const srcThumb = srcThumbMap.get(key);
      return srcThumb ? { ...v, imageUrl: srcThumb } : v;
    });
  }

  // Copy variantImages map (colour → imageUrl) if present
  if (srcPipeline.variantImages) {
    dstPayload.image_pipeline.variantImages = {
      ...(dstPayload.image_pipeline.variantImages || {}),
      ...srcPipeline.variantImages,
    };
  }

  db.prepare('UPDATE intake_jobs SET payload_json = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(dstPayload), new Date().toISOString(), targetJobId);

  return { ok: true };
}

export const _test = { findSiblingReviewJobs, applyGalleryToJob };
