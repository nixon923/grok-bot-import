/**
 * import-status.js — pure functions for per-store import status display.
 *
 * These are extracted so they can be tested without a DOM (Part A, R69).
 * No side effects, no globals written.
 */
(function (global) {
  'use strict';

  /**
   * Given the full set of store statuses (from /plugin/v1/import-check)
   * and the currently selected store IDs, return the pill label to display.
   *
   * @param {string[]} selectedStores  — array of store IDs currently selected
   * @param {Object}   statuses        — map of storeId → { imported, pushed, status, source }
   * @returns {{ label: string, mode: 'reimport'|'import'|'none' }}
   */
  function derivePillLabel(selectedStores, statuses) {
    if (!Array.isArray(selectedStores) || !selectedStores.length) {
      return { label: '', mode: 'none' };
    }
    const map = statuses || {};
    const hasImported = selectedStores.some((id) => map[id]?.imported);
    const allImported = selectedStores.every((id) => map[id]?.imported);

    if (allImported) {
      return { label: 'Re-import', mode: 'reimport' };
    }
    if (hasImported) {
      return { label: 'Re-import', mode: 'reimport' };
    }
    return { label: 'Import', mode: 'import' };
  }

  /**
   * Given a single store's status entry from the import-check response,
   * return a display row descriptor.
   *
   * @param {{ storeId, storeName, imported, pushed, status, source }} storeEntry
   * @param {{ last_sync_at?: string, product_count?: number }}         syncState
   * @returns {{ dot: 'green'|'amber'|'grey'|'red', text: string, tooltip: string }}
   */
  function deriveStoreRow(storeEntry, syncState) {
    if (!storeEntry) return { dot: 'grey', text: 'Not imported', tooltip: '' };

    const { imported, pushed, status, source } = storeEntry;
    const sc = syncState || {};
    const syncedAt = sc.last_sync_at || '';
    const productCount = sc.product_count || 0;
    const notSynced = !syncedAt || productCount === 0;

    let dot, text, tooltip;

    if (!imported) {
      dot = 'grey';
      text = 'Not imported';
      tooltip = source ? `source: ${source}` : '';
      if (notSynced) tooltip = (tooltip ? tooltip + ' · ' : '') + 'Old list not synced yet';
    } else if (pushed || status === 'pushed') {
      dot = 'green';
      text = 'Pushed to Shopify';
      tooltip = `source: ${source || 'unknown'}`;
    } else {
      dot = 'amber';
      text = status === 'importing' ? 'In progress' : 'In review (not pushed yet)';
      tooltip = `source: ${source || 'unknown'}`;
    }

    return { dot, text, tooltip };
  }

  /**
   * Build the summary header text for the stores block.
   *
   * @param {Array}   storeEntries  — array from import-check response .stores
   * @param {boolean} loading       — true if check is in progress
   * @returns {string}
   */
  function deriveStoreBlockHeader(storeEntries, loading) {
    if (loading) return 'Checking…';
    if (!Array.isArray(storeEntries) || !storeEntries.length) return '';
    const total = storeEntries.length;
    const imported = storeEntries.filter((s) => s.imported).length;
    if (!imported) return 'Not imported anywhere';
    if (imported === total) return `Imported in ${imported} of ${total} stores`;
    return `Imported in ${imported} of ${total} stores`;
  }

  /**
   * Build a compact per-store status row list for the Store section.
   * Returns one entry per store from the import-check response.
   *
   * @param {Array} stores  — array from /plugin/v1/import-check response .stores
   * @returns {Array<{storeId, name, icon: 'check'|'dash'|'x', tone: 'green'|'grey'|'red', tooltip: string}>}
   */
  function deriveStoreListRows(stores) {
    if (!Array.isArray(stores)) return [];
    return stores.map((s) => {
      const name = s.storeName || s.name || String(s.storeId || '');
      if (s.failed) {
        return { storeId: s.storeId, name, icon: 'x', tone: 'red', tooltip: s.failReason || 'Failed' };
      }
      if (s.imported) {
        return {
          storeId: s.storeId,
          name,
          icon: 'check',
          tone: 'green',
          tooltip: (s.pushed || s.status === 'pushed') ? 'Pushed to Shopify' : 'In review'
        };
      }
      return { storeId: s.storeId, name, icon: 'dash', tone: 'grey', tooltip: '' };
    });
  }

  global.ImportStatus = { derivePillLabel, deriveStoreRow, deriveStoreBlockHeader, deriveStoreListRows };
})(typeof window !== 'undefined' ? window : global);
