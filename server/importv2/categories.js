/**
 * Import v2 — Category lookup table.
 * ~40 categories → Shopify Standard Product Taxonomy GIDs (2025-01+).
 *
 * GIDs confirmed from Shopify's live taxonomy:
 *   aa-1-13 = Clothing Tops  (Cardigans -3, Hoodies -13, Sweaters -12, Sweatshirts -14,
 *              T-Shirts -8, Shirts -7, Blouses -1, Tank Tops -9, Polos -6, Tunics -11)
 *   aa-1-4  = Dresses,  aa-1-9 = One-Pieces/Jumpsuits
 *   aa-1-10-2 = Coats & Jackets  (Bomber -2, Puffer -9, Trench -13, Windbreaker -16,
 *               Ponchos -8, Capes -3, Parkas -6, Blazers -18, Vests aa-1-10-6)
 *   aa-1-12 = Pants  (Jeans -4, Joggers -7, Leggings -8, Trousers -11, Cargo -2)
 *   aa-1-14 = Shorts,  aa-1-15 = Skirts,  aa-1-20 = Swimwear
 *   aa-1-11 = Outfit Sets,  aa-1-17 = Sleepwear
 *   aa-8    = Shoes  (aa-8-1 Athletic, aa-8-3 Boots, aa-8-6 Sandals,
 *              aa-8-7 Slippers, aa-8-8 Sneakers, aa-8-9 Flats, aa-8-10 Heels)
 *   aa-5-4  = Handbags  (Shoulder -19, Cross Body -7, Clutch -5)
 *   lb-1    = Backpacks,  aa-5-5 = Wallets
 *   aa-2-6  = Belts,  aa-2-17 = Hats,  aa-2-26 = Scarves
 *   aa-6    = Jewelry,  aa-6-11 = Watches
 *   hg-3-64 = Throw Pillows,  hg-15-1-4-2 = Throw Blankets,  hg-3 = Décor
 */

// ---------------------------------------------------------------------------
// Fixed categories — must match image prompt library paths
// ---------------------------------------------------------------------------

export const FIXED_CATEGORIES = [
  'WOMEN>CLOTHING', 'WOMEN>BOTTOMS', 'WOMEN>SHOES', 'WOMEN>BAGS', 'WOMEN>ACCESSORIES',
  'MEN>CLOTHING', 'MEN>BOTTOMS', 'MEN>SHOES', 'MEN>BAGS', 'MEN>ACCESSORIES',
  'HOME', 'MISC',
];

// ---------------------------------------------------------------------------
// Category table
// ---------------------------------------------------------------------------

export const CATEGORIES = [
  // ── Women's clothing (aa-1 = Clothing) ──────────────────────────────────
  { id: 'women-dresses',   gender: 'women', department: 'clothing',    image_prompt_path: 'WOMEN>CLOTHING',    shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-4'    },
  { id: 'women-tops',      gender: 'women', department: 'clothing',    image_prompt_path: 'WOMEN>CLOTHING',    shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-13'   },
  { id: 'women-outerwear', gender: 'women', department: 'clothing',    image_prompt_path: 'WOMEN>CLOTHING',    shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2' },
  // null: no confident single leaf — garment keyword resolver or Shopify suggestions decide.
  { id: 'women-bottoms',   gender: 'women', department: 'bottoms',     image_prompt_path: 'WOMEN>BOTTOMS',     shopify_taxonomy_gid: null                                       },
  { id: 'women-skirts',    gender: 'women', department: 'bottoms',     image_prompt_path: 'WOMEN>BOTTOMS',     shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-15'   },
  { id: 'women-swimwear',  gender: 'women', department: 'clothing',    image_prompt_path: 'WOMEN>CLOTHING',    shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-20'   },

  // ── Women's footwear (aa-8 = Shoes) ─────────────────────────────────────
  { id: 'women-heels',     gender: 'women', department: 'shoes',       image_prompt_path: 'WOMEN>SHOES',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8-10'   },
  { id: 'women-sandals',   gender: 'women', department: 'shoes',       image_prompt_path: 'WOMEN>SHOES',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8-6'    },
  { id: 'women-flats',     gender: 'women', department: 'shoes',       image_prompt_path: 'WOMEN>SHOES',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8-9'    },
  { id: 'women-sneakers',  gender: 'women', department: 'shoes',       image_prompt_path: 'WOMEN>SHOES',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8-8'    },
  { id: 'women-boots',     gender: 'women', department: 'shoes',       image_prompt_path: 'WOMEN>SHOES',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8-3'    },
  { id: 'women-loafers',   gender: 'women', department: 'shoes',       image_prompt_path: 'WOMEN>SHOES',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8-9'    },

  // ── Women's bags ─────────────────────────────────────────────────────────
  { id: 'women-bags-shoulder',  gender: 'women', department: 'bags',  image_prompt_path: 'WOMEN>BAGS',        shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-5-4-19' },
  { id: 'women-bags-tote',      gender: 'women', department: 'bags',  image_prompt_path: 'WOMEN>BAGS',        shopify_taxonomy_gid: null                                       },
  { id: 'women-bags-crossbody', gender: 'women', department: 'bags',  image_prompt_path: 'WOMEN>BAGS',        shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-5-4-7'  },
  { id: 'women-bags-backpack',  gender: 'women', department: 'bags',  image_prompt_path: 'WOMEN>BAGS',        shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/lb-1'      },
  { id: 'women-bags-clutch',    gender: 'women', department: 'bags',  image_prompt_path: 'WOMEN>BAGS',        shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-5-4-5'  },

  // ── Women's accessories ──────────────────────────────────────────────────
  { id: 'women-jewellery', gender: 'women', department: 'accessories', image_prompt_path: 'WOMEN>ACCESSORIES', shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-6'      },
  { id: 'women-belts',     gender: 'women', department: 'accessories', image_prompt_path: 'WOMEN>ACCESSORIES', shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-2-6'    },
  { id: 'women-hats',      gender: 'women', department: 'accessories', image_prompt_path: 'WOMEN>ACCESSORIES', shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-2-17'   },
  { id: 'women-scarves',   gender: 'women', department: 'accessories', image_prompt_path: 'WOMEN>ACCESSORIES', shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-2-26'   },

  // ── Men's clothing ───────────────────────────────────────────────────────
  { id: 'men-tops',        gender: 'men',   department: 'clothing',    image_prompt_path: 'MEN>CLOTHING',      shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-13'   },
  { id: 'men-bottoms',     gender: 'men',   department: 'bottoms',     image_prompt_path: 'MEN>BOTTOMS',       shopify_taxonomy_gid: null                                       },
  { id: 'men-outerwear',   gender: 'men',   department: 'clothing',    image_prompt_path: 'MEN>CLOTHING',      shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2' },

  // ── Men's footwear (aa-8 = Shoes) ────────────────────────────────────────
  { id: 'men-sneakers',    gender: 'men',   department: 'shoes',       image_prompt_path: 'MEN>SHOES',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8-8'    },
  { id: 'men-loafers',     gender: 'men',   department: 'shoes',       image_prompt_path: 'MEN>SHOES',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8-9'    },
  { id: 'men-formal',      gender: 'men',   department: 'shoes',       image_prompt_path: 'MEN>SHOES',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8'      },
  { id: 'men-boots',       gender: 'men',   department: 'shoes',       image_prompt_path: 'MEN>SHOES',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8-3'    },
  { id: 'men-sandals',     gender: 'men',   department: 'shoes',       image_prompt_path: 'MEN>SHOES',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8-6'    },

  // ── Men's bags/accessories ───────────────────────────────────────────────
  { id: 'men-bags',        gender: 'men',   department: 'bags',        image_prompt_path: 'MEN>BAGS',          shopify_taxonomy_gid: null                                       },
  { id: 'men-belts',       gender: 'men',   department: 'accessories', image_prompt_path: 'MEN>ACCESSORIES',   shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-2-6'    },
  { id: 'men-watches',     gender: 'men',   department: 'accessories', image_prompt_path: 'MEN>ACCESSORIES',   shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-6-11'   },
  { id: 'men-wallets',     gender: 'men',   department: 'accessories', image_prompt_path: 'MEN>ACCESSORIES',   shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-5-5'    },
  { id: 'men-hats',        gender: 'men',   department: 'accessories', image_prompt_path: 'MEN>ACCESSORIES',   shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-2-17'   },

  // ── Kids ─────────────────────────────────────────────────────────────────
  { id: 'kids-shoes',      gender: 'kids',  department: 'shoes',       image_prompt_path: 'MISC',              shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8'      },
  { id: 'kids-tops',       gender: 'kids',  department: 'clothing',    image_prompt_path: 'MISC',              shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-13'   },
  { id: 'kids-bottoms',    gender: 'kids',  department: 'clothing',    image_prompt_path: 'MISC',              shopify_taxonomy_gid: null                                       },

  // ── Home (hg = Home & Garden) ────────────────────────────────────────────
  { id: 'home-cushions',   gender: 'unisex', department: 'home',       image_prompt_path: 'HOME',              shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/hg-3-64'   },
  { id: 'home-throws',     gender: 'unisex', department: 'home',       image_prompt_path: 'HOME',              shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/hg-15-1-4-2' },
  { id: 'home-decor',      gender: 'unisex', department: 'home',       image_prompt_path: 'HOME',              shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/hg-3'      },

  // ── Fallback ─────────────────────────────────────────────────────────────
  { id: 'unisex-other',    gender: 'unisex', department: 'other',      image_prompt_path: 'MISC',              shopify_taxonomy_gid: null                                       },
];

const _byId = new Map(CATEGORIES.map((c) => [c.id, c]));

/**
 * Find a category by id. Returns null if not found.
 */
export function findCategory(id) {
  return _byId.get(id) || null;
}

/**
 * Returns the Shopify taxonomy GID for a category id. Returns null if not found or null GID.
 */
export function categoryGid(id) {
  const cat = _byId.get(id);
  return (cat && cat.shopify_taxonomy_gid) ? cat.shopify_taxonomy_gid : null;
}

// ---------------------------------------------------------------------------
// Product type from tags and stage1
// ---------------------------------------------------------------------------

const TAG_GENDER = { WOMEN: 'WOMEN', MEN: 'MEN', KIDS: 'KIDS' };
const TAG_DEPT = {
  SHOES: 'SHOES', FOOTWEAR: 'SHOES',
  CLOTHING: 'CLOTHING', APPAREL: 'CLOTHING', TOPS: 'CLOTHING', DRESSES: 'CLOTHING',
  OUTERWEAR: 'CLOTHING', SWIMWEAR: 'CLOTHING', SHIRTS: 'CLOTHING', BLOUSES: 'CLOTHING',
  TEES: 'CLOTHING', KNITS: 'CLOTHING', HOODS: 'CLOTHING', SETS: 'CLOTHING',
  BOTTOMS: 'BOTTOMS', BOTTOM: 'BOTTOMS', PANTS: 'BOTTOMS', TROUSERS: 'BOTTOMS', JEANS: 'BOTTOMS',
  SHORTS: 'BOTTOMS', JOGGERS: 'BOTTOMS', SKIRTS: 'BOTTOMS',
  BAGS: 'BAGS', HANDBAGS: 'BAGS',
  ACCESSORIES: 'ACCESSORIES', JEWELLERY: 'ACCESSORIES', JEWELRY: 'ACCESSORIES',
  WATCHES: 'ACCESSORIES', BELTS: 'ACCESSORIES', HATS: 'ACCESSORIES', SCARVES: 'ACCESSORIES',
};

/**
 * Derive the fixed product type from dock tags and stage1 category.
 * @returns {string} e.g. 'WOMEN>SHOES'
 */
export function deriveProductType(tags, stage1Category) {
  const tagList = (Array.isArray(tags) ? tags : []).map((t) => String(t).toUpperCase().trim());

  let gender = null;
  let dept = null;

  for (const t of tagList) {
    if (!gender && TAG_GENDER[t]) gender = TAG_GENDER[t];
    if (!dept && TAG_DEPT[t]) dept = TAG_DEPT[t];
  }

  // Fall back to stage1 category id
  if ((!gender || !dept) && stage1Category) {
    const cat = findCategory(stage1Category);
    if (cat) {
      if (!gender) {
        const g = cat.gender?.toUpperCase();
        if (g === 'WOMEN' || g === 'MEN') gender = g;
      }
      if (!dept) {
        const d = cat.department;
        if (d === 'shoes') dept = 'SHOES';
        else if (d === 'bags') dept = 'BAGS';
        else if (d === 'accessories' || d === 'jewellery') dept = 'ACCESSORIES';
        else if (d === 'bottoms') dept = 'BOTTOMS';
        else if (d === 'clothing') dept = 'CLOTHING';
        else if (d === 'home') return 'HOME';
      }
    }
  }

  if (!gender && !dept) return 'MISC';
  if (!gender) return 'MISC';
  if (!dept) dept = 'CLOTHING';
  if (gender === 'KIDS') return 'MISC';

  return `${gender}>${dept}`;
}

/**
 * Get the suggested taxonomy GID for the job (stored, not sent in push).
 */
export function suggestedTaxonomyGid(stage1Category) {
  return categoryGid(stage1Category) || null;
}

// ---------------------------------------------------------------------------
// Garment keyword → taxonomy GID (most specific first, word-boundary regex)
// ---------------------------------------------------------------------------

const GARMENT_KEYWORDS = [
  // Outerwear leaves (most specific)
  { match: /\bponcho\b/i,                                                 gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2-8'  },
  { match: /\bcape\b|\bcloak\b/i,                                         gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2-3'  },
  { match: /\bparka\b/i,                                                   gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2-6'  },
  { match: /\bblazer\b/i,                                                  gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2-18' },
  { match: /\bbomber\b/i,                                                  gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2-2'  },
  { match: /\bpuffer\b|down jacket/i,                                      gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2-9'  },
  { match: /\btrench\b/i,                                                  gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2-13' },
  { match: /\bwindbreaker\b/i,                                             gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2-16' },
  // Outerwear generic + vest
  { match: /\bjacket\b|\bcoat\b|\bovercoat\b|\banorак\b/i,                gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2'    },
  { match: /\bvest\b|\bgilet\b/i,                                          gid: 'gid://shopify/TaxonomyCategory/aa-1-10-6'    },
  // Tops leaves (specific → generic)
  { match: /\bcardigan\b/i,                                                gid: 'gid://shopify/TaxonomyCategory/aa-1-13-3'    },
  { match: /\bsweater\b|\bjumper\b|\bknitwear\b|\bknit top\b/i,           gid: 'gid://shopify/TaxonomyCategory/aa-1-13-12'   },
  { match: /\bhoodie\b/i,                                                  gid: 'gid://shopify/TaxonomyCategory/aa-1-13-13'   },
  { match: /\bsweatshirt\b/i,                                              gid: 'gid://shopify/TaxonomyCategory/aa-1-13-14'   },
  { match: /\bt-shirt\b|\btee\b/i,                                         gid: 'gid://shopify/TaxonomyCategory/aa-1-13-8'    },
  { match: /\bblouse\b/i,                                                  gid: 'gid://shopify/TaxonomyCategory/aa-1-13-1'    },
  { match: /\bshirt\b/i,                                                   gid: 'gid://shopify/TaxonomyCategory/aa-1-13-7'    },
  { match: /\btank\b|\bcami\b|\bcamisole\b/i,                              gid: 'gid://shopify/TaxonomyCategory/aa-1-13-9'    },
  { match: /\btop\b/i,                                                     gid: 'gid://shopify/TaxonomyCategory/aa-1-13'      },
  // One-pieces
  { match: /\bjumpsuit\b|\bromper\b|\boveralls\b/i,                        gid: 'gid://shopify/TaxonomyCategory/aa-1-9'       },
  // Dresses
  { match: /\bdress\b|\bgown\b/i,                                          gid: 'gid://shopify/TaxonomyCategory/aa-1-4'       },
  // Skirts
  { match: /\bskirt\b/i,                                                   gid: 'gid://shopify/TaxonomyCategory/aa-1-15'      },
  // Swimwear
  { match: /\bswimsuit\b|\bbikini\b|\bswimwear\b|\bswim\b/i,              gid: 'gid://shopify/TaxonomyCategory/aa-1-20'      },
  // Pants leaves (most specific first)
  { match: /\bjeans\b|\bdenim\b/i,                                         gid: 'gid://shopify/TaxonomyCategory/aa-1-12-4'    },
  { match: /\bjoggers\b/i,                                                 gid: 'gid://shopify/TaxonomyCategory/aa-1-12-7'    },
  { match: /\bleggings\b/i,                                                gid: 'gid://shopify/TaxonomyCategory/aa-1-12-8'    },
  { match: /\btrousers\b/i,                                                gid: 'gid://shopify/TaxonomyCategory/aa-1-12-11'   },
  { match: /\bcargo\b/i,                                                   gid: 'gid://shopify/TaxonomyCategory/aa-1-12-2'    },
  { match: /\bpants\b/i,                                                   gid: 'gid://shopify/TaxonomyCategory/aa-1-12'      },
  // Shorts
  { match: /\bshorts\b/i,                                                  gid: 'gid://shopify/TaxonomyCategory/aa-1-14'      },
];

function gidSuffix(gid) {
  return String(gid || '').replace(/^gid:\/\/shopify\/TaxonomyCategory\//, '');
}

/**
 * Resolve the garment keyword from title + keyword text. Returns GID or null.
 * Most specific match wins (table order = most specific first).
 */
function garmentKeywordGid(text) {
  for (const row of GARMENT_KEYWORDS) {
    if (row.match.test(text)) return row.gid;
  }
  return null;
}

/**
 * Resolve Shopify taxonomy GID for a category + product text.
 * Garment keyword beats the category row; returns null when neither is confident.
 */
export function resolveTaxonomyGid(categoryId, { title = '', keyword = '' } = {}) {
  const text = `${title} ${keyword}`.trim();

  // Keyword resolver: applies to clothing categories only
  const kwGid = text ? garmentKeywordGid(text) : null;
  if (kwGid) return kwGid;

  // Fall back to verified category table GID (null when category has no confident leaf)
  const base = categoryGid(categoryId);
  if (!base) return null;
  return base;
}

/**
 * Choose the deepest taxonomy node from Shopify productCategorySuggestions.
 * Never promotes a Pants GID (aa-1-12-*) unless the base is already in the Pants subtree.
 * Only accepts suggestions that are the base GID or a descendant of it.
 */
export function pickDeepestTaxonomySuggestion(suggestions, fallbackGid) {
  const nodes = (suggestions || [])
    .map((s) => s?.productCategory?.productTaxonomyNode)
    .filter((n) => n?.id);
  if (!nodes.length) return fallbackGid || null;

  const fallbackSuffix = gidSuffix(fallbackGid);
  // Pants taxonomy is aa-1-12 (not aa-1-11 which is Outfit Sets).
  const PANTS_PREFIX = 'aa-1-12';
  const fallbackIsPants = fallbackSuffix && fallbackSuffix.startsWith(PANTS_PREFIX);

  let best = null;
  let bestDepth = 0;

  for (const n of nodes) {
    const suffix = gidSuffix(n.id);
    const depth = suffix.split('-').length;
    // Skip Pants suggestions unless the fallback is already in the Pants subtree.
    if (!fallbackIsPants && suffix.startsWith(PANTS_PREFIX)) continue;
    // Only accept suggestions that are the base or a descendant (not ancestor/siblings).
    if (fallbackSuffix && !suffix.startsWith(fallbackSuffix)) continue;
    if (depth >= bestDepth) {
      best = n.id;
      bestDepth = depth;
    }
  }
  return best || fallbackGid || null;
}
