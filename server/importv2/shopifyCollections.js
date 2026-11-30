/**
 * Collection assignment for Import v2.
 * After a verified push, add the product to matching custom collections.
 *
 * Rules:
 * - Only CUSTOM collections (skip smart / automated).
 * - Strict token matching: every word in a collection title must appear as a
 *   whole token in the product's category tokens. No fuzzy matching.
 * - 10-minute in-memory cache per store slug.
 * - GMC collection: per-store `auto_gmc_collection` setting (TEXT, default '').
 *   If set to a collection title/handle, that collection is always added when the
 *   product's taxonomyGid is set (indicating a Merchant Center category was
 *   assigned).
 * - All errors are soft — log and continue, never block the push result.
 */

// Cache: slug → { ts: number, collections: { id, title, handle }[] }
const _cache = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

/** Clear collection cache (for tests). */
export function clearCollectionCache() {
  _cache.clear();
}

/**
 * Fetch all CUSTOM collections from the store (up to 250).
 * Returns [{ id, title, handle }].
 * @param {Function} gqlFn - async (query, vars) => { data }
 * @param {string} slug - store slug for cache key
 */
export async function fetchStoreCollections(gqlFn, slug) {
  const cached = _cache.get(slug);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) return cached.collections;

  const query = `
    query fetchCollections($cursor: String) {
      collections(first: 250, after: $cursor, query: "collection_type:custom") {
        pageInfo { hasNextPage endCursor }
        nodes { id title handle }
      }
    }
  `;

  const all = [];
  let cursor = null;
  let pages = 0;

  while (pages < 5) {
    const { data } = await gqlFn(query, { cursor });
    const page = data?.collections;
    const nodes = page?.nodes || [];
    all.push(...nodes);
    if (!page?.pageInfo?.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
    pages++;
  }

  _cache.set(slug, { ts: Date.now(), collections: all });
  return all;
}

/**
 * Tokenize a string into lowercase words (letters/numbers only).
 * Strips possessive 's so "Women's Shoes" → {women, shoes} not {women, s, shoes}.
 * @param {string} s
 * @returns {Set<string>}
 */
function tokenize(s) {
  const cleaned = String(s || '').replace(/'s\b/gi, '').replace(/`s\b/gi, '');
  return new Set(cleaned.toLowerCase().match(/[a-z0-9]+/g) || []);
}

/**
 * Returns true if every token in `collectionTitle` appears in `productTokens`.
 * @param {string} collectionTitle
 * @param {Set<string>} productTokens
 */
function strictMatch(collectionTitle, productTokens) {
  const collTokens = tokenize(collectionTitle);
  if (!collTokens.size) return false;
  for (const t of collTokens) {
    if (!productTokens.has(t)) return false;
  }
  return true;
}

/**
 * Mutation to add a product to a collection.
 */
const ADD_PRODUCTS_MUTATION = `
  mutation collectionAddProducts($id: ID!, $productIds: [ID!]!) {
    collectionAddProducts(id: $id, productIds: $productIds) {
      collection { id }
      userErrors { field message }
    }
  }
`;

const DEPT_SYNONYMS = {
  footwear: 'shoes', loafers: 'shoes', heels: 'shoes', sandals: 'shoes',
  boots: 'shoes', flats: 'shoes', sneakers: 'shoes', pumps: 'shoes',
  mules: 'shoes', wedges: 'shoes', platforms: 'shoes',
  apparel: 'clothing', tops: 'clothing', dresses: 'clothing', bottoms: 'clothing',
  outerwear: 'clothing', coats: 'clothing', jackets: 'clothing',
  pants: 'bottoms', jeans: 'bottoms', trousers: 'bottoms',
  // clothing → fashion allows women's/men's clothing products to match
  // "Women's Fashion" / "Men's Fashion" collections on Adler Bay.
  clothing: 'fashion',
};

/**
 * Add a product to all matching custom collections, then to the GMC collection
 * if set. Soft errors — log and continue.
 *
 * @param {Function} gqlFn - async (query, vars) => { data }
 * @param {string} slug - store slug
 * @param {string} productId - Shopify product GID
 * @param {Object} opts
 * @param {string[]} opts.categoryTokens - e.g. ['women', 'shoes', 'loafers']
 * @param {string} [opts.autoGmcCollection] - collection title to always add when set
 * @param {string} [opts.gender] - optional gender hint
 */
/** GMC is an Adler House collection. Other shops never receive it. */
export function gmcCollectionName(storeSlug, configured = '') {
  if (storeSlug !== 'adler-house') return '';
  return String(configured || '').trim();
}

export async function addProductToCollections(gqlFn, slug, productId, opts = {}) {
  const { categoryTokens = [] } = opts;
  const autoGmcCollection = gmcCollectionName(slug, opts.autoGmcCollection);

  // Build expanded product token set (with synonym expansion)
  const rawTokens = new Set(categoryTokens.map((t) => t.toLowerCase()));
  const productTokens = new Set(rawTokens);
  for (const t of rawTokens) {
    const syn = DEPT_SYNONYMS[t];
    if (syn) productTokens.add(syn);
  }

  let collections;
  try {
    collections = await fetchStoreCollections(gqlFn, slug);
  } catch (err) {
    console.warn(`[collections] fetch failed for ${slug}:`, err.message);
    return { added: [], errors: [err.message] };
  }

  const toAdd = new Set();

  // Strict token matching (with possessive-strip tokenizer)
  for (const col of collections) {
    if (strictMatch(col.title, productTokens)) {
      toAdd.add(col.id);
    }
  }

  // GMC collection — always add when autoGmcCollection is set
  if (autoGmcCollection) {
    const gmcCol = collections.find(
      (c) => c.title.toLowerCase() === autoGmcCollection.toLowerCase()
        || c.handle === autoGmcCollection.toLowerCase().replace(/\s+/g, '-'),
    );
    if (gmcCol) toAdd.add(gmcCol.id);
  }

  const added = [];
  const errors = [];

  for (const collectionId of toAdd) {
    try {
      const { data } = await gqlFn(ADD_PRODUCTS_MUTATION, { id: collectionId, productIds: [productId] });
      const userErrors = data?.collectionAddProducts?.userErrors || [];
      if (userErrors.length) {
        errors.push(`${collectionId}: ${userErrors.map((e) => e.message).join(', ')}`);
      } else {
        added.push(collectionId);
      }
    } catch (err) {
      console.warn(`[collections] addProducts failed for ${collectionId}:`, err.message);
      errors.push(err.message);
    }
  }

  return { added, errors };
}
