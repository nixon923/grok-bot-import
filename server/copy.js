import { matchBrandContext } from './brandProfiles.js';
import { mintServiceAccountToken } from './vertexAuth.js';
import { languageName, marketVocabGuide } from './markets.js';
import { COPY_PROMPT_DEFAULTS } from './pipelinePrompts.js';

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
  const prose = descriptionProse(json).trim();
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
    description_options: descriptions.slice(0, 6).map((row) => ({
      label: String(row?.label || '').slice(0, 40),
      description: String(row?.description || '').slice(0, 2000),
      bullets: (Array.isArray(row?.bullets) ? row.bullets : []).map((bullet) => String(bullet).slice(0, 80)).slice(0, 6),
    })),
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

async function generateWithEndpoint({ url, apiKey, bearer, system, user, thinkingBudget }) {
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
      contents: [{ role: 'user', parts: [{ text: user }] }],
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

async function callModel({ gemini, vertex, model, system, user, thinkingBudget }) {
  const attempts = [];
  if (vertex?.project && (vertex.apiKey || vertex.credentials)) {
    attempts.push(['Vertex', async () => {
      const url = vertexUrl({ project: vertex.project, location: vertex.location || 'us-central1', model });
      if (vertex.credentials) {
        const bearer = await mintServiceAccountToken(vertex.credentials);
        return generateWithEndpoint({ url, bearer, system, user, thinkingBudget });
      }
      return generateWithEndpoint({ url, apiKey: vertex.apiKey, system, user, thinkingBudget });
    }]);
  }
  if (gemini?.apiKey) {
    attempts.push(['Gemini', () => generateWithEndpoint({ url: geminiUrl(model), apiKey: gemini.apiKey, system, user, thinkingBudget })]);
  }
  const errors = [];
  for (const [label, run] of attempts) {
    try {
      const result = await run();
      const tokens = Number(result.tokens) || 0;
      console.log(`copy ${label} ${model || ''} ${tokens} tokens`);
      return { text: result.text, tokens, source: label.toLowerCase(), errors };
    } catch (error) {
      errors.push(`${label}: ${safeModelError(error)}`);
    }
  }
  const error = new Error(errors.join(' | ') || 'No Gemini or Vertex key.');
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
  const modelReady = Boolean(gemini?.apiKey || (vertex?.project && (vertex.apiKey || vertex.credentials)));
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

const INTAKE_SYSTEM = `You write one Shopify listing. Return only JSON {"title":"","description":"","seo_title":"","tags":[]}.
Title is "{Brand} {what it is}", 35-65 characters, brand once at the start. No color when variants include a color. No promo words.
Description is two short sentences. Do not leave a double space where a word was removed.
SEO title is a shopper query: no brand suffix, no size, no color. Tags are four short words.
Match the example shape. Do not copy the example products.`;

const INTAKE_EXAMPLES = {
  women: [
    'Léa Chunky Cable Knit Balloon Sleeve Sweater',
    "Women's Chunky Cable Knit Sweater, Crew Neck Balloon Sleeve Pullover",
    'Penelope Soft Wool Crewneck Jumper',
  ],
  men: [
    'Sterling Faux Suede Yoke Quarter-Zip',
    "Men's Quarter-Zip Sweater, Faux Suede Shoulder Panel, Ribbed Knit",
    'Blake Holloway Merino Polo Shirt',
  ],
  shoes: [
    'Trailblazer Waterproof Mid Hiking Boots',
    "Men's Waterproof Hiking Boots, Mid Cut Trail Shoe, Grippy Outsole",
    'A%lise Leather Mary Jane',
  ],
  home: [
    'Ridge Stonewashed Linen Cushion Cover',
    'Linen Cushion Cover, Stonewashed, Hidden Zip',
    'Summit Cotton Throw Blanket',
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

export function buildIntakePrompt({ categoryPath, market, language, title, price, currency }) {
  const examples = intakeExamples(categoryPath).slice(0, 3);
  return {
    system: INTAKE_SYSTEM,
    user: [
      `Category: ${categoryPath || 'Apparel'}`,
      `Market: ${market || 'US'}`,
      `Language: ${language || 'English'}`,
      `Product: ${title || ''}`,
      `Price: ${price ?? ''} ${currency || ''}`.trim(),
      'Examples:',
      ...examples.map((line) => `- ${line}`),
    ].join('\n'),
    examples,
  };
}

export async function generateIntakeCopy({ candidate, store, gemini, vertex, model }) {
  const prompt = buildIntakePrompt({
    categoryPath: candidate?.category_path,
    market: store?.market,
    language: store?.language,
    title: candidate?.keyword_title,
    price: candidate?.cost_cny,
    currency: 'CNY',
  });
  const listing = await callModel({
    gemini,
    vertex,
    model: model || 'gemini-2.5-flash',
    system: prompt.system,
    user: prompt.user,
    thinkingBudget: 0,
  });
  const json = extractJson(listing.text);
  const parsed = listingToCopy(json, { category: candidate?.category || 'Apparel', brandName: '' });
  if (Array.isArray(json.tags) && json.tags.length) {
    parsed.tags = json.tags.map((tag) => String(tag).slice(0, 40)).slice(0, 8);
  }
  parsed.description_html = collapseCopyWhitespace(parsed.description_html);
  parsed.source = listing.source;
  parsed.tokens = listing.tokens;
  parsed.calls = [{ tokens: listing.tokens }];
  return parsed;
}

function safeModelError(error) {
  return String(error?.message || error)
    .replace(/key=[^&\s]+/gi, 'key=REDACTED')
    .replace(/AIza[\w-]*/g, 'REDACTED')
    .slice(0, 400);
}
