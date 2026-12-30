/**
 * Import v2 — Single-result copy prompt builder.
 *
 * Returns one title, one description (hook-first + bullets), one SEO title,
 * description_tone, 3 hooks in other tones. No multi-option path.
 * Uses Flash-Lite by default (§4 of IMPORT_V2_KEYWORDS_COPY.md).
 *
 * This is a new exported function in a new file; existing copy.js functions unchanged.
 */

import { applyMarketLanguage, titleCase, clip, sanitizeHtml, applySeoPattern, pickBrandName, collapseCopyWhitespace, fillTemplate, seoTitleBounds, shapeProductTitle, listingToCopy, geminiUrl, vertexUrl } from '../copy.js';
import { R77_DESCRIPTION_SPEC, R87_LENGTH_RULE, R87_LENGTH_MARKER, R98_BULLETS_MARKER, R98_BULLETS_RULE, appendIfMissing } from '../copyPromptUpgrades.js';
import { mintServiceAccountToken } from '../vertexAuth.js';
import { activeClaude, claudeAsGemini, safeClaudeError } from '../claude.js';
import { marketVocabGuide, languageName } from '../markets.js';
import { COPY_PROMPT_DEFAULTS } from '../pipelinePrompts.js';
import { generateBrandName } from './brandName.js';
import { translateKeywords, CN_COLOUR } from './locale.js';

/**
 * S15: Merge plugin keywords with existing keyword phrase (supplemental).
 * Plugin keywords are added to the base, not replacing it.
 */
function mergeKeywords(basePhrase, pluginKeywords) {
  const parts = [];
  if (basePhrase) parts.push(String(basePhrase).trim());
  for (const kw of pluginKeywords || []) {
    const trimmed = String(kw).trim();
    if (trimmed && !parts.some((p) => p.toLowerCase().includes(trimmed.toLowerCase()))) {
      parts.push(trimmed);
    }
  }
  return parts.join(', ');
}

/** Storefront description angles (S14 single-description listing). */
export const DESCRIPTION_ANGLES = ['Witty', 'Luxury', 'Persuasive', 'Emotional', 'Craftsmanship', 'Fashion', 'Comfort'];

const TONES = DESCRIPTION_ANGLES;

export function normalizeDescriptionAngle(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const key = s.toLowerCase().replace(/[^a-z]/g, '');
  const map = {
    witty: 'Witty', luxury: 'Luxury', persuasive: 'Persuasive', emotional: 'Emotional',
    craftsmanship: 'Craftsmanship', fashion: 'Fashion', style: 'Fashion', comfort: 'Comfort',
  };
  if (map[key]) return map[key];
  return DESCRIPTION_ANGLES.includes(s) ? s : '';
}

/**
 * Strip HTML tags, decode entities, collapse whitespace to get plain text length.
 * Used for description length measurement (GMC sweet spot: 500-1000 chars).
 */
export function descriptionPlainText(html) {
  if (!html) return '';
  return String(html)
    .replace(/<table\b[\s\S]*?<\/table>/gi, ' ') // size chart is not part of the description length
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/?(p|div|li|ul|ol|h[1-6])\b[^>]*>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

const DESC_MIN = 650;
const DESC_MAX = 950;
export const descDistance = (c) => (c < DESC_MIN ? DESC_MIN - c : c > DESC_MAX ? c - DESC_MAX : 0);

/** Correction prompt for a description outside 650-950 (one call, includes the current text). */
export function lengthCorrectionText(currentText, chars) {
  const ask = chars > DESC_MAX
    ? `Shorten the body and bullets only (keep the hook and the deciding-facts paragraph) so the plain text lands at 750-900 characters.`
    : `Add useful factual detail to the body so the plain text lands at 750-900 characters.`;
  return `Your description was ${chars} characters of plain text, outside the required 650-950. ${ask} Same structure, same facts, no size chart; return the full JSON again.\n\nCurrent description:\n${currentText}`;
}

// ---------------------------------------------------------------------------
// R87: transient-error retry for Stage 1 / Stage 2 model calls
// ---------------------------------------------------------------------------

export const STAGE_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];

export function isTransientModelError(err) {
  const status = Number(err?.status || err?.statusCode);
  if (status === 429 || status >= 500) return true;
  if (err?.name === 'AbortError' || err?.name === 'TimeoutError') return true;
  const msg = `${err?.code || ''} ${err?.message || ''}`;
  return /\b(429|5\d\d)\b|timed? ?out|timeout|aborted|fetch failed|network|socket|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|resource[\s_-]?exhausted|rate[\s_-]?limit|unavailable|overloaded/i.test(msg);
}

export function isMalformedJsonError(err) {
  return /No JSON found|JSON|Unexpected (token|end)|has no product_titles|not valid/i.test(String(err?.message || ''));
}

/**
 * Run a model step, retrying transient errors up to 3 times (2 s, 5 s, 10 s) and
 * malformed/missing JSON once. Throws an Error whose message names the step and try count.
 */
export async function withStageRetry(fn, { label = 'Model call', delaysMs = STAGE_RETRY_DELAYS_MS, sleepImpl } = {}) {
  const wait = sleepImpl || ((ms) => new Promise((r) => setTimeout(r, ms)));
  let transientUsed = 0;
  let jsonUsed = 0;
  let tries = 0;
  for (;;) {
    tries += 1;
    try {
      return await fn();
    } catch (err) {
      const transient = isTransientModelError(err);
      const malformed = !transient && isMalformedJsonError(err);
      if (transient && transientUsed < delaysMs.length) {
        await wait(delaysMs[transientUsed]);
        transientUsed += 1;
        continue;
      }
      if (malformed && jsonUsed < 1) {
        jsonUsed += 1;
        continue;
      }
      const detail = String(err?.message || 'error').replace(/key[^\s]*/gi, '[key]').slice(0, 120);
      const wrapped = new Error(`${label} failed: ${detail}${tries > 1 ? ` after ${tries} tries` : ''}`);
      wrapped.cause = err;
      throw wrapped;
    }
  }
}

function pickAngleFromStats(toneStats) {
  const ranked = Object.entries(toneStats || {})
    .filter(([, c]) => c > 0)
    .sort(([, a], [, b]) => b - a);
  if (!ranked.length) return 'Persuasive';
  return normalizeDescriptionAngle(ranked[0][0]) || 'Persuasive';
}

const UNDERSTAND_MODEL = 'gemini-2.5-flash';
const WRITE_MODEL = 'gemini-2.5-flash-lite';

const CATEGORY_IDS = [
  'women-dresses', 'women-tops', 'women-outerwear', 'women-bottoms', 'women-skirts', 'women-swimwear',
  'women-heels', 'women-sandals', 'women-flats', 'women-sneakers', 'women-boots', 'women-loafers',
  'women-bags-shoulder', 'women-bags-tote', 'women-bags-crossbody', 'women-bags-backpack', 'women-bags-clutch',
  'women-jewellery', 'women-belts', 'women-hats', 'women-scarves',
  'men-tops', 'men-bottoms', 'men-outerwear', 'men-sneakers', 'men-loafers', 'men-formal', 'men-boots',
  'men-sandals', 'men-bags', 'men-belts', 'men-watches', 'men-wallets', 'men-hats',
  'kids-shoes', 'kids-tops', 'kids-bottoms',
  'home-cushions', 'home-throws', 'home-decor',
  'unisex-other',
];

const UNDERSTAND_SYSTEM = `You analyze a supplier product listing and extract structured data for a Shopify import pipeline.
Reply with ONLY valid JSON. No markdown. No extra text.

CATEGORY IDS (use exactly one):
${CATEGORY_IDS.join(', ')}

OUTPUT JSON:
{
  "gender": "women|men|kids|unisex",
  "department": "clothing|shoes|bags|jewellery|accessories|home|other",
  "category": "<one id from the list above>",
  "features": [{"name": "string", "evidence": "image|text|inferred", "confidence": 0.0}],
  "keyword_phrase": "Title Case keyword phrase, e.g. Women's Quilted Puffer Jacket",
  "variants": [{"color": "English color name", "size": "size in target system"}],
  "size_chart_missing": false,
  "confidence": 0.0,
  "doubts": []
}

RULES:
- Translate all names to English.
- Inferred features (not stated in text, deduced from images) must have evidence "inferred" and confidence <= 0.85.
- If size_chart data is unavailable, set size_chart_missing: true and omit size_chart.
- doubts: at most 2 short one-tap question strings. Only when genuinely unclear.
- keyword_phrase: Western style, e.g. "Women's Fleece-Lined Quilted Hooded Puffer Jacket".`;

/** Format active learn_rules as a LEARNED RULES block (max 12, ~2400 chars). */
export function formatLearnedRulesBlock(learnRules = []) {
  const rulesBlock = (learnRules || [])
    .filter((r) => r.active)
    .sort((a, b) => (b.hits - a.hits) || (b.created_at || '').localeCompare(a.created_at || ''))
    .slice(0, 12)
    .map((r) => `- ${r.text}`)
    .join('\n')
    .slice(0, 2400);
  return rulesBlock ? `LEARNED RULES:\n${rulesBlock}` : '';
}

/** Understand system prompt, with optional LEARNED RULES from house/chat rules. */
export function buildUnderstandSystem(learnRules = []) {
  const block = formatLearnedRulesBlock(learnRules);
  return block ? `${UNDERSTAND_SYSTEM}\n\n${block}` : UNDERSTAND_SYSTEM;
}

/**
 * Call the model using Vertex first (same as existing app), then Gemini key pool.
 * @param {Object} params
 * @param {Object|null} params.vertex — from resolveVertex(db)
 * @param {Object|null} params.geminiPool — Gemini key pool (createGeminiPool())
 * @param {string} params.model — Gemini model id
 * @param {string} params.systemText — system instruction
 * @param {Array}  params.parts — user content parts [{text}|{inlineData}]
 * @param {number} [params.temperature]
 */
export async function callV2Model({ vertex, geminiPool, model, systemText, parts, temperature = 0.1 }) {
  const body = {
    systemInstruction: { parts: [{ text: systemText }] },
    contents: [{ role: 'user', parts }],
    generationConfig: { temperature, responseMimeType: 'application/json' },
  };

  // Try Vertex first — same priority as the existing copy.js callModel()
  if (vertex?.project && (vertex.apiKey || vertex.credentials)) {
    try {
      const url = vertexUrl({ project: vertex.project, location: vertex.location || 'us-central1', model });
      const headers = { 'Content-Type': 'application/json' };
      if (vertex.credentials) {
        const bearer = await mintServiceAccountToken(vertex.credentials);
        headers.Authorization = `Bearer ${bearer}`;
      } else {
        headers['x-goog-api-key'] = vertex.apiKey;
      }
      const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(90_000) });
      const raw = await response.text();
      if (!response.ok) {
        const err = new Error(`Vertex ${response.status}`);
        err.status = response.status;
        throw err;
      }
      return JSON.parse(raw);
    } catch (vertexErr) {
      if (vertexErr.status === 404 && model.includes('flash-lite')) {
        const fallbackModel = model.replace('flash-lite', 'flash');
        const url = vertexUrl({ project: vertex.project, location: vertex.location || 'us-central1', model: fallbackModel });
        const headers = { 'Content-Type': 'application/json' };
        if (vertex.credentials) {
          const bearer = await mintServiceAccountToken(vertex.credentials);
          headers.Authorization = `Bearer ${bearer}`;
        } else {
          headers['x-goog-api-key'] = vertex.apiKey;
        }
        const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(90_000) });
        const raw = await response.text();
        if (response.ok) return JSON.parse(raw);
      }
      // Fall through to Gemini pool only if one is configured
      if (!geminiPool) throw vertexErr;
    }
  }

  // Gemini key pool (round-robin, 429 failover)
  if (!geminiPool) throw new Error('No Vertex or Gemini keys configured for import v2.');
  return geminiPool.call(async (apiKey) => {
    const url = geminiUrl(model);
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    });
    const raw = await response.text();
    if (!response.ok) {
      const err = new Error(`Gemini ${response.status}`);
      err.status = response.status;
      if (response.status === 404 && model.includes('flash-lite')) {
        const fallbackModel = model.replace('flash-lite', 'flash');
        const retryUrl = geminiUrl(fallbackModel);
        const retryResp = await fetch(retryUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(90_000),
        });
        const retryRaw = await retryResp.text();
        if (retryResp.ok) return JSON.parse(retryRaw);
      }
      throw err;
    }
    return JSON.parse(raw);
  });
}

/**
 * Listing copy calls (understand, write, SEO, tone, option translation).
 * Claude first when the Settings toggle is on; otherwise, or if Claude fails,
 * the normal Vertex → Gemini path in callV2Model. The size chart read uses this too;
 * image-vision calls keep using callV2Model directly.
 */
export async function callCopyModel(args) {
  const claude = activeClaude();
  if (claude) {
    try {
      const data = await claudeAsGemini({ config: claude, systemText: args.systemText, parts: args.parts });
      console.log(`copy v2 Claude ${data.modelVersion} ${data.usageMetadata.totalTokenCount} tokens`);
      return data;
    } catch (error) {
      console.error(`copy v2 Claude failed, falling back: ${safeClaudeError(error)}`);
    }
  }
  return callV2Model(args);
}

function textFrom(data) {
  return (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
}

function tokensFrom(data) {
  const u = data?.usageMetadata;
  if (!u) return 0;
  return Number(u.totalTokenCount || 0) || (Number(u.promptTokenCount || 0) + Number(u.candidatesTokenCount || 0));
}

async function fetchImageBase64(url) {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(15_000),
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!response.ok) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    const type = response.headers.get('content-type') || 'image/jpeg';
    const mime = type.split(';')[0].trim() || 'image/jpeg';
    return { data: bytes.toString('base64'), mimeType: mime };
  } catch {
    return null;
  }
}

/**
 * Stage 1: Understand — gemini-2.5-flash, one call.
 * Uses Vertex first (same as the rest of the app), then Gemini key pool.
 *
 * @param {Object} params
 * @param {string[]} params.imageUrls — up to 3 image URLs (hero, detail, [size_chart])
 * @param {Object} params.product — scraped product payload
 * @param {Object} params.storeRules — store_rules row
 * @param {Object[]} params.examples — 3 nearest example_listings for same category
 * @param {Object[]} [params.learnRules] — active learn_rules (includes store_slug='*')
 * @param {Object|null} params.vertex — from resolveVertex(db)
 * @param {Object|null} params.geminiPool — Gemini key pool (createGeminiPool())
 * @returns {Promise<Object>} — Stage 1 JSON (category, features, keyword_phrase, variants, etc.)
 */
/** Stage 1 user text (supplier facts). Shared by Vertex and the Claude copy queue. */
export function buildUnderstandUser({ product = {}, storeRules, examples = [] }) {
  const sizeSystem = storeRules?.size_system || 'US';
  const examplesText = examples.slice(0, 3)
    .map((ex) => `Title: ${ex.title}${ex.keyword_phrase ? `\nKeywords: ${ex.keyword_phrase}` : ''}`)
    .join('\n---\n');

  const supplierText = [
    `Translated title: ${product.title_en || product.title || ''}`,
    product.attributes ? `Attributes: ${JSON.stringify(product.attributes)}` : '',
    product.material ? `Material: ${product.material}` : '',
    product.note ? `Seller note: ${product.note}` : '',
    product.size_chart_paste ? `Pasted size chart: ${product.size_chart_paste}` : '',
    product.size_chart ? `Size chart data: ${JSON.stringify(product.size_chart)}` : '',
    `Variants: ${JSON.stringify((product.variants || []).map((v) => v.name || v.sku_id))}`,
    `Size system: ${sizeSystem}`,
    examplesText ? `\nExamples (style reference):\n${examplesText}` : '',
  ].filter(Boolean).join('\n');

  return supplierText;
}

/** Normalize a Stage 1 JSON reply (Vertex or Claude) into the pipeline's stage1 shape. */
export function normalizeUnderstand(raw = {}, product = {}) {
  const category = CATEGORY_IDS.includes(raw.category) ? raw.category : 'unisex-other';
  const features = (raw.features || []).map((f) => ({
    name: String(f.name || '').trim(),
    evidence: ['image', 'text', 'inferred'].includes(f.evidence) ? f.evidence : 'text',
    confidence: Math.max(0, Math.min(1, Number(f.confidence) || 0.8)),
  })).filter((f) => f.name && !(f.evidence === 'inferred' && f.confidence < 0.6));

  const doubts = (raw.doubts || []).slice(0, 2).map(String).filter(Boolean);

  return {
    gender: ['women', 'men', 'kids', 'unisex'].includes(raw.gender) ? raw.gender : 'women',
    department: String(raw.department || 'clothing'),
    category,
    features,
    keyword_phrase: String(raw.keyword_phrase || product.title_en || product.title || ''),
    variants: raw.variants || [],
    size_chart: product.size_chart || null,
    size_chart_missing: Boolean(raw.size_chart_missing),
    confidence: Math.max(0, Math.min(1, Number(raw.confidence) || 0.7)),
    doubts,
  };
}

export async function runUnderstand({ imageUrls = [], product, storeRules, examples = [], learnRules = [], vertex, geminiPool }) {
  const sizeSystem = storeRules?.size_system || 'US';
  const imageParts = [];

  // Fetch up to 3 images
  for (const url of imageUrls.slice(0, 3)) {
    if (!url) continue;
    const img = await fetchImageBase64(url);
    if (img) imageParts.push({ inlineData: img });
    if (imageParts.length >= 3) break;
  }

  const supplierText = buildUnderstandUser({ product, storeRules, examples });

  const userParts = [{ text: supplierText }, ...imageParts];

  const data = await callCopyModel({
    vertex,
    geminiPool,
    model: UNDERSTAND_MODEL,
    systemText: buildUnderstandSystem(learnRules),
    parts: userParts,
    temperature: 0.1,
  });

  const raw = JSON.parse(textFrom(data) || '{}');
  return {
    ...normalizeUnderstand(raw, product),
    _images_sent: imageParts.length,
    tokens_used: tokensFrom(data),
  };
}

/**
 * Stage 2: Write — gemini-2.5-flash-lite, one call.
 * Uses Vertex first, then Gemini key pool. Retries on Flash if Lite fails.
 *
 * @param {Object} params
 * @param {Object} params.stage1 — output from runUnderstand
 * @param {Object} params.store — store record
 * @param {Object} params.storeRules — store_rules row
 * @param {string} params.brandName — pre-picked brand name
 * @param {Object[]} params.learnRules — active learn_rules
 * @param {Object[]} params.examples — 3 nearest example_listings
 * @param {Object} params.toneStats — { tone: count }
 * @param {string} params.houseRules — house rules text
 * @param {Object|null} params.vertex — from resolveVertex(db)
 * @param {Object|null} params.geminiPool — Gemini key pool (createGeminiPool())
 * @returns {Promise<Object>} — copy result
 */
export async function runWrite({ stage1, store, storeRules, brandName, payload, productType, learnRules = [], examples = [], toneStats = {}, houseRules = '', copyPrompts, vertex, geminiPool }) {
  const { system, user } = buildV2ListingPrompt({
    product: stage1,
    payload,
    store,
    storeRules,
    brandName,
    productType,
    learnRules,
    examples,
    toneStats,
    houseRules,
    copyPrompts,
  });

  const callArgs = { vertex, geminiPool, systemText: system, parts: [{ text: user }], temperature: 0.7 };

  let data;
  try {
    data = await callCopyModel({ ...callArgs, model: WRITE_MODEL });
  } catch (liteErr) {
    // Retry once on Flash if Lite fails
    try {
      data = await callCopyModel({ ...callArgs, model: UNDERSTAND_MODEL });
    } catch {
      throw liteErr;
    }
  }

  let result = parseListingResult(textFrom(data), brandName, toneStats);
  result.tokens_used = tokensFrom(data);
  result.product_type = productType;

  // R87 length guard: outside 650-950 -> one correction call (aim 750-900). Keep the closer result,
  // preferring one inside the window. The soft description_length warning still shows if it stays outside.
  const isMock = process.env.IMPORT_V2_MOCK === '1';
  let chars = descriptionPlainText(result.description_html).length;
  result.description_chars = chars;
  if (!isMock && descDistance(chars) > 0) {
    try {
      const retryData = await callCopyModel({
        ...callArgs,
        model: UNDERSTAND_MODEL,
        parts: [{ text: `${user}\n\n${lengthCorrectionText(descriptionPlainText(result.description_html), chars)}` }],
      });
      const retryResult = parseListingResult(textFrom(retryData), brandName, toneStats);
      const retryChars = descriptionPlainText(retryResult.description_html).length;
      if (descDistance(retryChars) < descDistance(chars)) {
        retryResult.tokens_used = (result.tokens_used || 0) + tokensFrom(retryData);
        retryResult.product_type = productType;
        retryResult.description_chars = retryChars;
        result = retryResult;
        chars = retryChars;
      }
    } catch { /* keep original */ }
  }
  result.description_chars = chars;
  return result;
}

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

  const rulesBlock = formatLearnedRulesBlock(learnRules);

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
- Do NOT return seo_description, gmc_description, tags, or category.
- Never use: Luxury, Luxe, Premium, Elegant, Sophisticated, Elevate, Timeless, Chic, Versatile, emojis, em dashes.
- No Shopify product tags.
${houseRules ? `\nHOUSE RULES:\n${houseRules}` : ''}
${rulesBlock ? `\n${rulesBlock}` : ''}`;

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

// ---------------------------------------------------------------------------
// Original listing prompt (§2 — LISTING_ALL_IN_ONE)
// ---------------------------------------------------------------------------

function copyPromptPair(copyPrompts, id) {
  const saved = copyPrompts?.[id];
  const fallback = COPY_PROMPT_DEFAULTS.find((row) => row.id === id);
  return {
    system: String(saved?.system_prompt || fallback?.system_prompt || ''),
    user: String(saved?.user_prompt || fallback?.user_prompt || ''),
  };
}

/**
 * Build the LISTING_ALL_IN_ONE prompt using the original templates.
 * Fills all placeholders, injects gendered brand examples, and respects DB overrides.
 */
export function buildV2ListingPrompt({
  product, payload, store, storeRules, brandName, productType,
  learnRules = [], examples = [], toneStats = {}, houseRules = '', copyPrompts,
}) {
  const lang = storeRules?.language || store?.language || 'en';
  const market = store?.market || 'US';
  const bounds = seoTitleBounds(product?.variants ? variantMap(product.variants) : {});

  // Variant summary
  const colours = [...new Set((product?.variants || []).map((v) => v.color || v.colour).filter(Boolean))];
  const sizes = [...new Set((product?.variants || []).map((v) => v.size).filter(Boolean))];
  const variantSummary = `Colours: ${colours.join(', ') || 'n/a'}. Sizes: ${sizes.join(', ') || 'n/a'}.`;

  // Custom instructions: learn rules + house rules + examples
  const learnBlock = formatLearnedRulesBlock(learnRules);
  const exBlock = examples.slice(0, 3).map((ex) =>
    `Title: ${ex.title}\nSEO: ${ex.seo_title}${ex.keyword_phrase ? `\nKeywords: ${ex.keyword_phrase}` : ''}`,
  ).join('\n---\n');
  const customParts = [learnBlock, houseRules, exBlock ? `EXAMPLES:\n${exBlock}` : ''].filter(Boolean);

  // Inject competitor title/description as inspiration for spy source (before building vars)
  const promptId = 'listing';
  if (payload?.source === 'spy' && (payload?.competitor_title || payload?.competitor_description)) {
    const lines = [];
    if (payload.competitor_title) lines.push(`Competitor title (inspiration, do not copy verbatim): ${payload.competitor_title}`);
    if (payload.competitor_description) {
      const desc = String(payload.competitor_description).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
      if (desc) lines.push(`Competitor description (inspiration): ${desc}`);
    }
    if (lines.length) customParts.push(lines.join('\n'));
  }

  const vars = {
    BRAND_NAME: brandName,
    TARGET_MARKET: market,
    LANGUAGE: languageName(lang),
    MARKET_VOCABULARY: marketVocabGuide(market),
    MIN_TITLE_CHARS: String(bounds.min),
    MAX_TITLE_CHARS: String(bounds.max),
    PRODUCT_TITLE: product?.keyword_phrase || product?.keyword_title || '',
    RAW_TITLE: payload?.title || '',
    TITLE_KEYWORDS: mergeKeywords(product?.keyword_phrase, payload?.titleKeywords),
    CATEGORY: productType || product?.category || '',
    TAGS: (payload?.tags || []).join(', '),
    MATERIAL: payload?.materialAttrs || '',
    KNOWN_ATTRIBUTES_JSON: JSON.stringify(product?.features || product?.verified_features || []),
    VARIANT_SUMMARY: variantSummary,
    CUSTOM_INSTRUCTIONS: customParts.join('\n') || 'None.',
  };

  const listing = copyPromptPair(copyPrompts, promptId);
  let systemText = fillTemplate(listing.system, vars);
  const userText = fillTemplate(listing.user, vars);

  // §2 gendered brand examples: replace the two example lines with gender-appropriate pool
  const gender = (payload?.tags || []).find((t) => /^(WOMEN|MEN)$/i.test(t))?.toLowerCase() || product?.gender || 'women';
  systemText = injectGenderedBrandExamples(systemText, gender);
  // R87: a prompt saved in the DB may predate the length rule; make sure the model always sees it.
  systemText = appendIfMissing(systemText, R87_LENGTH_MARKER, R87_LENGTH_RULE);
  // R98: bullets live only in the bullets array (never also inside description).
  systemText = appendIfMissing(systemText, R98_BULLETS_MARKER, R98_BULLETS_RULE);

  return { system: systemText, user: userText };
}

/**
 * Replace the Men: / Women: brand example lines in the system prompt with
 * 8 random names from the matching gender pool. Remove the opposite gender line.
 */
function injectGenderedBrandExamples(systemText, gender) {
  // Generate 8 fresh one-word brand examples for the matching gender
  const sample = [];
  for (let i = 0; i < 8; i++) {
    sample.push(generateBrandName({ gender: gender === 'men' ? 'men' : 'women', avoid: sample }));
  }
  const exampleLine = `  - ${gender === 'men' ? 'Men' : 'Women'}: ${sample.join(', ')} (one word).`;

  // Remove opposite gender line and replace matching line
  const lines = systemText.split('\n');
  const result = [];
  for (const line of lines) {
    if (gender === 'women' && /^\s+- Men:/.test(line)) continue; // drop men line
    if (gender === 'men' && /^\s+- Women:/.test(line)) continue; // drop women line
    if (/^\s+- Women:/.test(line) || /^\s+- Men:/.test(line)) {
      result.push(exampleLine);
    } else {
      result.push(line);
    }
  }
  return result.join('\n');
}

function variantMap(variants) {
  const map = {};
  for (const v of variants || []) {
    if (v.color) (map.Color ??= []).push(v.color);
    if (v.size) (map.Size ??= []).push(v.size);
  }
  return map;
}

// ---------------------------------------------------------------------------
// §2 description body HTML (original layout)
// ---------------------------------------------------------------------------

/**
 * Build description HTML from prose + bullets in the original format:
 * - Paragraphs split on blank lines, <br> for single newlines
 * - <ul> with <li>, no trailing periods on bullets
 * - Replace [BRAND] with brand name
 */
export function buildDescriptionBodyHtml(description, bullets, brandName) {
  const brand = (text) => String(text ?? '').replace(/\[BRAND\]/g, brandName || '');
  let prose = brand(description).trim();
  // R98: models sometimes also write the bullets inside `description` (plain
  // lines, "- " / "• " lines or an HTML list). Pull them out of the prose so the
  // product page shows exactly one list.
  const extracted = [];
  prose = prose.replace(/<(ul|ol)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _tag, inner) => {
    for (const li of inner.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) extracted.push(stripTags(li[1]));
    return '\n\n';
  });
  prose = prose.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner) => { extracted.push(stripTags(inner)); return '\n'; });
  prose = prose.replace(/<\/?div\b[^>]*>/gi, '\n');
  const given = (bullets || []).map((b) => cleanBullet(brand(b))).filter(Boolean);
  const givenKeys = new Set(given.map(bulletKey));
  const kept = [];
  for (const raw of prose.split('\n')) {
    const line = raw.trim();
    if (!line) { kept.push(''); continue; }
    if (BULLET_LINE_RE.test(line)) { extracted.push(line.replace(BULLET_LINE_RE, '')); continue; }
    if (givenKeys.has(bulletKey(line))) continue; // plain copy of a bullet
    kept.push(line);
  }
  // Split on blank lines first; then split single-newline runs into separate paragraphs
  // so hook and deciding-facts on adjacent lines become separate <p> tags.
  const blocks = kept.join('\n').split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const allParas = [];
  for (const block of blocks) {
    const lines = block.split(/\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      allParas.push(`<p>${line}</p>`);
    }
  }
  const paras = allParas.join('');

  const items = uniqueBullets(given.length ? given : extracted.map(cleanBullet).filter(Boolean));
  const list = items.length
    ? `<div style="text-align: left;"><ul style="display: inline-block; text-align: left;">${items.map((b) => `<li>${b}</li>`).join('')}</ul></div>`
    : '';

  return `${paras}${list}`;
}

const BULLET_LINE_RE = /^\s*(?:[-•*–—▪◦·]|\d{1,2}[.)])\s+/;

function stripTags(html) {
  return String(html || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

function cleanBullet(text) {
  return String(text || '').replace(BULLET_LINE_RE, '').replace(/\.+$/, '').trim();
}

/** Case- and punctuation-insensitive identity of a bullet. */
function bulletKey(text) {
  return stripTags(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function uniqueBullets(items) {
  const seen = new Set();
  return items.filter((b) => { const k = bulletKey(b); if (!k || seen.has(k)) return false; seen.add(k); return true; });
}

/**
 * R98: clean model-written description_html — one list only, no paragraph that
 * repeats a bullet, no "- " / "• " paragraphs next to a list, same layout as
 * buildDescriptionBodyHtml. `bullets` (optional) seed the list when the html has none.
 */
export function dedupeDescriptionHtml(html, bullets = []) {
  let body = String(html || '');
  const items = [];
  // Collect every list (with its optional left-align wrapper) and remove it.
  body = body.replace(/(<div\b[^>]*>\s*)?<(ul|ol)\b[^>]*>([\s\S]*?)<\/\2>(\s*<\/div>)?/gi, (_m, open, _tag, inner, close) => {
    for (const li of inner.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) items.push(li[1].trim());
    // Drop the wrapper only when both its ends are here; otherwise keep the tag that is.
    const keepOpen = open && !close ? open : '';
    const keepClose = close && !open ? close : '';
    return `${keepOpen}\u0000LIST\u0000${keepClose}`;
  });
  const fromParas = [];
  body = body.replace(/<p\b[^>]*>([\s\S]*?)<\/p>/gi, (m, inner) => {
    const text = stripTags(inner);
    if (BULLET_LINE_RE.test(text)) { fromParas.push(text.replace(BULLET_LINE_RE, '')); return ''; }
    return m;
  });
  const all = uniqueBullets([...items, ...fromParas, ...(items.length || fromParas.length ? [] : (bullets || []))]
    .map((b) => String(b).replace(BULLET_LINE_RE, '').replace(/\.+$/, '').trim()).filter(Boolean));
  const keys = new Set(all.map(bulletKey));
  body = body.replace(/<p\b[^>]*>([\s\S]*?)<\/p>/gi, (m, inner) => (keys.has(bulletKey(inner)) ? '' : m));
  const list = all.length
    ? `<div style="text-align: left;"><ul style="display: inline-block; text-align: left;">${all.map((b) => `<li>${b}</li>`).join('')}</ul></div>`
    : '';
  // The single list goes where the first list was (or at the end).
  let placed = false;
  body = body.replace(/\u0000LIST\u0000/g, () => (placed ? '' : ((placed = true), list)));
  if (!placed) body += list;
  return body;
}

// ---------------------------------------------------------------------------
// Parse listing result (original format)
// ---------------------------------------------------------------------------

function parseListingTitlesSeo(raw, brandName) {
  const titles = (raw.product_titles || []).map((t) => clip(String(t || ''), 80)).filter(Boolean);
  if (!titles.length) throw new Error('Listing JSON has no product_titles');
  const title = shapeProductTitle(titles[0], brandName);
  const seoTitles = (raw.seo_titles || []).map((t) => clip(String(t || ''), 150)).filter(Boolean);
  const seoBestIndex = Number(raw.seo_best_index) || 0;
  const seoTitle = seoTitles[seoBestIndex] || seoTitles[0] || '';
  const brandSuggestions = (raw.brand_suggestions || []).map((b) => String(b)).filter(Boolean);
  const confidence = Math.max(0, Math.min(1, Number(raw.seo_best_score || 0.7) / 100 || 0.7));
  return {
    title, titles, seoTitles, seoBestIndex, seoTitle, brandSuggestions, confidence,
  };
}

/**
 * Parse listing JSON: S14 single description + gmc, or legacy six description options.
 */
export function parseListingResult(text, brandName, toneStats = {}) {
  const jsonMatch = String(text || '').match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error('No JSON found in listing response');
  const raw = JSON.parse(jsonMatch[0]);
  const base = parseListingTitlesSeo(raw, brandName);

  const legacyList = Array.isArray(raw.descriptions) ? raw.descriptions : [];
  const useLegacy = legacyList.length > 1
    || (legacyList.length === 1 && legacyList[0]?.label && raw.description === undefined);

  if (useLegacy) {
    const descriptions = legacyList.slice(0, 6);
    const descriptionOptions = descriptions.map((d) => ({
      label: String(d?.label || ''),
      description: String(d?.description || ''),
      bullets: (d?.bullets || []).map((b) => String(b).slice(0, 90)).slice(0, 6),
    }));
    const preferredTone = pickAngleFromStats(toneStats);
    const chosenDesc = descriptions.find((d) => d?.label === preferredTone)
      || descriptions.find((d) => normalizeDescriptionAngle(d?.label) === preferredTone)
      || descriptions[0]
      || {};
    const angle = normalizeDescriptionAngle(chosenDesc.label) || preferredTone;
    const descHtml = buildDescriptionBodyHtml(chosenDesc.description, chosenDesc.bullets, brandName);
    return {
      title: base.title,
      description_html: descHtml,
      description_tone: angle,
      description_angle: angle,
      title_options: base.titles,
      description_options: descriptionOptions,
      seo_title: base.seoTitle,
      seo_titles: base.seoTitles,
      seo_best_index: base.seoBestIndex,
      keyword_phrase: String(raw.keyword_phrase || base.titles[0] || ''),
      confidence: base.confidence,
      brand_name: brandName,
      brand_suggestions: base.brandSuggestions,
    };
  }

  const angle = normalizeDescriptionAngle(raw.description_angle) || pickAngleFromStats(toneStats);
  const bullets = (raw.bullets || []).map((b) => String(b).slice(0, 90)).slice(0, 6);
  const descHtml = sanitizeHtml(
    raw.description_html
      ? dedupeDescriptionHtml(String(raw.description_html).replace(/\[BRAND\]/g, brandName || ''), bullets)
      : buildDescriptionBodyHtml(raw.description, bullets, brandName),
  );

  return {
    title: base.title,
    description_html: descHtml,
    description_tone: angle,
    description_angle: angle,
    title_options: base.titles,
    description_options: [],
    seo_title: base.seoTitle,
    seo_titles: base.seoTitles,
    seo_best_index: base.seoBestIndex,
    keyword_phrase: String(raw.keyword_phrase || base.titles[0] || ''),
    confidence: base.confidence,
    brand_name: brandName,
    brand_suggestions: base.brandSuggestions,
  };
}

// ---------------------------------------------------------------------------
// §6 — SEO title (separate call + validator)
// ---------------------------------------------------------------------------

/**
 * Run the SEO_TITLE_SIMPLE call after the listing call.
 * Returns the best SEO title string.
 */
export async function runSeoTitle({
  stage1, payload, store, storeRules, brandName, productType,
  listingResult, vertex, geminiPool, copyPrompts, failedNote,
}) {
  const seo = copyPromptPair(copyPrompts, 'seo');
  const lang = storeRules?.language || store?.language || 'en';
  const market = store?.market || 'US';

  // S15: merge plugin keywords with stage1 keyword phrase (supplemental, not replacement)
  const rawPluginKeywords = payload?.titleKeywords || [];
  const enKeywords = translateKeywords(rawPluginKeywords);
  // Add stage1 keyword phrase tokens as base keywords (plugin supplements these)
  const basePhrase = stage1?.keyword_phrase || '';
  if (basePhrase && !enKeywords.some((k) => basePhrase.toLowerCase().includes(k.toLowerCase()))) {
    enKeywords.unshift(basePhrase);
  }

  // Add "Winter" if any variant colour contains 加绒 or fleece
  const variants = stage1?.variants || [];
  const hasFleece = variants.some((v) => /加绒|fleece/i.test(v.color || v.rawColor || ''));
  if (hasFleece && !enKeywords.some((k) => /winter/i.test(k))) {
    enKeywords.push('Winter');
  }

  const colours = [...new Set(variants.map((v) => v.color).filter(Boolean))];
  const sizes = [...new Set(variants.map((v) => v.size).filter(Boolean))];

  const vars = {
    STORE_BRAND: store?.name || '',
    PRODUCT_TITLE: listingResult?.title || stage1?.keyword_phrase || '',
    RAW_TITLE: payload?.title || '',
    TITLE_KEYWORDS_JSON: JSON.stringify(enKeywords),
    CATEGORY_GUESS: productType || stage1?.category || '',
    SUPPLIER_CATEGORY: stage1?.category || '',
    KNOWN_ATTRIBUTES_JSON: JSON.stringify(stage1?.features || []),
    VARIANT_SUMMARY: `Colours: ${colours.join(', ') || 'n/a'}. Sizes: ${sizes.join(', ') || 'n/a'}.`,
    ECONOMICS_JSON: '{}',
    IMPORT_BRAIN_JSON: '{}',
    CUSTOM_INSTRUCTIONS: '',
  };

  const systemText = fillTemplate(seo.system, vars);
  let userText = fillTemplate(seo.user, vars);
  if (failedNote) {
    userText += `\n\nPrevious attempt failed these lint rules — please fix: ${failedNote}`;
  }

  const data = await callCopyModel({
    vertex, geminiPool,
    model: UNDERSTAND_MODEL,
    systemText,
    parts: [{ text: userText }],
    temperature: 0.3,
  });

  const json = JSON.parse(textFrom(data) || '{}');
  const candidates = Array.isArray(json.candidates) ? json.candidates : [];
  const picked = candidates.find((c) => c?.id === json.recommended_candidate_id) || candidates[0] || {};
  return {
    seo_title: clip(String(picked.seo_title || ''), 150),
    candidates,
    _recommended_id: json.recommended_candidate_id,
    tokens_used: tokensFrom(data),
  };
}

// ---------------------------------------------------------------------------
// SEO title validator (code, not AI)
// ---------------------------------------------------------------------------

// All English colour words we know about (from CN_COLOUR values + EN cleanup)
const ALL_COLOUR_WORDS = new Set([
  ...Object.values(CN_COLOUR).map((v) => v.toLowerCase()),
  'black', 'white', 'red', 'blue', 'green', 'yellow', 'pink', 'purple',
  'orange', 'brown', 'grey', 'gray', 'beige', 'navy', 'olive', 'cream',
  'ivory', 'teal', 'coral', 'mint', 'mauve', 'sage', 'gold', 'silver',
  'champagne', 'nude', 'clear', 'multicolor', 'wine', 'burgundy', 'rose',
  'blush', 'charcoal', 'camel', 'khaki', 'apricot', 'coffee', 'espresso',
  'forest', 'sky blue', 'royal blue', 'light grey', 'fleece-lined',
]);

const SIZE_TOKENS = /\b(XS|S|M|L|XL|XXL|2XL|3XL|4XL|5XL|\d{1,2}(\.\d)?)\b/i;

/**
 * Validate an SEO title. Returns { valid: true } or { valid: false, reason: string }.
 */
export function validateSeoTitle(seoTitle, { gender, brandName, variantColours = [], variantSizes = [] } = {}) {
  const title = String(seoTitle || '').trim();

  // Length check
  if (title.length < 90) return { valid: false, reason: `too_short (${title.length} chars, min 90)` };
  if (title.length > 150) return { valid: false, reason: `too_long (${title.length} chars, max 150)` };

  // Gendered prefix for apparel/shoes
  const genderPrefix = /^(Women's|Men's|Kids'|Unisex)\b/i;
  if (gender && !genderPrefix.test(title)) {
    return { valid: false, reason: 'missing_gender_prefix' };
  }

  // No colour words from variants
  const titleLower = title.toLowerCase();
  for (const colour of variantColours) {
    const cLower = colour.toLowerCase();
    if (cLower && titleLower.includes(cLower)) {
      return { valid: false, reason: `contains_colour: ${colour}` };
    }
  }
  // Also check common colour words
  for (const cw of ALL_COLOUR_WORDS) {
    const re = new RegExp(`\\b${cw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    if (re.test(title)) {
      return { valid: false, reason: `contains_colour_word: ${cw}` };
    }
  }

  // No size tokens
  for (const size of variantSizes) {
    const sLower = String(size).toLowerCase();
    if (sLower && new RegExp(`\\b${sLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(title)) {
      return { valid: false, reason: `contains_size: ${size}` };
    }
  }

  // No brand (use case-insensitive includes since \b fails with accented chars)
  if (brandName && titleLower.includes(brandName.toLowerCase())) {
    return { valid: false, reason: 'contains_brand' };
  }

  // No polyester
  if (/\bpolyester\b/i.test(title)) {
    return { valid: false, reason: 'contains_polyester' };
  }

  return { valid: true };
}

/**
 * Parse the v2 copy model response (old single-result format, kept for expandToneV2).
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
  const kw = applyMarketLanguage(titleCase(keyword), market);

  // Build a ~700 char description in R77 structure: hook, deciding facts, body, bullets
  const descriptionHtml = `<p>The essential layer you will reach for every day.</p>`
    + `<p>This ${kw} combines quality construction with a comfortable, flattering fit designed for everyday wear. `
    + `Made from durable materials that hold their shape through repeated use and washing.</p>`
    + `<p>Whether you are running errands or meeting friends for coffee, this piece works effortlessly with your existing wardrobe. `
    + `The relaxed cut sits well on a range of body types without feeling oversized, and the neutral styling pairs with jeans, `
    + `chinos or smarter trousers depending on the occasion. A no-fuss addition that earns its spot in your weekly rotation.</p>`
    + `<div style="text-align: left;"><ul style="display: inline-block; text-align: left;">`
    + `<li>Quality construction throughout</li>`
    + `<li>Comfortable relaxed fit</li>`
    + `<li>Easy layering for all seasons</li>`
    + `<li>Durable everyday materials</li>`
    + `<li>Machine washable</li></ul></div>`;

  return {
    source: 'mock',
    title,
    description_html: descriptionHtml,
    description_tone: 'Craftsmanship',
    description_angle: 'Craftsmanship',
    seo_title: seoTitle,
    keyword_phrase: keyword,
    brand_name: brandName,
    confidence: 0.85,
    mock: true,
  };
}

/**
 * Expand a single tone hook into a full description.
 * One focused Flash-Lite call. Used by regen.js.
 *
 * @param {Object} params
 * @param {Object} params.stage1 — stage1 output (category, keyword_phrase, features, variants)
 * @param {Object} params.store — store record
 * @param {Object} params.storeRules — store_rules row
 * @param {string} params.tone — e.g. 'Witty'
 * @param {string} [params.hint]
 * @param {Object|null} params.vertex
 * @param {Object|null} params.geminiPool
 * @returns {Promise<string>} — description HTML
 */
export async function expandToneV2({
  stage1, store, storeRules, tone, brandName = '', hint = '',
  payload, copy, vertex, geminiPool,
}) {
  const keyword = stage1?.keyword_phrase || '';
  const features = (stage1?.features || []).map((f) => f.name).join(', ') || 'none';
  const market = store?.market || 'US';
  const lang = storeRules?.language || store?.language || 'en';
  const angle = normalizeDescriptionAngle(tone) || 'Persuasive';
  const title = copy?.title || payload?.title || '';
  const tags = (payload?.tags || []).join(', ');
  const category = copy?.product_type || stage1?.category || '';
  const material = payload?.materialAttrs || '';
  const variants = JSON.stringify(stage1?.variants || []);
  const currentDesc = descriptionPlainText(copy?.description_html || '');
  const vocabGuide = marketVocabGuide(market);

  const systemText = `You write one Shopify product-page description. Return ONLY valid JSON.
OUTPUT JSON: { "description": "hook, deciding-facts, body prose", "bullets": ["","","","",""] }
RULES:
- Write in the ${angle} angle only.
${R77_DESCRIPTION_SPEC}
- ${R98_BULLETS_RULE}
- [BRAND] at most once if needed (not the real brand name).
- Do NOT return gmc_description or change the title.
- Never use: Luxury, Luxe, Premium, Elegant, Sophisticated, Silhouette, Elevate, Timeless, Chic, Versatile, emojis, em dashes. Say shape / cut / fit instead.
- Language: ${languageName(lang)}. Market: ${market}. Vocabulary: ${vocabGuide}.`;

  const userText = `Angle: ${angle}
Title: ${title}
Product: ${keyword}
Category/tags: ${category} / ${tags}
Material: ${material}
Features: ${features}
Variants: ${variants}
Current description (use only facts present here or in the features; change the angle and voice, not the facts): ${currentDesc}
${hint ? `Extra instruction: ${hint}` : ''}

Write description + bullets in the ${angle} angle. 650-950 plain-text characters.`;

  let data = await callCopyModel({
    vertex,
    geminiPool,
    model: WRITE_MODEL,
    systemText,
    parts: [{ text: userText }],
    temperature: 0.75,
  });

  let jsonMatch = String(textFrom(data) || '').match(/\{[\s\S]*\}/);
  let raw = jsonMatch ? JSON.parse(jsonMatch[0]) : {};
  let html = buildDescriptionBodyHtml(raw.description, raw.bullets, brandName);
  let chars = descriptionPlainText(html).length;

  // R87 length guard: one correction call if outside 650-950; keep the closer result.
  if (descDistance(chars) > 0) {
    try {
      const retryData = await callCopyModel({
        vertex, geminiPool,
        model: UNDERSTAND_MODEL,
        systemText,
        parts: [{ text: `${userText}\n\n${lengthCorrectionText(descriptionPlainText(html), chars)}` }],
        temperature: 0.7,
      });
      const retryMatch = String(textFrom(retryData) || '').match(/\{[\s\S]*\}/);
      if (retryMatch) {
        const retryRaw = JSON.parse(retryMatch[0]);
        const retryHtml = buildDescriptionBodyHtml(retryRaw.description, retryRaw.bullets, brandName);
        const retryChars = descriptionPlainText(retryHtml).length;
        if (descDistance(retryChars) < descDistance(chars)) {
          html = retryHtml;
          chars = retryChars;
        }
      }
    } catch { /* keep original */ }
  }

  return html;
}

/** Regenerate description HTML only at a chosen angle (no full listing call). */
export async function regenDescriptionAtAngle(params) {
  const angle = normalizeDescriptionAngle(params.angle) || 'Persuasive';
  const description_html = await expandToneV2({ ...params, tone: angle });
  return { description_html, description_angle: angle, description_tone: angle };
}

/**
 * R93 — one tiny model call for option labels/values the dictionary did not know.
 * Never throws: on any model error it returns null and the deterministic result stands.
 * @returns {Promise<{labels: Object, values: Object}|null>}
 */
export async function translateUnresolvedOptions({ labels = [], values = [], targetLang = 'en', vertex, geminiPool, callModel = callCopyModel } = {}) {
  const wantLabels = [...new Set(labels.map((s) => String(s).trim()).filter(Boolean))].slice(0, 10);
  const wantValues = [...new Set(values.map((s) => String(s).trim()).filter(Boolean))].slice(0, 40);
  if (!wantLabels.length && !wantValues.length) return null;
  const language = languageName(targetLang);
  const systemText = `Translate these Shopify product option labels and values into ${language}. Every word a shopper reads must be in ${language}: colour names (e.g. Blue, Navy Stripe, Haze Blue), patterns, garment pieces (Top, Set, Pants), styles and age or fit words. Use the short, natural word a ${language} fashion store would show. Chinese text is translated too. Keep any text already natural in ${language} unchanged. Keep size codes (S, M, L, XL, 38, US 8), numbers and units unchanged. Never merge two different values into the same word. Return ONLY JSON: { "labels": { "<input>": "<translation>" }, "values": { "<input>": "<translation>" } }.`;
  try {
    const data = await callModel({
      vertex,
      geminiPool,
      model: WRITE_MODEL,
      systemText,
      parts: [{ text: JSON.stringify({ labels: wantLabels, values: wantValues }) }],
      temperature: 0,
    });
    const parsed = JSON.parse(textFrom(data) || '{}');
    const clean = (obj, wanted) => Object.fromEntries(
      Object.entries(obj && typeof obj === 'object' ? obj : {})
        .filter(([from, to]) => wanted.includes(from) && typeof to === 'string' && to.trim())
        .map(([from, to]) => [from, to.trim()]),
    );
    return { labels: clean(parsed.labels, wantLabels), values: clean(parsed.values, wantValues) };
  } catch {
    return null;
  }
}
