/**
 * Lookup routes — mounted under /api (admin-authed).
 *
 * GET  /lookup/search   — search the product_link_index
 * GET  /lookup/status   — per-store counts + last sync
 * POST /lookup/sync/:store — trigger a background sync
 */

import { listStores } from '../db.js';
import { getSyncState, isSyncing, triggerSyncBackground } from './sync.js';
import { searchProducts } from './search.js';

function asyncRoute(fn) {
  return (req, res, next) => {
    try { Promise.resolve(fn(req, res, next)).catch(next); } catch (e) { next(e); }
  };
}

export function mountLookup(api, db) {
  // ── Search ────────────────────────────────────────────────────────────────
  api.get('/lookup/search', (req, res) => {
    try {
      const q = String(req.query.q || '').slice(0, 300);
      const store = String(req.query.store || '');
      const status = String(req.query.status || '');
      const has1688 = req.query.has1688 === '1' || req.query.has1688 === 'true';
      const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 50));

      const results = searchProducts(db, { q, store, status, has1688, limit });
      res.json({ results, count: results.length });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Status ────────────────────────────────────────────────────────────────
  api.get('/lookup/status', (req, res) => {
    try {
      const stores = listStores(db);
      const status = stores.map((store) => {
        const state = getSyncState(db, store.slug) || {};
        const detectedMf = db.prepare(
          'SELECT namespace_key FROM lookup_detected_mf WHERE store_slug = ?',
        ).get(store.slug);
        return {
          store_slug: store.slug,
          store_name: store.name,
          product_count: state.product_count || 0,
          with_link_count: state.with_link_count || 0,
          last_sync_at: state.last_sync_at || '',
          sync_error: state.sync_error || '',
          syncing: isSyncing(store.slug),
          detected_mf_key: detectedMf?.namespace_key || '',
        };
      });
      res.json({ stores: status });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Trigger sync ──────────────────────────────────────────────────────────
  api.post('/lookup/sync/:store', asyncRoute(async (req, res) => {
    const storeSlug = req.params.store;
    const stores = listStores(db);
    const store = stores.find((s) => s.slug === storeSlug);
    if (!store) return res.status(404).json({ error: `Store "${storeSlug}" not found.` });

    const result = triggerSyncBackground(db, storeSlug);
    res.json(result);
  }));
}
