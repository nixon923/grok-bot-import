/**
 * Import v2 — Cheap image filters (§3).
 * No AI, no paid calls. Pure sharp + JS.
 *
 * Filters in order: resolution, aspect, blur, exposure, flat, near-dupe.
 * Each returns a reason code or null (pass).
 */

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
// Laplacian variance (blur detection)
// ---------------------------------------------------------------------------

/**
 * Compute Laplacian variance on a greyscale 512px version.
 * Higher = sharper. Threshold ~60 for blur detection.
 * @param {Buffer} buf
 * @param {Function} sharpFn
 * @returns {Promise<number>}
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

  // 3×3 Laplacian kernel: [0,-1,0,-1,4,-1,0,-1,0]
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

// ---------------------------------------------------------------------------
// Exposure stats
// ---------------------------------------------------------------------------

/**
 * Compute mean luma and clipped-pixel percentage.
 * @param {Buffer} buf
 * @param {Function} sharpFn
 * @returns {Promise<{ meanLuma: number, clippedPct: number }>}
 */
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

// ---------------------------------------------------------------------------
// Entropy
// ---------------------------------------------------------------------------

/**
 * Shannon entropy of a greyscale image (0–8 bits).
 * < 3.0 → flat/solid tile.
 * @param {Buffer} buf
 * @param {Function} sharpFn
 * @returns {Promise<number>}
 */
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
// Near-dupe clustering (dHash + pHash)
// ---------------------------------------------------------------------------

const DHASH_THRESHOLD = 6;
const PHASH_THRESHOLD = 8;

/**
 * Cluster images by visual similarity.
 * Same cluster if dHash ≤ 6 OR pHash ≤ 8.
 * Keep the best of each cluster: highest sharpness × min(1, shortEdge/1080).
 * Ties → lower source rank.
 *
 * @param {{ id: string, dHash: string, pHash: string, sharpness: number, shortEdge: number, sourceRank: number, sourceIndex: number }[]} images
 * @returns {{ kept: Set<string>, dropped: Map<string, string> }}
 */
export function clusterDedupe(images) {
  const kept = new Set();
  const dropped = new Map();
  const clusters = []; // [{ representative, members }]

  function score(img) {
    return img.sharpness * Math.min(1, img.shortEdge / 1080);
  }

  for (const img of images) {
    let merged = false;
    for (const cluster of clusters) {
      const rep = cluster.representative;
      const dDist = hammingDistance(rep.dHash, img.dHash);
      const pDist = hammingDistance(rep.pHash, img.pHash);
      if (dDist <= DHASH_THRESHOLD || pDist <= PHASH_THRESHOLD) {
        // Same cluster — keep the better one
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
// Combined cheap filter pass
// ---------------------------------------------------------------------------

/**
 * Run all cheap filters on a single downloaded image.
 * Returns { reason: string|null, stats: Object }.
 * @param {Object} img - { id, buf, source, sourceIndex }
 * @param {Function} sharpFn
 * @param {Object} [opts]
 * @param {number} [opts.blurThreshold=60]
 * @returns {Promise<{ reason: string|null, stats: Object }>}
 */
export async function cheapFilter(img, sharpFn, opts = {}) {
  const { blurThreshold = 60 } = opts;
  const meta = await sharpFn(img.buf).metadata();
  const w = meta.width || 0;
  const h = meta.height || 0;
  const shortEdge = Math.min(w, h);

  // Resolution check
  const minRes = img.source === 'description' ? 750 : 600;
  if (shortEdge < minRes) {
    return { reason: 'too_small', stats: { width: w, height: h, shortEdge } };
  }

  // Aspect ratio check
  const aspect = w / h;
  if (aspect > 1.8 || aspect < 0.5) {
    return { reason: 'bad_aspect', stats: { width: w, height: h, aspect } };
  }

  // Blur check
  const blur = await laplacianVariance(img.buf, sharpFn);
  if (blur < blurThreshold) {
    return { reason: 'blurry', stats: { blur } };
  }

  // Exposure check
  const { meanLuma, clippedPct } = await exposureStats(img.buf, sharpFn);
  if (meanLuma < 35 || meanLuma > 235 || clippedPct > 0.4) {
    return { reason: 'bad_exposure', stats: { meanLuma, clippedPct } };
  }

  // Entropy check
  const entropy = await imageEntropy(img.buf, sharpFn);
  if (entropy < 3.0) {
    return { reason: 'flat', stats: { entropy } };
  }

  return { reason: null, stats: { width: w, height: h, shortEdge, blur, meanLuma, entropy } };
}
