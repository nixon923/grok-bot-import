/**
 * Cross-store gallery sync (R22 + R24).
 *
 * R22: manual "Apply gallery to other stores" button for same group_id.
 * R24: automatic sync — every image edit saves a source_galleries snapshot
 *      and applies it to all unpushed siblings (same listing_source_key OR
 *      same group_id), including stores imported later.
 */
import { adoptPipelineFiles, adoptGeneratedImages } from './sharedFiles.js';
import { normalizeIntakeUrl } from '../intake/normalize.js';
import { isColorOptionName, canonicalEnVariant } from './locale.js';

/**
 * Compute a stable listing-source key from a job's identifying fields.
 * Normalises canonicalUrlKey's `offer:xxx` prefix to `1688:xxx` to match
 * normalizeIntakeUrl, so both code paths hash to the same key.
 *
 * Priority: url_key → offer_id → spy_product_id → url
 */
export function listingSourceKey({ offer_id, url, url_key, spy_product_id } = {}) {
  if (url_key) {
    const k = String(url_key).trim();
    const offerMatch = k.match(/^offer:(\d+)$/);
    if (offerMatch) return `1688:${offerMatch[1]}`;
    return k;
  }
  if (offer_id) {
    const oid = String(offer_id).trim();
    if (/^\d+$/.test(oid)) return `1688:${oid}`;
    if (/^1688:\d+$/.test(oid)) return oid;
    const offerMatch = oid.match(/^offer:(\d+)$/);
    if (offerMatch) return `1688:${offerMatch[1]}`;
  }
  if (spy_product_id) return `spy:${String(spy_product_id).trim()}`;
  if (url) {
    try {
      const { key } = normalizeIntakeUrl(url);
      return key;
    } catch { /* fall through */ }
  }
  return '';
}

/**
 * Find unpushed sibling jobs for the same listing source.
 * Searches by url_key (covering different groups for the same offer) AND by
 * group_id (original R22 coverage).  Includes all review lanes:
 * 'check', 'doubt', 'ready'.  Excludes pushed jobs (shopify_product_id set
 * or lane 'done'/'pushing').
 *
 * @param {Object} db
 * @param {string} jobId — the source job (excluded from results)
 * @param {string} [groupId]
 * @param {string} [srcUrlKey] — intake_jobs.url_key of the source job
 * @returns {Array<{id, store_slug}>}
 */
export function findSiblingReviewJobs(db, jobId, groupId, srcUrlKey) {
  const seen = new Set();
  const rows = [];

  // By same url_key — covers sibling stores even when they have different group_ids
  if (srcUrlKey) {
    // Also match the alternative format: 1688:xxx ↔ offer:xxx
    const altKey = srcUrlKey.match(/^1688:(\d+)$/) ? `offer:${srcUrlKey.slice(5)}` : null;
    const keyParams = altKey ? [srcUrlKey, altKey] : [srcUrlKey];
    const ph = keyParams.map(() => '?').join(',');
    const byKey = db.prepare(`
      SELECT id, store_slug FROM intake_jobs
      WHERE url_key IN (${ph}) AND id != ?
        AND (shopify_product_id IS NULL OR shopify_product_id = '')
        AND lane NOT IN ('done', 'pushing')
      ORDER BY store_slug
    `).all(...keyParams, jobId);
    for (const row of byKey) {
      if (!seen.has(row.id)) { seen.add(row.id); rows.push(row); }
    }
  }

  // By same group_id (original R22 coverage, includes check/doubt lanes)
  if (groupId) {
    const byGroup = db.prepare(`
      SELECT id, store_slug FROM intake_jobs
      WHERE group_id = ? AND id != ?
        AND (shopify_product_id IS NULL OR shopify_product_id = '')
        AND lane NOT IN ('done', 'pushing')
      ORDER BY store_slug
    `).all(groupId, jobId);
    for (const row of byGroup) {
      if (!seen.has(row.id)) { seen.add(row.id); rows.push(row); }
    }
  }

  return rows;
}

/**
 * Copy gallery (image_pipeline subset) from source job to target job.
 * Now also copies generated_images and dropped.
 * Does NOT touch: title, SEO title, description, SEO description, shoe sizes,
 * price / compare-at / currency.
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

  // Copy gallery + thumbs onto the dest first (URLs may still point at the source job).
  // Then adoptPipelineFiles copies the current (cropped) bytes into the sibling folder
  // and rewrites /m/pipeline/<source>/… to the sibling's own paths — including
  // shopifyOptions / variantCombinations / generated_images. Doing thumbs after adopt
  // used to put the origin job's URLs back, so a later push of store A orphaned store B.
  dstPayload.image_pipeline = {
    ...(dstPayload.image_pipeline || {}),
    gallery: srcPipeline.gallery || [],
    supplier_tray: srcPipeline.supplier_tray || dstPayload.image_pipeline?.supplier_tray || [],
    image_order: srcPipeline.image_order || null,
    variantImages: srcPipeline.variantImages
      ? { ...(dstPayload.image_pipeline?.variantImages || {}), ...srcPipeline.variantImages }
      : (dstPayload.image_pipeline?.variantImages || srcPipeline.variantImages),
    dropped: srcPipeline.dropped || dstPayload.image_pipeline?.dropped || [],
  };

  const srcColourOpt = (srcPayload.shopifyOptions || []).find((o) => isColorOptionName(o.name || ''));
  const dstColourOpt = (dstPayload.shopifyOptions || []).find((o) => isColorOptionName(o.name || ''));
  if (srcColourOpt && dstColourOpt) {
    const srcThumbMap = new Map(
      (srcColourOpt.values || [])
        .map((v) => [String(v.name || v.value || '').toLowerCase().trim(), v.imageUrl])
        .filter(([, url]) => url),
    );
    dstColourOpt.values = dstColourOpt.values.map((v) => {
      const key = String(v.name || v.value || '').toLowerCase().trim();
      // Same colour in another language (Schwarz ↔ Black) still gets its thumbnail.
      const srcThumb = srcThumbMap.get(key)
        || [...srcThumbMap].find(([k]) => canonicalEnVariant(k) === canonicalEnVariant(key))?.[1];
      return srcThumb ? { ...v, imageUrl: srcThumb } : v;
    });
  }

  if (Array.isArray(srcPayload.generated_images) && srcPayload.generated_images.length) {
    dstPayload.generated_images = srcPayload.generated_images.map((img) => ({ ...img }));
    adoptGeneratedImages(dstPayload, targetJobId, dataDir);
  }

  const adoptedPipeline = adoptPipelineFiles(dstPayload, dstPayload.image_pipeline, targetJobId, dataDir);
  dstPayload.image_pipeline = {
    ...(dstPayload.image_pipeline || {}),
    ...adoptedPipeline,
  };

  db.prepare('UPDATE intake_jobs SET payload_json = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(dstPayload), new Date().toISOString(), targetJobId);

  return { ok: true };
}

/**
 * Load a source gallery snapshot for a job (by its listing_source_key).
 * Returns the parsed snapshot with a `_rev` field, or null if none exists.
 */
export function loadSourceGallerySnapshot(db, job) {
  if (!job) return null;
  let payload = {};
  try { payload = JSON.parse(job.payload_json || '{}'); } catch {}

  const srcKey = listingSourceKey({
    offer_id: payload.offer_id || payload.offerId,
    url: job.url,
    url_key: job.url_key,
  });
  if (!srcKey) return null;

  const row = db.prepare('SELECT gallery_json, rev FROM source_galleries WHERE listing_source_key = ?').get(srcKey);
  if (!row) return null;

  try {
    const snap = JSON.parse(row.gallery_json);
    snap._rev = row.rev;
    return snap;
  } catch { return null; }
}

/**
 * Apply a source gallery snapshot onto a payload in-place.
 * Used by pipeline.js when a new store imports a source that was already edited.
 * Skips per-store fields: title, SEO, description, price, shoe sizes.
 */
export function applySnapshotToPayload(payload, snapshot, jobId, dataDir) {
  if (!snapshot || !payload) return;

  const fakeSourcePipeline = {
    gallery: snapshot.gallery || [],
    dropped: snapshot.dropped || [],
    supplier_tray: snapshot.supplier_tray || [],
    image_order: snapshot.image_order || null,
    variantImages: snapshot.variantImages || null,
  };

  // Apply colour thumbs and generated images before adopt so origin pipeline
  // paths get rewritten to this job's folder (same as applyGalleryToJob).
  if (Array.isArray(snapshot.generated_images) && snapshot.generated_images.length) {
    payload.generated_images = snapshot.generated_images.map((img) => ({ ...img }));
    adoptGeneratedImages(payload, jobId, dataDir);
  }

  if (Array.isArray(snapshot.colour_thumbs) && snapshot.colour_thumbs.length) {
    const thumbMap = new Map(snapshot.colour_thumbs.map((t) => [t.name, t.imageUrl]));
    const colourOpt = (payload.shopifyOptions || []).find((o) => isColorOptionName(o.name || ''));
    if (colourOpt) {
      colourOpt.values = (colourOpt.values || []).map((v) => {
        const name = String(v.name || v.value || '').toLowerCase().trim();
        const thumb = thumbMap.get(name)
          || [...thumbMap].find(([k]) => canonicalEnVariant(String(k).toLowerCase().trim()) === canonicalEnVariant(name))?.[1];
        return thumb ? { ...v, imageUrl: thumb } : v;
      });
    }
  }

  const adopted = adoptPipelineFiles(payload, fakeSourcePipeline, jobId, dataDir);

  payload.image_pipeline = {
    ...(payload.image_pipeline || {}),
    ...adopted,
  };

  if (snapshot.variantImages) {
    payload.image_pipeline.variantImages = {
      ...(payload.image_pipeline.variantImages || {}),
      ...adopted.variantImages,
    };
  }

  payload._gallery_sync_rev = snapshot._rev || 0;
}

/**
 * Save a gallery snapshot for the source listing, then apply it automatically
 * to every unpushed sibling (same listing_source_key OR same group_id).
 *
 * Called after any image-edit action on POST /v2/jobs/:id/images
 * (drop, keep, hero, reorder, crop, crop_many, add_from_tray,
 *  set_variant_image, recrop_all, regen_colour_images).
 *
 * Safe rule: never touches jobs with shopify_product_id set or lane
 * 'done'/'pushing'.  Uses _gallery_sync_rev to avoid infinite sync loops
 * and to skip concurrent edits on siblings.
 *
 * @returns {{ ok: boolean, rev?: number, synced?: number, siblingCount?: number, error?: string }}
 */
export function syncGalleryFromJob(db, jobId, dataDir) {
  const job = db.prepare(
    'SELECT id, url, url_key, group_id, payload_json FROM intake_jobs WHERE id = ?',
  ).get(jobId);
  if (!job) return { ok: false, error: 'Job not found' };

  let payload;
  try { payload = JSON.parse(job.payload_json || '{}'); } catch { return { ok: false, error: 'Bad JSON' }; }

  const srcKey = listingSourceKey({
    offer_id: payload.offer_id || payload.offerId,
    url: job.url,
    url_key: job.url_key,
  });
  if (!srcKey) return { ok: false, error: 'No source key' };

  const pipeline = payload.image_pipeline || {};

  // Build snapshot from current job state.
  // For generated_images: preserve the existing snapshot's value when the current job has none,
  // so a non-AI-generating sync (e.g. a gallery reorder on the second store) never wipes the
  // AI images that the first store created.
  const colourOpt = (payload.shopifyOptions || []).find((o) => isColorOptionName(o.name || ''));
  const freshGenerated = Array.isArray(payload.generated_images) ? payload.generated_images : [];
  let existingGenerated = [];
  if (!freshGenerated.length) {
    try {
      const existingSnap = db.prepare('SELECT gallery_json FROM source_galleries WHERE listing_source_key = ?').get(srcKey);
      if (existingSnap) {
        const parsed = JSON.parse(existingSnap.gallery_json || '{}');
        existingGenerated = Array.isArray(parsed.generated_images) ? parsed.generated_images : [];
      }
    } catch { /* ignore */ }
  }
  const snapshot = {
    gallery: pipeline.gallery || [],
    dropped: pipeline.dropped || [],
    supplier_tray: pipeline.supplier_tray || [],
    image_order: pipeline.image_order || null,
    variantImages: pipeline.variantImages || null,
    generated_images: freshGenerated.length ? freshGenerated : existingGenerated,
    colour_thumbs: colourOpt
      ? (colourOpt.values || [])
          .filter((v) => v.imageUrl)
          .map((v) => ({ name: String(v.name || v.value || '').toLowerCase().trim(), imageUrl: v.imageUrl }))
      : null,
  };

  // Monotonically incrementing rev
  const existing = db.prepare('SELECT rev FROM source_galleries WHERE listing_source_key = ?').get(srcKey);
  const newRev = (existing?.rev || 0) + 1;

  // Upsert snapshot
  db.prepare(`
    INSERT INTO source_galleries (listing_source_key, gallery_json, rev, updated_by_job_id, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(listing_source_key) DO UPDATE SET
      gallery_json = excluded.gallery_json,
      rev = excluded.rev,
      updated_by_job_id = excluded.updated_by_job_id,
      updated_at = excluded.updated_at
  `).run(srcKey, JSON.stringify(snapshot), newRev, jobId, new Date().toISOString());

  // Stamp source job to prevent it from being overwritten by its own sync bounce
  payload._gallery_sync_rev = newRev;
  db.prepare('UPDATE intake_jobs SET payload_json = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(payload), new Date().toISOString(), jobId);

  // Find all unpushed siblings
  const siblings = findSiblingReviewJobs(db, jobId, job.group_id, job.url_key);

  let synced = 0;
  for (const sib of siblings) {
    // Re-fetch to get latest payload (another edit may have landed)
    const sibRow = db.prepare(
      'SELECT payload_json, shopify_product_id, lane FROM intake_jobs WHERE id = ?',
    ).get(sib.id);
    if (!sibRow) continue;
    // Double-check safe rule
    if (sibRow.shopify_product_id) continue;
    if (sibRow.lane === 'done' || sibRow.lane === 'pushing') continue;

    let sibPayload;
    try { sibPayload = JSON.parse(sibRow.payload_json || '{}'); } catch { continue; }

    // Skip if sibling is already at this rev or newer (concurrent edit on B)
    if ((sibPayload._gallery_sync_rev || 0) >= newRev) continue;

    const r = applyGalleryToJob(db, jobId, sib.id, dataDir);
    if (r.ok) {
      // Re-read updated payload and stamp with rev
      try {
        const after = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(sib.id);
        const sp = JSON.parse(after?.payload_json || '{}');
        sp._gallery_sync_rev = newRev;
        db.prepare('UPDATE intake_jobs SET payload_json = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(sp), new Date().toISOString(), sib.id);
      } catch { /* non-critical */ }
      synced++;
    }
  }

  return { ok: true, rev: newRev, synced, siblingCount: siblings.length };
}

export const _test = {
  findSiblingReviewJobs,
  applyGalleryToJob,
  listingSourceKey,
  syncGalleryFromJob,
  loadSourceGallerySnapshot,
};
