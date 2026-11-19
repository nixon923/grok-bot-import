/**
 * Import v2 — Image vision triage (§4).
 * One cheap Gemini call per product, covering ≤ 24 survivors.
 * Fallback: heuristic mode when no key or call fails.
 */

import { callV2Model } from './copyV2.js';

const VISION_MODEL = 'gemini-2.5-flash-lite';
const MAX_VISION_IMAGES = 24;
const THUMBNAIL_SIZE = 384;
const THUMBNAIL_QUALITY = 70;

/** Types that vision returns. */
const VALID_TYPES = new Set([
  'hero', 'on_model', 'flat_lay', 'detail', 'lifestyle',
  'size_chart', 'text_banner', 'collage', 'packaging', 'swatch', 'other',
]);
const VALID_VIEWS = new Set([
  'front', 'side', 'back', 'top', 'sole', 'three_quarter', 'detail', 'na',
]);
const VALID_BACKGROUNDS = new Set([
  'clean_white', 'clean_plain', 'busy', 'outdoor', 'studio',
]);

export const IMAGE_TRIAGE_PROMPT = `You are an expert product photographer evaluating supplier images for a premium DTC brand.

For each numbered image (#0, #1, …), return a JSON object:
{
  "i": 0,
  "type": "hero|on_model|flat_lay|detail|lifestyle|size_chart|text_banner|collage|packaging|swatch|other",
  "chinese_text": true/false,
  "any_text": true/false,
  "text_box": [x, y, w, h] or null,
  "watermark": false,
  "other_brand_logo": false,
  "product_box": [x, y, w, h],
  "full_product_visible": true/false,
  "view": "front|side|back|top|sole|three_quarter|detail|na",
  "colour": "English colour name or null",
  "lining_visible": false,
  "background": "clean_white|clean_plain|busy|outdoor|studio",
  "hero_score": 0-10,
  "quality": 1-5
}

Boxes are [x, y, w, h] as fractions 0–1 of image dimensions. x,y is the top-left corner.

RULES:
- type: what the image primarily shows. "hero" = clean product shot suitable as main image. "size_chart" = measurement table.
- chinese_text: true if ANY Chinese/CJK characters visible
- text_box: bounding box of the largest text region (Chinese, watermark, promo overlay). null if no text.
- watermark: true if supplier/marketplace watermarks visible
- other_brand_logo: true if another brand's logo is visible (not the product's own brand)
- product_box: tight bounding box around the product only
- full_product_visible: false if any part of the product is cut off at the edge
- view: viewing angle of the product
- colour: match to one of the provided colour names, or null if unclear
- hero_score: 0–10, how suitable as the main/hero image (clean bg, full product, front view, no text = high)
- quality: 1–5, overall image quality (sharpness, lighting, composition)

Return ONLY a JSON array of objects, one per image. No markdown.`;

/**
 * Create a 384px JPEG thumbnail for vision input.
 * @param {Buffer} buf
 * @param {Function} sharpFn
 * @returns {Promise<{ data: string, mimeType: string }>}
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
 * @param {Object} params
 * @param {{ id: string, buf: Buffer }[]} params.images - up to 24 images
 * @param {string} params.title - product title
 * @param {string} params.gender - women/men/unisex
 * @param {string} params.department - shoes/clothing/bags/etc
 * @param {string[]} params.colours - English colour names
 * @param {Function} params.sharpFn
 * @param {Object} params.vertex
 * @param {Object} params.geminiPool
 * @returns {Promise<{ results: Object[], tokensUsed: number, costUsd: number }>}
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
  const tokensUsed = data?.usageMetadata?.totalTokenCount || 0;
  // Flash-Lite: ~$0.00001875/1K input, ~$0.000075/1K output tokens
  const costUsd = tokensUsed * 0.0000375 / 1000;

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
 * Validate a single vision result object. Clamp boxes, default missing fields.
 * @param {Object} r
 * @param {number} maxIndex
 * @returns {Object|null}
 */
function validateVisionResult(r, maxIndex) {
  if (!r || typeof r !== 'object') return null;
  const i = Number(r.i);
  if (!Number.isFinite(i) || i < 0 || i >= maxIndex) return null;

  return {
    i,
    type: VALID_TYPES.has(r.type) ? r.type : 'other',
    chinese_text: Boolean(r.chinese_text),
    any_text: Boolean(r.any_text),
    text_box: clampBox(r.text_box),
    watermark: Boolean(r.watermark),
    other_brand_logo: Boolean(r.other_brand_logo),
    product_box: clampBox(r.product_box) || [0.05, 0.05, 0.9, 0.9],
    full_product_visible: r.full_product_visible !== false,
    view: VALID_VIEWS.has(r.view) ? r.view : 'na',
    colour: typeof r.colour === 'string' ? r.colour : null,
    lining_visible: Boolean(r.lining_visible),
    background: VALID_BACKGROUNDS.has(r.background) ? r.background : 'busy',
    hero_score: clamp(Number(r.hero_score) || 0, 0, 10),
    quality: clamp(Number(r.quality) || 3, 1, 5),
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

/**
 * Heuristic fallback when vision is unavailable.
 * Gallery[0] = hero, SKU images = swatch, rest = detail.
 * Description images are dropped entirely.
 *
 * @param {{ id: string, source: string, sourceIndex: number }[]} images
 * @returns {{ results: Object[], mode: 'heuristic' }}
 */
export function heuristicTriage(images) {
  const results = [];

  for (const img of images) {
    if (img.source === 'description') continue; // drop all description images in heuristic mode

    const isFirst = img.source === 'gallery' && img.sourceIndex === 0;
    const isSku = img.source === 'sku';

    results.push({
      id: img.id,
      i: 0,
      type: isFirst ? 'hero' : isSku ? 'swatch' : 'detail',
      chinese_text: false,
      any_text: false,
      text_box: null,
      watermark: false,
      other_brand_logo: false,
      product_box: [0.05, 0.05, 0.9, 0.9],
      full_product_visible: true,
      view: isFirst ? 'front' : 'na',
      colour: img.colourKey || null,
      lining_visible: false,
      background: 'clean_white',
      hero_score: isFirst ? 7 : isSku ? 3 : 5,
      quality: 3,
    });
  }

  return { results, mode: 'heuristic' };
}

// Test-only exports
export const _test = { validateVisionResult, clampBox, IMAGE_TRIAGE_PROMPT };
