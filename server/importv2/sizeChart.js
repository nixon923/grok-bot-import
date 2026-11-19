/**
 * Clothing size chart utilities for Import v2.
 *
 * - Convert AI-extracted size_chart JSON → sanitized HTML table
 * - Apply sizeShiftDown1/2 to variant size labels (CN runs small vs Western)
 * - Detect if a clothing product needs a size chart and hasn't got one
 */

// Clothing department tags that should have a size chart
const CLOTHING_DEPT_TAGS = new Set([
  'CLOTHING', 'APPAREL', 'TOPS', 'DRESSES', 'BOTTOMS', 'PANTS', 'TROUSERS',
  'JEANS', 'SHORTS', 'JOGGERS', 'SKIRTS', 'SHIRTS', 'BLOUSES', 'TEES',
  'KNITS', 'HOODS', 'SETS', 'OUTERWEAR', 'SWIMWEAR', 'COATS', 'JACKETS',
]);

/**
 * Returns true if the product's tags indicate it's a clothing item that
 * typically needs a size chart.
 * @param {string[]} tags
 */
export function isClothingProduct(tags) {
  if (!Array.isArray(tags)) return false;
  for (const t of tags) {
    if (CLOTHING_DEPT_TAGS.has(String(t).toUpperCase())) return true;
  }
  return false;
}

// Allowed HTML attributes on size chart elements
const ALLOWED_ATTRS = new Set(['style', 'colspan', 'rowspan', 'align', 'valign', 'width']);
const ALLOWED_TAGS = new Set(['table', 'thead', 'tbody', 'tr', 'th', 'td', 'p', 'strong', 'div', 'br']);

/**
 * Sanitize a size chart HTML string to only allow safe tags/attributes.
 * Strips script, style, and event handlers. Safe for Shopify descriptionHtml.
 * @param {string} html
 * @returns {string}
 */
export function sanitizeSizeChartHtml(html) {
  if (!html) return '';
  // Strip script and style blocks
  let out = String(html)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
  // Strip event handlers (on*)
  out = out.replace(/\s+on\w+\s*=\s*(['"])[^'"]*\1/gi, '');
  out = out.replace(/\s+on\w+\s*=\s*[^\s>]*/gi, '');
  // Strip href javascript:
  out = out.replace(/href\s*=\s*(['"])javascript:[^'"]*\1/gi, '');
  // Strip disallowed tags (keep content)
  out = out.replace(/<\/?([a-z][a-z0-9]*)\b[^>]*>/gi, (match, tag) => {
    if (ALLOWED_TAGS.has(tag.toLowerCase())) return match;
    return ''; // strip tag but keep content
  });
  return out.trim();
}

/**
 * Convert an AI-extracted size_chart object to a sanitized HTML table string.
 * size_chart = { headers: string[], rows: string[][] }
 * Returns '' if the chart is missing or malformed.
 * @param {{ headers: string[], rows: string[][] }|null|undefined} chart
 * @returns {string}
 */
export function sizeChartToHtml(chart) {
  if (!chart || !Array.isArray(chart.headers) || !Array.isArray(chart.rows)) return '';
  if (!chart.headers.length || !chart.rows.length) return '';

  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const cell = (s, tag) => `<${tag} style="border:1px solid #ddd;padding:5px 10px;text-align:center">${esc(s)}</${tag}>`;

  const header = `<thead><tr style="background:#f4f4f4">${chart.headers.map((h) => cell(h, 'th')).join('')}</tr></thead>`;
  const body = `<tbody>${chart.rows.map((row) => `<tr>${row.map((c) => cell(c, 'td')).join('')}</tr>`).join('')}</tbody>`;

  return `<div class="size-chart" style="margin-top:16px"><p><strong>Size Guide</strong></p><table style="border-collapse:collapse;font-size:13px;width:100%">${header}${body}</table></div>`;
}

// Western clothing size order (small → large)
export const SIZE_ORDER = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '2XL', 'XXXL', '3XL', '4XL', '5XL'];

/**
 * Shift a clothing size label DOWN by `steps` (CN runs large vs Western).
 * M + 1 down = S, L + 2 down = XS, etc.
 * Returns the original label if not found in the order.
 */
export function shiftSizeDown(label, steps) {
  if (!steps || steps <= 0) return label;
  const upper = String(label).toUpperCase().trim();
  const idx = SIZE_ORDER.indexOf(upper);
  if (idx < 0) return label;
  const newIdx = Math.max(idx - steps, 0);
  const shifted = SIZE_ORDER[newIdx];
  return label === upper ? shifted : shifted.toLowerCase();
}

// Keep shiftSizeUp as an alias to avoid breaking any other callers
export { shiftSizeDown as shiftSizeUp };

/**
 * Apply sizeShiftDown flags from the plugin payload to a list of variant size labels.
 * sizeShiftDown1 = shift 1 step down (CN M → US S)
 * sizeShiftDown2 = shift 2 steps down (CN L → US S)
 * @param {string[]} sizeLabels
 * @param {{ sizeShiftDown1?: boolean, sizeShiftDown2?: boolean }} payload
 * @returns {string[]}
 */
export function applyShiftDown(sizeLabels, payload = {}) {
  const steps = payload.sizeShiftDown2 ? 2 : payload.sizeShiftDown1 ? 1 : 0;
  if (!steps) return sizeLabels;
  return sizeLabels.map((s) => shiftSizeDown(s, steps));
}

/**
 * Returns a doubt string if a clothing product is missing its size chart.
 * @param {string[]} tags
 * @param {boolean} sizeChartMissing - from stage1.size_chart_missing
 * @param {{ headers, rows }|null|undefined} sizeChart - from stage1.size_chart
 * @returns {string|null}
 */
export function clothingSizeChartDoubt(tags, sizeChartMissing, sizeChart) {
  if (!isClothingProduct(tags)) return null;
  if (sizeChart?.headers?.length && sizeChart?.rows?.length) return null;
  return 'no_size_chart_apparel';
}

export const GEMINI_SIZE_CHART_FROM_IMAGE_PROMPT = `You are reading a clothing size chart from an image.
Extract the size chart data and return ONLY valid JSON (no markdown).
Output: { "headers": ["Size", "Bust (cm)", ...], "rows": [["S", "88", ...], ...] }
Rules:
- Translate all column headers to English.
- Size column values: use Western size labels (XS, S, M, L, XL, XXL, 2XL) if present; otherwise keep as-is.
- Numeric measurements: strip units, keep numbers only in cells.
- If no size chart is visible in the image, output: { "not_found": true }`;

export const SIZE_CHART_SHIFT_DOWN1_INSTRUCTION = `The supplier's sizes run one size large vs Western sizing. The size labels in the chart have already been shifted: a label "M" in this chart corresponds to "S" for a Western buyer. Apply this 1-size shift when labelling variants.`;

export const SIZE_CHART_SHIFT_DOWN2_INSTRUCTION = `The supplier's sizes run two sizes large vs Western sizing. The size labels in the chart have already been shifted: a label "L" in this chart corresponds to "S" for a Western buyer. Apply this 2-size shift when labelling variants.`;

export function applySizeChartAdditionalInstructions(shiftDown1, shiftDown2) {
  if (shiftDown2) return SIZE_CHART_SHIFT_DOWN2_INSTRUCTION;
  if (shiftDown1) return SIZE_CHART_SHIFT_DOWN1_INSTRUCTION;
  return '';
}
