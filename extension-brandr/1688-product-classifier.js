/** Browser build — product classifier for extension prepare sheet. */
(function (global) {
  'use strict';
/**
 * Keyword-based product classifier for 1688 imports.
 * Pure string matching — outputs [GENDER][CATEGORY][SUBCATEGORY?] tags.
 */

const GENDER_KEYWORDS = {
  WOMEN: [
    'women', 'woman', "women's", "woman's", 'female', 'ladies', "ladies'", 'lady',
    'girls', 'girl', 'feminine', 'womens',
    'heels', 'heel', 'dress', 'skirt', 'blouse', 'bra', 'bikini', 'lingerie',
    'sundress', 'maxi dress', 'mini skirt', 'bodysuit', 'corset',
  ],
  MEN: [
    'men', 'man', "men's", "man's", 'male', 'guys', 'gentleman', 'mens',
    'boys', 'boy',
    'polo', 'suit jacket', 'blazer', 'necktie', 'tie',
  ],
  KIDS: [
    'kids', 'kid', 'children', "children's", 'child', 'toddler', 'baby', 'infant',
    'boys', 'girls', 'youth', 'junior', 'little ones',
  ],
  UNISEX: [
    'unisex', 'gender neutral', 'neutral', 'couple', 'couples',
  ],
};

const CATEGORY_KEYWORDS = {
  SHOES: [
    'shoe', 'shoes', 'heel', 'heels', 'sandal', 'sandals', 'sneaker', 'sneakers',
    'boot', 'boots', 'flat', 'flats', 'loafer', 'loafers', 'pump', 'pumps',
    'mule', 'mules', 'wedge', 'wedges', 'slipper', 'slippers', 'espadrille',
    'stiletto', 'stilettos', 'platform shoe', 'ankle boot', 'knee boot',
    'oxford', 'oxfords', 'derby', 'moccasin', 'clog', 'clogs', 'flip flop',
    'flip flops', 'thong sandal', 'ballet flat', 'kitten heel', 'block heel',
  ],
  CLOTHING: [
    'dress', 'dresses', 'skirt', 'skirts', 'top', 'tops', 'shirt', 'shirts',
    'blouse', 'blouses', 'pants', 'trousers', 'shorts', 'jeans', 'leggings',
    'jacket', 'coat', 'hoodie', 'sweatshirt', 'sweater', 'pullover',
    'vest', 't-shirt', 'tee', 'bodysuit', 'jumpsuit', 'romper', 'overalls',
    'cardigan', 'blazer', 'suit', 'polo', 'tunic', 'kaftan', 'coverup',
    'cover up', 'cover-up', 'bikini', 'swimsuit', 'swimwear', 'swim',
    'tankini', 'one-piece', 'lingerie', 'underwear', 'bra', 'corset',
    'midi dress', 'maxi dress', 'mini dress', 'sundress', 'wrap dress',
    'a-line', 'shirt dress', 'cargo pants', 'wide leg', 'culottes',
    'ruffle', 'lace dress',
  ],
  BAGS: [
    'bag', 'bags', 'handbag', 'handbags', 'tote', 'totes', 'purse', 'purses',
    'clutch', 'clutches', 'backpack', 'backpacks', 'satchel', 'crossbody',
    'shoulder bag', 'bucket bag', 'hobo bag', 'messenger bag', 'belt bag',
    'fanny pack', 'pouch', 'wallet bag', 'mini bag',
  ],
  JEWELLERY: [
    'jewellery', 'jewelry', 'necklace', 'necklaces', 'bracelet', 'bracelets',
    'ring', 'rings', 'earring', 'earrings', 'anklet', 'anklets', 'brooch',
    'pendant', 'chain', 'charm', 'bangle', 'bangles', 'choker', 'locket',
    'stud', 'studs', 'hoop', 'hoops', 'cuff', 'cuffs',
  ],
  ACCESSORIES: [
    'sunglasses', 'sunglass', 'glasses', 'eyewear', 'shades',
    'hat', 'hats', 'cap', 'caps', 'beanie', 'beret', 'bucket hat', 'fedora',
    'belt', 'belts', 'scarf', 'scarves', 'wrap', 'shawl',
    'watch', 'watches', 'gloves', 'glove', 'socks', 'sock',
    'hair clip', 'hair band', 'headband', 'scrunchie',
    'wallet', 'wallets', 'cardholder', 'card holder', 'keychain',
    'umbrella',
  ],
  BEAUTY: [
    'makeup', 'lipstick', 'foundation', 'concealer', 'mascara', 'eyeliner',
    'blush', 'highlighter', 'serum', 'moisturizer', 'skincare', 'skin care',
    'perfume', 'fragrance', 'nail polish', 'nail art',
    'hair extension', 'wig', 'lashes', 'false lashes',
  ],
};

const SUBCATEGORY_KEYWORDS = {
  HEELS: [
    'heel', 'heels', 'stiletto', 'stilettos', 'pump', 'pumps', 'kitten heel',
    'block heel', 'wedge heel', 'cone heel', 'platform heel', 'high heel',
  ],
  SANDALS: [
    'sandal', 'sandals', 'flip flop', 'flip flops', 'thong', 'slide', 'slides',
    'espadrille', 'gladiator sandal', 'strappy sandal', 'beach sandal',
  ],
  SNEAKERS: [
    'sneaker', 'sneakers', 'trainer', 'trainers', 'athletic shoe', 'running shoe',
    'sport shoe', 'canvas shoe', 'tennis shoe',
  ],
  BOOTS: [
    'boot', 'boots', 'ankle boot', 'knee boot', 'thigh boot', 'chelsea boot',
    'combat boot', 'cowboy boot', 'rain boot', 'over the knee',
  ],
  FLATS: [
    'flat', 'flats', 'ballet flat', 'loafer', 'loafers', 'oxford', 'oxfords',
    'moccasin', 'slip on', 'slip-on', 'slipper', 'slippers', 'mule', 'mules',
    'clog', 'clogs',
  ],
  LOAFERS: [
    'loafer', 'loafers', 'penny loafer', 'moccasin',
  ],
  DRESSES: [
    'dress', 'dresses', 'sundress', 'maxi dress', 'midi dress', 'mini dress',
    'wrap dress', 'shirt dress', 'bodycon', 'a-line dress', 'skater dress',
    'slip dress', 'gown', 'jumpsuit', 'romper',
  ],
  TOPS: [
    'top', 'tops', 'shirt', 'shirts', 'blouse', 'blouses', 't-shirt', 'tee',
    'tank top', 'camisole', 'crop top', 'hoodie', 'sweatshirt', 'sweater',
    'pullover', 'cardigan', 'polo', 'vest top', 'bodysuit', 'tunic',
  ],
  BOTTOMS: [
    'pants', 'trousers', 'shorts', 'jeans', 'skirt', 'skirts', 'leggings',
    'culottes', 'wide leg', 'cargo pants', 'joggers', 'sweatpants',
  ],
  SWIMWEAR: [
    'bikini', 'swimsuit', 'swimwear', 'swim', 'tankini', 'one-piece',
    'bathing suit', 'coverup', 'cover up', 'cover-up', 'beach dress',
    'beach skirt', 'sarong',
  ],
  OUTERWEAR: [
    'jacket', 'coat', 'blazer', 'overcoat', 'trench', 'parka', 'windbreaker',
    'puffer', 'down jacket', 'raincoat',
  ],
  SUNGLASSES: [
    'sunglasses', 'sunglass', 'shades', 'eyewear', 'uv400', 'uv protection',
  ],
  HATS: [
    'hat', 'hats', 'cap', 'caps', 'beanie', 'beret', 'bucket hat', 'fedora',
    'baseball cap', 'sun hat', 'visor',
  ],
  BELTS: ['belt', 'belts', 'waist belt', 'leather belt'],
  SCARVES: ['scarf', 'scarves', 'wrap', 'shawl', 'bandana'],
  WATCHES: ['watch', 'watches', 'timepiece'],
  WALLETS: ['wallet', 'wallets', 'cardholder', 'card holder', 'purse'],
};

const SUBCATEGORY_PRIORITY = [
  'HEELS', 'SANDALS', 'SNEAKERS', 'BOOTS', 'LOAFERS', 'FLATS',
  'BOTTOMS', 'SWIMWEAR', 'DRESSES', 'OUTERWEAR', 'TOPS',
  'SUNGLASSES', 'WATCHES', 'WALLETS', 'BELTS', 'SCARVES', 'HATS',
];

const GENDER_PRIORITY = ['KIDS', 'UNISEX', 'MEN', 'WOMEN'];

const SUBCATEGORY_TO_CATEGORY = {
  HEELS: 'SHOES', SANDALS: 'SHOES', SNEAKERS: 'SHOES',
  BOOTS: 'SHOES', FLATS: 'SHOES', LOAFERS: 'SHOES',
  DRESSES: 'CLOTHING', TOPS: 'CLOTHING', BOTTOMS: 'CLOTHING',
  SWIMWEAR: 'CLOTHING', OUTERWEAR: 'CLOTHING',
  SUNGLASSES: 'ACCESSORIES', HATS: 'ACCESSORIES',
  BELTS: 'ACCESSORIES', SCARVES: 'ACCESSORIES',
  WATCHES: 'ACCESSORIES', WALLETS: 'ACCESSORIES',
};

const CATEGORY_PRIORITY = ['SHOES', 'BAGS', 'JEWELLERY', 'BEAUTY', 'ACCESSORIES', 'CLOTHING'];

/**
 * @param {string} title
 * @param {string} [description]
 * @returns {{ gender: string | null, category: string | null, subcategory: string | null, tags: string[] }}
 */
function classifyProduct(title, description = '') {
  const text = (title + ' ' + description).toLowerCase();
  const words = text.replace(/[^a-z0-9\s\-']/g, ' ').split(/\s+/);

  function matches(keywordList) {
    return keywordList.some((kw) => {
      if (kw.includes(' ')) return text.includes(kw.toLowerCase());
      return words.includes(kw.toLowerCase()) || words.includes(kw.toLowerCase().replace(/s$/, ''));
    });
  }

  let gender = null;
  for (const g of GENDER_PRIORITY) {
    if (matches(GENDER_KEYWORDS[g])) {
      gender = g;
      break;
    }
  }

  let category = null;
  for (const cat of CATEGORY_PRIORITY) {
    if (matches(CATEGORY_KEYWORDS[cat])) {
      category = cat;
      break;
    }
  }

  let subcategory = null;
  for (const sub of SUBCATEGORY_PRIORITY) {
    if (matches(SUBCATEGORY_KEYWORDS[sub])) {
      subcategory = sub;
      break;
    }
  }

  if (subcategory && SUBCATEGORY_TO_CATEGORY[subcategory]) {
    const expectedCat = SUBCATEGORY_TO_CATEGORY[subcategory];
    if (!category) category = expectedCat;
    if (category !== expectedCat) subcategory = null;
  }

  if (!gender) {
    if (['HEELS', 'DRESSES', 'SWIMWEAR'].includes(subcategory)) gender = 'WOMEN';
  }

  const tags = listingTagsFromClassification({ gender, category, subcategory });

  return { gender, category, subcategory, tags };
}

/**
 * Map classification to listing tag slots (max 2 auto tags: main + subcategory).
 * @param {{ gender: string | null, category: string | null, subcategory: string | null }} input
 * @returns {string[]}
 */
function listingTagsFromClassification({ gender, category, subcategory }) {
  if (gender) {
    const tags = [gender];
    if (subcategory) tags.push(subcategory);
    else if (category) tags.push(category);
    return tags;
  }
  if (category) {
    const tags = [category];
    if (subcategory) tags.push(subcategory);
    return tags;
  }
  return [];
}

  const CLOTHING_TAG_SET = new Set([
    'CLOTHING', 'APPAREL', 'TOPS', 'DRESSES', 'BOTTOMS', 'PANTS', 'TROUSERS', 'JEANS',
    'SHORTS', 'JOGGERS', 'SKIRTS', 'SHIRTS', 'BLOUSES', 'TEES', 'KNITS', 'HOODS', 'SETS',
    'OUTERWEAR', 'SWIMWEAR'
  ]);

  function isClothingTags(tags) {
    if (!Array.isArray(tags) || !tags.length) return false;
    return tags.some((t) => CLOTHING_TAG_SET.has(String(t).toUpperCase()));
  }

  global.ExtensionClassify = { classifyProduct, listingTagsFromClassification, isClothingTags };
})(typeof window !== 'undefined' ? window : global);
