/**
 * Deterministic post-processing applied AFTER AI copy generation.
 * These rules cannot be overridden by a stale DB-saved prompt.
 *
 * S15: material wording, season injection, gendered brand names.
 */

// ── Material wording ─────────────────────────────────────────────────────────

const FAUX_LEATHER_RE = /\b(faux\s+leather|pu\s+leather)\b/gi;

/**
 * Enforce market-correct leather wording by department/gender.
 * Women → "Vegan Leather", Men → "Man-Made Leather".
 * Applies to title, SEO title, and description text.
 */
export function enforceLeatherWording(text, gender) {
  if (!text) return text;
  const g = String(gender || '').toLowerCase();
  const isWomen = g === 'women' || g === 'female' || g === 'woman';
  const isMen = g === 'men' || g === 'male' || g === 'man';
  const replacement = isWomen ? 'Vegan Leather' : isMen ? 'Man-Made Leather' : null;
  if (!replacement) return text;
  return String(text).replace(FAUX_LEATHER_RE, replacement);
}

/**
 * Apply leather wording to all text fields in a copy result.
 */
export function enforceLeatherWordingOnCopy(copy, gender) {
  if (!copy) return copy;
  const g = gender;
  if (copy.chosen_title) copy.chosen_title = enforceLeatherWording(copy.chosen_title, g);
  if (copy.title) copy.title = enforceLeatherWording(copy.title, g);
  if (copy.seo_title) copy.seo_title = enforceLeatherWording(copy.seo_title, g);
  if (copy.description_html) copy.description_html = enforceLeatherWording(copy.description_html, g);
  // R77: gmc_description removed — leather wording applies to description_html only
  if (Array.isArray(copy.titles)) copy.titles = copy.titles.map((t) => enforceLeatherWording(t, g));
  if (Array.isArray(copy.seo_titles)) copy.seo_titles = copy.seo_titles.map((t) => enforceLeatherWording(t, g));
  return copy;
}

// ── Season ───────────────────────────────────────────────────────────────────

/**
 * Compute the current retail season from the current date in America/Vancouver.
 * Aug–Jan → "Winter Spring", Feb–Jul → "Spring Summer".
 */
export function computeSeason(now = new Date()) {
  // Get month in America/Vancouver
  const vanMonth = Number(
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/Vancouver', month: 'numeric' })
      .format(now),
  );
  // Aug (8) through Jan (1) → Winter Spring
  return (vanMonth >= 8 || vanMonth <= 1) ? 'Winter Spring' : 'Spring Summer';
}

/** Season-related words for detection in titles. */
const SEASON_WORDS = new Set([
  'fall', 'winter', 'autumn', 'spring', 'summer',
  'fall/winter', 'spring/summer', 'fall winter', 'spring summer',
]);

/** Categories that are evergreen (skip season injection). */
const EVERGREEN_CATEGORIES = new Set([
  'home-cushions', 'home-throws', 'home-decor', 'unisex-other',
]);

/** Product types where seasonal phrasing maps to natural search terms. */
const SEASONAL_PRODUCT_PHRASES = {
  'Winter Spring': {
    jacket: 'Winter Jacket', puffer: 'Winter Puffer', coat: 'Winter Coat',
    boots: 'Winter Boots', boot: 'Fall Boots', parka: 'Winter Parka',
    hoodie: 'Fall Hoodie', sweater: 'Fall Sweater', jumper: 'Autumn Jumper',
    cardigan: 'Fall Cardigan', vest: 'Winter Vest', fleece: 'Winter Fleece',
  },
  'Spring Summer': {
    dress: 'Summer Dress', sandals: 'Summer Sandals', sandal: 'Summer Sandals',
    top: 'Summer Top', shorts: 'Summer Shorts', linen: 'Spring Linen',
    blouse: 'Spring Blouse', skirt: 'Summer Skirt', tank: 'Summer Tank',
  },
};

/**
 * Check if an SEO title already contains a season word.
 */
export function hasSeason(seoTitle) {
  const lower = String(seoTitle || '').toLowerCase();
  for (const word of SEASON_WORDS) {
    if (lower.includes(word)) return true;
  }
  return false;
}

/**
 * Check if a category is evergreen (no season needed).
 */
export function isEvergreen(category) {
  return EVERGREEN_CATEGORIES.has(String(category || '').toLowerCase());
}

/**
 * Ensure a seasonal product's SEO title includes a season word.
 * Returns the title unchanged if it already has one or is evergreen.
 * Tries to insert a natural seasonal phrase; falls back to appending season.
 * Respects max 150 chars (leaves room for Simprosys color+size append).
 */
export function ensureSeasonInSeoTitle(seoTitle, { category, season } = {}) {
  let title = String(seoTitle || '').trim();
  if (!title) return title;
  // Old phrase from the model → current wording.
  title = title.replace(/\bfall[\s/]+winter\b/gi, 'Winter Spring');
  if (isEvergreen(category)) return title;
  if (hasSeason(title)) return title;
  const currentSeason = season || computeSeason();

  // Try to find a product type word and insert a natural seasonal phrase
  const phrases = SEASONAL_PRODUCT_PHRASES[currentSeason] || {};
  const titleLower = title.toLowerCase();
  for (const [keyword, phrase] of Object.entries(phrases)) {
    const idx = titleLower.indexOf(keyword);
    if (idx >= 0) {
      // Replace first occurrence of the keyword with the seasonal phrase
      const before = title.slice(0, idx);
      const after = title.slice(idx + keyword.length);
      const candidate = `${before}${phrase}${after}`.replace(/\s+/g, ' ').trim();
      if (candidate.length <= 140) return candidate;
    }
  }

  // Fallback: append season before the last comma segment if room
  if (title.length + currentSeason.length + 2 <= 140) {
    const lastComma = title.lastIndexOf(',');
    if (lastComma > 40) {
      return `${title.slice(0, lastComma)}, ${currentSeason}${title.slice(lastComma)}`;
    }
    return `${title}, ${currentSeason}`;
  }

  return title; // Can't fit without exceeding limit
}

// ── Gendered brand names ─────────────────────────────────────────────────────

export const WOMEN_NAMES = [
  'Clara', 'Sienna', 'Margot', 'Elise', 'Ivy', 'Penelope', 'Victoria',
  'Abigail', 'Alessia', 'Maren', 'Sloane', 'Léa', 'Rosalind', 'Camille',
  'Adelaide', 'Beatrice', 'Colette', 'Daphne', 'Estelle', 'Genevieve',
  'Helena', 'Isadora', 'Josephine', 'Louisa', 'Madeline', 'Noelle',
  'Ophelia', 'Priscilla', 'Rosemary', 'Vivienne',
];

export const MEN_NAMES = [
  'Forge', 'Apex', 'Drift', 'Sterling', 'Clifford', 'Stryde', 'Jonathan',
  'Blake', 'Holloway', 'Rhys', 'Calder', 'Beckett', 'Calloway', 'Dashiell',
  'Emerson', 'Fletcher', 'Garrison', 'Hawthorne', 'Irving', 'Kensington',
  'Lancaster', 'Morrison', 'Pemberton', 'Reginald', 'Sullivan', 'Thatcher',
  'Weston', 'Ashford', 'Barrett', 'Crawford',
];

export const NEUTRAL_NAMES = [
  'Ridge', 'Summit', 'Haven', 'Cove', 'Ember', 'Wilder', 'Lark',
  'Aspen', 'Cedar', 'Briar', 'Finch', 'Sage', 'Rowan', 'Birch',
  'Meadow', 'Wren', 'Harbor', 'Elm', 'Fern', 'Maple',
];

/**
 * Get the appropriate name pool for a gender/department.
 */
export function genderedNamePool(gender, department) {
  const g = String(gender || '').toLowerCase();
  const d = String(department || '').toLowerCase();
  if (d === 'home' || d === 'decor') return NEUTRAL_NAMES;
  if (g === 'women' || g === 'female' || g === 'woman') return WOMEN_NAMES;
  if (g === 'men' || g === 'male' || g === 'man') return MEN_NAMES;
  return NEUTRAL_NAMES;
}

/**
 * Pick a brand name from the gendered pool, avoiding recently used names.
 */
export function pickGenderedName(gender, department, { avoid = [], random = Math.random } = {}) {
  const pool = genderedNamePool(gender, department);
  const avoidSet = new Set((avoid || []).map((n) => String(n).toLowerCase()));
  const eligible = pool.filter((n) => !avoidSet.has(n.toLowerCase()));
  const use = eligible.length ? eligible : pool;
  const index = Math.min(use.length - 1, Math.floor(random() * use.length));
  return use[index];
}

// ── Full post-process pipeline ───────────────────────────────────────────────

/**
 * Apply all deterministic post-processing to a copy result.
 * Called after AI generation in both legacy (copy.js) and v2 (copyV2.js) paths.
 *
 * @param {Object} copy — mutable copy result
 * @param {Object} context — { gender, category, season }
 * @returns {Object} the same copy object, mutated
 */
export function postProcessCopy(copy, { gender, category, season } = {}) {
  if (!copy) return copy;
  enforceLeatherWordingOnCopy(copy, gender);
  if (copy.seo_title) {
    copy.seo_title = ensureSeasonInSeoTitle(copy.seo_title, { category, season });
  }
  if (Array.isArray(copy.seo_titles)) {
    copy.seo_titles = copy.seo_titles.map((t) => ensureSeasonInSeoTitle(t, { category, season }));
  }
  return copy;
}
