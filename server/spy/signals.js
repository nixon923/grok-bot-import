const STOP = new Set(['the', 'and', 'for', 'with', 'womens', 'women', 'mens', 'men', 'ladies', 'damen', 'herren']);

const FW = /\b(fall|autumn|winter|wool|coats?|parka|knits?|sweaters?|jumper|cashmere|fleece|boots?|scarfs?|scarves|thermal|corduroy|flannel|puffer|turtleneck|pullover|shearling|sherpa|beanie|mittens?|gloves?|snow|ski|christmas|xmas|advent|festive|quilted)\b|(?:down\s+jacket|faux\s+fur|fleece[- ]lined)/i;
const SS = /\b(spring|summer|linen|sandals?|shorts?|swim|swimsuit|bikini|sundress|resort|espadrille|tank|cami|sleeveless|beach|kaftan|sarong|romper|slides?|bermuda)\b|(?:crop[- ]top|mini[- ]dress|flip[- ]flop|cover[- ]up)/i;
const HOME = /\b(home|cushion|decor|kitchen|throw|blanket|furniture|candle|vase|bedding|towel|duvet|ornament|christmas tree|garland|lantern|lamp|lights?|advent|tent|playhouse|placemat|towel rack|organizer|toy|candle holder|bird|garden|bird feeder)\b/i;
// EN + DE (Herren/Damen) + NL (heren/dames) + FR (homme/femme)
const MEN = /\b(men|mens|herren|homme|heren)\b/i;
const WOMEN = /\b(women|womens|ladies|damen|femme|dames)\b/i;

export const CLASSIFIER_VERSION = 2;

export function seasonLabel(text) {
  const fw = FW.test(String(text || ''));
  const ss = SS.test(String(text || ''));
  if (fw && !ss) return { season: 'winter', hit: true };
  if (ss && !fw) return { season: 'summer', hit: true };
  return { season: 'evergreen', hit: false };
}

export function seasonOf(text) {
  const fw = FW.test(String(text || ''));
  const ss = SS.test(String(text || ''));
  if (fw && !ss) return 'fw';
  if (ss && !fw) return 'ss';
  return 'all';
}

function clothingKind(hay) {
  if (/\b(shoe|shoes|boot|boots|loafer|sneaker|sandal|heel|heels|trainer)\b/i.test(hay)) return 'SHOES';
  if (/\b(bag|bags|tote|clutch|purse)\b/i.test(hay)) return 'BAGS';
  if (/\b(pant|pants|trouser|trousers|skirt|short|shorts|jean|jeans)\b/i.test(hay)) return 'BOTTOMS';
  return 'CLOTHING';
}

// Deterministic, versioned. No model calls. Unknown season is evergreen and
// unknown department is misc, both stored as low confidence.
//
// Department classification order (v2):
//   1. HOME hit in product text (title/productType/tags/collection) → home
//   2. Explicit MEN hit in product text, no WOMEN → men
//   3. WOMEN hit in product text → women
//   4. Fallback to storeCategory (women/men only, no home fallback)
//   5. else misc
// A product with both MEN and WOMEN in its own text is misc (unisex).
export function classifyListing({ title, productType, tags, storeCategory, collection } = {}) {
  // Product-own text: title, productType, tags, collection (no storeCategory yet)
  const productHay = `${title || ''} ${productType || ''} ${(Array.isArray(tags) ? tags : []).join(' ')} ${collection || ''}`;
  // Full hay includes storeCategory only for season (which is global to the store anyway)
  const hay = `${productHay} ${storeCategory || ''}`;
  const { season, hit: seasonHit } = seasonLabel(hay);

  // Classify department from product text first; storeCategory is fallback only.
  const prodMen = MEN.test(productHay);
  const prodWomen = WOMEN.test(productHay);
  const prodHome = HOME.test(productHay);
  let department = 'misc';
  let deptHit = false;
  if (prodHome && !prodMen && !prodWomen) {
    // HOME wins when no gender signal overrides it
    department = 'home';
    deptHit = true;
  } else if (prodMen && !prodWomen) {
    department = 'men';
    deptHit = true;
  } else if (prodWomen && !prodMen) {
    department = 'women';
    deptHit = true;
  } else if (!prodHome && !prodMen && !prodWomen) {
    // No product-level hit: fall back to storeCategory
    const storeLower = String(storeCategory || '').toLowerCase();
    if (WOMEN.test(storeLower)) {
      department = 'women';
      deptHit = false; // low confidence — store fallback
    } else if (MEN.test(storeLower)) {
      department = 'men';
      deptHit = false;
    }
    // No home fallback from storeCategory (store label "Women's Fashion" ≠ home)
  }
  // prodMen && prodWomen → misc (unisex), leave as 'misc'
  const kind = clothingKind(hay);
  const category_path = department === 'women'
    ? `WOMEN>${kind}`
    : department === 'men'
      ? `MEN>${kind}`
      : department === 'home'
        ? 'MISC>ALL'
        : '';
  return {
    season,
    department,
    confidence: seasonHit && deptHit ? 'high' : 'low',
    version: CLASSIFIER_VERSION,
    audience: department === 'misc' ? 'general' : department,
    category_path,
    legacy_season: season === 'winter' ? 'fw' : season === 'summer' ? 'ss' : 'all',
    season_hit: seasonHit,
  };
}

export function classifyAudience({ title, productType, tags, storeCategory }) {
  const hay = `${title || ''} ${productType || ''} ${(tags || []).join(' ')}`.toLowerCase();
  const store = String(storeCategory || '').toLowerCase();
  if (/\b(home|cushion|linen|decor|kitchen|throw|blanket)\b/.test(hay) || /\bhome\b/.test(store)) {
    return { audience: 'home', category_path: 'MISC>ALL' };
  }
  const men = /\b(men|mens|herren)\b/.test(hay) && !/\bwomen/.test(hay);
  const women = /\b(women|womens|ladies|damen|femme)\b/.test(hay) || (/\bwomen/.test(store) && !men);
  let audience = men ? 'men' : women ? 'women' : 'general';
  if (audience === 'general' && /\bmen/.test(store)) audience = 'men';
  let kind = 'CLOTHING';
  if (/\b(shoe|shoes|boot|boots|loafer|sneaker|sandal|heel|heels|trainer)\b/.test(hay)) kind = 'SHOES';
  else if (/\b(bag|bags|tote|clutch|purse)\b/.test(hay)) kind = 'BAGS';
  else if (/\b(pant|pants|trouser|trousers|skirt|short|shorts|jean|jeans)\b/.test(hay)) kind = 'BOTTOMS';
  const category_path = audience === 'women' ? `WOMEN>${kind}` : audience === 'men' ? `MEN>${kind}` : '';
  return { audience, category_path };
}

export function titleTokens(title) {
  return [...new Set(String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((word) => word.length > 2 && !STOP.has(word)))];
}

export function titleSignature(title) {
  return titleTokens(title).sort().join(' ');
}

export function imageFilename(url) {
  const base = decodeURIComponent(String(url || '').split('?')[0].split('/').pop() || '');
  return base
    .toLowerCase()
    .replace(/\.(jpg|jpeg|png|webp|avif|gif)$/i, '')
    .replace(/_(grande|large|medium|small|compact|pico|icon|master|\d+x\d*)$/i, '')
    .replace(/_\d+$/i, '');
}

const GENERIC_IMAGE = new Set(['', 'image', 'img', 'product', 'placeholder', 'no-image', 'default']);

export function sameProduct(left, right) {
  const sigA = titleSignature(left.title);
  const sigB = titleSignature(right.title);
  if (sigA && sigA === sigB && titleTokens(left.title).length >= 3) return 'title';
  const fileA = imageFilename(left.image_url);
  const fileB = imageFilename(right.image_url);
  if (fileA && fileA === fileB && fileA.length >= 8 && !GENERIC_IMAGE.has(fileA)) return 'image';
  return '';
}

export function daysOld(createdAt, now) {
  const created = Date.parse(createdAt || '');
  if (!Number.isFinite(created)) return null;
  return (now - created) / 86400000;
}

// previous: { handles:Set, best: Map<handle, rank> } or null
export function signalsForProduct(product, { previous, now, rank, priceSignals = false }) {
  const out = [];
  const age = daysOld(product.created_at_shop, now);
  const fresh = age != null && age >= 0 && age <= 7;
  const seenBefore = previous?.handles?.has(product.handle);
  if (fresh && !seenBefore) {
    out.push({ kind: 'new_launch', score: 100, detail: 'Created in the last 7 days and not in the previous snapshot.' });
  }
  if (previous?.best && rank) {
    const before = previous.best.get(product.handle);
    if (!before) {
      out.push({
        kind: 'rank_jump',
        score: 40 + (fresh ? 50 : 0),
        detail: fresh
          ? `New best-seller at #${rank}, and it launched this week.`
          : `Entered the best-seller list at #${rank}.`,
      });
    } else if (before - rank >= 20) {
      out.push({
        kind: 'rank_jump',
        score: Math.min(80, before - rank) + (fresh ? 50 : 0),
        detail: `Rank moved from #${before} to #${rank}.`,
      });
    }
  }
  if (priceSignals && previous?.prices) {
    const old = previous.prices.get(product.handle);
    const next = Number(product.price);
    if (old != null && Number.isFinite(next) && next < old) {
      out.push({ kind: 'price_drop', score: 10, detail: `Price moved from ${old} to ${next}.` });
    }
    if (previous.available?.get(product.handle) === true && product.available === false) {
      out.push({ kind: 'sellout', score: 5, detail: 'No variant is available.' });
    }
  }
  return out;
}
