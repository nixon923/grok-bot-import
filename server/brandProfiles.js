// Live Adler name pools. Same names on Adler House (US) and Adler Bay (UK).
// contextKey matches the owner's category scope, e.g. women:tops:All:All.
export const ADLER_CONTEXTS = [
  {
    contextKey: 'women:tops:All:All',
    brandNames: ['LAca', 'Penelope', 'AvAcra', 'Luciel', 'Rosella', 'Odessa'],
    productTitles: [],
    descriptions: [],
  },
  {
    contextKey: 'women:shoes:All:All',
    brandNames: ['A%lise'],
    productTitles: [],
    descriptions: [],
  },
  {
    contextKey: 'men:tops:All:All',
    brandNames: ['Blake Holloway'],
    productTitles: [],
    descriptions: [],
  },
];

export const LEGACY_SEED_NAMES = {
  'adler-house': ['Adler House', 'House of Adler'],
  'adler-bay': ['Adler Bay', 'Adler Bay Studio'],
};

export function sameNameList(left, right) {
  const a = left || [];
  const b = right || [];
  return a.length === b.length && a.every((name, index) => name === b[index]);
}

export function flattenBrandNames(contexts) {
  const names = [];
  for (const ctx of contexts || []) {
    for (const name of ctx.brandNames || []) {
      const trimmed = String(name).trim();
      if (trimmed && !names.includes(trimmed)) names.push(trimmed);
    }
  }
  return names;
}

export function blankContext(names = []) {
  return {
    contextKey: '',
    brandNames: names.map((name) => String(name).trim()).filter(Boolean),
    productTitles: [],
    descriptions: [],
  };
}

function lines(value) {
  if (Array.isArray(value)) return value;
  return String(value || '').split('\n');
}

export function normalizeContext(raw) {
  const contextKey = String(raw?.contextKey || raw?.context_key || '').trim().slice(0, 80);
  const brandNames = lines(raw?.brandNames ?? raw?.names)
    .map((name) => String(name).trim().slice(0, 80))
    .filter(Boolean)
    .slice(0, 40);
  const productTitles = (Array.isArray(raw?.productTitles) ? raw.productTitles : [])
    .slice(0, 40)
    .map((row) => ({
      brandName: String(row?.brandName || row?.brand || '').trim().slice(0, 80),
      title: String(row?.title || '').trim().slice(0, 160),
    }))
    .filter((row) => row.brandName && row.title);
  const descriptions = (Array.isArray(raw?.descriptions) ? raw.descriptions : [])
    .map((text) => String(text || '').trim().slice(0, 4000))
    .filter(Boolean)
    .slice(0, 30);
  return { contextKey, brandNames, productTitles, descriptions };
}

export function normalizeContexts(input) {
  const list = Array.isArray(input) ? input : [];
  return list
    .slice(0, 24)
    .map((ctx) => normalizeContext(ctx))
    .filter((ctx) => ctx.brandNames.length);
}

const AUDIENCE = {
  women: (hay) => /\bwomen(?:'s|s)?\b|\bladies\b|\bfemale\b/.test(hay),
  men: (hay) => /\bmen(?:'s|s)?\b|\bmale\b/.test(hay) && !/\bwomen/.test(hay),
};

const CATEGORY = {
  tops: /\b(top|tops|sweater|sweaters|jumper|jumpers|blouse|blouses|shirt|shirts|knit|hoodie|hoodies|tee|t-shirt|sweatshirt|cardigan|pullover|pullovers)\b/,
  shoes: /\b(shoe|shoes|boot|boots|sneaker|sneakers|trainer|trainers|heel|heels|loafer|loafers|sandal|sandals|footwear)\b/,
  home: /\b(cushion|cushions|pillow|pillows|home|linen|decor|blanket|rug|kitchen)\b/,
};

function scoreContext(contextKey, hay) {
  const parts = String(contextKey || '').toLowerCase().split(':').filter(Boolean);
  const audience = parts[0] || '';
  const category = parts[1] || '';
  if (!audience || audience === 'all') return 0;
  let score = 0;
  const audienceTest = AUDIENCE[audience];
  if (audienceTest) {
    if (audienceTest(hay)) score += 3;
    else if (audience === 'women' && AUDIENCE.men(hay)) score -= 3;
    else if (audience === 'men' && AUDIENCE.women(hay)) score -= 3;
  }
  const categoryTest = CATEGORY[category];
  if (categoryTest) {
    if (categoryTest.test(hay)) score += 3;
    else if (score > 0) score -= 1;
  }
  return score;
}

export function matchBrandContext(brand, candidate) {
  const contexts = (brand?.contexts || []).filter((ctx) => (ctx.brandNames || []).length);
  const hay = `${candidate?.category || ''} ${candidate?.keyword_title || ''} ${candidate?.notes || ''}`.toLowerCase();
  if (!contexts.length) {
    return {
      contextKey: '',
      brandNames: (brand?.names || []).map((name) => String(name).trim()).filter(Boolean),
      productTitles: [],
      descriptions: [],
    };
  }
  let best = contexts[0];
  let bestScore = -1;
  for (const ctx of contexts) {
    const score = scoreContext(ctx.contextKey, hay);
    if (score > bestScore) {
      best = ctx;
      bestScore = score;
    }
  }
  if (bestScore <= 0) {
    return {
      contextKey: '',
      brandNames: flattenBrandNames(contexts),
      productTitles: contexts.flatMap((ctx) => ctx.productTitles || []),
      descriptions: contexts.flatMap((ctx) => ctx.descriptions || []),
    };
  }
  return best;
}
