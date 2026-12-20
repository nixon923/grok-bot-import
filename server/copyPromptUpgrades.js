/**
 * S12 / S14 / R77 prompt append/upgrade blocks for customized copy_prompts rows.
 */

export const S12_SEO_MARKER = 'BUYER KEYWORDS (inference only when user keywords empty';

export const S12_SEO_SYSTEM_APPENDIX = `Keyword sourcing: when TITLE_KEYWORDS_JSON contains any non-empty strings, those user keywords OVERRIDE everything below\u2014use them verbatim (no synonym swaps). When TITLE_KEYWORDS_JSON is [] or only empty strings, run BUYER KEYWORDS first, then build titles.

BUYER KEYWORDS (inference only when user keywords empty; accurate, efficient, NO stuffing)
- Silently pick exactly 3\u20134 high-intent phrases shoppers type for this SKU (gender + category + evidenced material, weight, fit, season from supplier text and images). Weave them once each into natural Title Case\u2014readable commas, not a keyword pile. Never repeat the same idea with synonyms (one leather term; one season pair; one fit word).
- Material phrasing when faux/PU/synthetic leather or equivalent is evidenced: Women's \u2192 Vegan Leather; Men's \u2192 Man-Made Leather (never both faux and vegan). Faux fur \u2192 Faux Fur. Polyester fleece / \u6447\u7c92\u7ed2 \u2192 Fleece. Cotton-rich blends \u2192 Cotton Blend.
- Never use the words "Faux Leather" or "Faux" in women's seo_title when vegan/man-made phrasing applies.
- Season: 1\u20132 words max from product type/weight\u2014never all four seasons.`;

export const S12_SEO_USER_APPENDIX = `If TITLE_KEYWORDS_JSON is [] or empty, apply BUYER KEYWORDS in the system prompt (infer 3\u20134 shopper phrases with gendered material + season rules). If TITLE_KEYWORDS_JSON has values, ignore BUYER KEYWORDS and use only those keywords.`;

// Legacy S14 markers and appendixes (kept for exact-match stripping in R77 migration)
export const S14_LISTING_MARKER = '2b. GMC_DESCRIPTION';

export const S14_LISTING_SYSTEM_APPENDIX = `2b. GMC_DESCRIPTION (plain text for Google Merchant Center)
- 600\u2013750 characters, plain text only. Factual only\u2014no hype. Women's faux/PU/synthetic leather \u2192 say Vegan Leather (not Faux Leather). Men's \u2192 Man-Made Leather.

2. PRODUCT PAGE DESCRIPTION \u2014 exactly ONE (pick the best angle silently)
- description_angle: Witty, Luxury, Persuasive, Emotional, Craftsmanship, Fashion, Comfort.`;

export const S14_LISTING_USER_APPENDIX = `Return JSON must include description, bullets, description_angle, gmc_description (600\u2013750 chars plain text; first ~160 chars hold deciding product facts; women's vegan leather wording per system rules).`;

// ── R77: description-only spec ──────────────────────────────────────────────

export const R77_MARKER = 'R77_DESCRIPTION_SPEC';

export const R77_DESCRIPTION_SPEC = `This description IS the Google Merchant Center description. Simprosys syncs the product description to GMC. HARD LIMIT: the description (hook + paragraphs + bullets, plain text, size chart excluded) must be 650\u2013950 characters. AIM FOR 750\u2013900. SELF-CHECK: before returning, count the plain-text characters. If the count is over 900, shorten the body; if under 700, add one useful factual sentence. Count again. Do NOT return gmc_description or seo_description.

Structure (use real newlines between blocks):
  1. Hook (own line, under ~90 chars): a punchy line a human wants to read. Clearest unique benefit or feeling.
  2. Deciding-facts paragraph (1\u20132 sentences, right after a blank line): what the product is, key material (evidenced), shape/cut/construction, who it is for, colour if only one colour. Hook + this paragraph together must put product type, audience and material inside the first ~160 characters.
  3. Body (1\u20132 short paragraphs, ~250\u2013400 chars total, after a blank line): real shopper language, no keyword stuffing. Work in the search phrases people type to find this product. Reach both cold (search intent) and warm (feel, styling) audiences. Cover at least two different angles of intent. Every claim must be supported by source text, attributes or the images.
  4. Bullets (4\u20136, factual, 3\u20139 words each, no trailing period): materials, construction, closure/hardware, dimensions/fit, care, capacity. Specs only, no fluff.`;

/** R87: runtime length rule, appended when a saved (DB) listing prompt lacks it. */
export const R87_LENGTH_MARKER = 'AIM FOR 750';
export const R87_LENGTH_RULE = `HARD LIMIT: the description (hook + paragraphs + bullets, plain text, size chart excluded) must be 650\u2013950 characters. AIM FOR 750\u2013900. SELF-CHECK: before returning, count the plain-text characters. If the count is over 900, shorten the body; if under 700, add one useful factual sentence. Count again.`;

/** R98: bullets appear once — appended at runtime when a saved prompt lacks it. */
export const R98_BULLETS_MARKER = 'no bullets; bullets go only in the bullets array';
export const R98_BULLETS_RULE = 'description = hook, deciding-facts paragraph and body only, no bullets; bullets go only in the bullets array. Never repeat a bullet inside description (no "- " or "• " lines, no lists).';

export function appendIfMissing(text, marker, appendix) {
  const body = String(text || '');
  if (!body.trim() || body.includes(marker)) return body;
  return `${body.trim()}\n\n${appendix}`;
}

export function upgradeSeoPromptPair(system, user) {
  return {
    system_prompt: appendIfMissing(system, S12_SEO_MARKER, S12_SEO_SYSTEM_APPENDIX),
    user_prompt: appendIfMissing(user, 'TITLE_KEYWORDS_JSON is [] or empty', S12_SEO_USER_APPENDIX),
  };
}

/**
 * Strip legacy GMC blocks from listing prompts so R77 can cleanly append.
 */
export function stripGmcBlocks(system, user) {
  let s = String(system || '');
  let u = String(user || '');

  // Strip the exact S14 appendix strings if present
  s = s.replace(S14_LISTING_SYSTEM_APPENDIX, '').trim();
  u = u.replace(S14_LISTING_USER_APPENDIX, '').trim();

  // Strip any "2b. GMC_DESCRIPTION ..." section up to next blank line or numbered section
  s = s.replace(/\n*2b\.\s*GMC_DESCRIPTION[^\n]*(?:\n(?!\n|\d+\.).*)*\n*/gi, '\n\n');

  // Strip ,"gmc_description":"" from JSON schema line
  u = u.replace(/,\s*"gmc_description"\s*:\s*"[^"]*"/g, '');

  // Strip any sentence beginning with "gmc_description:" in user prompt
  u = u.replace(/\bgmc_description:[^\n]*/g, '');

  // Clean up double blank lines
  s = s.replace(/\n{3,}/g, '\n\n').trim();
  u = u.replace(/\n{3,}/g, '\n\n').trim();

  return { system: s, user: u };
}

/**
 * Idempotent: strip GMC blocks, then if R77_MARKER missing append the spec block.
 * The default prompt already contains the marker, so upgrades are a no-op on defaults.
 */
export function upgradeListingPromptPair(system, user) {
  const stripped = stripGmcBlocks(system, user);
  let s = stripped.system;
  let u = stripped.user;

  if (!s.includes(R77_MARKER)) {
    s = `${s.trim()}\n\n[${R77_MARKER}] The following OVERRIDES any earlier description length/format rule. Do NOT return gmc_description.\n${R77_DESCRIPTION_SPEC}`;
  }

  // Ensure user prompt does not ask for gmc_description
  if (u.includes('"gmc_description"')) {
    u = u.replace(/,?\s*"gmc_description"\s*:\s*"[^"]*"/g, '');
  }

  return {
    system_prompt: s.trim(),
    user_prompt: u.trim(),
  };
}
