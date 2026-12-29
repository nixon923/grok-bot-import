// Studio stores: the desk's Shopify stores, as Studio needs them.
// Studio makes photos for a store that already exists and is connected.
import { getStore, listStores } from '../db.js';
import { shopifyConfigured } from '../shopifyAuth.js';
import { cleanCountries } from './countries.js';
import { cleanFacts } from './facts.js';
import { ensureKitSchema } from './schema.js';

function safe(fn, fallback) {
  try { return fn(); } catch { return fallback; }
}

function linkedBrand(db, slug) {
  ensureKitSchema(db);
  const row = db.prepare('SELECT id, name, countries, facts_json FROM kit_brands WHERE store_slug = ? ORDER BY updated_at DESC LIMIT 1').get(slug);
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    countries: safe(() => JSON.parse(row.countries), []),
    facts: cleanFacts(safe(() => JSON.parse(row.facts_json), {})),
  };
}

function present(db, store) {
  const brand = linkedBrand(db, store.slug);
  const state = safe(() => db.prepare('SELECT last_sync_at, product_count FROM lookup_sync_state WHERE store_slug = ?').get(store.slug), null);
  const indexed = safe(() => db.prepare("SELECT COUNT(*) AS n FROM product_link_index WHERE store_slug = ? AND image_url != ''").get(store.slug)?.n, 0) || 0;
  return {
    slug: store.slug,
    name: store.name,
    domain: store.feed_domain || store.shopify_domain || '',
    niche: brand?.facts?.niche || store.niche || '',
    market: store.market,
    countries: cleanCountries(brand?.countries?.length ? brand.countries : [store.market]),
    connected: shopifyConfigured(store),
    products: indexed,
    last_sync_at: state?.last_sync_at || '',
    brand_id: brand?.id || '',
  };
}

/** Every desk store, connected ones first. */
export function listStudioStores(db) {
  return listStores(db)
    .map((s) => present(db, s))
    .sort((a, b) => Number(b.connected) - Number(a.connected) || a.name.localeCompare(b.name));
}

export function studioStore(db, slug) {
  const store = slug ? getStore(db, String(slug)) : null;
  if (!store) {
    const error = new Error('Store not found.');
    error.status = 404;
    throw error;
  }
  return present(db, store);
}
