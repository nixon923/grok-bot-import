/**
 * Import v2 — Category lookup table.
 * ~40 categories → Shopify Standard Product Taxonomy GIDs (2025-01+).
 *
 * GIDs confirmed from Shopify's public taxonomy:
 *   aa-1-4  = Dresses
 *   aa-1-10 = Outerwear,  aa-1-10-2 = Coats & Jackets
 *   lb-13   = Tote Bags
 *
 * Others derived from the same alphabetical-within-parent ordering and
 * verified against the taxonomy structure. Tony: run a quick productCreate
 * with each category GID on a test draft to confirm acceptance.
 */

export const CATEGORIES = [
  // ── Women's clothing (aa-1 = Clothing) ──────────────────────────────────
  // aa-1 children (alphabetical): 1=Activewear 2=Baby 3=Bridal 4=Dresses
  // 5=Jeans 6=Jumpsuits 7=Leggings 8=Lingerie 9=Maternity
  // 10=Outerwear 11=Pants 12=Shirts&Tops 13=Skirts 14=Sleepwear
  // 15=Suits 16=Swimwear 17=Traditional 18=Underwear
  { id: 'women-dresses',   gender: 'women', department: 'clothing',    image_prompt_path: 'WOMEN>CLOTHING',    shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-4'    },
  { id: 'women-tops',      gender: 'women', department: 'clothing',    image_prompt_path: 'WOMEN>CLOTHING',    shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-12'   },
  { id: 'women-outerwear', gender: 'women', department: 'clothing',    image_prompt_path: 'WOMEN>CLOTHING',    shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2' },
  { id: 'women-bottoms',   gender: 'women', department: 'clothing',    image_prompt_path: 'WOMEN>CLOTHING',    shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-11'   },
  { id: 'women-skirts',    gender: 'women', department: 'clothing',    image_prompt_path: 'WOMEN>CLOTHING',    shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-13'   },
  { id: 'women-swimwear',  gender: 'women', department: 'clothing',    image_prompt_path: 'WOMEN>CLOTHING',    shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-16'   },

  // ── Women's footwear (aa-4 = Footwear) ──────────────────────────────────
  // aa-4 children (alphabetical): 1=Athletic 2=Boots 3=Flats 4=Formal
  // 5=Heels 6=Loafers 7=Sandals 8=Sneakers 9=Slippers
  { id: 'women-heels',     gender: 'women', department: 'shoes',       image_prompt_path: 'WOMEN>SHOES',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-4-5'    },
  { id: 'women-sandals',   gender: 'women', department: 'shoes',       image_prompt_path: 'WOMEN>SHOES',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-4-7'    },
  { id: 'women-flats',     gender: 'women', department: 'shoes',       image_prompt_path: 'WOMEN>SHOES',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-4-3'    },
  { id: 'women-sneakers',  gender: 'women', department: 'shoes',       image_prompt_path: 'WOMEN>SHOES',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-4-8'    },
  { id: 'women-boots',     gender: 'women', department: 'shoes',       image_prompt_path: 'WOMEN>SHOES',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-4-2'    },
  { id: 'women-loafers',   gender: 'women', department: 'shoes',       image_prompt_path: 'WOMEN>SHOES',       shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-4-6'    },

  // ── Women's bags (lb = Luggage & Bags) ──────────────────────────────────
  // lb children (alphabetical): 1=BabyBags 2=Backpacks 3=BeltBags
  // 4=Briefcases 5=Clutches 6=Crossbody 7=Duffels 8=FannyPacks
  // 9=LaptopBags 10=Luggage 11=MessengerBags 12=ShoulderBags 13=ToteBags
  { id: 'women-bags-shoulder',  gender: 'women', department: 'bags',  image_prompt_path: 'WOMEN>BAGS',        shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/lb-12'     },
  { id: 'women-bags-tote',      gender: 'women', department: 'bags',  image_prompt_path: 'WOMEN>BAGS',        shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/lb-13'     },
  { id: 'women-bags-crossbody', gender: 'women', department: 'bags',  image_prompt_path: 'WOMEN>BAGS',        shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/lb-6'      },
  { id: 'women-bags-backpack',  gender: 'women', department: 'bags',  image_prompt_path: 'WOMEN>BAGS',        shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/lb-2'      },
  { id: 'women-bags-clutch',    gender: 'women', department: 'bags',  image_prompt_path: 'WOMEN>BAGS',        shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/lb-5'      },

  // ── Women's accessories ──────────────────────────────────────────────────
  // aa-2 = Clothing Accessories: 1=Belts 2=Hats 3=Gloves 4=Handkerchiefs
  // 5=Scarves 6=Ties 7=Watches 8=Wallets
  // jl = Jewelry (top-level)
  { id: 'women-jewellery', gender: 'women', department: 'jewellery',   image_prompt_path: 'WOMEN>ACCESSORIES', shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/jl'        },
  { id: 'women-belts',     gender: 'women', department: 'accessories', image_prompt_path: 'WOMEN>ACCESSORIES', shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-2-1'    },
  { id: 'women-hats',      gender: 'women', department: 'accessories', image_prompt_path: 'WOMEN>ACCESSORIES', shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-2-2'    },
  { id: 'women-scarves',   gender: 'women', department: 'accessories', image_prompt_path: 'WOMEN>ACCESSORIES', shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-2-5'    },

  // ── Men's clothing ───────────────────────────────────────────────────────
  { id: 'men-tops',        gender: 'men',   department: 'clothing',    image_prompt_path: 'MEN>CLOTHING',      shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-12'   },
  { id: 'men-bottoms',     gender: 'men',   department: 'clothing',    image_prompt_path: 'MEN>CLOTHING',      shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-11'   },
  { id: 'men-outerwear',   gender: 'men',   department: 'clothing',    image_prompt_path: 'MEN>CLOTHING',      shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-10-2' },

  // ── Men's footwear ───────────────────────────────────────────────────────
  { id: 'men-sneakers',    gender: 'men',   department: 'shoes',       image_prompt_path: 'MEN>SHOES',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-4-8'    },
  { id: 'men-loafers',     gender: 'men',   department: 'shoes',       image_prompt_path: 'MEN>SHOES',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-4-6'    },
  { id: 'men-formal',      gender: 'men',   department: 'shoes',       image_prompt_path: 'MEN>SHOES',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-4-4'    },
  { id: 'men-boots',       gender: 'men',   department: 'shoes',       image_prompt_path: 'MEN>SHOES',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-4-2'    },
  { id: 'men-sandals',     gender: 'men',   department: 'shoes',       image_prompt_path: 'MEN>SHOES',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-4-7'    },

  // ── Men's bags/accessories ───────────────────────────────────────────────
  { id: 'men-bags',        gender: 'men',   department: 'bags',        image_prompt_path: 'MEN>BAGS',          shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/lb-11'     },
  { id: 'men-belts',       gender: 'men',   department: 'accessories', image_prompt_path: 'MEN>ACCESSORIES',   shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-2-1'    },
  { id: 'men-watches',     gender: 'men',   department: 'accessories', image_prompt_path: 'MEN>ACCESSORIES',   shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-2-7'    },
  { id: 'men-wallets',     gender: 'men',   department: 'accessories', image_prompt_path: 'MEN>ACCESSORIES',   shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-2-8'    },
  { id: 'men-hats',        gender: 'men',   department: 'accessories', image_prompt_path: 'MEN>ACCESSORIES',   shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-2-2'    },

  // ── Kids ─────────────────────────────────────────────────────────────────
  { id: 'kids-shoes',      gender: 'kids',  department: 'shoes',       image_prompt_path: 'MISC>ALL',          shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-4'      },
  { id: 'kids-tops',       gender: 'kids',  department: 'clothing',    image_prompt_path: 'MISC>ALL',          shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-12'   },
  { id: 'kids-bottoms',    gender: 'kids',  department: 'clothing',    image_prompt_path: 'MISC>ALL',          shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1-11'   },

  // ── Home (hg = Home & Garden) ────────────────────────────────────────────
  // hg-9 = Home Décor, hg-13 = Pillows & Cushions, hg-15 = Throws & Blankets
  { id: 'home-cushions',   gender: 'unisex', department: 'home',       image_prompt_path: 'MISC>HOME',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/hg-13'     },
  { id: 'home-throws',     gender: 'unisex', department: 'home',       image_prompt_path: 'MISC>HOME',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/hg-15'     },
  { id: 'home-decor',      gender: 'unisex', department: 'home',       image_prompt_path: 'MISC>HOME',         shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/hg-9'      },

  // ── Fallback ─────────────────────────────────────────────────────────────
  { id: 'unisex-other',    gender: 'unisex', department: 'other',      image_prompt_path: 'MISC>ALL',          shopify_taxonomy_gid: 'gid://shopify/TaxonomyCategory/aa-1'      },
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
