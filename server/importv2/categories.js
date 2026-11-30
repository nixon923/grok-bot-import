/**
 * Import v2 — Category lookup table.
 * ~40 categories → Shopify Standard Product Taxonomy GIDs (2025-01+).
 *
 * GIDs confirmed from Shopify's live taxonomy:
 *   aa-8    = Shoes
 *   aa-8-1  = Athletic,  aa-8-3 = Boots,  aa-8-6 = Sandals
 *   aa-8-7  = Slippers,  aa-8-8 = Sneakers,  aa-8-9 = Flats,  aa-8-10 = Heels
 *   (No Loafers leaf — mapped to Flats aa-8-9)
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
  { id: 'women-tops',      gender: 'women', department: 'clothing',    image_prompt_path: 'WOMEN>CLOTHING',    shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-12'   },
  { id: 'women-outerwear', gender: 'women', department: 'clothing',    image_prompt_path: 'WOMEN>CLOTHING',    shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2' },
  // aa-1 (generic Clothing) prevents women's non-pants products from landing in Pants.
  // Explicit pants/jeans products should use the pickDeepestTaxonomySuggestion refinement
  // or be assigned a specific leaf by the AI stage1 category (e.g. women-skirts → aa-1-13).
  { id: 'women-bottoms',   gender: 'women', department: 'bottoms',     image_prompt_path: 'WOMEN>BOTTOMS',     shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1'      },
  { id: 'women-skirts',    gender: 'women', department: 'bottoms',     image_prompt_path: 'WOMEN>BOTTOMS',     shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-13'   },
  { id: 'women-swimwear',  gender: 'women', department: 'clothing',    image_prompt_path: 'WOMEN>CLOTHING',    shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-16'   },

  // ── Women's footwear (aa-8 = Shoes) ─────────────────────────────────────
  { id: 'women-heels',     gender: 'women', department: 'shoes',       image_prompt_path: 'WOMEN>SHOES',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8-10'   },
  { id: 'women-sandals',   gender: 'women', department: 'shoes',       image_prompt_path: 'WOMEN>SHOES',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8-6'    },
  { id: 'women-flats',     gender: 'women', department: 'shoes',       image_prompt_path: 'WOMEN>SHOES',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8-9'    },
  { id: 'women-sneakers',  gender: 'women', department: 'shoes',       image_prompt_path: 'WOMEN>SHOES',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8-8'    },
  { id: 'women-boots',     gender: 'women', department: 'shoes',       image_prompt_path: 'WOMEN>SHOES',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8-3'    },
  { id: 'women-loafers',   gender: 'women', department: 'shoes',       image_prompt_path: 'WOMEN>SHOES',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8-9'    },

  // ── Women's bags (lb = Luggage & Bags) ──────────────────────────────────
  { id: 'women-bags-shoulder',  gender: 'women', department: 'bags',  image_prompt_path: 'WOMEN>BAGS',        shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/lb-12'     },
  { id: 'women-bags-tote',      gender: 'women', department: 'bags',  image_prompt_path: 'WOMEN>BAGS',        shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/lb-13'     },
  { id: 'women-bags-crossbody', gender: 'women', department: 'bags',  image_prompt_path: 'WOMEN>BAGS',        shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/lb-6'      },
  { id: 'women-bags-backpack',  gender: 'women', department: 'bags',  image_prompt_path: 'WOMEN>BAGS',        shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/lb-2'      },
  { id: 'women-bags-clutch',    gender: 'women', department: 'bags',  image_prompt_path: 'WOMEN>BAGS',        shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/lb-5'      },

  // ── Women's accessories ──────────────────────────────────────────────────
  { id: 'women-jewellery', gender: 'women', department: 'accessories', image_prompt_path: 'WOMEN>ACCESSORIES', shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/jl'        },
  { id: 'women-belts',     gender: 'women', department: 'accessories', image_prompt_path: 'WOMEN>ACCESSORIES', shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-2-1'    },
  { id: 'women-hats',      gender: 'women', department: 'accessories', image_prompt_path: 'WOMEN>ACCESSORIES', shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-2-2'    },
  { id: 'women-scarves',   gender: 'women', department: 'accessories', image_prompt_path: 'WOMEN>ACCESSORIES', shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-2-5'    },

  // ── Men's clothing ───────────────────────────────────────────────────────
  { id: 'men-tops',        gender: 'men',   department: 'clothing',    image_prompt_path: 'MEN>CLOTHING',      shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-12'   },
  { id: 'men-bottoms',     gender: 'men',   department: 'bottoms',     image_prompt_path: 'MEN>BOTTOMS',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-11'   },
  { id: 'men-outerwear',   gender: 'men',   department: 'clothing',    image_prompt_path: 'MEN>CLOTHING',      shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2' },

  // ── Men's footwear (aa-8 = Shoes) ────────────────────────────────────────
  { id: 'men-sneakers',    gender: 'men',   department: 'shoes',       image_prompt_path: 'MEN>SHOES',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8-8'    },
  { id: 'men-loafers',     gender: 'men',   department: 'shoes',       image_prompt_path: 'MEN>SHOES',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8-9'    },
  { id: 'men-formal',      gender: 'men',   department: 'shoes',       image_prompt_path: 'MEN>SHOES',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8'      },
  { id: 'men-boots',       gender: 'men',   department: 'shoes',       image_prompt_path: 'MEN>SHOES',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8-3'    },
  { id: 'men-sandals',     gender: 'men',   department: 'shoes',       image_prompt_path: 'MEN>SHOES',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8-6'    },

  // ── Men's bags/accessories ───────────────────────────────────────────────
  { id: 'men-bags',        gender: 'men',   department: 'bags',        image_prompt_path: 'MEN>BAGS',          shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/lb-11'     },
  { id: 'men-belts',       gender: 'men',   department: 'accessories', image_prompt_path: 'MEN>ACCESSORIES',   shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-2-1'    },
  { id: 'men-watches',     gender: 'men',   department: 'accessories', image_prompt_path: 'MEN>ACCESSORIES',   shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-2-7'    },
  { id: 'men-wallets',     gender: 'men',   department: 'accessories', image_prompt_path: 'MEN>ACCESSORIES',   shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-2-8'    },
  { id: 'men-hats',        gender: 'men',   department: 'accessories', image_prompt_path: 'MEN>ACCESSORIES',   shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-2-2'    },

  // ── Kids ─────────────────────────────────────────────────────────────────
  { id: 'kids-shoes',      gender: 'kids',  department: 'shoes',       image_prompt_path: 'MISC',              shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-8'      },
  { id: 'kids-tops',       gender: 'kids',  department: 'clothing',    image_prompt_path: 'MISC',              shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-12'   },
  { id: 'kids-bottoms',    gender: 'kids',  department: 'clothing',    image_prompt_path: 'MISC',              shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-11'   },

  // ── Home (hg = Home & Garden) ────────────────────────────────────────────
  { id: 'home-cushions',   gender: 'unisex', department: 'home',       image_prompt_path: 'HOME',              shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/hg-13'     },
  { id: 'home-throws',     gender: 'unisex', department: 'home',       image_prompt_path: 'HOME',              shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/hg-15'     },
  { id: 'home-decor',      gender: 'unisex', department: 'home',       image_prompt_path: 'HOME',              shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/hg-9'      },

  // ── Fallback ─────────────────────────────────────────────────────────────
  { id: 'unisex-other',    gender: 'unisex', department: 'other',      image_prompt_path: 'MISC',              shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1'      },
];

const _byId = new Map(CATEGORIES.map((c) => [c.id, c]));

/**
 * Find a category by id. Returns null if not found.
 */
export function findCategory(id) {
  return _byId.get(id) || null;
}

/**
 * Returns the Shopify taxonomy GID for a category id. Never throws.
 */
export function categoryGid(id) {
  return _byId.get(id)?.shopify_taxonomy_gid || null;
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
// Leaf-level taxonomy refinement (deeper than parent category row)
// ---------------------------------------------------------------------------

const TAXONOMY_LEAF_BY_KEYWORD = [
  { parentId: 'aa-1-10-2', match: /\bbomber\b/i, gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2-2' },
  { parentId: 'aa-1-10-2', match: /\bpuffer\b|down jacket/i, gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2-9' },
  { parentId: 'aa-1-10-2', match: /\bwindbreaker\b/i, gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2-16' },
  { parentId: 'aa-1-10-2', match: /\btrench\b/i, gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2-13' },
  { parentId: 'aa-1-10-2', match: /\bvarsity\b/i, gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2-15' },
];

function gidSuffix(gid) {
  return String(gid || '').replace(/^gid:\/\/shopify\/TaxonomyCategory\//, '');
}

/**
 * Pick the deepest matching leaf GID for a base category + product text.
 */
export function resolveTaxonomyGid(categoryId, { title = '', keyword = '' } = {}) {
  const base = categoryGid(categoryId);
  if (!base) return null;
  const text = `${title} ${keyword}`;
  const baseSuffix = gidSuffix(base);
  for (const row of TAXONOMY_LEAF_BY_KEYWORD) {
    if (baseSuffix === row.parentId || baseSuffix.startsWith(`${row.parentId}-`)) {
      if (row.match.test(text)) return row.gid;
    }
  }
  return base;
}

/**
 * Choose the deepest taxonomy node from Shopify productCategorySuggestions.
 */
export function pickDeepestTaxonomySuggestion(suggestions, fallbackGid) {
  const nodes = (suggestions || [])
    .map((s) => s?.productCategory?.productTaxonomyNode)
    .filter((n) => n?.id);
  if (!nodes.length) return fallbackGid || null;

  const fallbackSuffix = gidSuffix(fallbackGid);
  // Don't promote to the Pants taxonomy (aa-1-11) from a non-pants fallback.
  // This prevents tops/dresses/outerwear products from inadvertently getting a Pants GID
  // when Shopify's suggestion API offers a pants leaf for a vague "Clothing" query.
  const PANTS_PREFIX = 'aa-1-11';
  const fallbackIsPants = fallbackSuffix && fallbackSuffix.startsWith(PANTS_PREFIX);

  let best = null;
  let bestDepth = 0;

  for (const n of nodes) {
    const suffix = gidSuffix(n.id);
    const depth = suffix.split('-').length;
    // Skip pants suggestions unless the fallback is already in the pants subtree.
    if (!fallbackIsPants && suffix.startsWith(PANTS_PREFIX)) continue;
    const related = !fallbackSuffix
      || suffix.startsWith(fallbackSuffix)
      || fallbackSuffix.startsWith(suffix);
    if (related && depth >= bestDepth) {
      best = n.id;
      bestDepth = depth;
    }
  }
  return best || fallbackGid || null;
}
