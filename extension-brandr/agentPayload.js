/**
 * Canonical Agent import payload from extracted product data.
 * Used by content.js (page button) and popup.js — keep in sync.
 */
(function (global) {
  'use strict';

  function cleanString(str) {
    if (typeof str !== 'string') return str;
    return str
      .replace(/[^\u0020-\u007E\u00A0-\u024F\u4E00-\u9FFF]/g, '')
      .replace(/[\r\n\t]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function isAllowedImageUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return /(?:aliexpress|alicdn|kwcdn|1688|alibaba)/i.test(url);
  }

  function findColorOption(shopifyOptions) {
    const opts = shopifyOptions || [];
    return (
      opts.find((o) => /color|colour|颜色/i.test(o.name || '')) ||
      opts[0] ||
      null
    );
  }

  function deriveVariantSourceUrls(productData) {
    const pd = productData || {};
    const urls = [];
    const seen = new Set();
    const colorOption = findColorOption(pd.shopifyOptions);

    if (colorOption?.values?.length) {
      for (const v of colorOption.values) {
        const u = (v.imageUrl || '').trim();
        if (u && !seen.has(u) && isAllowedImageUrl(u)) {
          seen.add(u);
          urls.push(u);
        }
      }
    }

    if (!urls.length) {
      const first = (pd.images || [])[0];
      if (first && isAllowedImageUrl(first)) urls.push(first);
    }
    return urls;
  }

  function deriveVariantImageMap(productData) {
    const pd = productData || {};
    const map = {};
    const colorOption = findColorOption(pd.shopifyOptions);
    if (!colorOption?.values?.length) return map;

    for (const v of colorOption.values) {
      const u = (v.imageUrl || '').trim();
      const label = cleanString(v.value || 'Default');
      if (!u || !isAllowedImageUrl(u)) continue;
      if (map[u]) map[u].push(label);
      else map[u] = [label];
    }
    return map;
  }

  function normalizeGoogleMode(value) {
    return String(value || '').trim() === 'full' ? 'full' : 'simple';
  }

  function buildAgentOptions(settings, productData) {
    const generateImages = !!settings?.generateImages;
    const googleMode = normalizeGoogleMode(settings?.googleMode);
    if (!generateImages) {
      return { agentOptions: { autopilot: true, generateImages: false, googleMode } };
    }
    const aiImageSourceUrls = deriveVariantSourceUrls(productData);
    const variantImageMap = deriveVariantImageMap(productData);
    const agentOptions = {
      autopilot: true,
      generateImages: aiImageSourceUrls.length > 0,
      googleMode
    };
    const aspect = String(settings?.imageAspectRatio || '').trim();
    if (
      agentOptions.generateImages &&
      (aspect === '1:1' || aspect === '2:3' || aspect === '3:4' || aspect === '4:5')
    ) {
      agentOptions.imageAspectRatio = aspect;
    }
    return {
      agentOptions,
      aiImageSourceUrls,
      variantImageMap: Object.keys(variantImageMap).length ? variantImageMap : undefined
    };
  }

  /**
   * Apply dock variant edits (exclusions + renames + image swaps + color order) to a copy of productData.
   * edits = {
   *   excludedValueIds: string[],
   *   renames: { [valueId]: newName },
   *   imageOverrides: { [valueId]: imageUrl },
   *   colorValueOrder: string[]  // valueIds — first = brand applyTo:'first' image gen
   * }
   */

  function excludedColourNames(productData, edits) {
    const excluded = new Set((edits?.excludedValueIds || []).map(String));
    if (!excluded.size) return [];
    const names = [];
    for (const opt of productData?.shopifyOptions || []) {
      if (!/color|colour|颜色|色系/i.test(String(opt.name || ''))) continue;
      for (const v of opt.values || []) {
        if (!excluded.has(String(v.id))) continue;
        const name = String(v.name || v.value || v.display || '').trim();
        if (name) names.push(name);
      }
    }
    return names;
  }

  // R98: the deselected colours' own photos, so the server never gives one to another colour.
  function excludedColourImages(productData, edits) {
    const excluded = new Set((edits?.excludedValueIds || []).map(String));
    if (!excluded.size) return [];
    const out = [];
    for (const opt of productData?.shopifyOptions || []) {
      if (!/color|colour|颜色|色系/i.test(String(opt.name || ''))) continue;
      for (const v of opt.values || []) {
        if (!excluded.has(String(v.id)) || !v.imageUrl) continue;
        out.push({ name: String(v.name || v.value || v.display || '').trim(), imageUrl: v.imageUrl });
      }
    }
    return out;
  }

  function applyVariantEdits(productData, edits) {
    const pd = productData || {};
    const excluded = new Set(edits?.excludedValueIds || []);
    const renames = edits?.renames || {};
    const imageOverrides = edits?.imageOverrides || {};
    const colorValueOrder = Array.isArray(edits?.colorValueOrder)
      ? edits.colorValueOrder.map(String).filter(Boolean)
      : [];
    if (
      !excluded.size &&
      !Object.keys(renames).length &&
      !Object.keys(imageOverrides).length &&
      !colorValueOrder.length
    ) {
      return pd;
    }

    const sourceOptions = pd.shopifyOptions || [];
    // Per option position: excluded value strings + old→new rename map.
    const excludedByPos = sourceOptions.map(() => new Set());
    const renameByPos = sourceOptions.map(() => ({}));

    function isColorOptionName(name) {
      return /color|colour|颜色|色系/i.test(String(name || ''));
    }

    let colorOptionIndex = sourceOptions.findIndex((opt) => isColorOptionName(opt.name));
    if (colorOptionIndex < 0) {
      colorOptionIndex = sourceOptions.findIndex((opt) =>
        (opt.values || []).some((v) => v.imageUrl)
      );
    }
    if (colorOptionIndex < 0) colorOptionIndex = 0;

    const shopifyOptions = sourceOptions
      .map((opt, pos) => {
        const originalValues = opt.values || [];
        let values = originalValues
          .filter((v) => {
            if (!excluded.has(String(v.id))) return true;
            excludedByPos[pos].add(String(v.name || v.value || v.display || '').trim());
            return false;
          })
          .map((v) => {
            let next = v;
            const overrideUrl = String(imageOverrides[String(v.id)] || '').trim();
            if (overrideUrl && overrideUrl !== v.imageUrl) {
              next = { ...next, imageUrl: overrideUrl };
            }
            const newName = cleanString(String(renames[String(v.id)] || '').trim());
            if (newName && newName !== v.value) {
              renameByPos[pos][String(v.value || '').trim()] = newName;
              // D1: on rename set value, name AND clear display so the new name propagates
              next = { ...next, value: newName, name: newName, display: '' };
            }
            return next;
          });

        if (pos === colorOptionIndex && colorValueOrder.length && values.length > 1) {
          const byId = new Map(values.map((v) => [String(v.id), v]));
          const ordered = [];
          for (const id of colorValueOrder) {
            const hit = byId.get(id);
            if (hit) {
              ordered.push(hit);
              byId.delete(id);
            }
          }
          for (const v of byId.values()) ordered.push(v);
          values = ordered;
        }

        // If every value was excluded on a non-colour option (e.g. size), keep
        // the pre-edit values so the zero-size guard in content.js can fire a
        // clear error instead of silently dropping the whole option.
        const isColorOpt = pos === colorOptionIndex;
        if (!isColorOpt && values.length === 0 && originalValues.length > 0) {
          return { ...opt, values: originalValues, _allExcluded: true };
        }

        return { ...opt, values };
      })
      .filter((opt) => (opt.values || []).length > 0);

    let colorIdx = shopifyOptions.findIndex((opt) => isColorOptionName(opt.name));
    if (colorIdx < 0) {
      colorIdx = shopifyOptions.findIndex((opt) => (opt.values || []).some((v) => v.imageUrl));
    }
    if (colorIdx < 0) colorIdx = 0;

    const mapPart = (part, pos) => {
      const key = String(part || '').trim();
      return renameByPos[pos]?.[key] || part;
    };

    const variantPricesStock = pd.variantPricesStock ? { ...pd.variantPricesStock } : null;

    // value name (per option position) → imageUrl after edits
    const imageUrlByPosValue = shopifyOptions.map((opt) => {
      const m = new Map();
      for (const v of opt.values || []) {
        const u = String(v.imageUrl || '').trim();
        if (u) m.set(String(v.value || '').trim(), u);
      }
      return m;
    });

    function resolveComboImageUrl(parts) {
      for (let pos = 0; pos < parts.length; pos += 1) {
        const key = String(parts[pos] || '').trim();
        const u = imageUrlByPosValue[pos]?.get(key);
        if (u) return u;
      }
      return null;
    }

    let variantCombinations = (pd.variantCombinations || [])
      .filter((combo) => {
        const parts = combo.optionValues || [];
        return !parts.some((part, pos) => excludedByPos[pos]?.has(String(part || '').trim()));
      })
      .map((combo) => {
        const oldParts = combo.optionValues || [];
        const newParts = oldParts.map(mapPart);
        const renamed = !newParts.every((p, i) => p === oldParts[i]);
        if (renamed && variantPricesStock) {
          const oldKey = oldParts.join(' / ');
          const newKey = newParts.join(' / ');
          if (variantPricesStock[oldKey] && !variantPricesStock[newKey]) {
            variantPricesStock[newKey] = variantPricesStock[oldKey];
          }
        }
        const nextImageUrl = resolveComboImageUrl(newParts) || combo.imageUrl || null;
        const imageChanged = nextImageUrl && nextImageUrl !== combo.imageUrl;
        if (!renamed && !imageChanged) return combo;
        return {
          ...combo,
          optionValues: newParts,
          label: newParts.join(' / '),
          imageUrl: nextImageUrl
        };
      });

    // Restack combos so first color (for brand applyTo:'first') appears first.
    if (colorValueOrder.length && shopifyOptions[colorIdx]?.values?.length) {
      const colorRank = new Map();
      (shopifyOptions[colorIdx].values || []).forEach((v, i) => {
        colorRank.set(String(v.value || '').trim(), i);
      });
      variantCombinations = [...variantCombinations].sort((a, b) => {
        const ca = String(a?.optionValues?.[colorIdx] ?? '').trim();
        const cb = String(b?.optionValues?.[colorIdx] ?? '').trim();
        const ra = colorRank.has(ca) ? colorRank.get(ca) : 9999;
        const rb = colorRank.has(cb) ? colorRank.get(cb) : 9999;
        return ra - rb;
      });
    }

    return {
      ...pd,
      shopifyOptions,
      variantCombinations: pd.variantCombinations ? variantCombinations : null,
      variantPricesStock
    };
  }

  function buildAgentImportPayload(productData, url, platform, importSettings, extras) {
    const settings = importSettings || {};
    const ext = extras || {};
    const pd = applyVariantEdits(productData || {}, ext.variantEdits);
    const offerMeta = pd.offerMeta || {};

    const base = {
      url: url || pd.url || '',
      title: cleanString(pd.title || 'Product'),
      platform: platform || pd.platform || 'unknown',
      images: (pd.images || []).slice(0, 50).map(cleanString),
      descriptionImages: (pd.descriptionImages || []).slice(0, 80).map(cleanString),
      shopifyOptions: (pd.shopifyOptions || []).map((opt) => ({
        id: cleanString(String(opt.id || 'option')),
        name: cleanString(opt.name || 'Option'),
        values: (opt.values || []).map((v) => ({
          id: cleanString(String(v.id || '')),
          value: cleanString(v.display || v.value || v.name || 'Value'),
          name: cleanString(v.name || v.display || v.value || 'Value'),
          raw: cleanString(v.raw || ''),
          display: cleanString(v.display || ''),
          imageUrl: v.imageUrl || null
        }))
      })),
      variantPricesStock: pd.variantPricesStock || null,
      variantCombinations: pd.variantCombinations || null,
      spuCode: pd.spuCode || offerMeta.spuCode || null,
      offerMeta,
      unitPriceRMB: pd.unitPriceRMB ?? offerMeta.unitPriceRMB ?? null,
      domesticShippingRMB: pd.domesticShippingRMB ?? offerMeta.domesticShippingRMB ?? null,
      isFreeShipping: pd.isFreeShipping ?? offerMeta.isFreeShipping ?? false,
      materialAttrs: pd.materialAttrs || offerMeta.materialAttrs || null,
      sizeChartImageUrl: ext.sizeChartImageUrl || pd.sizeChartImageUrl || null,
      sizeChartCandidates: pd.sizeChartCandidates || [],
      sizeChartHtmlDetected: !!pd.sizeChartHtmlDetected,
      deliveryHours: pd.deliveryHours ?? offerMeta.deliveryHours ?? null,
      deliveryText: pd.deliveryText ?? offerMeta.deliveryText ?? null,
      unitWeight: pd.unitWeight ?? offerMeta.weightGramsTypical ?? null,
      unitLength: pd.unitLength ?? offerMeta.packageLengthCm ?? null,
      unitWidth: pd.unitWidth ?? offerMeta.packageWidthCm ?? null,
      unitHeight: pd.unitHeight ?? offerMeta.packageHeightCm ?? null,
      isVerifiedSupplier: pd.isVerifiedSupplier ?? offerMeta.isVerifiedSupplier ?? false,
      isFactory: pd.isFactory ?? offerMeta.isFactory ?? false,
      partial: !!pd.partial,
      partialReason: pd.partialReason || null,
      storeId: settings.storeId || 'adler-house',
      importMode: 'new',
      speedImport: true,
      detailUrl: pd.detailUrl || null
    };

    const imageOpts = buildAgentOptions(settings, pd);
    const out = { ...base, ...imageOpts };
    if (ext.sizeShiftDown1 || ext.agentOptions?.sizeShiftDown1) {
      out.agentOptions = {
        ...(out.agentOptions || {}),
        sizeShiftDown1: true
      };
    }
    if (ext.sizeShiftDown2 || ext.agentOptions?.sizeShiftDown2) {
      out.agentOptions = {
        ...(out.agentOptions || {}),
        sizeShiftDown2: true
      };
    }
    if (ext.sizeShiftDown3 || ext.agentOptions?.sizeShiftDown3) {
      out.agentOptions = {
        ...(out.agentOptions || {}),
        sizeShiftDown3: true
      };
    }
    if (ext.sizeChartImageIndex != null) {
      out.sizeChartImageIndex = ext.sizeChartImageIndex;
    }
    if (ext.sizeChartImageUrl) {
      out.sizeChartImageUrl = ext.sizeChartImageUrl;
    }
    if (ext.sizeChartSkipped) {
      out.sizeChartSkipped = true;
      delete out.sizeChartImageUrl;
      delete out.sizeChartImageIndex;
    }
    if (Array.isArray(ext.tags) && ext.tags.length) {
      out.tags = ext.tags;
    }
    if (ext.brandsForPrompt) {
      out.brandsForPrompt = cleanString(ext.brandsForPrompt);
    }
    if (Array.isArray(ext.titleKeywords) && ext.titleKeywords.length) {
      out.titleKeywords = ext.titleKeywords.map(cleanString);
    }
    if (ext.extensionPrepared) {
      out.extensionPrepared = true;
    }
    if (ext.chosenProductName) {
      out.chosenProductName = cleanString(ext.chosenProductName);
    }
    return out;
  }

  /**
   * Build a v2 import payload for POST /api/v2/import.
   * Uses multi-store dock state: stores[], settings.generate, settings.backgrounds,
   * settings.unique_images_per_store, tags, note, and scraped product data.
   *
   * @param {Object} productData — raw scraped product data
   * @param {string} url — product page URL
   * @param {string} platform — detected platform
   * @param {Object} dockState — { stores, generate, backgrounds, uniqueImagesPerStore, tags, note, sizeChartImageUrl, sizeChartSkipped }
   * @returns {Object} payload for POST /api/v2/import
   */
  function buildV2DockPayload(productData, url, platform, dockState) {
    const ds = dockState || {};
    const pd = applyVariantEdits(productData || {}, ds.variantEdits);
    const excludedColours = excludedColourNames(productData || {}, ds.variantEdits);
    const excludedImages = excludedColourImages(productData || {}, ds.variantEdits);

    const stores = Array.isArray(ds.stores) && ds.stores.length
      ? ds.stores.map(String).filter(Boolean)
      : ['adler-house'];

    const tags = Array.isArray(ds.tags) && ds.tags.length ? ds.tags : [];
    const note = cleanString(ds.note || '');
    const generate = !!ds.generate;
    const backgrounds = Array.isArray(ds.backgrounds) ? ds.backgrounds.map(String).filter(Boolean) : [];
    const uniqueImagesPerStore = !!ds.uniqueImagesPerStore;

    const scraped = {
      url: url || pd.url || '',
      title: cleanString(pd.title || pd.productName || ''),
      platform: platform || pd.platform || 'unknown',
      images: (pd.images || []).slice(0, 50).map(cleanString),
      descriptionImages: (pd.descriptionImages || []).slice(0, 80).map(cleanString),
      shopifyOptions: (pd.shopifyOptions || []).map((opt) => ({
        id: cleanString(String(opt.id || 'option')),
        name: cleanString(opt.name || 'Option'),
        values: (opt.values || []).map((v) => ({
          id: cleanString(String(v.id || '')),
          value: cleanString(v.display || v.value || v.name || 'Value'),
          name: cleanString(v.name || v.display || v.value || 'Value'),
          raw: cleanString(v.raw || ''),
          display: cleanString(v.display || ''),
          imageUrl: v.imageUrl || null,
        })),
      })),
      variantPricesStock: pd.variantPricesStock || null,
      variantCombinations: pd.variantCombinations || null,
      spuCode: pd.spuCode || pd.offerMeta?.spuCode || null,
      unitPriceRMB: pd.unitPriceRMB ?? pd.offerMeta?.unitPriceRMB ?? null,
      domesticShippingRMB: pd.domesticShippingRMB ?? pd.offerMeta?.domesticShippingRMB ?? null,
      isFreeShipping: pd.isFreeShipping ?? pd.offerMeta?.isFreeShipping ?? false,
      sizeChartImageUrl: !ds.sizeChartSkipped ? (ds.sizeChartImageUrl || pd.sizeChartImageUrl || null) : null,
      sizeChartCandidates: pd.sizeChartCandidates || [],
      sizeChartHtmlDetected: !!pd.sizeChartHtmlDetected,
      partial: !!pd.partial,
      partialReason: pd.partialReason || null,
      // §0 — fields the original sent that were missing
      materialAttrs: pd.materialAttrs || null,
      titleKeywords: Array.isArray(pd.titleKeywords) ? pd.titleKeywords.map(cleanString) : [],
      unitWeight: pd.unitWeight ?? null,
      unitLength: pd.unitLength ?? null,
      unitWidth: pd.unitWidth ?? null,
      unitHeight: pd.unitHeight ?? null,
      offerMeta: pd.offerMeta ? {
        isFreeShipping: !!pd.offerMeta.isFreeShipping,
        domesticShippingRMB: pd.offerMeta.domesticShippingRMB ?? null,
        unitPriceRMB: pd.offerMeta.unitPriceRMB ?? null,
        spuCode: pd.offerMeta.spuCode || null,
      } : null,
      sizeShiftDown1: !!(ds.sizeShiftDown1 || pd.sizeShiftDown1),
      sizeShiftDown2: !!(ds.sizeShiftDown2 || pd.sizeShiftDown2),
      sizeShiftDown3: !!(ds.sizeShiftDown3 || pd.sizeShiftDown3),
      shoeEuMin: ds.shoeEuMin ?? pd.shoeEuMin ?? ds.variantEdits?.shoeEuMin ?? null,
      shoeEuMax: ds.shoeEuMax ?? pd.shoeEuMax ?? ds.variantEdits?.shoeEuMax ?? null,
      shoeEuSizes: ds.shoeEuSizes ?? pd.shoeEuSizes ?? ds.variantEdits?.shoeEuSizes ?? null,
      customShoeSizes: Array.isArray(ds.customShoeSizes) && ds.customShoeSizes.length
        ? ds.customShoeSizes
        : (Array.isArray(ds.variantEdits?.customShoeSizes) ? ds.variantEdits.customShoeSizes : []),
      variantImageMap: pd.variantImageMap || null,
      excluded_colours: excludedColours,
      excluded_colour_images: excludedImages,
    };

    // F: offer_id fallback — extract from URL when spuCode is empty
    let resolvedOfferId = scraped.spuCode || '';
    if (!resolvedOfferId && url) {
      const m = String(url).match(/\/offer\/(\d+)/);
      if (m) resolvedOfferId = m[1];
    }

    return {
      url: url || pd.url || '',
      offer_id: resolvedOfferId,
      source: 'plugin',
      stores,
      settings: {
        generate,
        backgrounds,
        unique_images_per_store: uniqueImagesPerStore,
        aspect: ds.aspect || 'auto',
        shape: ds.shape || null,
        shape_locked: !!ds.shapeLocked,
      },
      tags,
      note: note || undefined,
      scraped,
    };
  }

  global.AgentPayload = {
    cleanString,
    buildAgentImportPayload,
    buildV2DockPayload,
    applyVariantEdits,
    buildAgentOptions,
    deriveVariantSourceUrls,
    deriveVariantImageMap
  };
})(typeof window !== 'undefined' ? window : global);
