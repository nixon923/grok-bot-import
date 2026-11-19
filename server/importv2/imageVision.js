/**
 * Import v2 — Image vision triage (§1.2 round 2).
 * One cheap Gemini call per product, covering ≤ 30 thumbnails.
 * Collage panels get a second batched call (still < 1¢ total).
 * Fallback: heuristic mode that keeps clean white-background shots.
 */

import { callV2Model } from './copyV2.js';

const VISION_MODEL = 'gemini-2.5-flash-lite';
const MAX_VISION_IMAGES = 30;
const THUMBNAIL_SIZE = 384;
const THUMBNAIL_QUALITY = 70;

/** Types that vision returns (§1.2). */
const VALID_TYPES = new Set([
  'product_clean', 'on_model', 'detail', 'lifestyle', 'collage',
  'size_chart', 'text_graphic', 'packaging', 'other',
]);
const VALID_VIEWS = new Set([
  'front', 'side', 'back', 'top', 'sole', 'three_quarter', 'detail', 'na',
]);

export const IMAGE_TRIAGE_PROMPT = `You are an expert product photographer evaluating supplier images for a premium DTC brand.

For each numbered image (#0, #1, …), return a JSON object:
{
  "i": 0,
  "type": "product_clean|on_model|detail|lifestyle|collage|size_chart|text_graphic|packaging|other",
  "chinese_text": false,
  "other_text_or_logo": false,
  "text_box": [x, y, w, h] | null,
  "quality": 3,
  "hero_score": 7,
  "full_product_visible": true,
  "view": "front|side|back|top|sole|three_quarter|detail|na",
  "colour": "Glossy Black" or null,
  "product_box": [x, y, w, h],
  "panels": [[x, y, w, h], ...] | null
}

Boxes are [x, y, w, h] as fractions 0–1 of image dimensions. x,y is the top-left corner.

TYPES:
- product_clean: clean product shot on white/plain background, suitable as main image
- on_model: product worn/used by a model
- detail: close-up of stitching, texture, sole, lining, label etc.
- lifestyle: styled/environmental shot
- collage: stacked or side-by-side composite of multiple product views. Set "panels" to the sub-image bounding boxes.
- size_chart: measurement table or sizing graphic
- text_graphic: banner, promo overlay, or text-heavy image that isn't a size chart
- packaging: box, bag, shipping materials
- other: none of the above

FIELDS:
- chinese_text: true if ANY Chinese/CJK characters are visible
- other_text_or_logo: true if supplier watermark, marketplace logo, promo text, or another brand's logo is visible
- text_box: bounding box of the largest text region. null if no text.
- quality: 1–5 overall image quality (sharpness, lighting, composition)
- hero_score: 0–10, suitability as the main/hero image (clean bg + full product + front view + no text = high)
- full_product_visible: false if any part of the product is cut off at the edge
- view: viewing angle of the product
- colour: match to one of the provided colour names, or null if unclear
- product_box: tight bounding box around the product only
- panels: when type is "collage", array of [x,y,w,h] boxes for each sub-image panel. null otherwise.

Return ONLY a JSON array of objects, one per image. No markdown, no explanation.`;

/**
 * Create a 384px JPEG thumbnail for vision input.
 */
export async function makeThumbnail(buf, sharpFn) {
  const thumb = await sharpFn(buf)
    .resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, { fit: 'inside' })
    .jpeg({ quality: THUMBNAIL_QUALITY })
    .toBuffer();
  return { data: thumb.toString('base64'), mimeType: 'image/jpeg' };
}

/**
 * Run the vision triage call.
 * Returns per-image classification results.
 */
export async function runVisionTriage({ images, title, gender, department, colours, sharpFn, vertex, geminiPool }) {
  const subset = images.slice(0, MAX_VISION_IMAGES);

  // Build parts: thumbnails + text context
  const parts = [];
  for (let i = 0; i < subset.length; i++) {
    const thumb = await makeThumbnail(subset[i].buf, sharpFn);
    parts.push({ inlineData: thumb });
    parts.push({ text: `#${i}` });
  }
  parts.push({
    text: `Product: ${title}\nGender: ${gender}\nDepartment: ${department}\nColours: ${colours.join(', ')}\n\nReturn JSON array for all ${subset.length} images.`,
  });

  const data = await callV2Model({
    vertex,
    geminiPool,
    model: VISION_MODEL,
    systemText: IMAGE_TRIAGE_PROMPT,
    parts,
    temperature: 0,
  });

  const rawText = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
  let tokensUsed = data?.usageMetadata?.totalTokenCount || 0;
  // Flash-Lite: ~$0.0000375/1K tokens
  let costUsd = tokensUsed * 0.0000375 / 1000;

  let results;
  try {
    results = JSON.parse(rawText.replace(/```json\s*|\s*```/g, '').trim());
  } catch {
    // One retry
    const retryData = await callV2Model({
      vertex, geminiPool, model: VISION_MODEL,
      systemText: IMAGE_TRIAGE_PROMPT + '\n\nIMPORTANT: Return valid JSON only. No markdown.',
      parts, temperature: 0,
    });
    const retryText = (retryData?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
    const retryTokens = retryData?.usageMetadata?.totalTokenCount || 0;
    tokensUsed += retryTokens;
    costUsd += retryTokens * 0.0000375 / 1000;
    results = JSON.parse(retryText.replace(/```json\s*|\s*```/g, '').trim());
  }

  if (!Array.isArray(results)) results = [];

  // Validate and clean each result
  const validated = results.map((r) => validateVisionResult(r, subset.length)).filter(Boolean);

  // Map back to image IDs
  for (const v of validated) {
    if (v.i >= 0 && v.i < subset.length) {
      v.id = subset[v.i].id;
    }
  }

  return { results: validated.filter((v) => v.id), tokensUsed, costUsd };
}

/**
 * §1.2: Extract collage panels from parent images.
 * Cut each panel out as its own candidate, then classify with a second batched call.
 * Returns the new panel images and their vision results.
 */
export async function splitCollageAndClassify({ collageImages, allImages, title, gender, department, colours, sharpFn, vertex, geminiPool }) {
  const panelCandidates = [];

  for (const img of collageImages) {
    if (!img.panels || !img.panels.length) continue;
    // Find the source buffer from allImages
    const src = allImages.find((a) => a.id === img.id);
    if (!src?.buf) continue;

    const meta = await sharpFn(src.buf).metadata();
    const srcW = meta.width || 1;
    const srcH = meta.height || 1;

    for (let p = 0; p < img.panels.length; p++) {
      const [fx, fy, fw, fh] = img.panels[p];
      const px = Math.round(fx * srcW);
      const py = Math.round(fy * srcH);
      const pw = Math.max(1, Math.round(fw * srcW));
      const ph = Math.max(1, Math.round(fh * srcH));

      // Skip tiny panels
      if (Math.min(pw, ph) < 500) continue;

      try {
        const panelBuf = await sharpFn(src.buf)
          .extract({ left: Math.min(px, srcW - 1), top: Math.min(py, srcH - 1), width: Math.min(pw, srcW - px), height: Math.min(ph, srcH - py) })
          .toBuffer();
        panelCandidates.push({
          id: `${img.id}_p${p}`,
          buf: panelBuf,
          source: src.source,
          sourceIndex: src.sourceIndex,
          colourKey: src.colourKey,
          _parentId: img.id,
        });
      } catch {
        // skip bad extract
      }
    }
  }

  if (!panelCandidates.length) return { panels: [], results: [] };

  // If we have vision available, classify panels with a second batched call
  if ((vertex || geminiPool) && panelCandidates.length > 0) {
    try {
      const { results, tokensUsed, costUsd } = await runVisionTriage({
        images: panelCandidates,
        title, gender, department, colours,
        sharpFn, vertex, geminiPool,
      });
      return { panels: panelCandidates, results, tokensUsed, costUsd };
    } catch {
      // Fall through to heuristic
    }
  }

  // Heuristic: treat all panels as product_clean
  const results = panelCandidates.map((p, i) => ({
    id: p.id,
    i,
    type: 'product_clean',
    chinese_text: false,
    other_text_or_logo: false,
    text_box: null,
    quality: 3,
    hero_score: 4,
    full_product_visible: true,
    view: 'na',
    colour: null,
    product_box: [0.05, 0.05, 0.9, 0.9],
    panels: null,
  }));

  return { panels: panelCandidates, results, tokensUsed: 0, costUsd: 0 };
}

/**
 * Validate a single vision result object. Clamp boxes, default missing fields.
 */
function validateVisionResult(r, maxIndex) {
  if (!r || typeof r !== 'object') return null;
  const i = Number(r.i);
  if (!Number.isFinite(i) || i < 0 || i >= maxIndex) return null;

  return {
    i,
    type: VALID_TYPES.has(r.type) ? r.type : 'other',
    chinese_text: Boolean(r.chinese_text),
    other_text_or_logo: Boolean(r.other_text_or_logo),
    text_box: clampBox(r.text_box),
    quality: clamp(Number(r.quality) || 3, 1, 5),
    hero_score: clamp(Number(r.hero_score) || 0, 0, 10),
    full_product_visible: r.full_product_visible !== false,
    view: VALID_VIEWS.has(r.view) ? r.view : 'na',
    colour: typeof r.colour === 'string' ? r.colour : null,
    product_box: clampBox(r.product_box) || [0.05, 0.05, 0.9, 0.9],
    panels: Array.isArray(r.panels) ? r.panels.map(clampBox).filter(Boolean) : null,
  };
}

function clampBox(box) {
  if (!Array.isArray(box) || box.length < 4) return null;
  return [
    clamp(Number(box[0]) || 0, 0, 1),
    clamp(Number(box[1]) || 0, 0, 1),
    clamp(Number(box[2]) || 0, 0, 1),
    clamp(Number(box[3]) || 0, 0, 1),
  ];
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

// ---------------------------------------------------------------------------
// §1.3 Non-AI fallback — keeps clean white-background shots
// ---------------------------------------------------------------------------

/**
 * Check if an image has a uniform light edge strip (clean background).
 * Returns { isClean, edgeVariance, bboxCoverage, edgeDensity }.
 */
export async function cleanProductTest(buf, sharpFn) {
  const meta = await sharpFn(buf).metadata();
  const w = meta.width || 1;
  const h = meta.height || 1;
  const strip = 8;

  // 1. Edge variance: uniform light background?
  const { data: greyData } = await sharpFn(buf)
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  let edgeSum = 0, edgeSumSq = 0, edgeCount = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (y < strip || y >= h - strip || x < strip || x >= w - strip) {
        const v = greyData[y * w + x];
        edgeSum += v;
        edgeSumSq += v * v;
        edgeCount++;
      }
    }
  }
  const edgeMean = edgeCount > 0 ? edgeSum / edgeCount : 128;
  const edgeVariance = edgeCount > 0 ? (edgeSumSq / edgeCount - edgeMean * edgeMean) : 999;
  const isLightEdge = edgeMean > 180 && edgeVariance < 500;

  // 2. Trimmed content bbox coverage (25-90% of area)
  // Find non-background pixels (> 30 difference from edge mean)
  let minX = w, maxX = 0, minY = h, maxY = 0;
  const threshold = 30;
  for (let y = strip; y < h - strip; y++) {
    for (let x = strip; x < w - strip; x++) {
      if (Math.abs(greyData[y * w + x] - edgeMean) > threshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  const bboxW = maxX - minX;
  const bboxH = maxY - minY;
  const bboxArea = bboxW * bboxH;
  const totalArea = w * h;
  const bboxCoverage = totalArea > 0 ? bboxArea / totalArea : 0;

  // 3. Edge density in horizontal bands (text detection proxy)
  // High horizontal edge density suggests text
  let edgeDensityCount = 0;
  let totalInner = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      totalInner++;
      const dx = Math.abs(greyData[y * w + (x + 1)] - greyData[y * w + (x - 1)]);
      if (dx > 40) edgeDensityCount++;
    }
  }
  const edgeDensity = totalInner > 0 ? edgeDensityCount / totalInner : 0;

  const isClean = isLightEdge && bboxCoverage >= 0.25 && bboxCoverage <= 0.90 && edgeDensity < 0.15;

  return { isClean, edgeVariance, edgeMean, bboxCoverage, edgeDensity };
}

/**
 * Detect composite images by looking for strong full-width or full-height seams.
 * Returns array of panel boxes [x, y, w, h] as fractions, or null if not composite.
 */
export async function detectCompositeSeams(buf, sharpFn) {
  const meta = await sharpFn(buf).metadata();
  const w = meta.width || 1;
  const h = meta.height || 1;

  const { data: greyData } = await sharpFn(buf)
    .greyscale()
    .resize(Math.min(w, 512), Math.min(h, 512), { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });

  const rw = Math.min(w, 512);
  const rh = Math.min(h, 512);

  // Check for horizontal seams (full-width dividers → stacked panels)
  const hSeams = [];
  for (let y = Math.round(rh * 0.15); y < Math.round(rh * 0.85); y++) {
    let rowVar = 0;
    let rowSum = 0;
    for (let x = 0; x < rw; x++) {
      rowSum += greyData[y * rw + x];
    }
    const rowMean = rowSum / rw;
    for (let x = 0; x < rw; x++) {
      const d = greyData[y * rw + x] - rowMean;
      rowVar += d * d;
    }
    rowVar /= rw;
    // Low-variance, light row = seam
    if (rowVar < 100 && rowMean > 200) {
      hSeams.push(y);
    }
  }

  // Group consecutive seam rows and pick midpoints
  const seamMids = [];
  if (hSeams.length >= 3) {
    let start = hSeams[0];
    for (let i = 1; i <= hSeams.length; i++) {
      if (i < hSeams.length && hSeams[i] - hSeams[i - 1] <= 2) continue;
      const end = hSeams[i - 1];
      if (end - start >= 2) {
        seamMids.push(Math.round((start + end) / 2));
      }
      if (i < hSeams.length) start = hSeams[i];
    }
  }

  if (seamMids.length >= 1) {
    // Split into panels
    const panels = [];
    const yPoints = [0, ...seamMids.map((s) => s / rh), 1];
    for (let i = 0; i < yPoints.length - 1; i++) {
      const py = yPoints[i];
      const ph = yPoints[i + 1] - py;
      if (ph > 0.1) {
        panels.push([0, py, 1, ph]);
      }
    }
    if (panels.length >= 2) return panels;
  }

  return null;
}

/**
 * Heuristic fallback when vision is unavailable (§1.3).
 * Keeps gallery and SKU images. Description images only if they pass cleanProductTest.
 * Runs composite detection on surviving images.
 * Target: ≥ 6 kept on the loafer, every colour has a photo, hero = clean shoe.
 */
export async function heuristicTriage(images, sharpFn) {
  const results = [];

  // Separate by source
  const galleryAndSku = images.filter((img) => img.source === 'gallery' || img.source === 'sku');
  const descImages = images.filter((img) => img.source === 'description');

  // Always keep gallery and SKU images
  for (const img of galleryAndSku) {
    const isFirst = img.source === 'gallery' && img.sourceIndex === 0;
    const isSku = img.source === 'sku';

    // Determine if it's a clean product shot for scoring
    let heroScore = isFirst ? 7 : isSku ? 3 : 5;
    let bgType = 'clean_white';

    if (sharpFn && img.buf) {
      try {
        const { isClean, edgeVariance } = await cleanProductTest(img.buf, sharpFn);
        if (isClean) {
          heroScore = isFirst ? 8 : 6;
        } else {
          bgType = edgeVariance > 500 ? 'busy' : 'clean_plain';
          heroScore = isFirst ? 5 : 3;
        }
      } catch { /* keep defaults */ }
    }

    results.push({
      id: img.id,
      i: 0,
      type: isFirst ? 'product_clean' : isSku ? 'product_clean' : 'product_clean',
      chinese_text: false,
      other_text_or_logo: false,
      text_box: null,
      quality: 3,
      hero_score: heroScore,
      full_product_visible: true,
      view: isFirst ? 'front' : isSku ? 'na' : 'na',
      colour: img.colourKey || null,
      product_box: [0.05, 0.05, 0.9, 0.9],
      panels: null,
    });
  }

  // Description images: keep only those that pass the clean product test
  for (const img of descImages) {
    if (!sharpFn || !img.buf) continue;
    try {
      const { isClean } = await cleanProductTest(img.buf, sharpFn);
      if (isClean) {
        results.push({
          id: img.id,
          i: 0,
          type: 'product_clean',
          chinese_text: false,
          other_text_or_logo: false,
          text_box: null,
          quality: 3,
          hero_score: 4,
          full_product_visible: true,
          view: 'na',
          colour: null,
          product_box: [0.05, 0.05, 0.9, 0.9],
          panels: null,
        });
      }
    } catch { /* skip bad images */ }
  }

  // Find best hero: SKU or gallery with cleanest score
  const heroCandidate = results
    .filter((r) => r.type === 'product_clean' && r.full_product_visible)
    .sort((a, b) => b.hero_score - a.hero_score)[0];
  if (heroCandidate) {
    heroCandidate.hero_score = Math.max(heroCandidate.hero_score, 7);
    heroCandidate.view = 'front';
  }

  return { results, mode: 'heuristic' };
}

// Test-only exports
export const _test = { validateVisionResult, clampBox, IMAGE_TRIAGE_PROMPT };
