import { matchBrandContext } from './brandProfiles.js';
import { withVertexGate } from './vertexGate.js';
import { mintServiceAccountToken } from './vertexAuth.js';
import { activeClaude, claudeGenerate, safeClaudeError } from './claude.js';
import { languageName, marketVocabGuide } from './markets.js';
import { poolForPath } from './names.js';
import { COPY_PROMPT_DEFAULTS } from './pipelinePrompts.js';
import { postProcessCopy } from './copyPostProcess.js';

const RULES = {
  UK: [
    [/crewneck sweater/gi, 'crewneck jumper'],
    [/hooded sweatshirt/gi, 'hoodie'],
    [/\bsweaters\b/gi, 'jumpers'],
    [/\bsweater\b/gi, 'jumper'],
    [/\bpants\b/gi, 'trousers'],
    [/\bsneakers\b/gi, 'trainers'],
    [/\bsneaker\b/gi, 'trainer'],
    [/\bfall\b/gi, 'autumn'],
    [/\bgray\b/gi, 'grey'],
    [/\bcolors\b/gi, 'colours'],
    [/\bcolor\b/gi, 'colour'],
    [/\bzipper\b/gi, 'zip'],
  ],
  DE: [
    [
      /women's fleeced hooded cinched waterproof winter jacket/gi,
      'Gefütterte wasserdichte Damen-Winterjacke mit Kapuze und Taillenzug',
    ],
    [/women's wool blend crewneck sweater/gi, 'Damen-Pullover aus Wollmix mit Rundhals'],
    [/stonewashed linen cushion cover/gi, 'Stonewashed Leinen-Kissenhülle'],
    [/cushion cover/gi, 'Kissenhülle'],
    [/crewneck sweater/gi, 'Rundhals-Pullover'],
    [/winter jacket/gi, 'Winterjacke'],
    [/\bcushion\b/gi, 'Kissen'],
    [/\bsweaters\b/gi, 'Pullover'],
    [/\bsweater\b/gi, 'Pullover'],
    [/\bjumper\b/gi, 'Pullover'],
    [/\bjacket\b/gi, 'Jacke'],
    [/women's/gi, 'Damen'],
    [/men's/gi, 'Herren'],
    [/\bwaterproof\b/gi, 'wasserdicht'],
    [/\bhooded\b/gi, 'mit Kapuze'],
    [/\bpants\b/gi, 'Hose'],
    [/\btrousers\b/gi, 'Hose'],
    [/\bsneakers\b/gi, 'Sneaker'],
    [/\btrainers\b/gi, 'Sneaker'],
    [/\bfall\b/gi, 'Herbst'],
    [/\bautumn\b/gi, 'Herbst'],
    [/\bgray\b/gi, 'Grau'],
    [/\bgrey\b/gi, 'Grau'],
    [/\bblack\b/gi, 'Schwarz'],
    [/\bwhite\b/gi, 'Weiß'],
    [/\bcolors\b/gi, 'Farben'],
    [/\bcolor\b/gi, 'Farbe'],
    [/\bcolour\b/gi, 'Farbe'],
    [/\bsize\b/gi, 'Größe'],
  ],
};

const SMALL = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'for', 'to', 'in', 'on', 'with', 'by']);

export function applyMarketLanguage(text, market) {
  let out = String(text || '');
  for (const [re, to] of RULES[market] || []) {
    re.lastIndex = 0;
    out = out.replace(re, to);
  }
  return out;
}

export function titleCase(input) {
  return String(input || '')
    .split(/\s+/)
    .filter(Boolean)
    .map((word, i) => {
      const lower = word.toLowerCase();
      if (i > 0 && SMALL.has(lower)) return lower;
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ');
}

export function clip(text, max) {
  const trimmed = String(text || '').replace(/\s+/g, ' ').trim();
  if (trimmed.length <= max) return trimmed;
  const cut = trimmed.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > 40 ? cut.slice(0, space) : cut).trim()}…`;
}

export function sanitizeHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '');
}

export function pickBrandName(names, seed) {
  const list = (names || []).map((s) => String(s).trim()).filter(Boolean);
  if (!list.length) return 'Shop';
  let hash = 2166136261;
  const str = String(seed || '');
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return list[(hash >>> 0) % list.length];
}

export function applySeoPattern(pattern, vars) {
  return String(pattern || '{title} | {brand}')
    .replaceAll('{title}', vars.title || '')
    .replaceAll('{brand}', vars.brand || '')
    .replaceAll('{market}', vars.market || '')
    .replaceAll('{category}', vars.category || '');
}

function localizeToken(token, market) {
  const original = String(token);
  const next = applyMarketLanguage(original, market);
  if (market === 'DE' || next === original) return next;
  return titleCase(next);
}

function variantSentence(variantMap, market) {
  const entries = Object.entries(variantMap || {});
  if (!entries.length) return '';
  return entries
    .map(([name, values]) => {
      const label = localizeToken(name, market);
      const vals = (values || []).map((value) => localizeToken(value, market)).join(', ');
      return `${label}: ${vals}`;
    })
    .join('. ');
}

function tagsFrom(title, brand, store, category) {
  const words = title
    .split(/\s+/)
    .map((w) => w.replace(/[^A-Za-zÀ-ÿ0-9-]/g, ''))
    .filter((w) => w.length > 3)
    .slice(0, 6);
  return [...new Set([brand, store.market, category, ...words].filter(Boolean))].slice(0, 12);
}

export function stubCopy({ candidate, brand, store, brandName: chosenName }) {
  const market = store.market;
  const matched = matchBrandContext(brand, candidate);
  const localized = applyMarketLanguage(candidate.keyword_title, market);
  const title = clip(market === 'DE' ? localized : titleCase(localized), 80);
  const namePool = matched.brandNames.length ? matched.brandNames : brand.names;
  const brandName = chosenName || pickBrandName(namePool, candidate.keyword_title);
  const category = candidate.category || brand.category || 'Apparel';
  const altBrand = clip(`${title} — ${brandName}`, 80);
  const altCategory = clip(`${category}: ${title}`, 80);
  const seoTitle = clip(
    applySeoPattern(brand.seo_pattern, {
      title,
      brand: brandName,
      market: store.market,
      category,
    }),
    70,
  );
  const variants = variantSentence(candidate.variant_map, market);
  const tone = (brand.description_tone || '').trim();
  const sizeNote = candidate.size_chart_url ? ' A size chart was supplied with this style.' : '';
  let description;
  if (market === 'DE' || store.language === 'de') {
    description = `<p>${title}.</p><p>${tone}</p><p>${brandName}.${variants ? ` ${variants}.` : ''}${sizeNote}</p>`;
  } else if (market === 'UK' || store.language === 'en-GB') {
    description = `<p>${title}.</p><p>${tone}</p><p>From ${brandName}, for the UK shop.${variants ? ` ${variants}.` : ''}${sizeNote}</p>`;
  } else {
    description = `<p>${title}.</p><p>${tone}</p><p>Offered by ${brandName}.${variants ? ` ${variants}.` : ''}${sizeNote}</p>`;
  }
  const example = (matched.descriptions || [])[0];
  if (example) description += `<p>${escapeHtml(example)}</p>`;
  const plain = description.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return {
    source: 'stub',
    titles: [...new Set([title, altBrand, altCategory])],
    chosen_title: title,
    description_html: description,
    seo_title: seoTitle,
    seo_description: clip(plain, 155),
    tags: tagsFrom(title, brandName, store, category),
    brand_name: brandName,
    brand_context: matched.contextKey || '',
    category,
  };
}

function escapeHtml(text) {
  return String(text || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function fillTemplate(template, vars) {
  return String(template || '').replace(/\{\{([A-Z0-9_]+)\}\}/g, (_full, key) => (
    vars[key] == null ? '' : String(vars[key])
  ));
}

export function seoTitleBounds(variantMap) {
  let longest = 0;
  for (const values of Object.values(variantMap || {})) {
    for (const value of values || []) longest = Math.max(longest, String(value).length);
  }
  const max = Math.max(70, Math.min(120, 150 - longest - 3));
  const min = Math.min(95, Math.max(40, max - 12));
  return { min, max };
}

function copyPromptPair(copyPrompts, id) {
  const saved = copyPrompts?.[id];
  const fallback = COPY_PROMPT_DEFAULTS.find((row) => row.id === id);
  return {
    system: String(saved?.system_prompt || fallback?.system_prompt || ''),
    user: String(saved?.user_prompt || fallback?.user_prompt || ''),
  };
}

function customInstructions(matched, candidate) {
  const lines = [];
  if (matched.contextKey) lines.push(`Brand context: ${matched.contextKey}`);
  if (matched.brandNames?.length) lines.push(`Allowed brand names: ${matched.brandNames.join(', ')}`);
  if (matched.productTitles?.length) {
    lines.push('Product title examples (match this shape; do not copy them onto a different product):');
    for (const row of matched.productTitles.slice(0, 12)) lines.push(`- ${row.brandName}: ${row.title}`);
  }
  if (matched.descriptions?.length) {
    lines.push('Description examples:');
    for (const text of matched.descriptions.slice(0, 4)) lines.push(text);
  }
  if (candidate.notes) lines.push(`Notes: ${brief(candidate.notes, 500)}`);
  if (!lines.length) lines.push('None.');
  return lines.join('\n');
}

function brief(text, max) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function buildCopyPrompt({ candidate, brand, store, copyPrompts, pricing, brandName: chosenName }) {
  const matched = matchBrandContext(brand, candidate);
  const exampleBrand = (matched.productTitles || []).find((row) => row.brandName)?.brandName || '';
  const brandName = chosenName != null
    ? (chosenName || exampleBrand)
    : pickBrandName(matched.brandNames.length ? matched.brandNames : brand.names, candidate.keyword_title);
  const category = candidate.category || matched.contextKey || brand.category || 'Apparel';
  const bounds = seoTitleBounds(candidate.variant_map);
  const listing = copyPromptPair(copyPrompts, 'listing');
  const seo = copyPromptPair(copyPrompts, 'seo');
  const keywords = candidate.keyword_title || '';
  const attributes = JSON.stringify(candidate.variant_map || {});
  const vars = {
    BRAND_NAME: brandName,
    STORE_BRAND: store.name,
    TARGET_MARKET: store.market,
    LANGUAGE: languageName(store.language),
    MARKET_VOCABULARY: marketVocabGuide(store.market),
    MIN_TITLE_CHARS: String(bounds.min),
    MAX_TITLE_CHARS: String(bounds.max),
    PRODUCT_TITLE: keywords,
    RAW_TITLE: keywords,
    TITLE_KEYWORDS: keywords,
    TITLE_KEYWORDS_JSON: JSON.stringify(keywords ? [keywords] : []),
    CATEGORY: category,
    CATEGORY_GUESS: category,
    SUPPLIER_CATEGORY: candidate.category || '',
    TAGS: String(matched.contextKey || brand.category || '').replaceAll(':', ' '),
    MATERIAL: '',
    KNOWN_ATTRIBUTES_JSON: attributes,
    VARIANT_SUMMARY: variantSentence(candidate.variant_map, store.market) || attributes,
    CUSTOM_INSTRUCTIONS: customInstructions(matched, candidate),
    ECONOMICS_JSON: JSON.stringify({
      currency: pricing?.currency || store.currency,
      retail: pricing?.retail ?? null,
      landed: pricing?.landed ?? null,
      margin_pct: candidate.margin_pct ?? null,
    }),
    IMPORT_BRAIN_JSON: '{}',
  };
  return {
    brandName,
    contextKey: matched.contextKey || '',
    listing: {
      system: fillTemplate(listing.system, vars),
      user: fillTemplate(listing.user, vars),
    },
    seo: {
      system: fillTemplate(seo.system, vars),
      user: fillTemplate(seo.user, vars),
    },
  };
}

function promptUse(bundle) {
  return {
    listing_system: bundle.listing.system.slice(0, 220),
    seo_system: bundle.seo.system.slice(0, 220),
  };
}

export function collapseCopyWhitespace(value) {
  return String(value || '')
    .replace(/\s*\[BRAND\]\s*/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ ([.,;:!?])/g, '$1')
    .replace(/\s+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function proseToHtml(prose, bullets, brandName) {
  const clean = collapseCopyWhitespace(String(prose || '').replace(/\s*\[BRAND\]\s*/g, brandName ? ` ${brandName} ` : ' '));
  const parts = clean.split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);
  const paras = parts.map((part) => `<p>${escapeHtml(part).replaceAll('\n', '<br>')}</p>`).join('');
  const items = (bullets || []).map((bullet) => collapseCopyWhitespace(bullet)).filter(Boolean);
  const list = items.length ? `<ul>${items.map((bullet) => `<li>${escapeHtml(bullet)}</li>`).join('')}</ul>` : '';
  return `${paras}${list}`;
}

function textList(value) {
  if (!value) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.map((item) => clip(String(item || ''), 80)).filter(Boolean);
}

function descriptionProse(json) {
  if (json?.description_html) return String(json.description_html);
  if (json?.description) return String(json.description);
  const descriptions = Array.isArray(json?.descriptions) ? json.descriptions : [];
  const first = descriptions.find((row) => (typeof row === 'string' ? row : row?.description || row?.description_html || '').trim()) || {};
  if (typeof first === 'string') return first;
  return String(first.description_html || first.description || '');
}

export function listingToCopy(json, { category, brandName }) {
  const titles = [
    ...textList(json?.title),
    ...textList(json?.chosen_title),
    ...textList(json?.product_titles),
    ...textList(json?.titles),
  ];
  const descriptions = Array.isArray(json?.descriptions) ? json.descriptions : [];
  const first = descriptions.find((row) => row && typeof row === 'object' && (row.description || row.description_html)) || {};
  let prose = descriptionProse(json).trim();
  if (!prose && json?.description) {
    const bullets = Array.isArray(json.bullets) ? json.bullets : [];
    prose = bullets.length
      ? `${json.description}\n\n${bullets.map((b) => `• ${b}`).join('\n')}`
      : String(json.description);
  }
  const chosen = shapeProductTitle(titles[0], brandName);
  if (!chosen || !prose) throw new Error('Listing JSON is missing a title or a description.');
  const seoList = (Array.isArray(json?.seo_titles) ? json.seo_titles : [])
    .map((title) => clip(String(title), 150))
    .filter(Boolean);
  const index = Number(json?.seo_best_index);
  const seoTitle = clip(String(json?.seo_title || ''), 150)
    || (Number.isInteger(index) && seoList[index])
    || seoList[0]
    || chosen;
  return {
    titles,
    chosen_title: chosen,
    description_html: collapseCopyWhitespace(/<[a-z][\s\S]*>/i.test(prose)
      ? sanitizeHtml(prose)
      : sanitizeHtml(proseToHtml(prose, first.bullets, brandName))),
    description_options: descriptions.length > 1 ? descriptions.slice(0, 6).map((row) => ({
      label: String(row?.label || '').slice(0, 40),
      description: String(row?.description || '').slice(0, 2000),
      bullets: (Array.isArray(row?.bullets) ? row.bullets : []).map((bullet) => String(bullet).slice(0, 80)).slice(0, 6),
    })) : [],
    description_angle: String(json?.description_angle || json?.description_tone || first?.label || '').slice(0, 40),
    // R77: gmc_description removed from copy results
    seo_title: seoTitle,
    seo_titles: seoList,
    seo_description: clip(prose.replace(/\s+/g, ' ').trim(), 155),
    tags: [],
    category,
    brand_name: brandName || '',
  };
}

export function seoSimpleTitle(json) {
  if (json?.seo_title) return clip(String(json.seo_title), 150);
  const candidates = Array.isArray(json?.candidates) ? json.candidates : [];
  const picked = candidates.find((row) => row?.id && row.id === json.recommended_candidate_id)
    || candidates.find((row) => String(row?.seo_title || '').trim())
    || null;
  const title = clip(String(picked?.seo_title || ''), 150);
  if (!title) throw new Error('SEO JSON is missing seo_title.');
  return title;
}

export function extractJson(text) {
  let trimmed = String(text || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  try {
    return JSON.parse(trimmed);
  } catch { /* keep looking */ }
  const start = trimmed.indexOf('{');
  if (start < 0) throw new Error('Model did not return JSON.');
  const slice = trimmed.slice(start);
  const end = slice.lastIndexOf('}');
  if (end > 0) {
    try { return JSON.parse(slice.slice(0, end + 1)); } catch { /* repair */ }
  }
  return JSON.parse(repairJson(slice));
}

function repairJson(input) {
  let text = String(input || '').trim().replace(/,\s*$/, '');
  const stack = [];
  let inString = false;
  let escape = false;
  for (const ch of text) {
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') stack.push(ch);
    else if ((ch === '}' || ch === ']') && stack.length) stack.pop();
  }
  if (inString) text += '"';
  while (stack.length) text += stack.pop() === '{' ? '}' : ']';
  return text;
}

export function shapeProductTitle(title, brandName) {
  const brand = String(brandName || '').trim();
  let text = String(title || '').replace(/\s+/g, ' ').trim();
  if (!brand || !text) return text;
  const escaped = brand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  text = text.replace(new RegExp(`^(?:${escaped}\\s+)+`, 'i'), `${brand} `);
  if (!new RegExp(`^${escaped}\\b`, 'i').test(text)) text = `${brand} ${text}`;
  return text.replace(/\s+/g, ' ').trim();
}

export function parseModelCopy(text, fallbackCategory) {
  const json = extractJson(text);
  const chosen = shapeProductTitle(json.chosen_title || json.title || (Array.isArray(json.product_titles) ? json.product_titles[0] : ''), '');
  const rawDescription = json.description_html || json.description || descriptionProse(json);
  const description = /<[a-z][\s\S]*>/i.test(rawDescription) ? sanitizeHtml(String(rawDescription)) : sanitizeHtml(proseToHtml(rawDescription, [], ''));
  if (!chosen || !description) {
    throw new Error('Model JSON is missing a title or a description.');
  }
  const titles = Array.isArray(json.titles) ? json.titles.map((t) => clip(String(t), 80)) : [];
  const tags = Array.isArray(json.tags) ? json.tags.map((t) => String(t).slice(0, 40)).slice(0, 20) : [];
  return {
    titles: titles.length ? titles : [chosen],
    chosen_title: chosen,
    description_html: description,
    seo_title: clip(String(json.seo_title || chosen), 70),
    seo_description: clip(String(json.seo_description || ''), 155),
    tags,
    category: fallbackCategory,
  };
}

function readListing(text, options) {
  const json = extractJson(text);
  try {
    return listingToCopy(json, options);
  } catch (error) {
    const parsed = parseModelCopy(text, options.category);
    return { ...parsed, brand_name: options.brandName || '' };
  }
}

async function generateWithEndpoint({ url, apiKey, bearer, system, user, thinkingBudget, image }) {
  const headers = { 'Content-Type': 'application/json' };
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  else headers['x-goog-api-key'] = apiKey;
  const generationConfig = {
    temperature: 0.4,
    responseMimeType: 'application/json',
  };
  if (thinkingBudget != null) generationConfig.thinkingConfig = { thinkingBudget };
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: image?.bytes
        ? [{ text: user }, { inlineData: { mimeType: image.mime || 'image/jpeg', data: Buffer.from(image.bytes).toString('base64') } }]
        : [{ text: user }] }],
      generationConfig,
    }),
    signal: AbortSignal.timeout(20000),
  });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${raw.slice(0, 280)}`);
  }
  const data = JSON.parse(raw);
  const parts = data.candidates?.[0]?.content?.parts || [];
  const text = parts.map((p) => p.text || '').join('');
  if (!text.trim()) throw new Error('Model returned no text.');
  const usage = data.usageMetadata || {};
  const tokens = (Number(usage.promptTokenCount) || 0) + (Number(usage.candidatesTokenCount) || 0);
  return { text, tokens };
}

export function geminiUrl(model) {
  if (!/^[\w.-]+$/.test(model)) throw new Error('Invalid Gemini model name.');
  return `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
}

export function vertexUrl({ project, location, model }) {
  if (!/^[\w.-]+$/.test(model)) throw new Error('Invalid model name.');
  if (!/^[\w.-]+$/.test(project)) throw new Error('Invalid Vertex project.');
  if (!/^[\w.-]+$/.test(location)) throw new Error('Invalid Vertex location.');
  const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
  return `https://${host}/v1/projects/${project}/locations/${location}/publishers/google/models/${model}:generateContent`;
}

async function callModel({ gemini, vertex, model, system, user, thinkingBudget, image }) {
  const errors = [];
  // Claude override: when the Settings toggle is on, Claude writes the copy first.
  const claude = activeClaude();
  if (claude) {
    try {
      const parts = [{ text: user }];
      if (image?.bytes) parts.push({ inlineData: { mimeType: image.mime || 'image/jpeg', data: Buffer.from(image.bytes).toString('base64') } });
      const result = await claudeGenerate({ config: claude, system, parts });
      console.log(`copy Claude ${result.model} ${result.tokens} tokens`);
      return { text: result.text, tokens: result.tokens, source: 'claude', model: result.model, errors };
    } catch (error) {
      errors.push(`Claude: ${safeClaudeError(error)}`);
    }
  }
  const attempts = [];
  if (vertex?.project && (vertex.apiKey || vertex.credentials)) {
    attempts.push(['Vertex', async () => {
      const url = vertexUrl({ project: vertex.project, location: vertex.location || 'us-central1', model });
      if (vertex.credentials) {
        const bearer = await mintServiceAccountToken(vertex.credentials);
        return generateWithEndpoint({ url, bearer, system, user, thinkingBudget, image });
      }
      return generateWithEndpoint({ url, apiKey: vertex.apiKey, system, user, thinkingBudget, image });
    }]);
  }
  if (gemini?.apiKey) {
    attempts.push(['Gemini', () => generateWithEndpoint({ url: geminiUrl(model), apiKey: gemini.apiKey, system, user, thinkingBudget, image })]);
  }
  for (const [label, run] of attempts) {
    try {
      const result = await withVertexGate(() => run());
      const tokens = Number(result.tokens) || 0;
      console.log(`copy ${label} ${model || ''} ${tokens} tokens`);
      return { text: result.text, tokens, source: label.toLowerCase(), errors };
    } catch (error) {
      errors.push(`${label}: ${safeModelError(error)}`);
    }
  }
  const error = new Error(errors.join(' | ') || 'No Claude, Gemini or Vertex key.');
  error.errors = errors;
  throw error;
}

export async function generateCopy({ candidate, brand, store, copyPrompts, pricing, gemini, vertex, model, forceStub, brandName, alternativeIndex = 0 }) {
  const category = candidate.category || brand.category || 'Apparel';
  const bundle = buildCopyPrompt({ candidate, brand, store, copyPrompts, pricing, brandName });
  if (alternativeIndex > 0) {
    bundle.listing = {
      ...bundle.listing,
      user: `${bundle.listing.user}\n\nThis is alternative ${alternativeIndex + 1}. Use a different title. Do not copy the keyword word for word.`,
    };
  }
  const stamp = (copy) => ({ ...copy, prompts_used: promptUse(bundle), brand_context: copy.brand_context || bundle.contextKey });
  const modelReady = Boolean(activeClaude() || gemini?.apiKey || (vertex?.project && (vertex.apiKey || vertex.credentials)));
  if (forceStub || !modelReady) {
    const stub = stubCopy({ candidate, brand, store, brandName });
    stub.category = category;
    return stamp(stub);
  }

  const errors = [];
  let tokens = 0;
  try {
    let listing = await callModel({ gemini, vertex, model, ...bundle.listing });
    tokens += listing.tokens || 0;
    errors.push(...(listing.errors || []));
    let parsed;
    try {
      parsed = readListing(listing.text, { category, brandName: bundle.brandName });
    } catch (error) {
      console.error('Listing JSON rejected:', safeModelError(error));
      const nudged = await callModel({
        gemini, vertex, model,
        system: bundle.listing.system,
        user: `${bundle.listing.user}\n\nReturn ONLY valid JSON. No markdown.`,
      });
      tokens += nudged.tokens || 0;
      listing = nudged;
      parsed = readListing(listing.text, { category, brandName: bundle.brandName });
    }
    parsed.source = listing.source;
    parsed.brand_context = bundle.contextKey;
    if (!parsed.tags?.length) parsed.tags = tagsFrom(parsed.chosen_title, bundle.brandName, store, category);
    const provider = listing.source === 'vertex'
      ? { vertex, model }
      : listing.source === 'claude'
        ? { vertex, gemini, model }
        : { gemini, model };
    try {
      const seo = await callModel({ ...provider, ...bundle.seo });
      tokens += seo.tokens || 0;
      parsed.seo_title = seoSimpleTitle(extractJson(seo.text));
      parsed.seo_source = listing.source;
    } catch (error) {
      parsed.seo_fallback = safeModelError(error);
    }
    parsed.tokens = tokens;
    // S15: deterministic post-processing (material wording, season in SEO)
    const gender = detectGenderFromCategory(candidate.category || candidate.category_path || category);
    postProcessCopy(parsed, { gender, category });
    return stamp(parsed);
  } catch (error) {
    errors.push(safeModelError(error));
    const stub = stubCopy({ candidate, brand, store, brandName });
    stub.category = category;
    stub.fallback_reason = errors.filter(Boolean).join(' | ');
    stub.tokens = tokens;
    return stamp(stub);
  }
}

function detectGenderFromCategory(category) {
  const c = String(category || '').toLowerCase();
  if (c.startsWith('women') || c.includes('women')) return 'women';
  if (c.startsWith('men') || c.includes('men')) return 'men';
  return '';
}

const INTAKE_SYSTEM = `You write one Shopify listing for shoppers 55+ buying through Google Shopping and Meta. Voice is a premium but plain big brand: specific, calm, no hype. Every claim must be supported by the product text. If you are unsure, leave it out. Return only JSON {"brand_name":"","title":"","description":"","bullets":["","","","",""],"seo_title":"","tags":[],"perceived_value":7,"category_path":"WOMEN>CLOTHING","keywords":[],"variants":[{"color":"","size":""}],"size_chart_cm":[],"confidence":0.8}.

BRAND
- Invent one new designer name for this product. Two Title Case words. Men: Blake Holloway, Rhys Calder. Women: Léa Moreau, Élise Varenne. Home or unisex: a neutral house name. Do not reuse a name from Used brands.
- brand_name is that name. The title starts with it, once. The SEO title does not contain it.

TITLE, the storefront name
- Shape: "{Brand} {what it is}". Title Case. 3 to 8 words. About 35 to 65 characters.
- Never a mood word such as Warmth, Luxe, or Cozy, and never a keyword sentence.
- One standout detail: construction, silhouette, or use. Clear what it is. High perceived value, not a search query.
- No color words when the product has color variants. No sizes.

DESCRIPTION
- description is one hook sentence: the clearest benefit, under 90 characters.
- bullets is 4 or 5 items, each 3 to 6 words, no ending period. Cover fabric, fit, a feature, and care. Put materials here, not in the hook.
- Materials shoppers know: cotton, linen, wool, leather, faux leather, denim, fleece, sherpa. Polyester only inside a bullet, as a benefit.
- If the hook names the brand, write the token [BRAND] once. Do not leave a double space where a word was removed.

SEO TITLE, a shopper query, not the storefront name
- Title Case. 50 to 70 characters. No brand, no size, no color, no promo.
- Order: audience, then the defining material or style, then the product type, then one or two attributes. Commas between segments. No dashes or pipes.
- Apparel and shoes start with Men's, Women's, Kids', or Unisex. Home starts with the product type.
- Shape: Men's Wool Hooded Parka, Full Zip Winter Coat, Relaxed Fit

NEVER use emojis, em dashes, Sale, Free Shipping, Deal, Best Seller, New, Luxury, Luxe, Premium, Handmade, Designer, Authentic, Elegant, Sophisticated, Silhouette, Elevate, Timeless, Chic, Stylish, Versatile, or another brand's trademark.

tags is four short words. Match the example voice. Do not copy the example products.

Pick one title angle only: signature style, key feature, material, occasion, or comfort. The storefront name should feel like a brand the shopper remembers. The hook sells the benefit in a calm voice. The bullets hold the specs.

perceived_value is an integer 1-10: how likely a shopper is to want this and pay a compared-at price. 10 is the strongest.
category_path is one taxonomy path such as WOMEN>CLOTHING, MEN>SHOES, or MISC>ALL. keywords are up to eight English search words. variants are cleaned English color and size names. size_chart_cm is the chart in centimetres. confidence is 0 to 1.

Before you return, check the title is 3-8 Title Case words starting with brand_name, the SEO title is Title Case and 50-70 characters with no brand, color, or size, and there are 4 or 5 bullets covering fabric, fit, a feature, and care.`;

const INTAKE_EXAMPLES = {
  women: [
    {
      title: 'Penelope Soft Wool Crewneck Jumper',
      hook: 'A soft wool crewneck that layers without the itch.',
      bullets: ['Soft wool knit', 'Relaxed crewneck fit', 'Ribbed cuffs and hem', 'Easy layer over a shirt', 'Machine wash cold'],
      seo: "Women's Soft Wool Crewneck Jumper, Ribbed Cuffs, Easy Layer",
    },
    {
      title: 'LAca Cable Knit Balloon Sleeve Sweater',
      hook: 'Full sleeves and a deep cable knit, easy with jeans.',
      bullets: ['Chunky cable knit', 'Balloon sleeves', 'Relaxed fit, easy layering', 'Soft knit, no itch', 'Dry flat'],
      seo: "Women's Cable Knit Sweater, Balloon Sleeve Crewneck Pullover",
    },
  ],
  men: [
    {
      title: 'Blake Expedition Hooded Parka',
      hook: 'A hooded parka that blocks the wind and keeps its shape.',
      bullets: ['Wool blend shell', 'Relaxed fit through the body', 'Full zip and snap storm flap', 'Drawcord hood', 'Machine wash cold'],
      seo: "Men's Wool Hooded Parka, Full Zip Winter Coat, Relaxed Fit",
    },
    {
      title: 'Blake Holloway Suede Yoke Quarter-Zip',
      hook: 'A quarter-zip with a suede yoke for cooler days.',
      bullets: ['Faux suede yoke', 'Ribbed knit body', 'Quarter-zip mock neck', 'Smart casual layer', 'Dry clean'],
      seo: "Men's Faux Suede Quarter-Zip, Ribbed Knit Pullover, Smart Casual",
    },
  ],
  shoes: [
    {
      title: 'A%lise Trail Mid Hiking Boot',
      hook: 'A mid hiking boot with a grippy sole for wet paths.',
      bullets: ['Waterproof membrane', 'Mid cut ankle', 'Grippy rubber outsole', 'Cushioned footbed', 'Wipe clean'],
      seo: "Women's Waterproof Hiking Boots, Mid Cut Trail Shoe, Grippy Sole",
    },
    {
      title: 'A%lise Leather Mary Jane',
      hook: 'A leather Mary Jane with a low block heel.',
      bullets: ['Smooth leather upper', 'Adjustable instep strap', 'Low block heel', 'Cushioned insole', 'Wipe with a cloth'],
      seo: "Women's Leather Mary Jane, Low Block Heel, Instep Strap",
    },
  ],
  home: [
    {
      title: 'Ridge Stonewashed Linen Cushion Cover',
      hook: 'A stonewashed linen cover with a hidden zip.',
      bullets: ['Stonewashed linen', 'Hidden zip closure', 'Soft washed feel', 'Fits a standard insert', 'Machine wash cold'],
      seo: 'Linen Cushion Cover, Stonewashed, Hidden Zip, Soft Washed',
    },
    {
      title: 'Summit Cotton Throw Blanket',
      hook: 'A cotton throw with a light, washed drape.',
      bullets: ['Washed cotton', 'Light all-season weight', 'Soft drape', 'Finished hem', 'Machine wash cold'],
      seo: 'Cotton Throw Blanket, Washed Lightweight, Soft Drape, All Season',
    },
  ],
};

export function intakeExamples(categoryPath) {
  const path = String(categoryPath || '').toUpperCase();
  if (path.includes('SHOE')) return INTAKE_EXAMPLES.shoes;
  if (path.startsWith('MEN')) return INTAKE_EXAMPLES.men;
  if (path.includes('HOME')) return INTAKE_EXAMPLES.home;
  return INTAKE_EXAMPLES.women;
}

export function estimateTokens(text) {
  return Math.ceil(String(text || '').length / 4);
}

const SMALL_WORDS = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'for', 'with', 'to', 'in', 'on', 'at']);

export function isTitleCase(title) {
  const words = String(title || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return false;
  return words.every((word, index) => {
    const core = word.replace(/^[^A-Za-zÀ-ÿ0-9]+|[^A-Za-zÀ-ÿ0-9]+$/g, '');
    if (!core) return true;
    if (index > 0 && SMALL_WORDS.has(core.toLowerCase())) return true;
    return /^[A-Z0-9À-ÿ]/.test(core);
  });
}

export function brandPrefixes(names) {
  const prefixes = [];
  for (const name of names || []) {
    const trimmed = String(name || '').trim();
    if (!trimmed) continue;
    prefixes.push(trimmed);
    const first = trimmed.split(/\s+/)[0];
    if (first && first !== trimmed) prefixes.push(first);
  }
  return prefixes;
}

export function intakeCopyProblems(copy, { brandNames = [] } = {}) {
  const problems = [];
  const title = String(copy?.chosen_title || '').trim();
  const words = title.split(/\s+/).filter(Boolean);
  if (words.length < 3 || words.length > 8 || !isTitleCase(title)) {
    problems.push('Title must be 3-8 words in Title Case, like Blake Expedition Hooded Parka.');
  }
  const brandName = String(copy?.brand_name || '').trim();
  const brandWords = brandName.split(/\s+/).filter(Boolean);
  if (brandWords.length < 2 || !isTitleCase(brandName)) {
    problems.push('brand_name must be a new two-word Title Case designer name.');
  } else if (!title.toLowerCase().startsWith(`${brandName.toLowerCase()} `)) {
    problems.push('Title must start with brand_name.');
  }
  const prefixes = brandPrefixes(brandNames);
  if (prefixes.length) {
    const lower = title.toLowerCase();
    const hit = prefixes.some((name) => lower === name.toLowerCase() || lower.startsWith(`${name.toLowerCase()} `));
    if (!hit) problems.push(`Title must start with an allowed brand (${brandNames.join(', ')}), not a mood word.`);
  }
  const perceived = Number(copy?.perceived_value);
  if (!Number.isInteger(perceived) || perceived < 1 || perceived > 10) {
    problems.push('perceived_value must be an integer from 1 to 10.');
  }
  const html = String(copy?.description_html || '');
  const items = html.match(/<li\b/gi) || [];
  if (!/<ul\b/i.test(html) || items.length < 4) {
    problems.push('Description needs a hook paragraph and a <ul> with at least 4 <li> bullets.');
  }
  const seo = String(copy?.seo_title || '').trim();
  if (seo.length < 50 || seo.length > 70 || !isTitleCase(seo)) {
    problems.push('SEO title must be Title Case and 50-70 characters, with audience then material then product type.');
  } else if (brandName && seo.toLowerCase().includes(brandName.toLowerCase())) {
    problems.push('SEO title must not contain the brand name.');
  }
  return problems;
}

function intakeJsonToCopy(json, { category }) {
  const title = collapseCopyWhitespace(json?.title || json?.chosen_title || '');
  const hook = collapseCopyWhitespace(json?.description || '');
  const bullets = (Array.isArray(json?.bullets) ? json.bullets : [])
    .map((bullet) => collapseCopyWhitespace(String(bullet || '')))
    .filter(Boolean)
    .slice(0, 5);
  const list = bullets.length ? `<ul>${bullets.map((bullet) => `<li>${escapeHtml(bullet)}</li>`).join('')}</ul>` : '';
  const html = `${hook ? `<p>${escapeHtml(hook)}</p>` : ''}${list}`;
  const seo = collapseCopyWhitespace(json?.seo_title || '');
  if (!title || !html) throw new Error('Listing JSON is missing a title or a description.');
  const tags = Array.isArray(json?.tags) ? json.tags.map((tag) => String(tag).slice(0, 40)).filter(Boolean).slice(0, 8) : [];
  return {
    titles: [title],
    chosen_title: title,
    description_html: html,
    seo_title: seo,
    seo_description: clip(hook, 155),
    tags,
    category,
    brand_name: collapseCopyWhitespace(json?.brand_name || ''),
    perceived_value: Number(json?.perceived_value) || 0,
    category_path: String(json?.category_path || '').slice(0, 80),
    keywords: Array.isArray(json?.keywords) ? json.keywords.map((word) => String(word).slice(0, 40)).slice(0, 8) : [],
    variants: Array.isArray(json?.variants) ? json.variants.slice(0, 40) : [],
    size_chart_cm: Array.isArray(json?.size_chart_cm) ? json.size_chart_cm : [],
    confidence: Number(json?.confidence) || 0,
  };
}

function exampleLines(example) {
  return [
    `Title: ${example.title}`,
    `Hook: ${example.hook}`,
    `Bullets: ${example.bullets.join('; ')}`,
    `SEO: ${example.seo}`,
  ];
}

export function buildIntakePrompt({ categoryPath, market, language, title, price, currency, brandNames, usedBrands, brandMode }) {
  const examples = intakeExamples(categoryPath).slice(0, 2);
  const names = (brandNames || []).map((name) => String(name).trim()).filter(Boolean).slice(0, 8);
  const used = (usedBrands || []).map((name) => String(name).trim()).filter(Boolean).slice(0, 40);
  const pool = brandMode === 'pool' && names.length;
  return {
    system: INTAKE_SYSTEM,
    user: [
      pool ? `Allowed brands: ${names.join(', ')}` : 'Brand mode: auto. Invent a new two-word designer name.',
      used.length ? `Used brands: ${used.join(', ')}` : 'Used brands: none',
      `Category: ${categoryPath || 'Apparel'}`,
      `Market: ${market || 'US'}`,
      `Language: ${language || 'English'}`,
      `Product: ${title || ''}`,
      `Price: ${price ?? ''} ${currency || ''}`.trim(),
      'Examples:',
      ...examples.flatMap((example, index) => [`${index + 1}.`, ...exampleLines(example)]),
    ].join('\n'),
    examples,
  };
}

/** The intake listing prompt and brand pool, shared by Vertex and the Claude copy queue. */
export function intakeCopyPrompt({ candidate, brand, store, usedBrands = [] }) {
  const brandMode = store?.brand_mode === 'pool' ? 'pool' : 'auto';
  const brandNames = brandMode === 'pool' ? poolForPath(brand, candidate?.category_path).names : [];
  const prompt = buildIntakePrompt({
    categoryPath: candidate?.category_path,
    market: store?.market,
    language: store?.language,
    title: candidate?.keyword_title,
    price: candidate?.cost_cny,
    currency: 'CNY',
    brandNames,
    usedBrands,
    brandMode,
  });
  return { prompt, brandNames };
}

/**
 * Check one intake listing JSON (from Vertex or Claude). Returns { parsed, problems }.
 * Runs the same post-processing as generateIntakeCopy when it passes.
 */
export function checkIntakeJson(json, { candidate, brandNames = [], usedBrands = [] }) {
  const parsed = intakeJsonToCopy(json, { category: candidate?.category || 'Apparel' });
  const problems = intakeCopyProblems(parsed, { brandNames });
  if (usedBrands.some((name) => name.toLowerCase() === String(parsed.brand_name || '').toLowerCase())) {
    problems.push(`Brand ${parsed.brand_name} is already used in this shop. Invent another.`);
  }
  if (!problems.length) {
    const gender = detectGenderFromCategory(candidate?.category_path || candidate?.category || '');
    postProcessCopy(parsed, { gender, category: candidate?.category || 'Apparel' });
  }
  return { parsed, problems };
}

export async function generateIntakeCopy({ candidate, brand, store, gemini, vertex, model, usedBrands = [], image }) {
  const { prompt, brandNames } = intakeCopyPrompt({ candidate, brand, store, usedBrands });
  const calls = [];
  let problems = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const user = attempt === 0
      ? prompt.user
      : `${prompt.user}\n\nThe last JSON failed: ${problems.join(' ')} Return one corrected JSON object only.`;
    let listing;
    try {
      listing = await callModel({
        gemini,
        vertex,
        model: model || 'gemini-2.5-flash',
        system: prompt.system,
        user,
        thinkingBudget: 0,
        image,
      });
    } catch (error) {
      error.stage = 'copy';
      error.fallback_reason = safeModelError(error);
      throw error;
    }
    calls.push({ tokens: listing.tokens || 0 });
    try {
      const checked = checkIntakeJson(extractJson(listing.text), { candidate, brandNames, usedBrands });
      const { parsed } = checked;
      problems = checked.problems;
      if (!problems.length) {
        parsed.source = listing.source;
        parsed.tokens = calls.reduce((sum, call) => sum + (Number(call.tokens) || 0), 0);
        parsed.calls = calls;
        return parsed;
      }
    } catch (error) {
      problems = [safeModelError(error)];
    }
    console.error(`Intake copy rejected attempt ${attempt + 1}: ${problems.join(' ')}`);
  }
  const error = new Error(problems.join(' ') || 'Copy failed validation.');
  error.stage = 'copy';
  error.fallback_reason = problems.join(' | ') || error.message;
  throw error;
}

function safeModelError(error) {
  return String(error?.message || error)
    .replace(/key=[^&\s]+/gi, 'key=REDACTED')
    .replace(/AIza[\w-]*/g, 'REDACTED')
    .slice(0, 400);
}
