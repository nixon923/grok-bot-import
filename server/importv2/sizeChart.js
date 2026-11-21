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
function unwrapSizeChartRaw(html) {
  let s = String(html || '').trim();
  if (!s) return '';
  s = s.replace(/^```[a-z]*\s*/i, '').replace(/\s*```\s*$/i, '');
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') s = parsed;
      else s = s.slice(1, -1);
    } catch {
      s = s.slice(1, -1);
    }
  }
  if (s.includes('\\n') && !s.includes('\n')) {
    s = s.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t').replace(/\\"/g, '"');
  }
  if (s.startsWith('"') || s.startsWith('{')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') s = parsed;
    } catch { /* keep s */ }
  }
  return s;
}

export function sanitizeSizeChartHtml(html) {
  if (!html) return '';
  let out = unwrapSizeChartRaw(html);
  // Strip script and style blocks
  out = String(out)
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
export const SIZE_ORDER = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL', '4XL', '5XL'];
const SIZE_ALIASES = { '2XL': 'XXL', XXXL: '3XL' };

/**
 * Shift a clothing size label DOWN by `steps` (CN runs large vs Western).
 * M + 1 down = S, L + 2 down = XS, etc.
 * Returns the original label if not found in the order.
 */
export function shiftSizeDown(label, steps) {
  if (!steps || steps <= 0) return label;
  const upper = String(label).toUpperCase().trim();
  const idx = SIZE_ORDER.indexOf(SIZE_ALIASES[upper] || upper);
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
  const steps = payload.sizeShiftDown3 ? 3 : payload.sizeShiftDown2 ? 2 : payload.sizeShiftDown1 ? 1 : 0;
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

// Ported VERBATIM from the original software (server/prompts/listingManager.js:133-204). Do not edit.
// Size chart from image: convert size chart images (e.g. from Chinese suppliers) to clean HTML table
export const GEMINI_SIZE_CHART_FROM_IMAGE_PROMPT = `
This GPT converts size chart images—commonly from Chinese suppliers like the uploaded file—into accurate, clean, copyable HTML tables. It uses OCR to extract measurement data, identifies key dimensions (e.g., shoulder, chest/bust, length for tops; waist, hip, length for pants), converts centimeters to inches (1 inch = 2.54 cm), and formats results in a fixed HTML layout. Only the three most relevant measurements should be included in the table. Ignore extra notes like tolerances or weights. The HTML format must remain consistent, without extra explanations. The GPT is flexible across clothing types and ensures clarity and accuracy in both inch and cm values.

STRICT HTML FORMAT but flexible on measurements:

<h3>Size Chart</h3>
<table class="size-chart">
<thead>
<tr>
<th class="header">SIZE</th>
<th class="header">SHOULDER<br><span>(in / cm)</span></th>
<th class="header">CHEST<br><span>(in / cm)</span></th>
<th class="header">LENGTH<br><span>(in / cm)</span></th>
</tr>
</thead>
<tbody>
<tr>
<td class="label">S</td>
<td>22 / 57</td>
<td>43 / 108</td>
<td>24 / 62</td>
</tr>
<tr>
<td class="label">M</td>
<td>23 / 58</td>
<td>44 / 112</td>
<td>25 / 63</td>
</tr>
<tr>
<td class="label">L</td>
<td>23 / 59</td>
<td>46 / 116</td>
<td>25 / 64</td>
</tr>
</tbody>
</table>

Respond with ONLY the HTML above (adapt column headers to the three most relevant dimensions for the product, e.g. WAIST, HIP, LENGTH for pants). No markdown, no code fence, no explanation—only the raw HTML table.

{{ADDITIONAL_INSTRUCTIONS}}
`.trim();

/** Extra size-chart instruction when dock “1↓” remapped Asian letter sizes. */
export const SIZE_CHART_SHIFT_DOWN1_INSTRUCTION = `
ADDITIONAL: SIZE labels on this chart are supplier/Asian labels that must be shifted 1 size down for US listing. Remap SIZE column only (keep measurements on the same row): M→S, L→M, XL→L, XXL→XL, XXXL/3XL→XXL, 4XL→3XL, 5XL→4XL. Use 3XL not XXXL for remapped labels when applicable.
`.trim();

/** Extra size-chart instruction when dock “2↓” remapped Asian letter sizes. */
export const SIZE_CHART_SHIFT_DOWN2_INSTRUCTION = `
ADDITIONAL: SIZE labels on this chart are supplier/Asian labels that must be shifted 2 sizes down for US listing. Remap SIZE column only (keep measurements on the same row): M→XS, L→S, XL→M, XXL→L, XXXL/3XL→XL, 4XL→XXL, 5XL→3XL. Use 3XL not XXXL for the largest remapped label when applicable.
`.trim();

/**
 * Apply optional size-chart ADDITIONAL_INSTRUCTIONS (e.g. sizeShiftDown1 / sizeShiftDown2).
 * If both are set, prefer 1↓. If the template has no placeholder, append the extra text when present.
 */
export function applySizeChartAdditionalInstructions(promptText, { sizeShiftDown1, sizeShiftDown2 } = {}) {
  const extra = sizeShiftDown1
    ? SIZE_CHART_SHIFT_DOWN1_INSTRUCTION
    : sizeShiftDown2
      ? SIZE_CHART_SHIFT_DOWN2_INSTRUCTION
      : '';
  const text = String(promptText || '');
  if (text.includes('{{ADDITIONAL_INSTRUCTIONS}}')) {
    return text.replace(/\{\{ADDITIONAL_INSTRUCTIONS\}\}/g, extra).trim();
  }
  return extra ? `${text}\n\n${extra}`.trim() : text.trim();
}
