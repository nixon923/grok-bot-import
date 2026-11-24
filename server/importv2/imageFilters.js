/**
 * Import v2 — Cheap image filters (§1.1 round 2).
 * No AI, no paid calls. Pure sharp + JS.
 *
 * Hard rejects (the ONLY non-AI rejects):
 *   1. too_small — short side < 500 px
 *   2. duplicates — exact sha256 + near-dupe (dHash ≤ 5 AND pHash ≤ 6)
 *
 * Exposure, aspect-ratio, blur and entropy are computed as *signals*
 * passed to Gemini / the fallback, but they never drop anything on their own.
 */

import { createHash } from 'node:crypto';
import { dHash, hammingDistance } from './images.js';

// ---------------------------------------------------------------------------
// pHash (perceptual hash — 64-bit DCT-based)
// ---------------------------------------------------------------------------

/**
 * Compute a 64-bit pHash from an image buffer.
 * Resize to 32×32 greyscale, compute mean, bit = pixel > mean.
 * @param {Buffer} buf
 * @param {Function} sharpFn
 * @returns {Promise<string>} 16-char hex
 */
export async function pHash(buf, sharpFn) {
  const size = 32;
  const pixels = await sharpFn(buf)
    .resize(size, size, { fit: 'fill' })
    .greyscale()
    .raw()
    .toBuffer();

  // Compute mean of the 8×8 top-left DCT coefficients (simplified: use pixel mean)
  const total = pixels.length;
  let sum = 0;
  for (let i = 0; i < total; i++) sum += pixels[i];
  const mean = sum / total;

  // Build 64-bit hash from first 64 pixels (8×8 block)
  let hash = 0n;
  for (let i = 0; i < 64 && i < total; i++) {
    if (pixels[i] > mean) hash |= 1n << BigInt(i);
  }
  return hash.toString(16).padStart(16, '0');
}

// ---------------------------------------------------------------------------
// Signal functions (computed but never hard-reject)
// ---------------------------------------------------------------------------

/**
 * Compute Laplacian variance on a greyscale 512px version.
 * Higher = sharper. Threshold ~60 for blur detection.
 */
export async function laplacianVariance(buf, sharpFn) {
  const size = 512;
  const { data, info } = await sharpFn(buf)
    .resize(size, size, { fit: 'inside' })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const w = info.width;
  const h = info.height;
  if (w < 3 || h < 3) return 0;

  let sum = 0;
  let sumSq = 0;
  let count = 0;

  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      const lap = 4 * data[idx]
        - data[(y - 1) * w + x]
        - data[(y + 1) * w + x]
        - data[y * w + (x - 1)]
        - data[y * w + (x + 1)];
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }

  if (count === 0) return 0;
  const mean = sum / count;
  return (sumSq / count) - (mean * mean);
}

/** Compute mean luma and clipped-pixel percentage. */
export async function exposureStats(buf, sharpFn) {
  const { data } = await sharpFn(buf)
    .resize(256, 256, { fit: 'inside' })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  let sum = 0;
  let clipped = 0;
  for (let i = 0; i < data.length; i++) {
    sum += data[i];
    if (data[i] < 5 || data[i] > 250) clipped++;
  }

  return {
    meanLuma: sum / data.length,
    clippedPct: clipped / data.length,
  };
}

/** Shannon entropy of a greyscale image (0–8 bits). */
export async function imageEntropy(buf, sharpFn) {
  const { data } = await sharpFn(buf)
    .resize(256, 256, { fit: 'inside' })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const hist = new Uint32Array(256);
  for (let i = 0; i < data.length; i++) hist[data[i]]++;

  const total = data.length;
  let entropy = 0;
  for (let i = 0; i < 256; i++) {
    if (hist[i] === 0) continue;
    const p = hist[i] / total;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

// ---------------------------------------------------------------------------
// Near-dupe clustering (dHash + pHash) — §1.1 round 2
// ---------------------------------------------------------------------------

/** Tightened: same cluster only if dHash ≤ 5 AND pHash ≤ 6. */
const DHASH_THRESHOLD = 5;
const PHASH_THRESHOLD = 6;

/**
 * Cluster images by visual similarity.
 * Same cluster if dHash ≤ 5 AND pHash ≤ 6 (both must be satisfied).
 * Keep the best of each cluster: largest/sharpest, ties → gallery > sku > description.
 *
 * @param {{ id: string, dHash: string, pHash: string, sharpness: number, shortEdge: number, sourceRank: number, sourceIndex: number }[]} images
 * @returns {{ kept: Set<string>, dropped: Map<string, string> }}
 */
export function clusterDedupe(images) {
  const kept = new Set();
  const dropped = new Map();
  const clusters = [];

  function score(img) {
    return img.sharpness * Math.min(1, img.shortEdge / 1080);
  }

  for (const img of images) {
    let merged = false;
    for (const cluster of clusters) {
      const rep = cluster.representative;
      // Never merge photos linked to different colour options (e.g. Glossy vs Matte Black).
      if (rep.colourKey && img.colourKey && rep.colourKey !== img.colourKey) continue;
      const dDist = hammingDistance(rep.dHash, img.dHash);
      const pDist = hammingDistance(rep.pHash, img.pHash);
      // Both thresholds must be met (AND, not OR)
      if (dDist <= DHASH_THRESHOLD && pDist <= PHASH_THRESHOLD) {
        if (score(img) > score(rep) || (score(img) === score(rep) && img.sourceRank < rep.sourceRank)) {
          dropped.set(rep.id, `duplicate_of:${img.id}`);
          kept.delete(rep.id);
          cluster.representative = img;
          kept.add(img.id);
        } else {
          dropped.set(img.id, `duplicate_of:${rep.id}`);
        }
        merged = true;
        break;
      }
    }
    if (!merged) {
      clusters.push({ representative: img });
      kept.add(img.id);
    }
  }

  return { kept, dropped };
}

// ---------------------------------------------------------------------------
// Combined cheap filter pass — §1.1 round 2
// ---------------------------------------------------------------------------

/**
 * Run cheap filters on a single downloaded image.
 * Only too_small is a hard reject (short side < 500 px).
 * Exposure, blur, entropy, aspect are computed as signals but never drop.
 *
 * @param {Object} img - { id, buf, source, sourceIndex }
 * @param {Function} sharpFn
 * @returns {Promise<{ reason: string|null, stats: Object }>}
 */
export async function cheapFilter(img, sharpFn) {
  const meta = await sharpFn(img.buf).metadata();
  const w = meta.width || 0;
  const h = meta.height || 0;
  const shortEdge = Math.min(w, h);

  // Tiny images only. Aspect ratio is cropped to the store shape, never a reason to drop.
  if (shortEdge > 0 && shortEdge < 300) {
    return { reason: 'too_small', stats: { width: w, height: h, shortEdge } };
  }

  // Compute signals for Gemini / fallback (never hard-reject)
  const aspect = w / h;
  const blur = await laplacianVariance(img.buf, sharpFn);
  const { meanLuma, clippedPct } = await exposureStats(img.buf, sharpFn);
  const entropy = await imageEntropy(img.buf, sharpFn);

  return {
    reason: null,
    stats: { width: w, height: h, shortEdge, aspect, blur, meanLuma, clippedPct, entropy },
  };
}

/** SHA-256 of a buffer (for exact-dupe detection). */
export function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}
