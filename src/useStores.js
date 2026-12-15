import { useEffect, useState } from 'react';
import { api } from './api.js';

// R86: one list of stores for every page (GET /api/stores). No hardcoded Adlers.
let cache = null;
let inflight = null;

export function loadStores(force = false) {
  if (cache && !force) return Promise.resolve(cache);
  if (!inflight || force) {
    inflight = api('/api/stores')
      .then((body) => {
        cache = (body.stores || []).map((s) => ({
          slug: s.slug,
          name: s.name,
          market: s.market,
          currency: s.currency,
          shopify_domain: s.shopify_domain || '',
          shopify_connected: Boolean(s.shopify_connected),
        }));
        return cache;
      })
      .finally(() => { inflight = null; });
  }
  return inflight;
}

export function resetStoresCache() { cache = null; }

export function useStores() {
  const [stores, setStores] = useState(cache || []);
  const [loaded, setLoaded] = useState(Boolean(cache));
  useEffect(() => {
    let stop = false;
    loadStores().then((list) => { if (!stop) { setStores(list); setLoaded(true); } }).catch(() => { if (!stop) setLoaded(true); });
    return () => { stop = true; };
  }, []);
  const name = (slug) => stores.find((s) => s.slug === slug)?.name || slug;
  return { stores, loaded, name, first: stores[0]?.slug || '' };
}
