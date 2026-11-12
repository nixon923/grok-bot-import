/**
 * Supplier warnings for the Import Dock — mirrors
 * src/features/agent/utils/importSupplierWarnings.ts
 * (Review Modal compact lines: low_stock, slow_shipping).
 */
(function (global) {
  'use strict';

  function parsePromisedShippingDays(guaranteedDelivery) {
    if (!guaranteedDelivery || !String(guaranteedDelivery).trim()) return null;
    const text = String(guaranteedDelivery);
    let maxDays = 0;
    let found = false;

    const dayMatches = text.matchAll(/(\d+(?:\.\d+)?)\s*(?:天|days?)\b/gi);
    for (const m of dayMatches) {
      const d = parseFloat(m[1]);
      if (Number.isFinite(d)) {
        maxDays = Math.max(maxDays, d);
        found = true;
      }
    }

    const withinMatch = text.match(/ships?\s+within\s+(\d+(?:\.\d+)?)\s*days?/i);
    if (withinMatch) {
      const d = parseFloat(withinMatch[1]);
      if (Number.isFinite(d)) {
        maxDays = Math.max(maxDays, d);
        found = true;
      }
    }

    const hourMatches = text.matchAll(/(\d+(?:\.\d+)?)\s*(?:小时|hrs?|hours?)\b/gi);
    for (const m of hourMatches) {
      const h = parseFloat(m[1]);
      if (Number.isFinite(h)) {
        maxDays = Math.max(maxDays, h / 24);
        found = true;
      }
    }

    const promiseHourMatch = text.match(/承诺\s*(\d+(?:\.\d+)?)\s*小时/i);
    if (promiseHourMatch) {
      const h = parseFloat(promiseHourMatch[1]);
      if (Number.isFinite(h)) {
        maxDays = Math.max(maxDays, h / 24);
        found = true;
      }
    }

    const shipHourMatch = text.match(/(\d+(?:\.\d+)?)\s*小时发货/i);
    if (shipHourMatch) {
      const h = parseFloat(shipHourMatch[1]);
      if (Number.isFinite(h)) {
        maxDays = Math.max(maxDays, h / 24);
        found = true;
      }
    }

    return found ? maxDays : null;
  }

  function resolveSupplierShippingDays(meta) {
    if (!meta) return null;
    const hours = meta.deliveryHours;
    if (hours != null && Number(hours) > 0) return Number(hours) / 24;
    return parsePromisedShippingDays(meta.guaranteedDelivery ?? meta.deliveryText);
  }

  function hasLowStock(variants, threshold) {
    const limit = threshold == null ? 30 : threshold;
    if (!variants?.length) return false;
    return variants.some((v) => v.inventory != null && Number(v.inventory) < limit);
  }

  function hasSlowShipping(offerMeta, maxDays) {
    const limit = maxDays == null ? 7 : maxDays;
    const days = resolveSupplierShippingDays(offerMeta);
    return days != null && days > limit;
  }

  function isColorOptionName(name) {
    return /color|colour|颜色|色系/i.test(String(name || ''));
  }

  /**
   * Index of the color (or first visual / first) option axis.
   * @param {Array<{ name?: string, values?: Array<{ imageUrl?: string|null }> }>|null|undefined} options
   */
  function findColorOptionIndex(options) {
    if (!options?.length) return -1;
    const byName = options.findIndex((o) => isColorOptionName(o.name));
    if (byName >= 0) return byName;
    const byImage = options.findIndex((o) => (o.values || []).some((v) => v.imageUrl));
    if (byImage >= 0) return byImage;
    return 0;
  }

  /**
   * Display names of color values that have at least one SKU under the threshold.
   * @param {{
   *   variantCombinations?: Array<{ inventory?: number|null, optionValues?: string[] }>,
   *   shopifyOptions?: Array<{ name?: string, values?: Array<{ value?: string, imageUrl?: string|null }> }>,
   *   optionGroups?: Array<{ name?: string, values?: Array<{ value?: string, imageUrl?: string|null }> }>
   * }|null|undefined} productData
   * @param {number} [threshold]
   * @returns {string[]}
   */
  function getLowStockColorNames(productData, threshold) {
    const limit = threshold == null ? 30 : threshold;
    if (!productData) return [];
    const variants = productData.variantCombinations || [];
    const options = productData.shopifyOptions || productData.optionGroups || [];
    const colorIdx = findColorOptionIndex(options);
    if (colorIdx < 0) return [];

    const colorOpt = options[colorIdx];
    const names = [];
    const seen = new Set();

    for (const combo of variants) {
      if (combo.inventory == null || Number(combo.inventory) >= limit) continue;
      const raw = String(combo.optionValues?.[colorIdx] ?? '').trim();
      if (!raw) continue;
      const key = raw.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const match = (colorOpt?.values || []).find(
        (v) =>
          String(v.value || '')
            .trim()
            .localeCompare(raw, undefined, { sensitivity: 'base' }) === 0
      );
      names.push(String(match?.value || raw).trim());
    }
    return names;
  }

  function formatLowStockLine() {
    return 'Low stock';
  }

  /**
   * @param {{ variantCombinations?: Array<{ inventory?: number|null, optionValues?: string[] }>, offerMeta?: object, shopifyOptions?: object[], optionGroups?: object[] } | null | undefined} productData
   * @returns {{ id: string, line: string }[]}
   */
  function getWarningItems(productData) {
    if (!productData) return [];
    const variants = productData.variantCombinations || [];
    const offerMeta = productData.offerMeta;
    const items = [];

    if (hasLowStock(variants)) {
      items.push({
        id: 'low_stock',
        line: formatLowStockLine()
      });
    }

    if (hasSlowShipping(offerMeta)) {
      const days = resolveSupplierShippingDays(offerMeta);
      items.push({
        id: 'slow_shipping',
        line:
          days != null
            ? `Slow shipping — ~${days % 1 === 0 ? days : days.toFixed(1)} days from supplier`
            : 'Slow shipping — supplier may exceed 7 days'
      });
    }

    return items;
  }

  global.ImportSupplierWarnings = {
    parsePromisedShippingDays,
    resolveSupplierShippingDays,
    hasLowStock,
    hasSlowShipping,
    findColorOptionIndex,
    getLowStockColorNames,
    formatLowStockLine,
    getWarningItems
  };
})(typeof window !== 'undefined' ? window : global);
