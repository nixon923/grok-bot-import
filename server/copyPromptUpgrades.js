/**
 * S12 / S14 prompt append blocks for customized copy_prompts rows.
 */

export const S12_SEO_MARKER = 'BUYER KEYWORDS (inference only when user keywords empty';

export const S12_SEO_SYSTEM_APPENDIX = `Keyword sourcing: when TITLE_KEYWORDS_JSON contains any non-empty strings, those user keywords OVERRIDE everything below—use them verbatim (no synonym swaps). When TITLE_KEYWORDS_JSON is [] or only empty strings, run BUYER KEYWORDS first, then build titles.

BUYER KEYWORDS (inference only when user keywords empty; accurate, efficient, NO stuffing)
- Silently pick exactly 3–4 high-intent phrases shoppers type for this SKU (gender + category + evidenced material, weight, fit, season from supplier text and images). Weave them once each into natural Title Case—readable commas, not a keyword pile. Never repeat the same idea with synonyms (one leather term; one season pair; one fit word).
- Material phrasing when faux/PU/synthetic leather or equivalent is evidenced: Women's → Vegan Leather; Men's → Man-Made Leather (never both faux and vegan). Faux fur → Faux Fur. Polyester fleece / 摇粒绒 → Fleece. Cotton-rich blends → Cotton Blend.
- Never use the words "Faux Leather" or "Faux" in women's seo_title when vegan/man-made phrasing applies.
- Season: 1–2 words max from product type/weight—never all four seasons.`;

export const S12_SEO_USER_APPENDIX = `If TITLE_KEYWORDS_JSON is [] or empty, apply BUYER KEYWORDS in the system prompt (infer 3–4 shopper phrases with gendered material + season rules). If TITLE_KEYWORDS_JSON has values, ignore BUYER KEYWORDS and use only those keywords.`;

export const S14_LISTING_MARKER = '2b. GMC_DESCRIPTION';

export const S14_LISTING_SYSTEM_APPENDIX = `2b. GMC_DESCRIPTION (plain text for Google Merchant Center)
- 600–750 characters, plain text only. Factual only—no hype. Women's faux/PU/synthetic leather → say Vegan Leather (not Faux Leather). Men's → Man-Made Leather.

2. PRODUCT PAGE DESCRIPTION — exactly ONE (pick the best angle silently)
- description_angle: Witty, Luxury, Persuasive, Emotional, Craftsmanship, Fashion, Comfort.`;

export const S14_LISTING_USER_APPENDIX = `Return JSON must include description, bullets, description_angle, gmc_description (600–750 chars plain text; first ~160 chars hold deciding product facts; women's vegan leather wording per system rules).`;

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

export function upgradeListingPromptPair(system, user) {
  return {
    system_prompt: appendIfMissing(system, S14_LISTING_MARKER, S14_LISTING_SYSTEM_APPENDIX),
    user_prompt: appendIfMissing(user, 'gmc_description', S14_LISTING_USER_APPENDIX),
  };
}