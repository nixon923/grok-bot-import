// R98: per-store AI Picks suggestion categories. One rule, used by the auto
// fill, manual fills, MCP list_spy_candidates and add_to_shelf.
//
// Store setting `pick_categories`: any of womens_fashion, mens_fashion,
// home_kitchen, general. `general` (alone or with others) = all products.

export const PICK_CATEGORIES = ['womens_fashion', 'mens_fashion', 'home_kitchen', 'general'];
export const DEFAULT_PICK_CATEGORIES = ['general'];
export const PICK_CATEGORY_LABELS = {
  womens_fashion: "Women's Fashion",
  mens_fashion: "Men's Fashion",
  home_kitchen: 'Home & Kitchen',
  general: 'General',
};

const ALIASES = {
  women: 'womens_fashion', womens: 'womens_fashion', "women's fashion": 'womens_fashion', womens_fashion: 'womens_fashion',
  men: 'mens_fashion', mens: 'mens_fashion', "men's fashion": 'mens_fashion', mens_fashion: 'mens_fashion',
  home: 'home_kitchen', kitchen: 'home_kitchen', 'home & kitchen': 'home_kitchen', home_kitchen: 'home_kitchen',
  general: 'general', all: 'general',
};

/** Clean a user/Claude list into known categories (unknown dropped, order kept). */
export function normalizeCategories(list) {
  const raw = Array.isArray(list) ? list : String(list ?? '').split(',');
  const out = [];
  for (const item of raw) {
    const key = ALIASES[String(item || '').trim().toLowerCase()];
    if (key && !out.includes(key)) out.push(key);
  }
  return out;
}

export function storeCategories(store) {
  const list = normalizeCategories(store?.pick_categories);
  return list.length ? list : [...DEFAULT_PICK_CATEGORIES];
}

// Clear fashion kinds (shoes, bags, clothing, accessories, jewellery).
const FASHION_RE = /\b(shoe|shoes|sneaker|sneakers|boot|boots|loafer|loafers|sandal|sandals|heel|heels|slipper|slippers|mule|mules|bag|bags|tote|totes|clutch|purse|wallet|backpack|belt|belts|scarf|scarves|hat|hats|cap|beanie|gloves|sunglasses|watch|jewelry|jewellery|necklace|bracelet|earrings?|ring|dress|dresses|skirt|shirt|shirts|tee|t-shirt|top|tops|blouse|sweater|jumper|cardigan|hoodie|sweatshirt|jacket|jackets|coat|coats|blazer|vest|gilet|pant|pants|trousers|jeans|shorts|leggings|suit|polo|knit|knitwear|clothing|apparel|socks|swimwear|bikini|lingerie|bra|pajamas?|pyjamas?)\b/i;

/**
 * Category of one product: 'womens_fashion' | 'mens_fashion' | 'home_kitchen'
 * | 'fashion' (unisex fashion) | 'misc'.
 * Input: { department, category_path, product_type, tags, title, store_category }.
 */
export function productCategory(item = {}) {
  const dept = String(item.department || item.class_department || '').toLowerCase();
  if (dept === 'women') return 'womens_fashion';
  if (dept === 'men') return 'mens_fashion';
  if (dept === 'home') return 'home_kitchen';
  const storeCat = String(item.store_category || '').toLowerCase();
  if (storeCat === 'women') return 'womens_fashion';
  if (storeCat === 'men') return 'mens_fashion';
  if (storeCat === 'home') return 'home_kitchen';
  const path = String(item.category_path || '').toUpperCase();
  if (path.startsWith('WOMEN>')) return 'womens_fashion';
  if (path.startsWith('MEN>')) return 'mens_fashion';
  const tags = Array.isArray(item.tags) ? item.tags.join(' ') : String(item.tags || '');
  const hay = `${item.title || ''} ${item.product_type || ''} ${tags}`;
  if (FASHION_RE.test(hay) || /SHOE|BAG|CLOTHING|BOTTOM/.test(path)) return 'fashion';
  return 'misc';
}

/** Does this product belong on a store with these categories? */
export function categoryAllowed(item, categories) {
  const cats = normalizeCategories(categories);
  if (!cats.length || cats.includes('general')) return true;
  const cat = item?._cat || productCategory(item);
  if (cat === 'fashion') return cats.includes('womens_fashion') && cats.includes('mens_fashion');
  return cats.includes(cat);
}

/** Short label for a product category ('fashion' / 'misc' included). */
export function categoryLabel(cat) {
  if (cat === 'fashion') return 'Fashion (unisex)';
  if (cat === 'misc') return 'Other';
  return PICK_CATEGORY_LABELS[cat] || cat;
}

// R98: non-products competitors list in their catalogs. One list; used by the
// auto fill and MCP list_spy_candidates (include_junk: true disables it there).
export const JUNK_PATTERNS = [
  /\bgift ?cards?\b/i,
  /\be-?gift\b/i,
  /^\s*(eco|express|priority|free|standard|international|worldwide|green)?\s*shipping\b/i,
  /\bshipping (protection|insurance|fee|cost|upgrade)\b/i,
  /\b(package|parcel|order|route|delivery) (protection|insurance)\b/i,
  /^\s*(product |order )?insurance\b/i,
  /\b(extended )?warrant(y|ies)\b/i,
  /^\s*tips?\b/i,
  /\btip (jar|the team)\b/i,
  /\bgratuity\b/i,
  /^\s*donation\b/i,
  /^\s*(free )?samples?\b/i,
  /\bsample (pack|kit|box)\b/i,
  /\b(fabric|colou?r) swatch(es)?\b/i,
  /\btest product\b/i,
  /^\s*test\b/i,
  /\bdo not (buy|purchase)\b/i,
  /\bpriority (processing|handling)\b/i,
  /^\s*gift wrap(ping)?\b/i,
  /\bcarbon[- ]neutral (shipping|delivery|order)\b/i,
];

export function isJunkProduct(item = {}) {
  const hay = `${item.title || ''} ${item.product_type || ''}`;
  return JUNK_PATTERNS.some((re) => re.test(hay));
}
