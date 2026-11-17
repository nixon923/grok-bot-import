/**
 * Import v2 — Image pipeline (§4).
 *
 * Steps: fetch+dedupe → select+classify (one vision call) → crop → order+thumbnails → generate (optional).
 * This module handles steps 1–4 and flags. Step 5 (Kie) uses the existing kie.js/imagePipeline.js.
 *
 * All image processing uses sharp (already installed). No new dependencies.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cropRect, parseAspect } from '../crop.js';

const MAX_GALLERY = 15;
const MAX_LONG_EDGE = 1600;
const JPEG_QUALITY = 86;
const DHASH_SIZE = 9; // 9×8 greyscale → 64-bit dHash
const HAMMING_THRESHOLD = 6;

// ---------------------------------------------------------------------------
// 1. dHash for deduplication (code, no AI)
// ---------------------------------------------------------------------------

/**
 * Compute a 64-bit dHash from an image buffer using sharp.
 * @param {Buffer} buf — raw image bytes
 * @param {Function} sharpFn — the sharp constructor (injected for testability)
 * @returns {Promise<string>} — 16-char hex string (64 bits)
 */
export async function dHash(buf, sharpFn) {
  const pixels = await sharpFn(buf)
    .resize(DHASH_SIZE, DHASH_SIZE - 1, { fit: 'fill' })
    .greyscale()
    .raw()
    .toBuffer();

  let hash = 0n;
  for (let y = 0; y < DHASH_SIZE - 1; y++) {
    for (let x = 0; x < DHASH_SIZE - 1; x++) {
      const idx = y * DHASH_SIZE + x;
      if (pixels[idx] < pixels[idx + 1]) {
        hash |= 1n << BigInt(y * (DHASH_SIZE - 1) + x);
      }
    }
  }
  return hash.toString(16).padStart(16, '0');
}

/**
 * Hamming distance between two hex dHash strings.
 */
export function hammingDistance(a, b) {
  const x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let dist = 0;
  let n = x;
  while (n > 0n) {
    dist += Number(n & 1n);
    n >>= 1n;
  }
  return dist;
}

/**
 * Deduplicate images by dHash. Keep the larger file for each cluster.
 * @param {{ id: string, buf: Buffer, hash: string, size: number }[]} images
 * @returns {{ kept: Set<string>, dropped: Map<string, string> }} — dropped maps id → reason
 */
export function dedupeByHash(images) {
  const kept = new Set();
  const dropped = new Map();
  const clusters = [];

  for (const img of images) {
    let merged = false;
    for (const cluster of clusters) {
      if (hammingDistance(cluster.hash, img.hash) <= HAMMING_THRESHOLD) {
        // Keep the larger one
        if (img.size > cluster.size) {
          dropped.set(cluster.id, 'duplicate');
          kept.delete(cluster.id);
          cluster.id = img.id;
          cluster.hash = img.hash;
          cluster.size = img.size;
          kept.add(img.id);
        } else {
          dropped.set(img.id, 'duplicate');
        }
        merged = true;
        break;
      }
    }
    if (!merged) {
      clusters.push({ id: img.id, hash: img.hash, size: img.size });
      kept.add(img.id);
    }
  }

  return { kept, dropped };
}

// ---------------------------------------------------------------------------
// 2. Vision result processing (code — the actual vision call is external)
// ---------------------------------------------------------------------------

/** Types to drop from the gallery. */
const DROP_TYPES = new Set(['size_chart', 'banner', 'collage']);

/**
 * Process a vision result and determine which images to keep/drop.
 * @param {Object} visionResult — from the vision model (or mock)
 * @returns {{ kept: Object[], dropped: Object[] }}
 */
export function applyVisionResult(visionResult) {
  const kept = [];
  const dropped = [];

  for (const img of visionResult.images || []) {
    if (!img.keep) {
      dropped.push({ ...img, drop_reason: img.drop_reason || 'vision_drop' });
      continue;
    }
    if (DROP_TYPES.has(img.type)) {
      dropped.push({ ...img, drop_reason: img.type });
      continue;
    }
    if (img.text === 'chinese') {
      dropped.push({ ...img, drop_reason: 'chinese_text' });
      continue;
    }
    kept.push(img);
  }

  return { kept, dropped };
}

// ---------------------------------------------------------------------------
// 3. Crop planning (code, using existing crop.js)
// ---------------------------------------------------------------------------

/**
 * Plan a crop for an image given the vision result box and target aspect.
 * Returns crop parameters for sharp.
 * @param {{ width: number, height: number }} imgMeta — from sharp metadata
 * @param {{ x: number, y: number, w: number, h: number }|null} productBox — fractions
 * @param {string} aspect — e.g. "3:4"
 * @returns {{ crop: Object, needsExtend: boolean }}
 */
export function planCrop(imgMeta, productBox, aspect = '3:4') {
  const { width, height } = imgMeta;
  const targetRatio = parseAspect(aspect);

  // Use cropRect from crop.js with the product_box as focus
  const focus = productBox ? {
    x: productBox.x,
    y: productBox.y,
    w: productBox.w,
    h: productBox.h,
  } : null;

  const rect = cropRect({ width, height, aspect, focus });

  // Check if the crop cuts into the product box
  let needsExtend = false;
  if (productBox) {
    const boxLeft = Math.round(productBox.x * width);
    const boxTop = Math.round(productBox.y * height);
    const boxRight = Math.round((productBox.x + productBox.w) * width);
    const boxBottom = Math.round((productBox.y + productBox.h) * height);
    const margin = Math.round(Math.min(width, height) * 0.06);

    if (rect.left > boxLeft - margin ||
        rect.top > boxTop - margin ||
        rect.left + rect.width < boxRight + margin ||
        rect.top + rect.height < boxBottom + margin) {
      // Product doesn't fit well in the aspect
      needsExtend = true;
    }
  }

  return { crop: rect, needsExtend };
}

/**
 * Apply trim + crop to an image buffer using sharp.
 * Caps long edge at MAX_LONG_EDGE.
 * @param {Buffer} buf — image bytes
 * @param {Object} cropParams — from planCrop
 * @param {Function} sharpFn — sharp constructor
 * @returns {Promise<Buffer>}
 */
export async function cropImage(buf, cropParams, sharpFn) {
  // Trim uniform borders first, then recalculate crop on the trimmed size
  let trimmed = buf;
  try {
    trimmed = await sharpFn(buf).trim({ threshold: 20 }).toBuffer();
  } catch {
    // trim can fail on some images; skip it
  }

  const meta = await sharpFn(trimmed).metadata();
  const w = meta.width;
  const h = meta.height;

  // Recalculate crop for the (possibly trimmed) dimensions
  const targetAspect = cropParams.crop.width / cropParams.crop.height;
  const aspect = `${cropParams.crop.width}:${cropParams.crop.height}`;
  const rect = cropRect({ width: w, height: h, aspect });

  let pipeline = sharpFn(trimmed).extract({
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
  });

  // Cap long edge
  const longEdge = Math.max(rect.width, rect.height);
  if (longEdge > MAX_LONG_EDGE) {
    const scale = MAX_LONG_EDGE / longEdge;
    pipeline = pipeline.resize(
      Math.round(rect.width * scale),
      Math.round(rect.height * scale),
      { fit: 'inside' },
    );
  }

  return pipeline.jpeg({ quality: JPEG_QUALITY }).toBuffer();
}

// ---------------------------------------------------------------------------
// 4. Order + thumbnails (code)
// ---------------------------------------------------------------------------

/** Sort order for image types. */
const TYPE_ORDER = { model: 0, packshot: 1, flatlay: 2, detail: 3, lifestyle: 4, other: 5 };

/**
 * Order images for the gallery and assign variant thumbnails.
 * @param {Object[]} keptImages — kept images from vision result
 * @param {Object} heroPerVariant — { variant: imageId }
 * @param {string[]} order — ordered image IDs from vision
 * @returns {{ gallery: Object[], variantThumbs: Object }}
 */
export function orderImages(keptImages, heroPerVariant = {}, order = []) {
  const byId = new Map(keptImages.map((img) => [img.id, img]));

  // Start with the vision-suggested order, then add any missing
  const ordered = [];
  const seen = new Set();
  for (const id of order) {
    if (byId.has(id) && !seen.has(id)) {
      ordered.push(byId.get(id));
      seen.add(id);
    }
  }
  // Add remaining by type order and quality
  const remaining = keptImages
    .filter((img) => !seen.has(img.id))
    .sort((a, b) => {
      const ta = TYPE_ORDER[a.type] ?? 5;
      const tb = TYPE_ORDER[b.type] ?? 5;
      if (ta !== tb) return ta - tb;
      return (b.quality || 0) - (a.quality || 0);
    });
  ordered.push(...remaining);

  // Cap at MAX_GALLERY, keeping hero and variant thumbnails first
  const essential = new Set();
  if (ordered.length > 0) essential.add(ordered[0].id); // hero
  for (const id of Object.values(heroPerVariant)) essential.add(id);

  let gallery;
  if (ordered.length <= MAX_GALLERY) {
    gallery = ordered;
  } else {
    const essentialImages = ordered.filter((img) => essential.has(img.id));
    const rest = ordered.filter((img) => !essential.has(img.id));
    gallery = [...essentialImages, ...rest].slice(0, MAX_GALLERY);
  }

  // Build variant thumbnails
  const variantThumbs = {};
  for (const [variant, id] of Object.entries(heroPerVariant)) {
    if (gallery.some((img) => img.id === id)) {
      variantThumbs[variant] = id;
    }
  }

  return { gallery, variantThumbs };
}

// ---------------------------------------------------------------------------
// 5. Flags (code)
// ---------------------------------------------------------------------------

/**
 * Check the processed image set for quality flags.
 * @param {Object[]} gallery — ordered gallery images
 * @param {string[]} variants — variant colour names
 * @param {Object} variantThumbs — { variant: imageId }
 * @returns {{ flags: Object[], hardFlags: boolean }}
 */
export function checkImageFlags(gallery, variants = [], variantThumbs = {}) {
  const flags = [];

  if (gallery.length < 3) {
    flags.push({ type: 'hard', code: 'few_images', message: `Only ${gallery.length} image(s) kept` });
  }

  for (const v of variants) {
    if (!variantThumbs[v]) {
      flags.push({ type: 'soft', code: 'variant_no_image', message: `No image for variant: ${v}` });
    }
  }

  const avgQuality = gallery.reduce((sum, img) => sum + (img.quality || 0), 0) / (gallery.length || 1);
  if (avgQuality < 0.4) {
    flags.push({ type: 'soft', code: 'low_quality', message: 'All images are low quality' });
  }

  const chineseSurvived = gallery.some((img) => img.text === 'chinese');
  if (chineseSurvived) {
    flags.push({ type: 'hard', code: 'chinese_text', message: 'Chinese text survived in gallery' });
  }

  return {
    flags,
    hardFlags: flags.some((f) => f.type === 'hard'),
  };
}

// ---------------------------------------------------------------------------
// 6. Full pipeline (orchestrator)
// ---------------------------------------------------------------------------

/**
 * Run the full image pipeline on a set of raw images.
 * This is the pure-code portion (no network calls). The vision call is passed in.
 *
 * @param {Object} params
 * @param {{ id: string, url: string, buf: Buffer }[]} params.images — downloaded images
 * @param {Object} params.visionResult — from the vision model (or mock fixture)
 * @param {string} params.aspect — target aspect ratio
 * @param {string[]} params.variants — variant colour names
 * @param {Function} params.sharpFn — sharp constructor
 * @returns {Promise<Object>}
 */
export async function runImagePipeline({ images, visionResult, aspect = '3:4', variants = [], sharpFn }) {
  // Step 1: dHash + dedupe
  const withHashes = [];
  for (const img of images) {
    try {
      const hash = await dHash(img.buf, sharpFn);
      withHashes.push({ ...img, hash, size: img.buf.length });
    } catch {
      // Skip images that can't be processed
    }
  }
  const { kept: dedupedIds, dropped: dedupedDropped } = dedupeByHash(withHashes);

  // Step 2: Apply vision result
  const { kept: visionKept, dropped: visionDropped } = applyVisionResult(visionResult);

  // Intersect: only images that survived both dedupe and vision
  const finalKept = visionKept.filter((img) => dedupedIds.has(img.id));

  // Step 3: Plan crops (pure, no sharp needed here)
  const cropsPlanned = [];
  for (const img of finalKept) {
    const matchedBuf = images.find((i) => i.id === img.id);
    if (!matchedBuf) continue;
    const meta = await sharpFn(matchedBuf.buf).metadata();
    const { crop, needsExtend } = planCrop(
      { width: meta.width, height: meta.height },
      img.product_box,
      aspect,
    );
    cropsPlanned.push({ ...img, crop, needsExtend, meta: { width: meta.width, height: meta.height } });
  }

  // Step 4: Order + thumbnails
  const { gallery, variantThumbs } = orderImages(
    cropsPlanned,
    visionResult.hero_per_variant || {},
    visionResult.order || [],
  );

  // Step 5: Flags
  const { flags, hardFlags } = checkImageFlags(gallery, variants, variantThumbs);

  return {
    gallery,
    variantThumbs,
    flags,
    hardFlags,
    dropped: [
      ...Array.from(dedupedDropped.entries()).map(([id, reason]) => ({ id, drop_reason: reason })),
      ...visionDropped,
    ],
    stats: {
      input: images.length,
      deduped: dedupedDropped.size,
      visionDropped: visionDropped.length,
      kept: gallery.length,
    },
  };
}

/** SHA-256 hex hash of an image buffer (for vision cache keys). */
export function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}
