/**
 * Import v2 — Single-result copy prompt builder.
 *
 * Returns one title, one description (hook-first + bullets), one SEO title,
 * description_tone, 3 hooks in other tones. No multi-option path.
 * Uses Flash-Lite by default (§4 of IMPORT_V2_KEYWORDS_COPY.md).
 *
 * This is a new exported function in a new file; existing copy.js functions unchanged.
 */

import { applyMarketLanguage, titleCase, clip, sanitizeHtml, applySeoPattern, pickBrandName, collapseCopyWhitespace } from '../copy.js';
import { marketVocabGuide, languageName } from '../markets.js';

const TONES = ['Witty', 'Luxury', 'Persuasive', 'Emotional', 'Craftsmanship', 'Style', 'Comfort'];

/**
 * Build the v2 copy prompt for a single store.
 * @param {Object} params
 * @param {Object} params.product — Stage 1 output (features, keyword_phrase, category, variants, size_chart)
 * @param {Object} params.store — store record
 * @param {Object} params.storeRules — from store_rules table
 * @param {string} params.brandName — pre-picked from names.js
 * @param {Object[]} params.learnRules — active learn_rules for this store
 * @param {Object[]} params.examples — 3 nearest example_listings
 * @param {Object} params.toneStats — { tone: count } for this store+category
 * @param {string} params.houseRules — from houseRules.seed.md or settings
 * @returns {{ system: string, user: string }}
 */
export function buildV2CopyPrompt({
  product,
  store,
  storeRules,
  brandName,
  learnRules = [],
  examples = [],
  toneStats = {},
  houseRules = '',
}) {
  const lang = storeRules?.language || store.language || 'en';
  const market = store.market || 'US';
  const vocabGuide = marketVocabGuide(market);
  const langName = languageName(lang);

  // Tone preference line
  const toneLines = Object.entries(toneStats)
    .filter(([, count]) => count > 0)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 3)
    .map(([tone, count]) => `${tone} (${count})`)
    .join(', ');

  // Learn rules block (max 12, capped at ~600 tokens ≈ 2400 chars)
  const rulesBlock = learnRules
    .filter((r) => r.active)
    .sort((a, b) => (b.hits - a.hits) || (b.created_at || '').localeCompare(a.created_at || ''))
    .slice(0, 12)
    .map((r) => `- ${r.text}`)
    .join('\n')
    .slice(0, 2400);

  // Examples block (3 max)
  const examplesBlock = examples
    .slice(0, 3)
    .map((ex) => `Title: ${ex.title}\nSEO: ${ex.seo_title}${ex.keyword_phrase ? `\nKeywords: ${ex.keyword_phrase}` : ''}`)
    .join('\n---\n');

  const system = `You write one Shopify listing. Return ONLY valid JSON.

LANGUAGE: ${langName}
VOCABULARY: ${vocabGuide}

TONES: ${TONES.join(', ')}
${toneLines ? `Owner prefers: ${toneLines}` : ''}

BRAND NAME: ${brandName}
The title starts with this brand name. The SEO title does not contain it.

OUTPUT JSON:
{
  "title": "branded storefront name, Title Case, 3-8 words",
  "description": "one hook-first body paragraph + bullets as HTML",
  "description_tone": "one of: ${TONES.join(', ')}",
  "hooks": [
    {"tone": "...", "hook": "one-line opening in this tone"},
    {"tone": "...", "hook": "..."},
    {"tone": "...", "hook": "..."}
  ],
  "seo_title": "50-70 chars, Title Case, no brand/color/size",
  "keyword_phrase": "keyword phrase in ${langName}",
  "confidence": 0.0-1.0
}

RULES:
- One result only. No options array.
- description is a full hook-first body (the main paragraph + a bullet list). Include <p> and <ul><li> HTML.
- description_tone is the tone you judged best for this product.
- hooks is exactly 3 one-line openings in 3 OTHER tones (not the main description_tone). Keep hooks under 80 chars each.
- Do NOT return seo_description, tags, or category.
- Never use: Luxury, Luxe, Premium, Elegant, Sophisticated, Elevate, Timeless, Chic, Versatile, emojis, em dashes.
- No Shopify product tags.
${houseRules ? `\nHOUSE RULES:\n${houseRules}` : ''}
${rulesBlock ? `\nLEARNED RULES:\n${rulesBlock}` : ''}`;

  const user = `PRODUCT:
Category: ${product.category || 'unknown'}
Gender: ${product.gender || 'unknown'}
Keywords: ${product.keyword_phrase || product.keyword_title || ''}
Features: ${(product.verified_features || product.features || []).map((f) => `${f.name} (${f.evidence || 'text'})`).join(', ') || 'none listed'}
Variants: ${JSON.stringify(product.variants || [])}
${product.size_chart ? `Size chart: ${JSON.stringify(product.size_chart)}` : 'No size chart.'}

${examplesBlock ? `EXAMPLES (match this style, do not copy):\n${examplesBlock}` : ''}

Write for ${store.name} (${market}).`;

  return { system, user };
}

/**
 * Parse the v2 copy model response.
 * @param {string} text — raw model output
 * @param {string} brandName
 * @returns {Object}
 */
export function parseV2CopyResult(text, brandName = '') {
  const jsonMatch = String(text || '').match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error('No JSON found in copy response');

  const raw = JSON.parse(jsonMatch[0]);
  const title = clip(String(raw.title || ''), 80);
  const descHtml = sanitizeHtml(String(raw.description || ''));
  const seoTitle = clip(String(raw.seo_title || ''), 70);
  const tone = TONES.includes(raw.description_tone) ? raw.description_tone : 'Style';

  const hooks = (raw.hooks || [])
    .filter((h) => h && h.tone && h.hook)
    .slice(0, 3)
    .map((h) => ({
      tone: TONES.includes(h.tone) ? h.tone : h.tone,
      hook: clip(String(h.hook), 80),
    }));

  return {
    title,
    description_html: descHtml,
    description_tone: tone,
    hooks,
    seo_title: seoTitle,
    keyword_phrase: String(raw.keyword_phrase || ''),
    confidence: Math.max(0, Math.min(1, Number(raw.confidence) || 0.7)),
    brand_name: brandName,
  };
}

/**
 * Build a mock/stub v2 copy result when IMPORT_V2_MOCK=1.
 */
export function stubV2Copy({ product, store, brandName }) {
  const market = store.market || 'US';
  const keyword = product.keyword_phrase || product.keyword_title || 'Product';
  const title = clip(`${brandName} ${applyMarketLanguage(titleCase(keyword), market)}`, 80);
  const seoTitle = clip(applyMarketLanguage(titleCase(keyword), market), 70);

  return {
    source: 'mock',
    title,
    description_html: `<p>${title}.</p><ul><li>Quality construction</li><li>Comfortable fit</li><li>Versatile style</li></ul>`,
    description_tone: 'Craftsmanship',
    hooks: [
      { tone: 'Witty', hook: 'The one your wardrobe has been waiting for.' },
      { tone: 'Comfort', hook: 'Soft enough to forget you are wearing it.' },
      { tone: 'Style', hook: 'Pairs with everything already in your closet.' },
    ],
    seo_title: seoTitle,
    keyword_phrase: keyword,
    brand_name: brandName,
    confidence: 0.85,
    mock: true,
  };
}
