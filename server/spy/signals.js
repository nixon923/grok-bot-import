const STOP = new Set(['the', 'and', 'for', 'with', 'womens', 'women', 'mens', 'men', 'ladies', 'damen', 'herren']);

const FW = /\b(fall|autumn|winter|wool|coats?|parka|knits?|sweaters?|jumper|cashmere|fleece|boots?|scarfs?|scarves|thermal|corduroy|flannel|puffer|turtleneck|pullover|shearling|sherpa|beanie|mittens?|gloves?|snow|ski|christmas|xmas|quilted)\b|(?:down\s+jacket|faux\s+fur|fleece[- ]lined)/i;
const SS = /\b(spring|summer|linen|sandals?|shorts?|swim|swimsuit|bikini|sundress|resort|espadrille|tank|cami|sleeveless|beach|kaftan|sarong|romper|slides?|bermuda)\b|(?:crop[- ]top|mini[- ]dress|flip[- ]flop|cover[- ]up)/i;
const HOME = /\b(home|cushion|decor|kitchen|throw|blanket|furniture|candle|vase|bedding|towel|duvet)\b/i;
const MEN = /\b(men|mens|herren|homme)\b/i;
const WOMEN = /\b(women|womens|ladies|damen|femme)\b/i;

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
export function classifyListing({ title, productType, tags, storeCategory, collection } = {}) {
  const hay = `${title || ''} ${productType || ''} ${(Array.isArray(tags) ? tags : []).join(' ')} ${storeCategory || ''} ${collection || ''}`;
  const { season, hit: seasonHit } = seasonLabel(hay);
  const men = MEN.test(hay) && !WOMEN.test(hay);
  const women = WOMEN.test(hay);
  const home = HOME.test(hay) && !men && !women;
  let department = 'misc';
  let deptHit = false;
  if (home) {
    department = 'home';
    deptHit = true;
  } else if (men) {
    department = 'men';
    deptHit = true;
  } else if (women) {
    department = 'women';
    deptHit = true;
  }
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
