/**
 * Import v2 — Category lookup table.
 * ~40 categories mapping internal IDs → Shopify taxonomy GIDs and image prompt paths.
 */

export const CATEGORIES = [
  // ── Women's clothing ──
  { id: 'women-dresses',    gender: 'women', department: 'clothing',     image_prompt_path: 'WOMEN>CLOTHING',     shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/cl-9'  },
  { id: 'women-tops',       gender: 'women', department: 'clothing',     image_prompt_path: 'WOMEN>CLOTHING',     shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/cl-25' },
  { id: 'women-outerwear',  gender: 'women', department: 'clothing',     image_prompt_path: 'WOMEN>CLOTHING',     shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/cl-16' },
  { id: 'women-bottoms',    gender: 'women', department: 'clothing',     image_prompt_path: 'WOMEN>CLOTHING',     shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/cl-18' },
  { id: 'women-skirts',     gender: 'women', department: 'clothing',     image_prompt_path: 'WOMEN>CLOTHING',     shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/cl-23' },
  { id: 'women-swimwear',   gender: 'women', department: 'clothing',     image_prompt_path: 'WOMEN>CLOTHING',     shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/cl-26' },
  // ── Women's shoes ──
  { id: 'women-heels',      gender: 'women', department: 'shoes',        image_prompt_path: 'WOMEN>SHOES',        shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/sh-8'  },
  { id: 'women-sandals',    gender: 'women', department: 'shoes',        image_prompt_path: 'WOMEN>SHOES',        shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/sh-15' },
  { id: 'women-flats',      gender: 'women', department: 'shoes',        image_prompt_path: 'WOMEN>SHOES',        shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/sh-6'  },
  { id: 'women-sneakers',   gender: 'women', department: 'shoes',        image_prompt_path: 'WOMEN>SHOES',        shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/sh-17' },
  { id: 'women-boots',      gender: 'women', department: 'shoes',        image_prompt_path: 'WOMEN>SHOES',        shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/sh-4'  },
  { id: 'women-loafers',    gender: 'women', department: 'shoes',        image_prompt_path: 'WOMEN>SHOES',        shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/sh-9'  },
  // ── Women's bags ──
  { id: 'women-bags-shoulder',  gender: 'women', department: 'bags',    image_prompt_path: 'WOMEN>BAGS',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/ba-9'  },
  { id: 'women-bags-tote',      gender: 'women', department: 'bags',    image_prompt_path: 'WOMEN>BAGS',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/ba-14' },
  { id: 'women-bags-crossbody', gender: 'women', department: 'bags',    image_prompt_path: 'WOMEN>BAGS',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/ba-5'  },
  { id: 'women-bags-backpack',  gender: 'women', department: 'bags',    image_prompt_path: 'WOMEN>BAGS',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/ba-2'  },
  { id: 'women-bags-clutch',    gender: 'women', department: 'bags',    image_prompt_path: 'WOMEN>BAGS',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/ba-6'  },
  // ── Women's accessories ──
  { id: 'women-jewellery',  gender: 'women', department: 'jewellery',    image_prompt_path: 'WOMEN>ACCESSORIES',  shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/jl-7'  },
  { id: 'women-belts',      gender: 'women', department: 'accessories',  image_prompt_path: 'WOMEN>ACCESSORIES',  shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/ac-2'  },
  { id: 'women-hats',       gender: 'women', department: 'accessories',  image_prompt_path: 'WOMEN>ACCESSORIES',  shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/ac-4'  },
  { id: 'women-scarves',    gender: 'women', department: 'accessories',  image_prompt_path: 'WOMEN>ACCESSORIES',  shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/ac-10' },
  // ── Men's clothing ──
  { id: 'men-tops',         gender: 'men',   department: 'clothing',     image_prompt_path: 'MEN>CLOTHING',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/cl-25' },
  { id: 'men-bottoms',      gender: 'men',   department: 'clothing',     image_prompt_path: 'MEN>CLOTHING',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/cl-18' },
  { id: 'men-outerwear',    gender: 'men',   department: 'clothing',     image_prompt_path: 'MEN>CLOTHING',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/cl-16' },
  // ── Men's shoes ──
  { id: 'men-sneakers',     gender: 'men',   department: 'shoes',        image_prompt_path: 'MEN>SHOES',          shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/sh-17' },
  { id: 'men-loafers',      gender: 'men',   department: 'shoes',        image_prompt_path: 'MEN>SHOES',          shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/sh-9'  },
  { id: 'men-formal',       gender: 'men',   department: 'shoes',        image_prompt_path: 'MEN>SHOES',          shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/sh-10' },
  { id: 'men-boots',        gender: 'men',   department: 'shoes',        image_prompt_path: 'MEN>SHOES',          shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/sh-4'  },
  { id: 'men-sandals',      gender: 'men',   department: 'shoes',        image_prompt_path: 'MEN>SHOES',          shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/sh-15' },
  // ── Men's bags and accessories ──
  { id: 'men-bags',         gender: 'men',   department: 'bags',         image_prompt_path: 'MEN>BAGS',           shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/ba-2'  },
  { id: 'men-belts',        gender: 'men',   department: 'accessories',  image_prompt_path: 'MEN>ACCESSORIES',    shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/ac-2'  },
  { id: 'men-watches',      gender: 'men',   department: 'accessories',  image_prompt_path: 'MEN>ACCESSORIES',    shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/ac-11' },
  { id: 'men-wallets',      gender: 'men',   department: 'accessories',  image_prompt_path: 'MEN>ACCESSORIES',    shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/hw-8'  },
  { id: 'men-hats',         gender: 'men',   department: 'accessories',  image_prompt_path: 'MEN>ACCESSORIES',    shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/ac-4'  },
  // ── Kids ──
  { id: 'kids-shoes',       gender: 'kids',  department: 'shoes',        image_prompt_path: 'MISC>ALL',           shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/sh'    },
  { id: 'kids-tops',        gender: 'kids',  department: 'clothing',     image_prompt_path: 'MISC>ALL',           shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/cl-25' },
  { id: 'kids-bottoms',     gender: 'kids',  department: 'clothing',     image_prompt_path: 'MISC>ALL',           shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/cl-18' },
  // ── Home ──
  { id: 'home-cushions',    gender: 'unisex', department: 'home',        image_prompt_path: 'MISC>HOME',          shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/hg-5'  },
  { id: 'home-throws',      gender: 'unisex', department: 'home',        image_prompt_path: 'MISC>HOME',          shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/hg-10' },
  { id: 'home-decor',       gender: 'unisex', department: 'home',        image_prompt_path: 'MISC>HOME',          shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/hg-3'  },
  // ── Fallback ──
  { id: 'unisex-other',     gender: 'unisex', department: 'other',       image_prompt_path: 'MISC>ALL',           shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/cl'    },
];

const _byId = new Map(CATEGORIES.map((c) => [c.id, c]));

/**
 * Find a category by id. Returns null if not found.
 * @param {string} id
 * @returns {Object|null}
 */
export function findCategory(id) {
  return _byId.get(id) || null;
}

/**
 * Returns the Shopify taxonomy GID for a category id. Never throws.
 * @param {string} id
 * @returns {string|null}
 */
export function categoryGid(id) {
  return _byId.get(id)?.shopify_taxonomy_gid || null;
}
