/**
 * Import v2 — Image vision triage (§1.2 round 2).
 * One cheap Gemini call per product, covering ≤ 30 thumbnails.
 * Collage panels get a second batched call (still < 1¢ total).
 * Fallback: heuristic mode that keeps clean white-background shots.
 */

import { callV2Model } from './copyV2.js';
import { translateVariant } from './locale.js';

const VISION_MODEL = 'gemini-2.5-flash';
const VISION_MODEL_LITE = 'gemini-2.5-flash-lite';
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

  let data;
  try {
    data = await callV2Model({
      vertex,
      geminiPool,
      model: VISION_MODEL,
      systemText: IMAGE_TRIAGE_PROMPT,
      parts,
      temperature: 0,
    });
  } catch (err) {
    if (err.status === 404) {
      data = await callV2Model({
        vertex,
        geminiPool,
        model: VISION_MODEL_LITE,
        systemText: IMAGE_TRIAGE_PROMPT,
        parts,
        temperature: 0,
      });
    } else {
      throw err;
    }
  }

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
export async function splitCollageAndClassify({ collageImages, allImages, title, gender, department, colours, sharpFn, vertex, geminiPool, classifyPanel }) {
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

      // A hairline sliver is not a panel. Real size is judged after the split,
      // on this panel's own pixels, by the crop gate.
      if (Math.min(pw, ph) < 64) continue;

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
          url: src.url,
          _parentId: img.id,
          _parentUrl: src.url,
          panel_index: p,
        });
      } catch {
        // skip bad extract
      }
    }
  }

  if (!panelCandidates.length) return { panels: [], results: [] };

  if (typeof classifyPanel === 'function') {
    const results = [];
    for (let i = 0; i < panelCandidates.length; i++) {
      const p = panelCandidates[i];
      const spec = classifyPanel(p);
      if (!spec) continue;
      results.push({
        ...spec,
        i,
        id: p.id,
        url: p.url,
        source: p.source,
        panel_index: p.panel_index,
        origin_key: spec.origin_key,
      });
    }
    return { panels: panelCandidates, results, tokensUsed: 0, costUsd: 0 };
  }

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

  // No vision key: each panel has to pass the same text and clean checks.
  const results = [];
  for (let i = 0; i < panelCandidates.length; i++) {
    const p = panelCandidates[i];
    const judged = await judgeFallbackBuffer(p.buf, sharpFn, {
      id: p.id,
      source: p.source,
      colourKey: p.colourKey,
    });
    const stamped = {
      ...judged,
      i,
      id: p.id,
      url: p.url,
      panel_index: p.panel_index,
      source: p.source,
    };
    if (!judged || judged.type === 'text_graphic' || judged.type === 'collage' || judged.type === 'other') {
      if (judged?.type === 'text_graphic') results.push(stamped);
      continue;
    }
    results.push(stamped);
  }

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
 * Check if an image has a uniform light or neutral studio edge.
 * White, grey and neutral backgrounds pass. Brightness alone never fails.
 * Returns the measured product box (fractions), not a fixed frame.
 */
export async function cleanProductTest(buf, sharpFn) {
  const meta = await sharpFn(buf).metadata();
  const w = meta.width || 1;
  const h = meta.height || 1;
  const strip = Math.max(6, Math.round(Math.min(w, h) * 0.012));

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
  // White studio (bright, even) or neutral grey studio. A busy edge fails.
  const isLightEdge = edgeMean > 175 && edgeVariance < 500;
  const isNeutralEdge = edgeMean > 115 && edgeMean <= 175 && edgeVariance < 280;
  const isEvenBackground = isLightEdge || isNeutralEdge;

  let minX = w, maxX = 0, minY = h, maxY = 0;
  const threshold = 28;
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
  const bboxW = Math.max(0, maxX - minX);
  const bboxH = Math.max(0, maxY - minY);
  const totalArea = w * h;
  const bboxCoverage = totalArea > 0 ? (bboxW * bboxH) / totalArea : 0;
  const productBox = bboxW > 4 && bboxH > 4
    ? [minX / w, minY / h, bboxW / w, bboxH / h].map((n) => Math.min(1, Math.max(0, n)))
    : [0.08, 0.08, 0.84, 0.84];

  // Sample edge density on a small grid so the check stays cheap.
  const step = Math.max(1, Math.round(Math.min(w, h) / 180));
  let edgeDensityCount = 0;
  let totalInner = 0;
  for (let y = step; y < h - step; y += step) {
    for (let x = step; x < w - step; x += step) {
      totalInner++;
      const dx = Math.abs(greyData[y * w + Math.min(w - 1, x + step)] - greyData[y * w + Math.max(0, x - step)]);
      if (dx > 40) edgeDensityCount++;
    }
  }
  const edgeDensity = totalInner > 0 ? edgeDensityCount / totalInner : 0;

  const isClean = isEvenBackground && bboxCoverage >= 0.22 && bboxCoverage <= 0.90 && edgeDensity < 0.18;

  return { isClean, edgeVariance, edgeMean, bboxCoverage, edgeDensity, productBox };
}

/**
 * Text, banner and sticker marks. Tuned on the loafer fixtures:
 * short dark strokes on a light ground, glyphs outside the product blob,
 * and a text sheet with no product-sized blob. A plain shoe does not fire.
 * @returns {Promise<{ hasText: boolean, textBox: number[]|null }>}
 */
export async function detectTextMarks(buf, sharpFn) {
  const meta = await sharpFn(buf).metadata();
  const srcW = meta.width || 1;
  const srcH = meta.height || 1;
  const rw = 200;
  const rh = Math.max(32, Math.round(rw * srcH / srcW));
  const { data, info } = await sharpFn(buf)
    .greyscale()
    .resize(rw, rh, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const w = info.width;
  const h = info.height;
  const thresh = 140;

  const seen = new Uint8Array(w * h);
  const blobs = [];
  const qx = new Int16Array(w * h);
  const qy = new Int16Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (seen[i] || data[i] >= thresh) continue;
      let qs = 0;
      let qe = 0;
      qx[qe] = x;
      qy[qe] = y;
      qe++;
      seen[i] = 1;
      let minX = x, maxX = x, minY = y, maxY = y, n = 0;
      while (qs < qe) {
        const cx = qx[qs];
        const cy = qy[qs];
        qs++;
        n++;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const ni = ny * w + nx;
          if (seen[ni] || data[ni] >= thresh) continue;
          seen[ni] = 1;
          qx[qe] = nx;
          qy[qe] = ny;
          qe++;
        }
      }
      blobs.push({ n, minX, maxX, minY, maxY, a: n / (w * h) });
    }
  }
  blobs.sort((a, b) => b.n - a.n);
  const biggest = blobs[0]?.a || 0;
  const small = blobs.filter((c) => c.n >= 4 && c.a < 0.012);
  let outside = 0;
  let outsideBox = null;
  const host = blobs[0];
  if (host && host.a > 0.04) {
    for (const c of small) {
      const out = c.maxX < host.minX - w * 0.02 || c.minX > host.maxX + w * 0.02
        || c.maxY < host.minY - h * 0.02 || c.minY > host.maxY + h * 0.02;
      if (!out) continue;
      outside++;
      const wide = (c.maxX - c.minX) > Math.max(8, (c.maxY - c.minY) * 2.2);
      if (wide) outsideBox = c;
    }
  } else {
    outside = small.length;
  }

  // Header caption: a short run of text-like rows in the top fifth.
  let run = 0;
  let bestRun = 0;
  let bandTop = 0;
  let bandBot = 0;
  let curTop = 0;
  for (let y = 0; y < Math.round(h * 0.22); y++) {
    let runs = 0;
    let inRun = false;
    let len = 0;
    let dark = 0;
    for (let x = 0; x < w; x++) {
      if (data[y * w + x] < 120) {
        dark++;
        if (!inRun) { inRun = true; len = 1; }
        else len++;
      } else if (inRun) {
        if (len >= 1 && len <= 12) runs++;
        inRun = false;
        len = 0;
      }
    }
    const hit = runs >= 3 && dark / w < 0.3;
    if (hit) {
      if (run === 0) curTop = y;
      run++;
      if (run > bestRun) { bestRun = run; bandTop = curTop; bandBot = y; }
    } else {
      run = 0;
    }
  }
  const header = bestRun >= 3 && bestRun <= 12;

  // Full-width text band (banners such as COMFORTABLE AND WARM + side captions).
  let band = 0;
  let bestBand = 0;
  for (let y = 1; y < h - 1; y++) {
    let runs = 0;
    let inRun = false;
    let len = 0;
    let dark = 0;
    const vals = [];
    for (let x = 0; x < w; x++) {
      const v = data[y * w + x];
      vals.push(v);
      if (v < 80) {
        dark++;
        if (!inRun) { inRun = true; len = 1; }
        else len++;
      } else if (inRun) {
        if (len >= 2 && len <= 12) runs++;
        inRun = false;
        len = 0;
      }
    }
    vals.sort((a, b) => a - b);
    const med = vals[vals.length >> 1];
    const hit = runs >= 4 && med > 190 && dark / w < 0.28 && dark / w > 0.01;
    if (hit) band++;
    else band = 0;
    if (band > bestBand) bestBand = band;
  }

  // Captions that disappear at 200px (鞋高 callout, the poem above desc-20).
  // A short run of dark strokes in the top or bottom margin. Shoe tread is
  // not in that margin on a studio shot; a long run is a foot, not a caption.
  let marginBest = 0;
  {
    const mw = 320;
    const mh = Math.max(40, Math.round(mw * srcH / srcW));
    const margin = await sharpFn(buf).greyscale().resize(mw, mh, { fit: 'fill' }).raw().toBuffer();
    const bands = [[0, Math.round(mh * 0.2)], [Math.round(mh * 0.78), mh]];
    for (const [y0, y1] of bands) {
      let run = 0;
      for (let y = y0; y < y1; y++) {
        let runs = 0;
        let inRun = false;
        let len = 0;
        let dark = 0;
        for (let x = 0; x < mw; x++) {
          if (margin[y * mw + x] < 150) {
            dark++;
            if (!inRun) { inRun = true; len = 1; }
            else len++;
          } else if (inRun) {
            if (len >= 1 && len <= 18) runs++;
            inRun = false;
            len = 0;
          }
        }
        if (runs >= 2 && dark / mw < 0.22) {
          run++;
          if (run > marginBest) marginBest = run;
        } else run = 0;
      }
    }
  }
  const marginCaption = marginBest >= 3 && marginBest <= 30;

  const textSheet = biggest < 0.03 && small.length >= 10;
  const manyGlyphs = small.length >= 15;
  const strayLabel = outside >= 2 || Boolean(outsideBox);
  const hasText = textSheet || manyGlyphs || strayLabel || header || bestBand >= 12 || marginCaption;

  let textBox = null;
  if (hasText) {
    if (header) textBox = [0.04, bandTop / h, 0.92, Math.max(0.04, (bandBot - bandTop + 1) / h)];
    else if (outsideBox) {
      textBox = [outsideBox.minX / w, outsideBox.minY / h, (outsideBox.maxX - outsideBox.minX) / w, (outsideBox.maxY - outsideBox.minY) / h];
    } else textBox = [0.02, 0.02, 0.96, 0.2];
  }
  return { hasText, textBox };
}

function contentFraction(data, w, h, x0, y0, x1, y1) {
  let n = 0;
  let dark = 0;
  const xa = Math.max(0, x0);
  const ya = Math.max(0, y0);
  const xb = Math.min(w, x1);
  const yb = Math.min(h, y1);
  for (let y = ya; y < yb; y++) {
    for (let x = xa; x < xb; x++) {
      n++;
      if (data[y * w + x] < 190) dark++;
    }
  }
  return n ? dark / n : 0;
}

/**
 * Collage gutters. A horizontal white seam with a real subject on both
 * sides, or a vertical full-bleed photo butted against a studio shot.
 * Returns panel boxes [x, y, w, h] as fractions, or null.
 */
export async function detectCompositeSeams(buf, sharpFn) {
  const meta = await sharpFn(buf).metadata();
  const srcW = meta.width || 1;
  const srcH = meta.height || 1;
  const rw = 160;
  const rh = Math.max(48, Math.round(rw * srcH / srcW));
  const { data, info } = await sharpFn(buf)
    .greyscale()
    .resize(rw, rh, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const w = info.width;
  const h = info.height;

  const gutters = [];
  for (let y = Math.round(h * 0.22); y < Math.round(h * 0.78); y++) {
    let s = 0;
    let ss = 0;
    for (let x = 0; x < w; x++) {
      const v = data[y * w + x];
      s += v;
      ss += v * v;
    }
    const mean = s / w;
    const variance = ss / w - mean * mean;
    if (variance < 250 && mean > 210) gutters.push(y);
  }
  const groups = [];
  if (gutters.length) {
    let a = gutters[0];
    let b = a;
    let n = 1;
    for (let i = 1; i <= gutters.length; i++) {
      if (i < gutters.length && gutters[i] - gutters[i - 1] <= 2) {
        b = gutters[i];
        n++;
        continue;
      }
      if (n >= 3) groups.push(Math.round((a + b) / 2));
      if (i < gutters.length) {
        a = gutters[i];
        b = a;
        n = 1;
      }
    }
  }
  // One gutter is a two-panel stack. Ignore a second seam a few rows away.
  const yCut = groups.find((y) => {
    if (y < h * 0.28 || y > h * 0.72) return false;
    const top = contentFraction(data, w, h, 0, 0, w, y - 2);
    const bot = contentFraction(data, w, h, 0, y + 2, w, h);
    return top > 0.08 && bot > 0.08;
  });
  if (yCut) {
    const y = yCut / h;
    const pad = 0.012;
    return [
      [0, 0, 1, Math.max(0.18, y - pad)],
      [0, Math.min(0.8, y + pad), 1, Math.max(0.18, 1 - (y + pad))],
    ];
  }

  // Side-by-side: a full-height seam with a busy photo on the far side.
  // Prefer the seam past the product (the gutter), not the product's own outline.
  let splitX = -1;
  let splitScore = 0;
  for (let x = Math.round(w * 0.55); x < Math.round(w * 0.86); x++) {
    let strong = 0;
    let n = 0;
    for (let y = 0; y < h; y += 2) {
      n++;
      const a = data[y * w + Math.max(0, x - 1)];
      const b = data[y * w + Math.min(w - 1, x + 1)];
      if (Math.abs(a - b) > 28) strong++;
    }
    const frac = strong / n;
    if (frac < 0.45) continue;
    let s = 0;
    let ss = 0;
    let c = 0;
    for (let y = 0; y < h; y += 3) {
      for (let xx = x + 2; xx < Math.min(w, x + Math.round(w * 0.12)); xx += 2) {
        const v = data[y * w + xx];
        s += v;
        ss += v * v;
        c++;
      }
    }
    if (!c) continue;
    const mean = s / c;
    const variance = ss / c - mean * mean;
    if (variance < 400) continue;
    if (frac > splitScore) {
      splitScore = frac;
      splitX = x;
    }
  }
  if (splitX > 0) {
    const x = splitX / w;
    const leftW = Math.max(0.2, x - 0.002);
    const rightX = Math.min(0.92, x + 0.004);
    return [
      [0, 0, leftW, 1],
      [rightX, 0, Math.max(0.18, 1 - rightX), 1],
    ];
  }

  return null;
}

function textHitsBox(textBox, productBox, gap = 0.012) {
  if (!textBox) return true;
  const box = productBox || [0.05, 0.05, 0.9, 0.9];
  const [tx, ty, tw, th] = textBox;
  const [px, py, pw, ph] = box;
  return !(tx + tw < px - gap || tx > px + pw + gap || ty + th < py - gap || ty > py + ph + gap);
}

function viewFromBox(box) {
  if (!box) return 'na';
  const aspect = box[2] / Math.max(0.05, box[3]);
  if (aspect > 1.75) return 'side';
  if (box[2] * box[3] >= 0.25) return 'three_quarter';
  return 'na';
}

/**
 * Classify one buffer with the no-AI rubric.
 * Text and collages are flagged. A clean studio shot gets the measured box.
 */
async function judgeFallbackBuffer(buf, sharpFn, img) {
  const [text, seams, clean] = await Promise.all([
    detectTextMarks(buf, sharpFn),
    detectCompositeSeams(buf, sharpFn),
    cleanProductTest(buf, sharpFn),
  ]);
  const colour = img.colourKey ? translateVariant(img.colourKey, 'en') : null;
  const base = {
    id: img.id,
    source: img.source,
    url: img.url,
    colour,
    text_box: text.textBox,
    product_box: clean.productBox,
    panels: null,
    full_product_visible: true,
    chinese_text: false,
    other_text_or_logo: false,
  };

  // A real gutter wins over glyph noise from the neighbouring panel.
  if (seams && seams.length >= 2) {
    return {
      ...base,
      type: 'collage',
      quality: 3,
      hero_score: 0,
      view: 'na',
      full_product_visible: false,
      panels: seams,
      product_box: [0, 0, 1, 1],
    };
  }

  if (text.hasText && textHitsBox(text.textBox, clean.productBox)) {
    return {
      ...base,
      type: 'text_graphic',
      chinese_text: true,
      other_text_or_logo: true,
      quality: 2,
      hero_score: 0,
      view: 'na',
      full_product_visible: false,
    };
  }

  if (text.hasText) base.other_text_or_logo = true;

  if (clean.isClean) {
    const view = viewFromBox(clean.productBox);
    const galleryBonus = img.source === 'gallery' ? 4 : img.source === 'sku' ? 3 : 2;
    const viewBonus = view === 'three_quarter' ? 4 : view === 'side' ? 2 : 1;
    const swatchBonus = img.colourKey ? 1 : 0;
    return {
      ...base,
      type: 'product_clean',
      quality: 4,
      hero_score: galleryBonus + viewBonus + swatchBonus,
      view,
    };
  }

  return {
    ...base,
    type: 'other',
    quality: 2,
    hero_score: 0,
    view: 'na',
    full_product_visible: false,
  };
}

/**
 * Heuristic fallback when vision is unavailable (§1.3, tightened in round 3).
 * Gallery, SKU and description images all face the same checks: text/banner,
 * collage gutter, then a clean studio test. The product box is measured.
 * Unknowns are kept only when there is no clean alternative, and never as hero.
 */
export async function heuristicTriage(images, sharpFn) {
  const judged = [];
  for (const img of images) {
    if (!sharpFn || !img.buf) continue;
    try {
      judged.push(await judgeFallbackBuffer(img.buf, sharpFn, img));
    } catch { /* skip unreadable */ }
  }

  const cleanCount = judged.filter((r) => r.type === 'product_clean').length;
  const results = [];
  for (const row of judged) {
    if (row.type === 'other') {
      if (cleanCount > 0) continue;
      results.push({ ...row, type: 'detail', hero_score: 0, view: 'na', quality: 2, _unknown: true });
      continue;
    }
    results.push(row);
  }

  const heroCandidate = results
    .filter((r) => r.type === 'product_clean' && r.full_product_visible)
    .sort((a, b) => b.hero_score - a.hero_score)[0];
  if (heroCandidate) {
    heroCandidate.hero_score = Math.max(heroCandidate.hero_score, 8);
    if (heroCandidate.view === 'na' || heroCandidate.view === 'three_quarter') {
      heroCandidate.view = 'front';
    }
  }

  return { results, mode: 'heuristic' };
}

// Test-only exports
export const _test = { validateVisionResult, clampBox, IMAGE_TRIAGE_PROMPT, detectTextMarks, judgeFallbackBuffer };
