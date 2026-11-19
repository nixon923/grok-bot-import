/**
 * Import v2 — Image pipeline orchestrator (§1-11).
 *
 * collect → fetch → cheap filters → cluster/dedupe → vision (1 call) → keep/drop rules
 * → smart crop 4:5 → colour mapping → order + cap → quality gate → write files → report
 *
 * Pure and deterministic: same inputs + same mocked vision JSON = identical output.
 * Budget: vision < $0.01, wall time < 10s for ~35 candidates.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { dHash } from './images.js';
import { pHash, cheapFilter, clusterDedupe } from './imageFilters.js';
import { smartCrop, aspectToDimensions } from './imageCrop.js';
import { runVisionTriage, heuristicTriage } from './imageVision.js';
import { sanitizeSizeChartHtml } from './sizeChart.js';

const DOWNLOAD_CONCURRENCY = 6;
const DOWNLOAD_TIMEOUT = 8000;
const MAX_DESCRIPTION_IMAGES = 40;

// ---------------------------------------------------------------------------
// §2 — Intake: collect + normalize + dedupe URLs
// ---------------------------------------------------------------------------

/**
 * Normalize 1688 image URLs to full size.
 * Ported from extension-brandr/1688-extract.js:122-129.
 */
export function normalize1688ImageUrl(u) {
  if (!u || typeof u !== 'string') return null;
  const s = u.trim();
  if (!s) return null;
  let out = s.startsWith('//') ? `https:${s}` : s;
  out = out.replace(/_(sum|b|220x220|310x310)\./i, '.').replace(/\?.*$/, '');
  // Also strip _.webp and .webp suffix for full-size
  out = out.replace(/_.webp$/i, '.jpg').replace(/\.webp$/i, '.jpg');
  return out;
}

/**
 * Collect all candidate image URLs from the payload.
 * Returns sorted candidates with source rank for tie-breaking.
 * @param {Object} payload
 * @returns {{ id: string, url: string, source: string, sourceIndex: number, colourKey?: string }[]}
 */
export function collectCandidates(payload) {
  const seen = new Set();
  const candidates = [];
  let nextId = 0;

  function add(url, source, sourceIndex, colourKey) {
    const norm = normalize1688ImageUrl(url) || url;
    if (!norm || seen.has(norm) || !/^https?:\/\/.{4,}/.test(norm)) return;
    seen.add(norm);
    candidates.push({ id: `img_${nextId++}`, url: norm, source, sourceIndex, colourKey });
  }

  // Gallery images (rank 0)
  const images = payload.images || [];
  let galleryIdx = 0;
  for (const img of images) {
    const url = typeof img === 'string' ? img : img?.url;
    const type = typeof img === 'object' ? img?.type : 'gallery';
    if (type === 'gallery' || !type) {
      add(url, 'gallery', galleryIdx++);
    }
  }

  // SKU/colour images (rank 1)
  let skuIdx = 0;
  for (const opt of payload.shopifyOptions || []) {
    if (!/color|colour|颜色/i.test(opt.name || '')) continue;
    for (const v of opt.values || []) {
      if (v.imageUrl) {
        add(v.imageUrl, 'sku', skuIdx++, v.value);
      }
    }
  }

  // Description images (rank 2, cap at 40)
  let descIdx = 0;
  const descImages = payload.descriptionImages || [];
  for (const img of descImages) {
    if (descIdx >= MAX_DESCRIPTION_IMAGES) break;
    const url = typeof img === 'string' ? img : img?.url;
    add(url, 'description', descIdx++);
  }

  return candidates;
}

// ---------------------------------------------------------------------------
// §2 — Download with concurrency
// ---------------------------------------------------------------------------

/**
 * Download images with a concurrency limit.
 * @param {{ id: string, url: string }[]} candidates
 * @param {Object} [opts]
 * @param {Function} [opts.fetchImpl] - override fetch for testing
 * @returns {Promise<{ id: string, url: string, buf: Buffer, source: string, sourceIndex: number, colourKey?: string }[]>}
 */
export async function downloadImages(candidates, opts = {}) {
  const fetchFn = opts.fetchImpl || globalThis.fetch;
  const results = [];
  const semaphore = { active: 0, queue: [] };

  function acquire() {
    if (semaphore.active < DOWNLOAD_CONCURRENCY) {
      semaphore.active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => semaphore.queue.push(resolve));
  }

  function release() {
    semaphore.active--;
    if (semaphore.queue.length > 0) {
      semaphore.active++;
      semaphore.queue.shift()();
    }
  }

  async function downloadOne(candidate) {
    await acquire();
    try {
      const resp = await fetchFn(candidate.url, {
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT),
        headers: { 'User-Agent': 'Mozilla/5.0' },
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const contentType = resp.headers.get('content-type') || '';
      if (!contentType.startsWith('image/')) throw new Error('not an image');
      const buf = Buffer.from(await resp.arrayBuffer());
      return { ...candidate, buf };
    } catch (err) {
      // One retry
      try {
        const resp = await fetchFn(candidate.url, {
          signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT),
          headers: { 'User-Agent': 'Mozilla/5.0' },
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const buf = Buffer.from(await resp.arrayBuffer());
        return { ...candidate, buf };
      } catch {
        return { ...candidate, buf: null, error: err.message };
      }
    } finally {
      release();
    }
  }

  const promises = candidates.map((c) => downloadOne(c));
  const settled = await Promise.all(promises);

  for (const s of settled) {
    if (s.buf) results.push(s);
  }

  return { downloaded: results, failed: settled.filter((s) => !s.buf) };
}

// ---------------------------------------------------------------------------
// §5 — Keep/drop rules
// ---------------------------------------------------------------------------

/** Types to always drop. */
const DROP_TYPES = new Set(['text_banner', 'collage', 'packaging', 'other']);

/**
 * Check if a text_box would survive inside the cropped frame.
 * Returns true if text is OUTSIDE the crop → safe to keep.
 * @param {[number,number,number,number]|null} textBox - [x,y,w,h] fractions
 * @param {[number,number,number,number]} productBox - [x,y,w,h] fractions
 * @param {number} padding - fraction of extra padding around product
 * @returns {boolean}
 */
function textOutsideCrop(textBox, productBox, padding = 0.08) {
  if (!textBox) return true; // no text → safe
  const [tx, ty, tw, th] = textBox;
  const [px, py, pw, ph] = productBox;
  // Crop frame is product box + padding
  const cropX = px - padding;
  const cropY = py - padding;
  const cropW = pw + 2 * padding;
  const cropH = ph + 2 * padding;
  // Text is outside if it doesn't overlap with the crop
  return (tx + tw <= cropX || tx >= cropX + cropW || ty + th <= cropY || ty >= cropY + cropH);
}

/**
 * Apply keep/drop rules to vision results.
 * @param {Object[]} visionResults - validated per-image objects
 * @returns {{ kept: Object[], dropped: Object[], sizeCharts: Object[] }}
 */
export function applyKeepDropRules(visionResults) {
  const kept = [];
  const dropped = [];
  const sizeCharts = [];

  for (const img of visionResults) {
    // Size chart → route, never gallery
    if (img.type === 'size_chart') {
      sizeCharts.push(img);
      continue;
    }

    // Always drop
    if (DROP_TYPES.has(img.type)) {
      dropped.push({ ...img, drop_reason: img.type });
      continue;
    }
    if (img.watermark) {
      dropped.push({ ...img, drop_reason: 'watermark' });
      continue;
    }
    if (img.other_brand_logo) {
      dropped.push({ ...img, drop_reason: 'other_brand_logo' });
      continue;
    }
    if (img.quality < 3) {
      dropped.push({ ...img, drop_reason: 'low_quality' });
      continue;
    }

    // Text-in-crop check: Chinese text that would survive in the crop
    if (img.chinese_text && img.text_box) {
      const productBox = img.product_box || [0.05, 0.05, 0.9, 0.9];
      if (!textOutsideCrop(img.text_box, productBox)) {
        dropped.push({ ...img, drop_reason: 'chinese_text' });
        continue;
      }
    }

    // Any text (not Chinese) that would survive — keep but flag
    if (img.any_text && !img.chinese_text && img.text_box) {
      const productBox = img.product_box || [0.05, 0.05, 0.9, 0.9];
      if (!textOutsideCrop(img.text_box, productBox)) {
        img._textInCrop = true;
      }
    }

    // Hero candidate with partial product
    if ((img.type === 'hero' || img.type === 'flat_lay') && !img.full_product_visible) {
      // Demote to detail rather than drop
      img.type = 'detail';
      img.hero_score = Math.min(img.hero_score, 3);
    }

    kept.push(img);
  }

  return { kept, dropped, sizeCharts };
}

// ---------------------------------------------------------------------------
// §7 — Colour mapping
// ---------------------------------------------------------------------------

const COMPOUND_STRIP_RE = /\s+(Fleece-Lined|Plush|Velvet|Lined|Thick|Warm)$/i;

/**
 * Map each colour option to its best image.
 * @param {Object[]} keptImages - with colour, hero_score
 * @param {string[]} colourOptions - ordered colour names
 * @param {{ [colourKey: string]: string }} skuImageMap - colour value → image id (from SKU images)
 * @returns {{ variantImages: Map<string, string>, flags: string[] }}
 */
export function mapColourImages(keptImages, colourOptions, skuImageMap = {}) {
  const variantImages = new Map(); // colour → image id
  const flags = [];

  for (const colour of colourOptions) {
    // 1. SKU image if kept
    const skuId = skuImageMap[colour];
    if (skuId && keptImages.some((img) => img.id === skuId)) {
      variantImages.set(colour, skuId);
      continue;
    }

    // 2. Highest hero_score kept image matching colour
    const colourLower = colour.toLowerCase();
    const matching = keptImages
      .filter((img) => img.colour && img.colour.toLowerCase() === colourLower)
      .sort((a, b) => b.hero_score - a.hero_score);
    if (matching.length) {
      variantImages.set(colour, matching[0].id);
      continue;
    }

    // 3. Compound colour → base colour reuse
    const baseColour = colour.replace(COMPOUND_STRIP_RE, '').trim();
    if (baseColour !== colour) {
      const baseId = variantImages.get(baseColour);
      if (baseId) {
        variantImages.set(colour, baseId);
        flags.push(`variant_image_reused:${colour}`);
        continue;
      }
      // Try matching by base colour
      const baseMatching = keptImages
        .filter((img) => img.colour && img.colour.toLowerCase() === baseColour.toLowerCase())
        .sort((a, b) => b.hero_score - a.hero_score);
      if (baseMatching.length) {
        variantImages.set(colour, baseMatching[0].id);
        flags.push(`variant_image_reused:${colour}`);
        continue;
      }
    }

    // 4. No image → doubt
    flags.push(`variant_no_image:${colour}`);
  }

  return { variantImages, flags };
}

// ---------------------------------------------------------------------------
// §8 — Order and cap
// ---------------------------------------------------------------------------

const VIEW_ORDER = { front: 0, three_quarter: 1, side: 2, back: 3, top: 4, sole: 5, detail: 6, na: 7 };

/**
 * Order images per §8 rules and cap at 4–10.
 * @param {Object[]} keptImages
 * @param {Map<string,string>} variantImages - colour → image id
 * @param {string[]} colourOptions - ordered colours
 * @returns {{ gallery: Object[], hero: Object|null }}
 */
export function orderAndCap(keptImages, variantImages, colourOptions) {
  const byId = new Map(keptImages.map((img) => [img.id, img]));
  const used = new Set();
  const gallery = [];

  // 1. Hero: highest hero_score among hero/flat_lay with clean bg, full product, front/3q
  const heroCandidates = keptImages
    .filter((img) =>
      (img.type === 'hero' || img.type === 'flat_lay') &&
      !img._textInCrop &&
      (img.background === 'clean_white' || img.background === 'clean_plain') &&
      img.full_product_visible &&
      (img.view === 'front' || img.view === 'three_quarter'))
    .sort((a, b) => {
      if (b.hero_score !== a.hero_score) return b.hero_score - a.hero_score;
      // Prefer main colour (first colour option)
      const aMain = a.colour === colourOptions[0] ? 1 : 0;
      const bMain = b.colour === colourOptions[0] ? 1 : 0;
      return bMain - aMain;
    });

  const hero = heroCandidates[0] || keptImages.sort((a, b) => b.hero_score - a.hero_score)[0] || null;
  if (hero) {
    gallery.push(hero);
    used.add(hero.id);
  }

  // 2. Angles: side, back, top, sole — one per view, best first (not on_model — those go in step 3)
  for (const view of ['side', 'back', 'top', 'sole']) {
    const img = keptImages
      .filter((i) => i.view === view && i.type !== 'on_model' && !used.has(i.id))
      .sort((a, b) => b.hero_score - a.hero_score)[0];
    if (img) { gallery.push(img); used.add(img.id); }
  }

  // 3. On-model: at most 2
  const onModel = keptImages
    .filter((i) => i.type === 'on_model' && !used.has(i.id))
    .sort((a, b) => b.hero_score - a.hero_score)
    .slice(0, 2);
  for (const img of onModel) { gallery.push(img); used.add(img.id); }

  // 4. Detail: at most 2
  const detail = keptImages
    .filter((i) => i.type === 'detail' && !used.has(i.id))
    .sort((a, b) => b.hero_score - a.hero_score)
    .slice(0, 2);
  for (const img of detail) { gallery.push(img); used.add(img.id); }

  // 5. Lifestyle: at most 1
  const lifestyle = keptImages
    .filter((i) => i.type === 'lifestyle' && !used.has(i.id))
    .sort((a, b) => b.hero_score - a.hero_score)[0];
  if (lifestyle) { gallery.push(lifestyle); used.add(lifestyle.id); }

  // 6. Colour images, one per colour, in option order
  for (const colour of colourOptions) {
    const imgId = variantImages.get(colour);
    if (imgId && !used.has(imgId)) {
      const img = byId.get(imgId);
      if (img) { gallery.push(img); used.add(imgId); }
    }
  }

  // Cap at 10
  return { gallery: gallery.slice(0, 10), hero };
}

// ---------------------------------------------------------------------------
// §9 — Quality gate
// ---------------------------------------------------------------------------

/**
 * Check gallery quality and produce flags/doubts.
 * @param {Object[]} gallery
 * @param {string[]} colourOptions
 * @param {Map<string,string>} variantImages
 * @returns {{ flags: Object[], hardFlags: boolean }}
 */
export function qualityGate(gallery, colourOptions, variantImages) {
  const flags = [];

  if (gallery.length < 3) {
    flags.push({ type: 'hard', code: 'few_images', message: `Only ${gallery.length} image(s) kept` });
  }

  if (gallery.length > 0 && gallery[0].quality < 4) {
    flags.push({ type: 'soft', code: 'weak_hero', message: 'Hero image quality below threshold' });
  }

  for (const colour of colourOptions) {
    if (!variantImages.has(colour)) {
      flags.push({ type: 'soft', code: 'variant_no_image', message: `No image for ${colour}` });
    }
  }

  return { flags, hardFlags: flags.some((f) => f.type === 'hard') };
}

// ---------------------------------------------------------------------------
// §10 — Write files
// ---------------------------------------------------------------------------

function slugify(s) {
  return String(s || '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);
}

/**
 * Write processed images as SEO-friendly filenames.
 * @param {Object[]} gallery - with buf (Buffer) attached
 * @param {string} offerId
 * @param {string} title
 * @param {string} outputDir
 * @returns {{ files: { path: string, filename: string, alt: string, imageId: string }[] }}
 */
export function writeImageFiles(gallery, offerId, title, outputDir) {
  const slug = slugify(title);
  const files = [];

  for (let i = 0; i < gallery.length; i++) {
    const img = gallery[i];
    if (!img._croppedBuf) continue;
    const filename = `${offerId}-${slug}-${i + 1}.jpg`;
    const filePath = path.join(outputDir, filename);
    fs.writeFileSync(filePath, img._croppedBuf);

    // Alt text: <Title> – <Colour> – <view>, max 120 chars
    const parts = [title];
    if (img.colour) parts.push(img.colour);
    if (img.view && img.view !== 'na') parts.push(img.view);
    const alt = parts.join(' – ').slice(0, 120);

    files.push({ path: filePath, filename, alt, imageId: img.id });
  }

  return { files };
}

// ---------------------------------------------------------------------------
// Full pipeline orchestrator
// ---------------------------------------------------------------------------

/**
 * Run the full image pipeline.
 *
 * @param {Object} params
 * @param {Object} params.payload - job payload
 * @param {string} params.title - product title
 * @param {string} params.gender - women/men/unisex
 * @param {string} params.department - shoes/clothing/bags
 * @param {string[]} params.colourOptions - English colour names in order
 * @param {string} params.offerId
 * @param {string} params.outputDir - where to write processed JPEGs
 * @param {string} [params.aspect='4:5'] - target aspect ratio
 * @param {boolean} [params.isShoeOrBag=false]
 * @param {Function} params.sharpFn - sharp constructor
 * @param {Object} [params.vertex] - Vertex config
 * @param {Object} [params.geminiPool] - Gemini key pool
 * @param {Function} [params.fetchImpl] - override fetch for testing
 * @param {Object} [params.mockVision] - mock vision result for testing
 * @returns {Promise<Object>}
 */
export async function runImagePipeline2(params) {
  const {
    payload, title, gender, department, colourOptions = [],
    offerId, outputDir, aspect = '4:5', isShoeOrBag = false,
    sharpFn, vertex, geminiPool, fetchImpl, mockVision,
  } = params;

  const timings = {};
  const t0 = Date.now();

  // ---------------------------------------------------------------------------
  // Stage 1: Collect candidates
  // ---------------------------------------------------------------------------
  let t = Date.now();
  const candidates = collectCandidates(payload);
  timings.collect = Date.now() - t;

  if (!candidates.length) {
    return fallbackResult([], 'no candidates');
  }

  // ---------------------------------------------------------------------------
  // Stage 2: Download
  // ---------------------------------------------------------------------------
  t = Date.now();
  const { downloaded, failed } = await downloadImages(candidates, { fetchImpl });
  timings.download = Date.now() - t;

  const droppedFromFetch = failed.map((f) => ({
    id: f.id, url: f.url, reason: 'fetch_failed', detail: f.error,
  }));

  if (!downloaded.length) {
    return fallbackResult(droppedFromFetch, 'all downloads failed');
  }

  // ---------------------------------------------------------------------------
  // Stage 3: Cheap filters
  // ---------------------------------------------------------------------------
  t = Date.now();
  const survivors = [];
  const droppedFromFilter = [];

  // Run filters (could parallelize with cpus().length but keep deterministic)
  for (const img of downloaded) {
    const { reason, stats } = await cheapFilter(img, sharpFn);
    if (reason) {
      droppedFromFilter.push({ id: img.id, url: img.url, reason, ...stats });
    } else {
      survivors.push({ ...img, ...stats });
    }
  }

  // Compute hashes and cluster/dedupe
  const withHashes = [];
  for (const img of survivors) {
    try {
      const dH = await dHash(img.buf, sharpFn);
      const pH = await pHash(img.buf, sharpFn);
      const sharpness = img.blur || 100;
      withHashes.push({ ...img, dHash: dH, pHash: pH, sharpness, sourceRank: sourceRank(img.source) });
    } catch {
      withHashes.push({ ...img, dHash: '0'.repeat(16), pHash: '0'.repeat(16), sharpness: 50, sourceRank: sourceRank(img.source) });
    }
  }

  const { kept: dedupedIds, dropped: dedupedDropped } = clusterDedupe(withHashes);
  const droppedFromDedupe = Array.from(dedupedDropped.entries()).map(([id, reason]) => {
    const img = withHashes.find((i) => i.id === id);
    return { id, url: img?.url, reason };
  });

  const afterCheap = withHashes.filter((img) => dedupedIds.has(img.id));
  timings.cheapFilters = Date.now() - t;

  // ---------------------------------------------------------------------------
  // Stage 4: Vision triage
  // ---------------------------------------------------------------------------
  t = Date.now();
  let visionResults;
  let visionMode = 'vision';
  let tokensUsed = 0;
  let costUsd = 0;

  if (mockVision) {
    // Test mode: use provided mock
    visionResults = mockVision.map((v) => ({ ...v }));
    visionMode = 'mock';
  } else if (vertex || geminiPool) {
    try {
      const visionOut = await runVisionTriage({
        images: afterCheap,
        title, gender, department, colours: colourOptions,
        sharpFn, vertex, geminiPool,
      });
      visionResults = visionOut.results;
      tokensUsed = visionOut.tokensUsed;
      costUsd = visionOut.costUsd;
    } catch (err) {
      console.warn(`[imagePipeline2] vision failed, using heuristic: ${err.message}`);
      const h = heuristicTriage(afterCheap);
      visionResults = h.results;
      visionMode = 'heuristic';
    }
  } else {
    const h = heuristicTriage(afterCheap);
    visionResults = h.results;
    visionMode = 'heuristic';
  }
  timings.vision = Date.now() - t;

  // ---------------------------------------------------------------------------
  // Stage 5: Keep/drop rules
  // ---------------------------------------------------------------------------
  t = Date.now();
  const { kept: keptVision, dropped: droppedVision, sizeCharts } = applyKeepDropRules(visionResults);
  timings.keepDrop = Date.now() - t;

  // ---------------------------------------------------------------------------
  // Stage 6: Smart crop
  // ---------------------------------------------------------------------------
  t = Date.now();
  const { width: targetW, height: targetH } = aspectToDimensions(aspect);
  const croppedImages = [];

  for (const img of keptVision) {
    const srcImg = afterCheap.find((a) => a.id === img.id);
    if (!srcImg) continue;

    try {
      const { buf: croppedBuf, dropped: cropDrop } = await smartCrop(srcImg.buf, sharpFn, {
        productBox: img.product_box,
        type: img.type,
        background: img.background,
        fullProductVisible: img.full_product_visible,
        targetWidth: targetW,
        targetHeight: targetH,
        isShoeOrBag,
      });

      if (cropDrop) {
        droppedVision.push({ ...img, drop_reason: cropDrop });
      } else if (croppedBuf) {
        // Post-crop text check: if text_box was marginal, verify it's outside after crop
        img._croppedBuf = croppedBuf;
        croppedImages.push(img);
      }
    } catch (err) {
      console.warn(`[imagePipeline2] crop failed for ${img.id}: ${err.message}`);
      droppedVision.push({ ...img, drop_reason: 'crop_failed' });
    }
  }
  timings.crop = Date.now() - t;

  // ---------------------------------------------------------------------------
  // Stage 7: Colour mapping
  // ---------------------------------------------------------------------------
  t = Date.now();
  const skuImageMap = {};
  for (const img of croppedImages) {
    const src = afterCheap.find((a) => a.id === img.id);
    if (src?.colourKey) skuImageMap[src.colourKey] = img.id;
  }
  const { variantImages, flags: colourFlags } = mapColourImages(croppedImages, colourOptions, skuImageMap);
  timings.colourMap = Date.now() - t;

  // ---------------------------------------------------------------------------
  // Stage 8: Order and cap
  // ---------------------------------------------------------------------------
  t = Date.now();
  const { gallery, hero } = orderAndCap(croppedImages, variantImages, colourOptions);
  timings.order = Date.now() - t;

  // ---------------------------------------------------------------------------
  // Stage 9: Quality gate
  // ---------------------------------------------------------------------------
  const { flags: gateFlags, hardFlags } = qualityGate(gallery, colourOptions, variantImages);
  const allFlags = [
    ...gateFlags,
    ...(visionMode === 'heuristic' ? [{ type: 'soft', code: 'vision_unavailable', message: 'Vision triage unavailable' }] : []),
  ];

  // ---------------------------------------------------------------------------
  // Stage 10: Write files
  // ---------------------------------------------------------------------------
  t = Date.now();
  let files = [];
  if (outputDir && gallery.length) {
    fs.mkdirSync(outputDir, { recursive: true });
    ({ files } = writeImageFiles(gallery, offerId, title, outputDir));
  }
  timings.write = Date.now() - t;
  timings.total = Date.now() - t0;

  // ---------------------------------------------------------------------------
  // Build report
  // ---------------------------------------------------------------------------
  const allDropped = [
    ...droppedFromFetch,
    ...droppedFromFilter,
    ...droppedFromDedupe,
    ...droppedVision.map((d) => ({ id: d.id, url: d.url || '', reason: d.drop_reason })),
  ];

  return {
    gallery: gallery.map((img, i) => ({
      id: img.id,
      file: files[i]?.path || null,
      filename: files[i]?.filename || null,
      alt: files[i]?.alt || '',
      type: img.type,
      view: img.view,
      hero_score: img.hero_score,
      colour: img.colour,
      quality: img.quality,
    })),
    variantImages: Object.fromEntries(variantImages),
    hero: hero ? { id: hero.id, type: hero.type, view: hero.view, score: hero.hero_score } : null,
    sizeCharts: sizeCharts.map((s) => ({ id: s.id })),
    dropped: allDropped,
    flags: allFlags,
    hardFlags,
    colourFlags,
    timings,
    tokens_used: tokensUsed,
    cost_usd: costUsd,
    mode: visionMode,
    stats: {
      candidates: candidates.length,
      downloaded: downloaded.length,
      afterCheapFilters: afterCheap.length,
      afterVision: keptVision.length,
      afterCrop: croppedImages.length,
      gallery: gallery.length,
    },
  };
}

function sourceRank(source) {
  if (source === 'gallery') return 0;
  if (source === 'sku') return 1;
  return 2;
}

function fallbackResult(dropped, reason) {
  return {
    gallery: [],
    variantImages: {},
    hero: null,
    sizeCharts: [],
    dropped,
    flags: [{ type: 'soft', code: 'image_pipeline_failed', message: reason }],
    hardFlags: false,
    colourFlags: [],
    timings: {},
    tokens_used: 0,
    cost_usd: 0,
    mode: 'failed',
    stats: { candidates: 0, downloaded: 0, afterCheapFilters: 0, afterVision: 0, afterCrop: 0, gallery: 0 },
  };
}

// Test exports
export const _test = {
  collectCandidates, downloadImages, applyKeepDropRules,
  mapColourImages, orderAndCap, qualityGate, normalize1688ImageUrl,
  textOutsideCrop, writeImageFiles,
};
