/**
 * Import v2 — Image pipeline orchestrator (§1 round 2).
 *
 * collect → fetch → cheap filters (only too_small + exact sha256) → cluster/dedupe
 * → vision (1 call, ≤ 30 thumbnails) → collage split + 2nd call → keep/drop rules
 * → crop last (around product_box) → colour mapping → order + cap → quality gate
 * → write files → report
 *
 * Pure and deterministic: same inputs + same mocked vision JSON = identical output.
 * Budget: vision < $0.01, wall time < 10 s for ~35 candidates.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileReplacing } from './fileWrite.js';
import { dHash } from './images.js';
import { pHash, cheapFilter, clusterDedupe, sha256 } from './imageFilters.js';
import { smartCrop, aspectToDimensions, frameStats } from './imageCrop.js';
import {
  runVisionTriage, heuristicTriage, splitCollageAndClassify, detectCompositeSeams, MAX_VISION_IMAGES,
} from './imageVision.js';
import { translateVariant, isColorOptionName } from './locale.js';
import { sourceKey as imageSourceKey, normColour } from './colourMatch.js';
import { sortPanelImages } from './panelImages.js';
import { isAmateurSupplierShot, trayRow, mergeSupplierTray } from './supplierTray.js';

const DOWNLOAD_CONCURRENCY = 6;
const DOWNLOAD_TIMEOUT = 8000;
const MAX_DESCRIPTION_IMAGES = 80;

/** Vision keep/drop is off unless IMAGE_SCAN_ENABLED=1. Crops and thumbs still run. */
export function imageScanEnabled() {
  const value = String(process.env.IMAGE_SCAN_ENABLED || '').trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

function sortOnlyVision(images) {
  return images.map((img) => ({
    id: img.id,
    type: 'product_clean',
    quality: 4,
    hero_score: 4,
    url: img.url,
    source: img.source,
    colour: img.colourKey ? translateVariant(img.colourKey, 'en') : '',
    product_box: [0.04, 0.04, 0.92, 0.92],
    full_product_visible: true,
    view: 'front',
    chinese_text: false,
    other_text_or_logo: false,
  }));
}

// ---------------------------------------------------------------------------
// §2 — Intake: collect + normalize + dedupe URLs
// ---------------------------------------------------------------------------

/**
 * Normalize 1688 image URLs to full size.
 */
export function normalize1688ImageUrl(u) {
  if (!u || typeof u !== 'string') return null;
  const s = u.trim();
  if (!s) return null;
  let out = s.startsWith('//') ? `https:${s}` : s;
  out = out.replace(/_(sum|b|220x220|310x310)\./i, '.').replace(/\?.*$/, '');
  out = out.replace(/_.webp$/i, '.jpg').replace(/\.webp$/i, '.jpg');
  return out;
}

/**
 * §1.5: Transliterate a string for filenames (NFD + strip diacritics).
 * "Élise Platform Loafer" → "elise-platform-loafer"
 */
function transliterate(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // strip combining diacritics
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);
}

/**
 * Collect all candidate image URLs from the payload.
 * §1.5 fix: reads v.name || v.value for colourKey (plugin sends v.name as Chinese).
 */
export function collectCandidates(payload) {
  const seen = new Set();
  const candidates = [];
  let nextId = 0;

  function add(url, source, sourceIndex, colourKey) {
    const norm = normalize1688ImageUrl(url) || url;
    if (!norm || !/^https?:\/\/.{4,}/.test(norm)) return;
    if (seen.has(norm)) {
      // Same photo already collected (e.g. a SKU colour image that is also in the gallery):
      // keep the colour link instead of losing it.
      if (colourKey) {
        const existing = candidates.find((c) => c.url === norm);
        if (existing && !existing.colourKey) existing.colourKey = colourKey;
        // R98: two colours that really share one supplier photo both keep it.
        if (existing && !existing.colourKeys.includes(colourKey)) existing.colourKeys.push(colourKey);
      }
      return;
    }
    seen.add(norm);
    candidates.push({ id: `img_${nextId++}`, url: norm, source, sourceIndex, colourKey, colourKeys: colourKey ? [colourKey] : [] });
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
  // §1.5: v.name || v.value — the plugin sends v.name (Chinese), then translateVariant
  let skuIdx = 0;
  for (const opt of payload.shopifyOptions || []) {
    if (!isColorOptionName(opt.name || '')) continue;
    for (const v of opt.values || []) {
      if (v.imageUrl) {
        const colourKey = v.name || v.value;
        add(v.imageUrl, 'sku', skuIdx++, colourKey);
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

  // R98: photos of colours the person deselected are never another colour's thumbnail.
  const excludedKeys = new Set(Array.isArray(payload._excluded_image_keys) ? payload._excluded_image_keys : []);
  if (excludedKeys.size) {
    for (const c of candidates) {
      if (!c.colourKeys.length && excludedKeys.has(imageSourceKey(c.url))) c.excludedColour = true;
    }
  }

  return candidates;
}

/**
 * §1.5: Derive colourOptions from shopifyOptions (not payload.variants).
 * Translates each colour name to English.
 */
export function deriveColourOptions(payload) {
  const colours = [];
  const seen = new Set();
  for (const opt of payload.shopifyOptions || []) {
    if (!isColorOptionName(opt.name || '')) continue;
    for (const v of opt.values || []) {
      const raw = v.name || v.value || '';
      if (!raw) continue;
      const translated = translateVariant(raw, 'en');
      if (translated && !seen.has(translated.toLowerCase())) {
        seen.add(translated.toLowerCase());
        colours.push(translated);
      }
    }
  }
  return colours;
}

// ---------------------------------------------------------------------------
// §2 — Download with concurrency
// ---------------------------------------------------------------------------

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
// §1.2 — Keep/drop rules (updated for round 2 types)
// ---------------------------------------------------------------------------

/** Types to always drop. */
const DROP_TYPES = new Set(['text_graphic', 'packaging', 'other']);

/**
 * Check if a text_box would survive inside the cropped frame.
 * Returns true if text is OUTSIDE the crop → safe to keep.
 */
function textOutsideCrop(textBox, productBox, padding = 0.08) {
  if (!textBox) return true;
  const [tx, ty, tw, th] = textBox;
  const [px, py, pw, ph] = productBox;
  const cropX = px - padding;
  const cropY = py - padding;
  const cropW = pw + 2 * padding;
  const cropH = ph + 2 * padding;
  return (tx + tw <= cropX || tx >= cropX + cropW || ty + th <= cropY || ty >= cropY + cropH);
}

/** True when a text box overlaps or touches the product. Clear captions can be cropped out. */
function textHitsProduct(textBox, productBox, gap = 0.012) {
  if (!textBox) return true;
  const box = productBox || [0.05, 0.05, 0.9, 0.9];
  const [tx, ty, tw, th] = textBox;
  const [px, py, pw, ph] = box;
  const separated = tx + tw < px - gap || tx > px + pw + gap || ty + th < py - gap || ty > py + ph + gap;
  return !separated;
}

/**
 * Apply keep/drop rules to vision results (§1.2).
 * Drop: size_chart (routed), text_graphic, packaging, other, quality < 3, other_text_or_logo.
 * Chinese text: drop unless crop around product_box leaves text_box fully outside.
 * Collage: never a hero as a whole — routed to panel splitting.
 */
export function applyKeepDropRules(visionResults) {
  const kept = [];
  const dropped = [];
  const sizeCharts = [];
  const collages = [];

  for (const img of visionResults) {
    // Size chart → route, never gallery
    if (img.type === 'size_chart') {
      sizeCharts.push(img);
      continue;
    }

    // Collage → route to panel splitting
    if (img.type === 'collage') {
      collages.push(img);
      continue;
    }

    // Always drop
    if (DROP_TYPES.has(img.type)) {
      dropped.push({ ...img, drop_reason: img.type });
      continue;
    }
    if (img.quality != null && img.quality < 2) {
      dropped.push({ ...img, drop_reason: 'low_quality' });
      continue;
    }

    // Text or a logo is cropped out when it sits clear of the product.
    // Reject only when it overlaps or touches the product, or we have no box to crop against.
    if (img.other_text_or_logo || img.chinese_text) {
      const reason = img.chinese_text ? 'chinese_text' : 'other_text_or_logo';
      if (textHitsProduct(img.text_box, img.product_box)) {
        dropped.push({ ...img, drop_reason: reason });
        continue;
      }
    }

    // Hero: must have full_product_visible. Demote partial product to detail.
    if (img.type === 'product_clean' && !img.full_product_visible) {
      img.type = 'detail';
      img.hero_score = Math.min(img.hero_score, 3);
    }

    kept.push(img);
  }

  return { kept, dropped, sizeCharts, collages };
}

// ---------------------------------------------------------------------------
// §7 — Colour mapping
// ---------------------------------------------------------------------------

const COMPOUND_STRIP_RE = /\s+(Fleece-Lined|Plush|Velvet|Lined|Thick|Warm)$/i;

/**
 * Map each colour option to its best image.
 */
export function mapColourImages(keptImages, colourOptions, skuImageMap = {}, opts = {}) {
  const variantImages = new Map();
  const flags = [];
  // R98: thumbnails are keyed by colour identity, never by position. A photo that
  // is another colour's SKU photo, or a deselected colour's photo, is never given
  // to this colour; no thumbnail beats a wrong or repeated one.
  const excludedIds = opts.excludedIds instanceof Set ? opts.excludedIds : new Set(opts.excludedIds || []);
  const skuByNorm = new Map();
  const owners = new Map(); // image id → colour names (normalized) whose SKU photo it is
  for (const [name, id] of Object.entries(skuImageMap || {})) {
    if (!id) continue;
    if (!skuByNorm.has(normColour(name))) skuByNorm.set(normColour(name), id);
    if (!owners.has(id)) owners.set(id, new Set());
    owners.get(id).add(normColour(name));
  }
  const kept = new Set(keptImages.map((img) => img.id));
  const usableFor = (img, colour) => !excludedIds.has(img.id) && (!owners.has(img.id) || owners.get(img.id).has(normColour(colour)));

  for (const colour of colourOptions) {
    // 1. SKU image if kept
    const skuId = skuImageMap[colour] || skuByNorm.get(normColour(colour));
    if (skuId && kept.has(skuId)) {
      variantImages.set(colour, skuId);
      continue;
    }

    // 2. Highest hero_score kept image matching colour
    const colourLower = colour.toLowerCase();
    const matching = keptImages
      .filter((img) => img.colour && img.colour.toLowerCase() === colourLower && usableFor(img, colour))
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
      const baseMatching = keptImages
        .filter((img) => img.colour && img.colour.toLowerCase() === baseColour.toLowerCase() && usableFor(img, baseColour))
        .sort((a, b) => b.hero_score - a.hero_score);
      if (baseMatching.length) {
        variantImages.set(colour, baseMatching[0].id);
        flags.push(`variant_image_reused:${colour}`);
        continue;
      }
    }

    // 4. First kept image when the quality scan is off — only for a single-colour
    //    product (then any product photo is right). With several colours the same
    //    first photo would be repeated or shifted between colours.
    const fallback = opts.fallbackFirst && colourOptions.length === 1
      ? keptImages.find((img) => usableFor(img, colour))
      : null;
    if (fallback) {
      variantImages.set(colour, fallback.id);
      flags.push(`variant_image_fallback:${colour}`);
      continue;
    }

    flags.push(`variant_no_image:${colour}`);
  }

  return { variantImages, flags };
}

// ---------------------------------------------------------------------------
// §8 — Order and cap
// ---------------------------------------------------------------------------

/**
 * Order images per §1.2 rules and cap at 4–10.
 * Hero: highest hero_score product_clean with full_product_visible,
 * front/3q view, no text, preferring the first colour. Never a collage.
 */
export function orderAndCap(keptImages, variantImages, colourOptions, opts = {}) {
  const byId = new Map(keptImages.map((img) => [img.id, img]));
  const used = new Set();
  const gallery = [];
  const heroPreference = opts?.heroPreference || null;

  // 1. Hero: learned on-model preference, else the cleanest full product shot.
  let hero = null;
  if (heroPreference === 'on_model') {
    hero = keptImages
      .filter((img) => img.type === 'on_model' && !img._textInCrop)
      .sort((a, b) => b.hero_score - a.hero_score)[0] || null;
  }
  if (!hero) {
    const heroCandidates = keptImages
      .filter((img) =>
        img.type === 'product_clean' &&
        !img._textInCrop &&
        img.full_product_visible &&
        (img.view === 'front' || img.view === 'three_quarter'))
      .sort((a, b) => {
        if (b.hero_score !== a.hero_score) return b.hero_score - a.hero_score;
        const aMain = a.colour === colourOptions[0] ? 1 : 0;
        const bMain = b.colour === colourOptions[0] ? 1 : 0;
        return bMain - aMain;
      });
    const fallbackPool = keptImages.filter((img) => !img._unknown && img.type !== 'collage');
    hero = heroCandidates[0] || [...fallbackPool].sort((a, b) => b.hero_score - a.hero_score)[0] || null;
  }
  if (hero) {
    gallery.push(hero);
    used.add(hero.id);
  }

  // 2. Angles: side, back, top, sole — not on_model
  for (const view of ['side', 'back', 'top', 'sole']) {
    const img = keptImages
      .filter((i) => i.view === view && i.type !== 'on_model' && !used.has(i.id) && (i.hero_score ?? 0) >= 4)
      .sort((a, b) => b.hero_score - a.hero_score)[0];
    if (img) { gallery.push(img); used.add(img.id); }
  }

  // 3. Detail: at most 2
  const detail = keptImages
    .filter((i) => i.type === 'detail' && !used.has(i.id))
    .sort((a, b) => b.hero_score - a.hero_score)
    .slice(0, 2);
  for (const img of detail) { gallery.push(img); used.add(img.id); }

  // 6. Colour images, one per colour, in option order
  for (const colour of colourOptions) {
    const imgId = variantImages.get(colour);
    if (imgId && !used.has(imgId)) {
      const img = byId.get(imgId);
      if (img) { gallery.push(img); used.add(imgId); }
    }
  }

  // 7. Fill remaining slots with the best leftovers (no extra lifestyle), so
  // untyped fallback images are not silently discarded. Gallery/SKU first.
  const rank = (i) => (String(i.id).includes('_p') ? 0 : i.source === 'gallery' ? 1 : i.source === 'sku' ? 1 : 0);
  const leftovers = keptImages
    .filter((i) => !used.has(i.id) && i.type === 'product_clean')
    .sort((a, b) => (b.hero_score - a.hero_score) || (rank(a) - rank(b)) || String(a.id).localeCompare(String(b.id), undefined, { numeric: true }));
  for (const img of leftovers) {
    if (gallery.length >= 12) break;
    gallery.push(img); used.add(img.id);
  }

  // At most one on-model or lifestyle, after the product shots.
  if (gallery.length < 12) {
    const lived = keptImages
      .filter((i) => (i.type === 'on_model' || i.type === 'lifestyle') && !used.has(i.id))
      .sort((a, b) => b.hero_score - a.hero_score)[0];
    if (lived) { gallery.push(lived); used.add(lived.id); }
  }

  const uncapped = keptImages.filter((i) => !used.has(i.id));

  // Cap at 10
  return { gallery: gallery.slice(0, 12), hero, uncapped };
}

// ---------------------------------------------------------------------------
// §9 — Quality gate
// ---------------------------------------------------------------------------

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
// §1.5 — Write files (transliterated filenames)
// ---------------------------------------------------------------------------

/**
 * Write processed images as SEO-friendly transliterated filenames.
 * §1.5: NFD + strip diacritics: "Élise Platform Loafer" → `733419122555-elise-platform-loafer-1.jpg`.
 */
export function writeImageFiles(gallery, offerId, title, outputDir) {
  const slug = transliterate(title);
  const files = [];

  for (let i = 0; i < gallery.length; i++) {
    const img = gallery[i];
    if (!img._croppedBuf) continue;
    const filename = `${offerId}-${slug}-${i + 1}.jpg`;
    const filePath = path.join(outputDir, filename);
    writeFileReplacing(filePath, img._croppedBuf);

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
 */
export async function runImagePipeline2(params) {
  const {
    payload, title, gender, department, colourOptions = [],
    offerId, outputDir, aspect = '1:1', isShoeOrBag = false,
    sharpFn, vertex, geminiPool, fetchImpl, mockVision, mockPanels,
    heroPreference = null, colourRenames = null,
    shapeReason = null,
  } = params;

  const { jobId = null } = params;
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
  // Stage 3: Cheap filters (§1.1 — only too_small + exact sha256 + near-dupe)
  // ---------------------------------------------------------------------------
  t = Date.now();
  const survivors = [];
  const droppedFromFilter = [];

  const visionList = Array.isArray(mockVision) ? mockVision : (mockVision?.images || []);
  const collageByKey = new Map(
    visionList.filter((v) => v?.type === 'collage' && v.panels?.length).map((v) => [v.key, v]),
  );

  // Exact sha256 dedupe first
  const hashSeen = new Map(); // sha256 → first image id
  for (const img of downloaded) {
    const hash = sha256(img.buf);
    if (hashSeen.has(hash)) {
      droppedFromFilter.push({ id: img.id, url: img.url, reason: `exact_dupe_of:${hashSeen.get(hash)}` });
      continue;
    }
    hashSeen.set(hash, img.id);

    const { reason, stats } = await cheapFilter(img, sharpFn);
    let deferSize = false;
    if (reason === 'too_small') {
      // Stacks are split first. Size is judged on each panel, not the whole strip.
      const key = urlKeyOf(img.url);
      const spec = collageByKey.get(key);
      if (spec?.panels?.length) deferSize = true;
      else {
        try {
          const seams = await detectCompositeSeams(img.buf, sharpFn);
          if (seams?.length >= 2) deferSize = true;
        } catch { /* not a stack */ }
      }
    }
    if (reason && !deferSize) {
      droppedFromFilter.push({ id: img.id, url: img.url, reason, ...stats });
    } else {
      survivors.push({ ...img, ...stats });
    }
  }

  // Compute hashes and cluster/dedupe (dHash ≤ 5 AND pHash ≤ 6)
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
    const list = Array.isArray(mockVision) ? mockVision : (mockVision.images || []);
    visionResults = afterCheap.map((img, i) => {
      const key = urlKeyOf(img.url);
      const spec = list.find((v) => v.key === key || (v.url && img.url.includes(v.url))) || null;
      if (!spec) {
        return {
          id: img.id, i, type: 'other', quality: 1, hero_score: 0,
          url: img.url, origin_key: key, source: img.source,
          chinese_text: false, other_text_or_logo: false, view: 'na',
          product_box: [0.08, 0.08, 0.84, 0.84], full_product_visible: false,
        };
      }
      return {
        ...spec,
        id: img.id,
        i,
        source: img.source,
        url: img.url,
        origin_key: key,
      };
    }).filter(Boolean);
    visionMode = 'mock';
  } else if (!imageScanEnabled()) {
    visionResults = sortOnlyVision(afterCheap);
    visionMode = 'sort_only';
  } else if (vertex || geminiPool) {
    try {
      const batch1 = await runVisionTriage({
        images: afterCheap.slice(0, MAX_VISION_IMAGES),
        title, gender, department, colours: colourOptions,
        sharpFn, vertex, geminiPool,
      });
      let extraResults = [];
      let batch2 = null;
      const visionOmitted = [...(batch1.omitted || [])];
      const visionUncalled = [];
      if (afterCheap.length > MAX_VISION_IMAGES) {
        batch2 = await runVisionTriage({
          images: afterCheap.slice(MAX_VISION_IMAGES, MAX_VISION_IMAGES * 2),
          title, gender, department, colours: colourOptions,
          sharpFn, vertex, geminiPool,
        });
        extraResults = batch2.results || [];
        visionOmitted.push(...(batch2.omitted || []));
        if (afterCheap.length > MAX_VISION_IMAGES * 2) {
          visionUncalled.push(...afterCheap.slice(MAX_VISION_IMAGES * 2));
        }
      }
      visionResults = [...(batch1.results || []), ...extraResults];
      tokensUsed = (batch1.tokensUsed || 0) + (batch2?.tokensUsed || 0);
      costUsd = (batch1.costUsd || 0) + (batch2?.costUsd || 0);
      afterCheap._visionOmitted = visionOmitted;
      afterCheap._visionUncalled = visionUncalled;
    } catch (err) {
      console.warn(`[imagePipeline2] vision failed, using heuristic: ${err.message}`);
      const h = await heuristicTriage(afterCheap, sharpFn);
      visionResults = h.results;
      visionMode = 'heuristic';
    }
  } else {
    const h = await heuristicTriage(afterCheap, sharpFn);
    visionResults = h.results;
    visionMode = 'heuristic';
  }
  timings.vision = Date.now() - t;

  const colourDetections = {};
  for (const src of afterCheap) {
    const vis = visionResults.find((r) => r.id === src.id);
    if (src.colourKey && vis?.colour) {
      colourDetections[src.colourKey] = vis.colour;
      const translated = translateVariant(src.colourKey, 'en');
      if (translated && translated !== src.colourKey) colourDetections[translated] = vis.colour;
    }
  }

  // ---------------------------------------------------------------------------
  // Stage 5: Keep/drop rules
  // ---------------------------------------------------------------------------
  t = Date.now();
  const { kept: keptVision, dropped: droppedVision, sizeCharts, collages } = applyKeepDropRules(visionResults);

  // §1.2: Collage splitting — cut panels, re-check, classify.
  // Mock mode uses the hand-written panels.json instead of a second model call.
  if (collages.length > 0) {
    try {
      const panelLookup = mockPanels || null;
      const { panels: panelImages, results: panelResults, tokensUsed: pTokens, costUsd: pCost } =
        await splitCollageAndClassify({
          collageImages: collages.map((c) => ({
            ...c,
            url: c.url || afterCheap.find((a) => a.id === c.id)?.url,
          })),
          allImages: afterCheap,
          title, gender, department, colours: colourOptions,
          sharpFn,
          vertex: panelLookup ? null : vertex,
          geminiPool: panelLookup ? null : geminiPool,
          classifyPanel: panelLookup
            ? (panel) => lookupMockPanel(panel, panelLookup)
            : null,
        });
      if (pTokens) tokensUsed += pTokens;
      if (pCost) costUsd += pCost;

      // Add panel images to the afterCheap pool (for crop stage)
      for (const p of panelImages) {
        afterCheap.push(p);
      }
      // Apply keep/drop to panel results (panels with text/chinese are dropped)
      for (const r of panelResults) {
        const textReason = r.chinese_text ? 'chinese_text' : (r.other_text_or_logo ? 'other_text_or_logo' : null);
        const textBlocks = textReason && textHitsProduct(r.text_box, r.product_box);
        if (textBlocks || r.type === 'text_graphic' || r.type === 'packaging' || r.type === 'other' || (r.quality != null && r.quality < 2)) {
          droppedVision.push({ ...r, drop_reason: textBlocks ? textReason : (r.type === 'text_graphic' ? 'text_graphic' : r.type) });
        } else if (r.type !== 'size_chart') {
          keptVision.push(r);
        } else {
          sizeCharts.push(r);
        }
      }
      for (const c of collages) {
        droppedVision.push({ ...c, drop_reason: 'collage' });
      }
    } catch (err) {
      console.warn(`[imagePipeline2] collage split failed: ${err.message}`);
      // Drop the collages entirely
      for (const c of collages) {
        droppedVision.push({ ...c, drop_reason: 'collage' });
      }
    }
  } else {
    // Collages without vision just get dropped
    for (const c of collages) {
      droppedVision.push({ ...c, drop_reason: 'collage' });
    }
  }
  timings.keepDrop = Date.now() - t;

  // ---------------------------------------------------------------------------
  // Stage 6: Crop last (§1.4 — around product_box, 1080 px wide)
  // ---------------------------------------------------------------------------
  t = Date.now();
  const cropToShape = Boolean(aspect) && aspect !== 'none' && aspect !== 'original';
  const { width: targetW, height: targetH } = cropToShape ? aspectToDimensions(aspect) : { width: 0, height: 0 };
  const croppedImages = [];

  for (const img of keptVision) {
    const srcImg = afterCheap.find((a) => a.id === img.id);
    if (!srcImg) continue;

    if (!cropToShape) {
      croppedImages.push({ ...img, url: srcImg.url || img.url });
      continue;
    }

    try {
      const workBuf = srcImg.buf;
      const productBox = img.product_box;
      const textBoxes = (img.chinese_text || img.other_text_or_logo) && img.text_box ? [img.text_box] : [];
      const cropOpts = {
        productBox,
        type: img.type,
        background: 'clean_white',
        fullProductVisible: img.full_product_visible,
        targetWidth: targetW,
        targetHeight: targetH,
        isShoeOrBag,
        textBoxes,
      };
      let { buf: outBuf, dropped: cropDrop, upscale, textCleared } = await smartCrop(workBuf, sharpFn, {
        ...cropOpts,
        coverProduct: true,
      });

      if (cropDrop) {
        droppedVision.push({ ...img, drop_reason: cropDrop });
      } else {
        let stats = outBuf ? await frameStats(outBuf, sharpFn) : null;
        const textLeft = textBoxes.length > 0 && textCleared === false;
        if (outBuf && (stats?.seam || (stats && stats.fill < 0.55) || textLeft)) {
          // One tighter re-crop. A seam or a caption in the margin should fall outside.
          const again = await smartCrop(workBuf, sharpFn, { ...cropOpts, fill: 0.78 });
          if (again.buf) {
            const againStats = await frameStats(again.buf, sharpFn);
            const againText = textBoxes.length > 0 && again.textCleared === false;
            if (!againStats.seam && againStats.fill >= 0.55 && !againText) {
              outBuf = again.buf;
              stats = againStats;
              upscale = again.upscale;
              textCleared = again.textCleared;
            }
          }
        }
        const stillText = textBoxes.length > 0 && textCleared === false;
        if (outBuf && stats?.seam) {
          droppedVision.push({ ...img, drop_reason: 'border_seam' });
        } else if (outBuf && stats && stats.fill < 0.55) {
          droppedVision.push({ ...img, drop_reason: 'low_res_after_crop' });
        } else if (outBuf && stillText) {
          const reason = img.chinese_text ? 'chinese_text' : 'other_text_or_logo';
          droppedVision.push({ ...img, drop_reason: reason });
        } else if (outBuf && upscale > 1.6) {
          droppedVision.push({ ...img, drop_reason: 'low_res_after_crop' });
        } else if (outBuf) {
          img._croppedBuf = outBuf;
          img.frameContainsProduct = true;
          img.product_fill = stats.fill;
          img.upscale = upscale;
          img._textCleared = textBoxes.length > 0 && textCleared !== false;
          croppedImages.push(img);
        }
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
  const excludedImageIds = new Set();
  for (const img of croppedImages) {
    const src = afterCheap.find((a) => a.id === img.id);
    if (src?.excludedColour) excludedImageIds.add(img.id);
    const keys = src?.colourKeys?.length ? src.colourKeys : (src?.colourKey ? [src.colourKey] : []);
    for (const key of keys) {
      // Translate the colourKey to English for matching
      const translated = translateVariant(key, 'en');
      if (!skuImageMap[translated]) skuImageMap[translated] = img.id;
      const renamed = colourRenames?.[translated];
      if (renamed && !skuImageMap[renamed]) skuImageMap[renamed] = img.id;
    }
    if (img.colour && colourRenames?.[img.colour]) img.colour = colourRenames[img.colour];
  }
  const { variantImages, flags: colourFlags } = mapColourImages(croppedImages, colourOptions, skuImageMap, {
    fallbackFirst: visionMode === 'sort_only',
    excludedIds: excludedImageIds,
  });
  timings.colourMap = Date.now() - t;

  // ---------------------------------------------------------------------------
  // Stage 8: Order and cap
  // ---------------------------------------------------------------------------
  t = Date.now();
  const amateurOpts = { supplierColours: colourOptions, colourRenames: colourRenames || {} };
  const proImages = visionMode === 'sort_only'
    ? croppedImages
    : croppedImages.filter((img) => !isAmateurSupplierShot(img, amateurOpts));
  const amateurTray = visionMode === 'sort_only'
    ? []
    : croppedImages.filter((img) => isAmateurSupplierShot(img, amateurOpts));
  const ordered = visionMode === 'sort_only'
    ? { gallery: proImages.slice(0, 12), hero: proImages[0] || null, uncapped: proImages.slice(12) }
    : orderAndCap(proImages, variantImages, colourOptions, { heroPreference });
  const { gallery, hero, uncapped } = ordered;
  const gallerySorted = sortPanelImages(gallery.map((g) => ({ ...g, url: g.url || '' })));
  if (hero?.id) {
    const hi = gallerySorted.findIndex((g) => g.id === hero.id);
    if (hi > 0) {
      const [pinned] = gallerySorted.splice(hi, 1);
      gallerySorted.unshift(pinned);
    }
  }
  gallery.length = 0;
  gallery.push(...gallerySorted);
  timings.order = Date.now() - t;

  const visionOmitted = afterCheap._visionOmitted || [];
  const visionUncalled = afterCheap._visionUncalled || [];

  let supplierTray = mergeSupplierTray([
    ...visionOmitted.map((img) => trayRow(
      { id: img.id, type: 'other', url: img.url },
      'dropped:vision_omitted',
      { url: img.url || '', origin_key: urlKeyOf(img.url) },
    )),
    ...visionUncalled.map((img) => trayRow(
      { id: img.id, type: 'other', url: img.url },
      'dropped:vision_uncalled',
      { url: img.url || '', origin_key: urlKeyOf(img.url) },
    )),
    ...amateurTray.map((img) => trayRow(img, 'amateur:heuristic', {
      url: img.url || '',
      origin_key: img.origin_key || null,
      panel_index: img.panel_index ?? null,
    })),
    ...uncapped.map((img) => trayRow(img, 'capped', {
      url: img.url || '',
      origin_key: img.origin_key || null,
      panel_index: img.panel_index ?? null,
    })),
    ...droppedVision.map((d) => {
      const srcUrl = d.url || afterCheap.find((a) => a.id === d.id)?.url || '';
      return trayRow(d, `dropped:${d.drop_reason || 'unknown'}`, {
        url: srcUrl,
        origin_key: d.origin_key || urlKeyOf(srcUrl),
        panel_index: d.panel_index ?? null,
      });
    }),
    ...droppedFromFilter.map((d) => trayRow(d, `filtered:${d.reason || 'filter'}`, { url: d.url || '' })),
    ...droppedFromDedupe.map((d) => trayRow(d, 'deduped', { url: d.url || '' })),
    ...droppedFromFetch.map((d) => trayRow(d, 'dropped:fetch_failed', { url: d.url || '' })),
    ...candidates.filter((c) => c.source === 'description').map((c) => trayRow(c, 'description', { url: c.url || '' })),
  ]);
  supplierTray = ensureTrayCoverage({
    candidates,
    afterCheap,
    gallery,
    sizeCharts,
    supplierTray,
  });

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
    ...droppedVision.map((d) => ({
      id: d.id,
      url: d.url || afterCheap.find((a) => a.id === d.id || a.id === d._parentId)?.url || '',
      reason: d.drop_reason,
      origin_key: d.origin_key || urlKeyOf(d.url || ''),
      panel_index: d.panel_index ?? null,
    })),
  ];

  return {
    gallery: gallery.map((img, i) => {
      const origUrl = img.url || afterCheap.find((a) => a.id === img.id)?.url || '';
      return {
      id: img.id,
      url: origUrl,
      source_url: origUrl,
      file: files[i]?.path || null,
      filename: files[i]?.filename || null,
      pipeline_url: files[i]?.filename && jobId ? `/m/pipeline/${jobId}/${files[i].filename}` : null,
      alt: files[i]?.alt || '',
      type: img.type,
      view: img.view,
      hero_score: img.hero_score,
      colour: img.colour,
      quality: img.quality,
      product_box: img.product_box || null,
      chinese_text: Boolean(img.chinese_text && !img._textCleared),
      other_text_or_logo: Boolean(img.other_text_or_logo && !img._textCleared),
      origin_key: img.origin_key || urlKeyOf(img.url || afterCheap.find((a) => a.id === img.id)?.url),
      panel_index: img.panel_index ?? null,
      frameContainsProduct: img.frameContainsProduct !== false,
      upscale: img.upscale ?? null,
      source: img.source || null,
    };
    }),
    variantImages: Object.fromEntries(variantImages),
    hero: hero ? { id: hero.id, type: hero.type, view: hero.view, score: hero.hero_score } : null,
    sizeCharts: sizeCharts.map((s) => ({
      id: s.id,
      url: s.url || afterCheap.find((a) => a.id === s.id)?.url || '',
    })),
    dropped: allDropped,
    supplier_tray: supplierTray,
    flags: allFlags,
    hardFlags,
    colourFlags,
    timings,
    tokens_used: tokensUsed,
    cost_usd: costUsd,
    mode: visionMode,
    shape: cropToShape ? aspect : '1:1',
    shape_reason: shapeReason || null,
    colourDetections,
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

function urlKeyOf(url) {
  const m = String(url || '').match(/O1CN[0-9A-Za-z]+/);
  return m ? m[0] : '';
}

function lookupMockPanel(panel, lookup) {
  const parent = urlKeyOf(panel.url || panel._parentUrl);
  const key = `${parent}_p${panel.panel_index}`;
  const table = lookup.panels || lookup;
  const spec = table[key] || null;
  if (!spec) return null;
  return { ...spec, origin_key: parent, panel_index: panel.panel_index, url: panel.url };
}

function sourceRank(source) {
  if (source === 'gallery') return 0;
  if (source === 'sku') return 1;
  return 2;
}


/**
 * Every downloaded / collected candidate must appear in the gallery, the size-chart
 * list, or the supplier tray — and the tray row must keep a URL.
 */
export function ensureTrayCoverage({ candidates = [], afterCheap = [], gallery = [], sizeCharts = [], supplierTray = [] } = {}) {
  const covered = new Set();
  for (const row of [...gallery, ...sizeCharts, ...supplierTray]) {
    if (row?.id) covered.add(row.id);
  }
  const urlById = new Map();
  for (const img of [...afterCheap, ...candidates, ...gallery, ...sizeCharts, ...supplierTray]) {
    if (img?.id && img.url && !urlById.has(img.id)) urlById.set(img.id, img.url);
  }
  const extra = [];
  for (const img of [...afterCheap, ...candidates]) {
    if (!img?.id || covered.has(img.id)) continue;
    const url = img.url || urlById.get(img.id) || '';
    if (!url) continue;
    extra.push(trayRow({ ...img, url }, 'dropped:leftover', {
      url,
      origin_key: img.origin_key || urlKeyOf(url),
    }));
    covered.add(img.id);
  }
  return mergeSupplierTray([...supplierTray, ...extra]);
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
  textOutsideCrop, writeImageFiles, deriveColourOptions, transliterate,
  isAmateurSupplierShot,
  ensureTrayCoverage,
  MAX_DESCRIPTION_IMAGES,
};
