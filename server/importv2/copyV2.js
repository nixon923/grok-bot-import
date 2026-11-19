/**
 * Import v2 — Single-result copy prompt builder.
 *
 * Returns one title, one description (hook-first + bullets), one SEO title,
 * description_tone, 3 hooks in other tones. No multi-option path.
 * Uses Flash-Lite by default (§4 of IMPORT_V2_KEYWORDS_COPY.md).
 *
 * This is a new exported function in a new file; existing copy.js functions unchanged.
 */

import { applyMarketLanguage, titleCase, clip, sanitizeHtml, applySeoPattern, pickBrandName, collapseCopyWhitespace, geminiUrl, vertexUrl } from '../copy.js';
import { mintServiceAccountToken } from '../vertexAuth.js';
import { marketVocabGuide, languageName } from '../markets.js';

const TONES = ['Witty', 'Luxury', 'Persuasive', 'Emotional', 'Craftsmanship', 'Style', 'Comfort'];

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
  "size_chart": {"headers": ["Size","Bust"], "rows": [["S","96"]]},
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
      throw err;
    }
    return JSON.parse(raw);
  });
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

  const userParts = [{ text: supplierText }, ...imageParts];

  const data = await callV2Model({
    vertex,
    geminiPool,
    model: UNDERSTAND_MODEL,
    systemText: buildUnderstandSystem(learnRules),
    parts: userParts,
    temperature: 0.1,
  });

  const raw = JSON.parse(textFrom(data) || '{}');

  // Normalize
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
    size_chart: raw.size_chart || product.size_chart || null,
    size_chart_missing: Boolean(raw.size_chart_missing),
    confidence: Math.max(0, Math.min(1, Number(raw.confidence) || 0.7)),
    doubts,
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
export async function runWrite({ stage1, store, storeRules, brandName, learnRules = [], examples = [], toneStats = {}, houseRules = '', vertex, geminiPool }) {
  const { system, user } = buildV2CopyPrompt({
    product: stage1,
    store,
    storeRules,
    brandName,
    learnRules,
    examples,
    toneStats,
    houseRules,
  });

  const callArgs = { vertex, geminiPool, systemText: system, parts: [{ text: user }], temperature: 0.7 };

  let data;
  try {
    data = await callV2Model({ ...callArgs, model: WRITE_MODEL });
  } catch (liteErr) {
    // Retry once on Flash if Lite fails
    try {
      data = await callV2Model({ ...callArgs, model: UNDERSTAND_MODEL });
    } catch {
      throw liteErr;
    }
  }

  const result = parseV2CopyResult(textFrom(data), brandName);
  result.tokens_used = tokensFrom(data);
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
- Do NOT return seo_description, tags, or category.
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
export async function expandToneV2({ stage1, store, storeRules, tone, hint = '', vertex, geminiPool }) {
  const keyword = stage1?.keyword_phrase || '';
  const features = (stage1?.features || []).map((f) => f.name).join(', ') || 'none';
  const market = store?.market || 'US';
  const lang = storeRules?.language || store?.language || 'en';

  const systemText = `You write one Shopify product description. Return ONLY valid JSON.
OUTPUT JSON: { "description": "<full HTML description in the requested tone>" }
RULES:
- Write a full hook-first body in the specified tone: one opening paragraph + a bullet list.
- Use <p> and <ul><li> HTML.
- Never use: Luxury, Luxe, Premium, Elegant, Sophisticated, Elevate, Timeless, Chic, Versatile, emojis, em dashes.
- Language: ${lang}. Market: ${market}.`;

  const userText = `Tone: ${tone}
Product: ${keyword}
Features: ${features}
${hint ? `Extra instruction: ${hint}` : ''}

Write the full description in the ${tone} tone.`;

  const data = await callV2Model({
    vertex,
    geminiPool,
    model: WRITE_MODEL,
    systemText,
    parts: [{ text: userText }],
    temperature: 0.75,
  });

  const raw = JSON.parse(textFrom(data) || '{}');
  return sanitizeHtml(String(raw.description || ''));
}
