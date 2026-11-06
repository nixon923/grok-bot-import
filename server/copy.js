import { languageName, marketVocabGuide } from './markets.js';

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

export function stubCopy({ candidate, brand, store }) {
  const market = store.market;
  const localized = applyMarketLanguage(candidate.keyword_title, market);
  const title = clip(market === 'DE' ? localized : titleCase(localized), 80);
  const brandName = pickBrandName(brand.names, candidate.keyword_title);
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
    category,
  };
}

function brief(text, max) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function buildCopyPrompt({ candidate, brand, store, prompts, pricing }) {
  const names = (brand.names || []).filter(Boolean).slice(0, 4).join(', ') || store.name;
  const picked = [];
  for (const kind of ['copy', 'seo', 'image']) {
    const matches = (prompts || []).filter((prompt) => prompt.kind === kind);
    picked.push(...matches.slice(0, kind === 'image' ? 1 : 2));
  }
  const system = [
    `Write ecommerce copy for ${store.name}. Market ${store.market}, ${languageName(store.language)}, ${store.currency}.`,
    marketVocabGuide(store.market),
    `Title rules: ${brief(brand.title_rules, 360)}`,
    `Tone: ${brief(brand.description_tone, 280)}`,
    `SEO pattern: ${brief(brand.seo_pattern, 120)}. Category: ${brand.category}. Names: ${names}.`,
    picked.length
      ? `Templates: ${picked.map((prompt) => `[${prompt.kind}] ${prompt.name}: ${brief(prompt.body, 220)}`).join(' | ')}`
      : 'Templates: none.',
    'Return JSON keys titles, chosen_title, description_html, seo_title, seo_description, tags.',
    'description_html may use p, ul, li. No prices. No claims that are not in the source.',
  ].join('\n');

  const user = [
    `store ${store.slug}`,
    `keyword: ${candidate.keyword_title}`,
    candidate.notes ? `notes: ${brief(candidate.notes, 240)}` : '',
    `variants: ${JSON.stringify(candidate.variant_map || {})}`,
    `retail ${pricing.currency_symbol}${pricing.retail} ${pricing.currency}`,
  ].filter(Boolean).join('\n');
  return { system, user };
}

function extractJson(text) {
  const trimmed = String(text || '').trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
    throw new Error('Model did not return JSON.');
  }
}

export function parseModelCopy(text, fallbackCategory) {
  const json = extractJson(text);
  const chosen = clip(String(json.chosen_title || ''), 80);
  const description = sanitizeHtml(String(json.description_html || ''));
  if (!chosen || !description) {
    throw new Error('Model JSON is missing chosen_title or description_html.');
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

async function generateWithEndpoint({ url, apiKey, system, user }) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: {
        temperature: 0.4,
        responseMimeType: 'application/json',
      },
    }),
    signal: AbortSignal.timeout(25000),
  });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${raw.slice(0, 280)}`);
  }
  const data = JSON.parse(raw);
  const parts = data.candidates?.[0]?.content?.parts || [];
  const text = parts.map((p) => p.text || '').join('');
  if (!text.trim()) throw new Error('Model returned no text.');
  return text;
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

export async function generateCopy({ candidate, brand, store, prompts, pricing, gemini, vertex, model, forceStub }) {
  const category = candidate.category || brand.category || 'Apparel';
  const prompt = buildCopyPrompt({ candidate, brand, store, prompts, pricing });
  const errors = [];

  if (!forceStub && gemini?.apiKey) {
    try {
      const text = await generateWithEndpoint({
        url: geminiUrl(model),
        apiKey: gemini.apiKey,
        ...prompt,
      });
      const parsed = parseModelCopy(text, category);
      return { ...parsed, source: 'gemini', brand_name: pickBrandName(brand.names, candidate.keyword_title) };
    } catch (error) {
      errors.push(`Gemini: ${safeModelError(error)}`);
    }
  }

  if (!forceStub && vertex?.apiKey && vertex.project) {
    try {
      const text = await generateWithEndpoint({
        url: vertexUrl({ project: vertex.project, location: vertex.location || 'us-central1', model }),
        apiKey: vertex.apiKey,
        ...prompt,
      });
      const parsed = parseModelCopy(text, category);
      return { ...parsed, source: 'vertex', brand_name: pickBrandName(brand.names, candidate.keyword_title) };
    } catch (error) {
      errors.push(`Vertex: ${safeModelError(error)}`);
    }
  }

  const stub = stubCopy({ candidate, brand, store });
  stub.category = category;
  if (errors.length) stub.fallback_reason = errors.join(' | ');
  return stub;
}

function safeModelError(error) {
  return String(error?.message || error)
    .replace(/key=[^&\s]+/gi, 'key=REDACTED')
    .replace(/AIza[\w-]*/g, 'REDACTED')
    .slice(0, 400);
}
