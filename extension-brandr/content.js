(function() {
  'use strict';
  
  // Helper functions for hardening scrapers - moved to top for early availability
  function base64EncodeUTF8(str) {
    // UTF-8 safe base64 encoding
    const utf8Bytes = new TextEncoder().encode(str);
    const binaryString = Array.from(utf8Bytes, byte => String.fromCharCode(byte)).join('');
    return btoa(binaryString);
  }
  
  function normalizeAeUrl(url) {
    if (!url || !url.includes('/kf/')) return null;
    
    // Handle malformed URL patterns: /kf/ID.jpg 220x220q75.jpg .avif
    const cleanMatch = url.match(/\/kf\/([A-Za-z0-9]+)\.jpg/);
    if (cleanMatch && cleanMatch[1]) {
      return `https://ae-pic-a1.aliexpress-media.com/kf/${cleanMatch[1]}.jpg`;
    }
    
    // Fallback for other patterns
    const fallbackMatch = url.match(/\/kf\/([A-Za-z0-9]+)/);
    if (fallbackMatch && fallbackMatch[1]) {
      return `https://ae-pic-a1.aliexpress-media.com/kf/${fallbackMatch[1]}.jpg`;
    }
    
    return null;
  }
  
  function isLikelyProductImage(url, alt = '') {
    if (!url) return false;
    
    // More aggressive exclusion patterns for AliExpress
    const excludePatterns = [
      /no[_-]?photo/i,
      /no[_-]?image/i,
      /placeholder/i,
      /default.*\.(jpg|png)/i,
      /icon/i,
      /logo/i,
      /avatar/i,
      /badge/i,
      /review/i,
      /comment/i,
      /user/i,
      /profile/i,
      /related/i,
      /recommend/i,
      /list--item/i,
      /thumbnail/i,
      /\b220x220\b/,
      /\b56x56\b/,
      /\b64x64\b/,
      /small\b/,
      /feedback/i,
      /customer/i,
      /slider-card/i
    ];
    
    if (excludePatterns.some(pattern => pattern.test(url) || pattern.test(alt))) {
      return false;
    }
    
    // Require specific domains and paths
    const validPatterns = [
      /aliexpress.*\.com\/kf\//,
      /ae01\.alicdn\.com\/kf\//,
      /img\.kwcdn\.com\/product\//,
      /img\.kwcdn\.com\/imgextra\//,
      /cbu01\.alicdn\.com/
    ];
    
    return validPatterns.some(pattern => pattern.test(url));
  }
  
  let importDock = null;
  let lastPreviewProductData = null;
  let lastPreviewPlatform = null;
  let dockPreviewFetchedForUrl = null;
  let dockPreviewStoreId = '';
  let previewGen = 0;
  let importPillGen = 0;
  let isExtracting = false;
  let extractingStoreId = '';
  let scrapeRules1688 = null;
  let scrapeRulesLoaded = false;
  let urlWatchLastHref = null;
  let bgExtract = {
    url: null,
    status: 'idle',
    productData: null,
    platform: null,
    error: null,
    promise: null
  };
  let descRetryCancel = null;

  function cancel1688DescriptionRetry() {
    if (descRetryCancel) {
      descRetryCancel();
      descRetryCancel = null;
    }
  }

  function schedule1688DescriptionRetry(productData, rules) {
    const E = globalThis.Extract1688;
    if (!E?.enrich1688 || !E.needsDescriptionRefresh?.(productData)) return;

    cancel1688DescriptionRetry();
    const startUrl = window.location.href;
    let attempts = 0;
    const maxAttempts = 3;
    let enriching = false;
    let observer = null;
    const timers = [];

    const cleanup = () => {
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      timers.forEach(clearTimeout);
      timers.length = 0;
      if (descRetryCancel === cancel) descRetryCancel = null;
    };

    const cancel = () => cleanup();
    descRetryCancel = cancel;

    async function tryEnrich() {
      if (enriching) return;
      if (window.location.href !== startUrl) {
        importDock?.setDescImagesPending?.(false);
        cleanup();
        return;
      }
      if (attempts >= maxAttempts) {
        importDock?.setDescImagesPending?.(false);
        cleanup();
        return;
      }
      if (!bgExtract.productData) {
        importDock?.setDescImagesPending?.(false);
        cleanup();
        return;
      }

      attempts += 1;
      enriching = true;
      try {
        await E.enrich1688(bgExtract.productData, rules, { descDomTimeoutMs: 5000 });
        if (window.location.href !== startUrl) {
          importDock?.setDescImagesPending?.(false);
          cleanup();
          return;
        }
        finalizeProductData(bgExtract.productData);
        importDock?.notifyDescriptionImagesUpdated?.(bgExtract.productData);
        if (!E.needsDescriptionRefresh(bgExtract.productData)) {
          importDock?.setDescImagesPending?.(false);
          cleanup();
          return;
        }
      } catch (_) {
        /* retry on next attempt */
      } finally {
        enriching = false;
      }

      if (attempts >= maxAttempts) {
        importDock?.setDescImagesPending?.(false);
        cleanup();
      }
    }

    importDock?.setDescImagesPending?.(true);

    const container = document.querySelector('#desc-lazyload-container');
    if (container) {
      observer = new MutationObserver(() => {
        if (container.querySelector('img')) void tryEnrich();
      });
      observer.observe(container, { childList: true, subtree: true });
    }

    timers.push(setTimeout(() => void tryEnrich(), 2000));
    timers.push(setTimeout(() => void tryEnrich(), 5000));
    timers.push(setTimeout(() => {
      if (attempts < maxAttempts) void tryEnrich();
      else {
        importDock?.setDescImagesPending?.(false);
        cleanup();
      }
    }, 12000));
  }

  // Global queue for imported products
  let importQueue = [];
  let isProcessingQueue = false;

  async function loadScrapeRules1688() {
    if (scrapeRulesLoaded) return scrapeRules1688;
    scrapeRulesLoaded = true;
    try {
      if (chrome?.storage?.local) {
        const stored = await chrome.storage.local.get('scrapeRules1688');
        if (stored?.scrapeRules1688) scrapeRules1688 = stored.scrapeRules1688;
      }
    } catch (_) {}
    try {
      const res = await globalThis.BrandrApi.localFetch('/api/scrape-rules/1688');
      if (res.ok) {
        const data = await res.json();
        if (data?.rules) {
          scrapeRules1688 = data.rules;
          if (chrome?.storage?.local) {
            chrome.storage.local.set({ scrapeRules1688: data.rules });
          }
        }
      }
    } catch (_) {}
    return scrapeRules1688;
  }

  // Add a test function
  async function testServerConnection() {
    try {
      console.log('🧪 Testing server connection...');
      
      const response = (await globalThis.BrandrApi.getMode()) === 'local'
        ? await globalThis.BrandrApi.localFetch('/api/health')
        : await globalThis.BrandrApi.hubFetch('/plugin/v1/ping');
      
      if (response.ok) {
        const result = await response.json();
        console.log('✅ Server connection test successful:', result);
        return true;
      } else {
        console.error('❌ Server connection test failed:', response.status);
        return false;
      }
    } catch (error) {
      console.error('❌ Server connection test error:', error);
      return false;
    }
  }

  // Local-app only helpers (no-ops in Hub mode).
  const PREVIEW_API = '/api/pipeline/extension-preview';
  const IMPORT_CHECK_API = '/api/pipeline/extension-import-check';
  const importCheckCache = new Map();

  function spuCodeFromPageUrl(url) {
    const m = String(url || window.location.href).match(/offer\/(\d+)/);
    return m ? m[1] : null;
  }

  async function checkKnownImportStatus(storeId, fields = {}) {
    const spuCode = fields.spuCode || spuCodeFromPageUrl(fields.url || window.location.href);
    const offerId = fields.offerId || spuCode;
    if (!spuCode && !offerId) return { imported: false };

    const resolvedStoreId = storeId || 'adler-house';
    const cacheKey = `${resolvedStoreId}:${spuCode || offerId}`;
    if (importCheckCache.has(cacheKey)) {
      return importCheckCache.get(cacheKey);
    }

    try {
      const mode = await globalThis.BrandrApi.getMode();
      let data;
      if (mode === 'hub') {
        const params = new URLSearchParams();
        if (resolvedStoreId) params.set('storeId', resolvedStoreId);
        if (offerId) params.set('offerId', offerId);
        if (spuCode) params.set('spuCode', spuCode);
        const res = await globalThis.BrandrApi.hubFetch(`/plugin/v1/import-check?${params.toString()}`);
        if (!res.ok) return { imported: false };
        data = await res.json();
        if (Array.isArray(data.stores)) importDock?.setOfferStatus?.(data.stores);
      } else {
        const params = new URLSearchParams({ storeId: resolvedStoreId, spuCode: spuCode || offerId });
        const res = await globalThis.BrandrApi.localFetch(`${IMPORT_CHECK_API}?${params.toString()}`, {
          method: 'GET',
          timeoutMs: 5000
        });
        if (!res.ok) return { imported: false };
        data = await res.json();
      }
      const storeName = data.importedTo || data.storeName || resolvedStoreId;
      const result = data?.imported
        ? { imported: true, listingId: data.listingId || data.shopifyProductId, status: data.status, storeName, importedTo: storeName }
        : { imported: false };
      importCheckCache.set(cacheKey, result);
      return result;
    } catch (_) {
      return { imported: false };
    }
  }

  function invalidateKnownImportCache(storeId, spuCode) {
    if (!spuCode) return;
    importCheckCache.delete(`${storeId || 'adler-house'}:${spuCode}`);
  }

  async function refreshKnownImportPill(storeId, fields = {}) {
    if (detectPlatform(window.location.href) !== '1688') return;
    const gen = ++importPillGen;
    const resolvedStoreId = storeId || 'adler-house';
    const result = await checkKnownImportStatus(resolvedStoreId, fields);
    const currentStoreId = importDock?.getStoreId?.() || '';
    if (gen !== importPillGen) return result;
    if (currentStoreId && currentStoreId !== resolvedStoreId) return result;
    if (result.imported) {
      importDock?.setPillKnownImportedMode?.(result.importedTo || result.storeName);
    } else {
      importDock?.clearKnownImportedMode?.();
    }
    return result;
  }

  function pillIconHtml() {
    return globalThis.ExtensionSparkles?.singleHtml?.(16, 'sparkle', 'light') || '';
  }

  function dockWrap() {
    return importDock?.wrap;
  }

  function dockPill() {
    return importDock?.pill;
  }

  function buildPayloadExtras(productData) {
    const extras = {};
    const idx = importDock?.getSizeChartImageIndex?.();
    if (idx != null) extras.sizeChartImageIndex = idx;
    const chartUrl = importDock?.getSizeChartImageUrl?.();
    if (chartUrl) extras.sizeChartImageUrl = chartUrl;
    if (importDock?.getSizeChartSkipped?.()) extras.sizeChartSkipped = true;
    const instructions = importDock?.getInstructions?.();
    if (instructions) extras.brandsForPrompt = instructions;
    const titleKeywords = importDock?.getTitleKeywords?.();
    if (Array.isArray(titleKeywords) && titleKeywords.length) {
      extras.titleKeywords = titleKeywords;
    }
    const variantEdits = importDock?.getVariantEdits?.();
    if (
      variantEdits &&
      (variantEdits.excludedValueIds?.length ||
        Object.keys(variantEdits.renames || {}).length ||
        Object.keys(variantEdits.imageOverrides || {}).length ||
        variantEdits.colorValueOrder?.length)
    ) {
      extras.variantEdits = variantEdits;
    }
    if (importDock?.getSizeShiftDown1?.()) {
      extras.sizeShiftDown1 = true;
    }
    if (importDock?.getSizeShiftDown2?.()) {
      extras.sizeShiftDown2 = true;
    }
    if (importDock?.getSizeShiftDown3?.()) {
      extras.sizeShiftDown3 = true;
    }
    const shoeEu = importDock?.getShoeEuRange?.();
    if (shoeEu && Number.isFinite(shoeEu.min) && Number.isFinite(shoeEu.max)) {
      extras.shoeEuMin = shoeEu.min;
      extras.shoeEuMax = shoeEu.max;
      if (Array.isArray(shoeEu.sizes)) extras.shoeEuSizes = shoeEu.sizes;
    }
    extras.extensionPrepared = true;
    const titleSource = productData || lastPreviewProductData || bgExtract.productData || {};
    const productTitle = titleSource?.title || titleSource?.productName || '';
    // chosenProductName seed removed (A6) — always send real 1688 title
    // User-typed keywords pass as titleKeywords only
    const tags = importDock?.getTags?.();
    if (Array.isArray(tags) && tags.length) {
      extras.tags = tags;
    } else if (titleSource) {
      const classify = globalThis.ExtensionClassify?.classifyProduct;
      const title = titleSource.title || titleSource.productName || '';
      if (classify && title) {
        const result = classify(title, titleSource.description || '');
        if (result?.tags?.length) extras.tags = result.tags;
      }
    }
    return extras;
  }

  async function ensureDockTagsForImport(productData) {
    const existing = importDock?.getTags?.() || [];
    if (existing.length) return;
    const title = productData?.title || productData?.productName || '';
    const classify = globalThis.ExtensionClassify?.classifyProduct;
    if (!classify || !title) return;
    const result = classify(title, productData?.description || '');
    if (result?.tags?.length) {
      await importDock.updateContext({ tags: result.tags });
    }
  }

  async function fetchDockPreview(productData, platform, importSettings) {
    if (!importDock || !productData) return;
    lastPreviewProductData = productData;
    lastPreviewPlatform = platform;
    const buildPayload = globalThis.AgentPayload?.buildAgentImportPayload;
    if (!buildPayload) return;
    const storeId = importSettings?.storeId || '';
    const gen = ++previewGen;
    try {
      const extras = buildPayloadExtras(productData);
      const payload = buildPayload(
        productData,
        window.location.href,
        platform,
        importSettings,
        extras
      );
      const res = await globalThis.BrandrApi.localFetch(PREVIEW_API, {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      if (!res.ok) return;
      const preview = await res.json();
      const currentStoreId = importDock?.getStoreId?.() || '';
      if (gen !== previewGen) return;
      if (storeId && currentStoreId && currentStoreId !== storeId) return;
      dockPreviewFetchedForUrl = window.location.href;
      dockPreviewStoreId = storeId;
      importDock.updateContext({
        tags: preview.tags,
        titleKeywords: preview.titleKeywords,
        sizeChartOptions: preview.sizeChartOptions,
        sizeChartImageIndex: preview.sizeChartImageIndex,
        imagePool: preview.imagePool
      });
    } catch (_) {}
  }

  function scheduleDockPreview(productData, platform, importSettings) {
    void fetchDockPreview(productData, platform, importSettings);
  }

  function onDockProductDataReady(productData) {
    if (!importDock || !productData) return;
    lastPreviewProductData = productData;
    importDock.notifyProductReady(productData);
    importDock.setExtractReady?.(true);
  }

  async function ensureDockPreview(productData, platform, importSettings) {
    if (!importDock || !productData) return;
    const url = window.location.href;
    const storeId = importSettings?.storeId || '';
    if (
      dockPreviewFetchedForUrl === url &&
      dockPreviewStoreId === storeId &&
      lastPreviewProductData === productData
    ) {
      return;
    }
    await fetchDockPreview(productData, platform, importSettings);
  }

  function guardDockImport(wrap, pill, queuedStoreId) {
    const guard = importDock?.validateImportReady?.();
    if (!guard || guard.ok) return true;
    if (guard.flashSizeChart) importDock.flashSizeChartSection?.();
    if (!queuedStoreId || extractingStoreId === queuedStoreId) {
      isExtracting = false;
      extractingStoreId = '';
    }
    const currentStoreId = importDock?.getStoreId?.() || '';
    if (!queuedStoreId || !currentStoreId || currentStoreId === queuedStoreId) {
      setPillIdleMode(wrap, pill);
    }
    return false;
  }

  function finishDockImport(wrap, pill, queuedStoreId) {
    const stillQueuedStore = () => {
      const currentStoreId = importDock?.getStoreId?.() || '';
      return !currentStoreId || !queuedStoreId || currentStoreId === queuedStoreId;
    };
    if (stillQueuedStore()) importDock?.setPillImportedMode?.();
    setTimeout(async () => {
      if (!stillQueuedStore()) return;
      const spuCode = spuCodeFromPageUrl();
      invalidateKnownImportCache(queuedStoreId, spuCode);
      await refreshKnownImportPill(queuedStoreId, { spuCode });
      if (!stillQueuedStore()) return;
      const pillMode = importDock?.pill?.dataset.mode;
      // Don't revert a fresh "imported" or "known-imported" state to idle
      if (!importDock?.pill || (pillMode !== 'known-imported' && pillMode !== 'imported')) {
        setPillIdleMode(wrap, pill);
      }
    }, 4000);
  }

  function setPillIdleMode(wrap, pill) {
    importDock?.setPillIdleMode();
  }

  function setPillState(wrap, pill, mode) {
    importDock?.setPillState(mode);
  }

  function readImportSettings() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(['storeId', 'generateImages', 'googleMode', 'importMode', 'storesCache', 'storesCacheHub'], (r) => {
          // Use the right cache for the current mode (hub default)
          const isHub = r?.importMode !== 'local';
          const stores = isHub
            ? (Array.isArray(r?.storesCacheHub) ? r.storesCacheHub : [])
            : (Array.isArray(r?.storesCache) ? r.storesCache : []);
          const fallback = stores[0]?.id || 'adler-house';
          const saved = r?.storeId;
          // Accept both id and slug (hub stores have id === slug)
          const storeId =
            saved && stores.some((s) => String(s.id) === String(saved) || String(s.slug) === String(saved))
              ? String(saved)
              : stores.length
                ? fallback
                : saved || fallback;
          resolve({
            importMode: 'new',
            storeId,
            generateImages: r?.generateImages === true,
            googleMode: r?.googleMode === 'full' ? 'full' : 'simple'
          });
        });
      } catch (_) {
        resolve({
          importMode: 'new',
          storeId: 'adler-house',
          generateImages: false,
          googleMode: 'simple'
        });
      }
    });
  }

  function resetBgExtract() {
    cancel1688DescriptionRetry();
    importDock?.setExtractReady?.(false);
    bgExtract = {
      url: null,
      status: 'idle',
      productData: null,
      platform: null,
      error: null,
      promise: null
    };
    dockPreviewFetchedForUrl = null;
    dockPreviewStoreId = '';
  }

  async function runFullBackgroundExtract(platform) {
    if (platform === '1688') {
      const rules = await loadScrapeRules1688();
      const E = globalThis.Extract1688;
      if (!E?.extract1688Core || !E?.enrich1688) {
        throw new Error('Extract1688 module not loaded');
      }
      const productData = {
        title: '',
        images: [],
        selectedImages: [],
        shopifyOptions: [],
        importedVariants: [],
        platform: '1688',
        url: window.location.href,
        extractedAt: new Date().toISOString()
      };
      await E.extract1688Core(productData, rules);
      finalizeProductData(productData);
      onDockProductDataReady(productData);
      await E.enrich1688(productData, rules, { descDomTimeoutMs: 5000 });
      return finalizeProductData(productData);
    }
    const result = await extractProductData();
    return result?.productData ?? result;
  }

  async function startBackgroundExtract(wrap, pill, settings, opts = {}) {
    const url = window.location.href;
    const platform = detectPlatform(url);
    if (platform === 'unknown') return null;

    if (!opts.force && bgExtract.url === url && bgExtract.status === 'loading') {
      return bgExtract.promise;
    }
    if (!opts.force && bgExtract.url === url && bgExtract.status === 'ready') {
      return bgExtract.productData;
    }

    bgExtract.url = url;
    bgExtract.platform = platform;
    bgExtract.status = 'loading';
    bgExtract.productData = null;
    bgExtract.error = null;
    importDock?.setExtractReady?.(false);

    bgExtract.promise = (async () => {
      try {
        const productData = await runFullBackgroundExtract(platform);
        bgExtract.productData = productData;
        bgExtract.status = 'ready';

        onDockProductDataReady(productData);

        if (platform === '1688' && globalThis.Extract1688?.needsDescriptionRefresh?.(productData)) {
          const rules = await loadScrapeRules1688();
          schedule1688DescriptionRetry(productData, rules);
        }
        return productData;
      } catch (e) {
        bgExtract.status = 'error';
        bgExtract.error = e;
        throw e;
      }
    })();

    return bgExtract.promise;
  }

  async function resolveImportSettingsForPayload() {
    const settings = await readImportSettings();
    if (importDock) {
      settings.generateImages = importDock.getGenerateImages();
      settings.googleMode =
        importDock.getGoogleMode?.() === 'full' ? 'full' : 'simple';
      const aspect = String(importDock.getImageAspectRatio?.() || '').trim();
      if (aspect === '1:1' || aspect === '2:3' || aspect === '3:4' || aspect === '4:5') {
        settings.imageAspectRatio = aspect;
      } else {
        delete settings.imageAspectRatio;
      }
    }
    return settings;
  }

  function queueSpeedImport(payload) {
    return new Promise((resolve, reject) => {
      if (!chrome?.runtime?.sendMessage) {
        reject(new Error('Extension runtime unavailable'));
        return;
      }
      chrome.runtime.sendMessage({ type: 'QUEUE_SPEED_IMPORT', payload }, (res) => {
        if (chrome.runtime.lastError) {
          const msg = chrome.runtime.lastError.message || '';
          if (/receiving end does not exist|could not establish connection/i.test(msg)) {
            reject(new Error('Extension connection lost — please restart Chrome, then try again.'));
            return;
          }
          reject(new Error(msg));
          return;
        }
        if (!res?.ok) {
          reject(new Error(res?.error || 'Queue failed'));
          return;
        }
        resolve(res);
      });
    });
  }

  function queueV2Import(payload) {
    return new Promise((resolve, reject) => {
      if (!chrome?.runtime?.sendMessage) {
        reject(new Error('Extension runtime unavailable'));
        return;
      }
      chrome.runtime.sendMessage({ type: 'V2_IMPORT', payload }, (res) => {
        if (chrome.runtime.lastError) {
          const msg = chrome.runtime.lastError.message || '';
          if (/receiving end does not exist|could not establish connection/i.test(msg)) {
            reject(new Error('Extension connection lost — please restart Chrome, then try again.'));
            return;
          }
          reject(new Error(msg));
          return;
        }
        if (!res?.ok) {
          reject(new Error(res?.error || 'Import failed'));
          return;
        }
        resolve(res);
      });
    });
  }

  async function handleAgentImportClick(wrap, pill) {
    const importSettings = await resolveImportSettingsForPayload();
    const queuedStoreId = importSettings.storeId;
    if (isExtracting && extractingStoreId === queuedStoreId) return;

    isExtracting = true;
    extractingStoreId = queuedStoreId;
    pill.dataset.mode = '';

    try {
      const currentUrl = window.location.href;
      const platform = detectPlatform(currentUrl);
      let productData = null;

      if (bgExtract.url === currentUrl && bgExtract.status === 'ready') {
        productData = bgExtract.productData;
      } else {
        setPillState(wrap, pill, 'loading');
        importDock?.setLoadingLabel('Finishing…');
        if (bgExtract.url === currentUrl && bgExtract.status === 'loading' && bgExtract.promise) {
          // S15: add 30s timeout so the plugin doesn't hang on "Finishing…" forever
          await Promise.race([
            bgExtract.promise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('Extract timed out')), 30000)),
          ]).catch(() => { /* use whatever data is available */ });
          productData = bgExtract.productData;
        } else {
          await startBackgroundExtract(wrap, pill, importSettings, { force: true });
          productData = bgExtract.productData;
        }
      }

      if (!productData) throw new Error('Prepare failed — no product data');

      if (productData.partial && productData.partialReason === 'login_wall') {
        showNotification('1688 login wall — log in or wait ~30s, then retry.', 'error');
      }

      void ensureDockPreview(productData, platform, importSettings);
      await ensureDockTagsForImport(productData);
      if (!guardDockImport(wrap, pill, queuedStoreId)) return;

      // Hub mode: multi-store import v2 on moarbrands.com.
      // Local mode: the original app's single-store queue, unchanged.
      const mode = await globalThis.BrandrApi.getMode();
      const selectedStores = importDock?.getSelectedStores?.();
      if (mode === 'hub') {
        // F: use BrandrConfig.read() to get hubPluginToken || pluginToken
        const cfg = await (globalThis.BrandrConfig?.read?.() || Promise.resolve({ token: '' }));
        const pluginToken = cfg.token || '';
        if (!pluginToken.trim()) {
          throw new Error('Add your plugin token in the extension settings (click the BRANDR icon in the toolbar).');
        }
        if (!Array.isArray(selectedStores) || !selectedStores.length) {
          throw new Error('Pick at least one store in the panel.');
        }
        const buildV2Payload = globalThis.AgentPayload?.buildV2DockPayload;
        if (!buildV2Payload) throw new Error('AgentPayload module not loaded');
        const extras = buildPayloadExtras(productData);
        // Zero-size guard: block import if all size values were excluded.
        const variantEditsCheck = importDock?.getVariantEdits?.() || extras.variantEdits || null;
        if (variantEditsCheck) {
          const opts = productData?.shopifyOptions || [];
          for (const opt of opts) {
            if (!/size|尺码|尺寸/i.test(String(opt.name || ''))) continue;
            const remaining = (opt.values || []).filter((v) => !variantEditsCheck.excludedValueIds?.includes(String(v.id)));
            const hasCustom = Array.isArray(variantEditsCheck.customShoeSizes) && variantEditsCheck.customShoeSizes.length > 0;
            if (remaining.length === 0 && !hasCustom) {
              throw new Error('No sizes selected — pick at least one size before importing.');
            }
          }
        }
        const dockStatePayload = {
          stores: selectedStores,
          generate: importSettings.generateImages,
          backgrounds: importDock?.getBackgrounds?.() || [],
          uniqueImagesPerStore: importDock?.getUniqueImagesPerStore?.() || false,
          tags: extras.tags || [],
          note: importDock?.getInstructions?.() || '',
          variantEdits: variantEditsCheck,
          customShoeSizes: importDock?.getCustomShoeSizes?.() || [],
          sizeChartImageUrl: extras.sizeChartImageUrl || null,
          sizeChartSkipped: extras.sizeChartSkipped || false,
          aspect: importDock?.getImageAspectRatio?.() || importSettings.imageAspectRatio || '',
          shape: importDock?.getPhotoShape?.() || null,
          shapeLocked: false,
        };
        const v2Payload = buildV2Payload(productData, currentUrl, platform, dockStatePayload);

        // 45 s timeout: on expiry, check import-check once before giving up.
        let v2Result;
        try {
          v2Result = await Promise.race([
            queueV2Import(v2Payload),
            new Promise((_, rej) => setTimeout(
              () => rej(Object.assign(new Error('v2-timeout'), { isV2Timeout: true })),
              45000
            ))
          ]);
        } catch (e) {
          if (e.isV2Timeout) {
            const spuCode = spuCodeFromPageUrl();
            if (spuCode) {
              try {
                const params = new URLSearchParams({ offerId: spuCode, spuCode });
                const checkRes = await globalThis.BrandrApi.hubFetch(`/plugin/v1/import-check?${params}`);
                if (checkRes.ok) {
                  const cd = await checkRes.json();
                  if (Array.isArray(cd.stores)) importDock?.setOfferStatus?.(cd.stores);
                  if ((cd.stores || []).some((s) => selectedStores.includes(s.storeId) && s.imported)) {
                    resetBgExtract();
                    importDock?.setPillImportedMode?.();
                    return;
                  }
                }
              } catch (_) {}
            }
            throw new Error('Import not confirmed — check the app, then retry.');
          }
          throw e;
        }

        // Empty reply → failure
        if (!v2Result.group_id || !v2Result.jobs || !v2Result.jobs.length) {
          throw new Error(v2Result.error || 'Hub returned empty import — check the app.');
        }

        // Success: show Imported ✓ immediately (copy + images keep running in the app)
        resetBgExtract();
        importDock?.setPillImportedMode?.();

        // Refresh per-store status after a brief delay so the server can record the job
        const spuCode = spuCodeFromPageUrl();
        if (spuCode) {
          invalidateKnownImportCache(queuedStoreId, spuCode);
          setTimeout(() => void checkKnownImportStatus(queuedStoreId, { spuCode }), 1500);
        }
      } else {
        const buildPayload = globalThis.AgentPayload?.buildAgentImportPayload;
        if (!buildPayload) throw new Error('AgentPayload module not loaded');
        const queuePayload = buildPayload(
          productData,
          currentUrl,
          platform,
          importSettings,
          buildPayloadExtras(productData)
        );
        await queueSpeedImport(queuePayload);
        resetBgExtract();
        finishDockImport(wrap, pill, queuedStoreId);
      }
    } catch (e) {
      showNotification('Import failed: ' + (e.message || e), 'error');
      setPillState(wrap, pill, 'error');
      setPillIdleMode(wrap, pill);
      setTimeout(() => setPillState(wrap, pill, null), 2000);
    } finally {
      // Always clear the loading state — no exit path should leave "Finishing…" showing.
      if (wrap?.classList.contains('is-loading')) {
        const mode = importDock?.pill?.dataset.mode;
        if (mode !== 'imported' && mode !== 'known-imported') {
          setPillIdleMode(wrap, pill);
        }
      }
      if (extractingStoreId === queuedStoreId) {
        isExtracting = false;
        extractingStoreId = '';
      }
    }
  }

  // Add Import Dock to page
  function addImportButton() {
    if (importDock) return;
    if (!globalThis.ImportDock?.createImportDock) return;

    importDock = globalThis.ImportDock.createImportDock({
      pillIconHtml,
      onStoreChange: (storeId) => {
        importDock?.resetPillForStoreSwitch?.();
        void refreshKnownImportPill(storeId);
        const productData = lastPreviewProductData || bgExtract.productData;
        if (!productData) return;
        void readImportSettings().then((settings) => {
          const platform =
            lastPreviewPlatform || bgExtract.platform || detectPlatform(window.location.href);
          scheduleDockPreview(productData, platform, { ...settings, storeId });
        });
      },
      onImport: () => {
        const wrap = dockWrap();
        const pill = dockPill();
        if (wrap && pill) handleAgentImportClick(wrap, pill);
      },
      onToggleChange: (enabled) => {
        void readImportSettings().then((s) => {
          s.generateImages = enabled;
          if (enabled) {
            const productData = lastPreviewProductData || bgExtract.productData;
            if (!productData) return;
            const platform =
              lastPreviewPlatform || bgExtract.platform || detectPlatform(window.location.href);
            scheduleDockPreview(productData, platform, s);
          }
        });
      },
      onTagsChange: () => {
        const productData = lastPreviewProductData || bgExtract.productData;
        if (!productData) return;
        const platform = lastPreviewPlatform || bgExtract.platform || detectPlatform(window.location.href);
        void resolveImportSettingsForPayload().then((settings) => {
          scheduleDockPreview(productData, platform, settings);
        });
      },
      onSizeChartPick: () => {}
    });

    const wrap = dockWrap();
    const pill = dockPill();

    readImportSettings().then((settings) => {
      if (importDock) {
        importDock.setToggleChecked(settings.generateImages);
        importDock.setGoogleMode?.(settings.googleMode || 'simple');
      }
      void refreshKnownImportPill(settings.storeId);
      startBackgroundExtract(wrap, pill, settings);
    });
  }
  
  function finalizeProductData(productData) {
    productData.images = productData.images || [];
    productData.selectedImages = productData.images;
    productData.shopifyOptions = productData.shopifyOptions || [];
    productData.importedVariants = productData.shopifyOptions.flatMap((option) =>
      option.values.map((value) => ({
        id: String(value.id ?? `${option.name}-${value.value}`),
        name: value.value,
        propertyName: option.name,
        options: [value.value],
        selected: true,
        imageUrl: value.imageUrl ?? null
      }))
    );
    return productData;
  }

  // Extract product data based on platform
  async function extractProductData(opts) {
    const url = window.location.href;
    const platform = detectPlatform(url);

    console.log(`🔍 Extracting from ${platform}:`, url);

    const productData = {
      title: '',
      images: [],
      selectedImages: [],
      shopifyOptions: [],
      importedVariants: [],
      platform: platform,
      url: url,
      extractedAt: new Date().toISOString()
    };

    try {
      if (platform === 'aliexpress') {
        await extractAliExpressData(productData);
      } else if (platform === 'temu') {
        await extractTemuData(productData);
      } else if (platform === '1688') {
        const rules = await loadScrapeRules1688();
        const E = globalThis.Extract1688;
        if (opts?.tier === 'core' && E?.extract1688Core && E?.enrich1688) {
          await E.extract1688Core(productData, rules);
          finalizeProductData(productData);
          const enrichPromise = E.enrich1688(productData, rules).then(() =>
            finalizeProductData(productData)
          );
          return { productData, enrichPromise };
        }
        if (E?.extract1688) {
          await E.extract1688(productData, rules);
        } else {
          console.error('Extract1688 module not loaded');
        }
      }
    } catch (error) {
      console.error('Platform extraction failed:', error);
    }

    return finalizeProductData(productData);
  }
  
  // Enhanced AliExpress extraction with better variant detection
  async function extractAliExpressData(productData) {
    // Get title
    productData.title = document.title.split('|')[0]?.trim() || 'Product';
    
    // Initialize option groups map
    const optionGroups = new Map();
    
    // Method 1: Global data (most reliable)
    try {
      if (window.runParams?.data) {
        const data = window.runParams.data;
        
        // Extract images with hardening - improved approach
        if (data.productInfoComponent?.imageModule?.imagePathList) {
          productData.images = data.productInfoComponent.imageModule.imagePathList
            .filter(path => path && path.length > 5)
            .map(path => {
              // Handle different path formats
              if (path.startsWith('http')) {
                return path;
              }
              return `https://ae-pic-a1.aliexpress-media.com/kf/${path}.jpg`;
            })
            .filter(url => isLikelyProductImage(url));
          
          console.log(`📸 Global images: ${productData.images.length}`);
        }
        
        // Extract variants in Shopify format
        if (data.skuComponent?.productSKUPropertyList) {
          data.skuComponent.productSKUPropertyList.forEach((property, index) => {
            const option = {
              id: `option${index + 1}`,
              name: property.skuPropertyName || `Option ${index + 1}`,
              values: []
            };
            
            if (property.skuPropertyValues) {
              property.skuPropertyValues.forEach(value => {
                option.values.push({
                  id: value.propertyValueId,
                  value: value.propertyValueDisplayName,
                  selected: false,
                  imageUrl: value.skuPropertyImagePath ? 
                    `https://ae-pic-a1.aliexpress-media.com/kf/${value.skuPropertyImagePath}.jpg` : null
                });
              });
            }
            
            if (option.values.length > 0) {
              optionGroups.set(option.name, option);
              console.log(`🎯 Global option: ${option.name} (${option.values.length} values)`);
            }
          });
        }
      }
    } catch (e) {
      console.log('Global extraction failed, using DOM');
    }
    
    // Method 2: Enhanced DOM fallback - follow actual structure
    if (productData.images.length === 0) {
      const imageUrls = new Set();
      
      // Strategy 1: Look for main product images in various containers
      const imageSelectors = [
        '.image-view img[src*="aliexpress"]',
        '.images-view-list img[src*="aliexpress"]', 
        '.magnifier img[src*="aliexpress"]',
        '.image-view-v2 img[src*="aliexpress"]',
        '.main-image--wrap img[src*="aliexpress"]',
        '.pdp-info-left img[src*="aliexpress"]',
        '[class*="gallery"] img[src*="aliexpress"]',
        '[class*="image"] img[src*="aliexpress"]',
        // Additional selectors for .us domain
        '.product-gallery img[src*="aliexpress"]',
        '.product-images img[src*="aliexpress"]',
        '.gallery-container img[src*="aliexpress"]'
      ];
      
      imageSelectors.forEach(selector => {
        document.querySelectorAll(selector).forEach(img => {
          if (img.src && isLikelyProductImage(img.src, img.alt)) {
            imageUrls.add(img.src);
          }
        });
      });
      
      // Strategy 2: Look for kf/ pattern images
      document.querySelectorAll('img[src*="/kf/"]').forEach(img => {
        if (img.src && img.src.includes('/kf/')) {
          const normalizedUrl = normalizeAeUrl(img.src);
          if (normalizedUrl && isLikelyProductImage(normalizedUrl, img.alt)) {
            imageUrls.add(normalizedUrl);
          }
        }
      });
      
      // Strategy 3: Background images
      document.querySelectorAll('*').forEach(el => {
        const style = window.getComputedStyle(el);
        const bgImage = style.backgroundImage;
        if (bgImage && bgImage.includes('aliexpress') && bgImage.includes('url(')) {
          const urlMatch = bgImage.match(/url\(['"]?([^'"]+)['"]?\)/);
          if (urlMatch && isLikelyProductImage(urlMatch[1])) {
            imageUrls.add(urlMatch[1]);
          }
        }
      });
      
      productData.images = Array.from(imageUrls).slice(0, 20); // Limit to prevent issues
      
      console.log(`📸 DOM images found: ${productData.images.length}`);
    }
    
    // Simplified variant extraction - focus on actual variant elements only
    if (optionGroups.size === 0) {
      // Look for sku-item--image (color variants) - use alt attribute
      document.querySelectorAll('.sku-item--image--jMUnnGA img').forEach(img => {
        const colorName = img.alt?.trim();
        if (colorName && colorName.length > 0 && colorName.length < 20) {
          if (!optionGroups.has('Color')) {
            optionGroups.set('Color', {
              id: 'color-option',
              name: 'Color',
              values: []
            });
          }
          
          // Check if this value already exists
          const exists = optionGroups.get('Color').values.some(v => v.value === colorName);
          if (!exists) {
            const cleanUrl = normalizeAeUrl(img.src);
            optionGroups.get('Color').values.push({
              id: `color-${colorName.toLowerCase().replace(/\s+/g, '-')}`,
              value: colorName,
              selected: false,
              imageUrl: cleanUrl
            });
          }
        }
      });
      
      // Look for sku-item--text (size variants) - use title attribute
      document.querySelectorAll('.sku-item--text--hYfAukP').forEach(element => {
        const sizeName = element.getAttribute('title')?.trim();
        if (sizeName && sizeName.length > 0 && sizeName.length < 10) {
          if (!optionGroups.has('Size')) {
            optionGroups.set('Size', {
              id: 'size-option',
              name: 'Size',
              values: []
            });
          }
          
          // Check if this value already exists
          const exists = optionGroups.get('Size').values.some(v => v.value === sizeName);
          if (!exists) {
            optionGroups.get('Size').values.push({
              id: `size-${sizeName.toLowerCase().replace(/\s+/g, '-')}`,
              value: sizeName,
              selected: false,
              imageUrl: null
            });
          }
        }
      });
    }
    
    // Set result.shopifyOptions from optionGroups
    productData.shopifyOptions = Array.from(optionGroups.values());
    
    return productData;
  }
  
  // Enhanced Temu extraction with better variant detection
  async function extractTemuData(productData) {
    // Get title
    const titleEl = document.querySelector('[data-testid="pdp-product-name"], .product-title, h1, .goods-title');
    productData.title = titleEl?.textContent?.trim() || document.title.split('|')[0]?.trim() || 'Product';
    
    // Initialize option groups map
    const optionGroups = new Map();
    
    // Try parsing JSON from <script> tags first
    try {
      const scripts = document.querySelectorAll('script');
      for (const script of scripts) {
        const content = script.textContent || script.innerHTML;
        if (content.includes('sku') || content.includes('spec') || content.includes('goods') || content.includes('options') || content.includes('imageView')) {
          try {
            const jsonMatch = content.match(/\{[\s\S]*\}/);
            if (jsonMatch) {
              const data = JSON.parse(jsonMatch[0]);
              
              // Extract images from large kwcdn.com gallery
              if (data.imageView || data.images || data.gallery) {
                const imageData = data.imageView || data.images || data.gallery;
                if (Array.isArray(imageData)) {
                  imageData.forEach(img => {
                    if (img.url && img.url.includes('kwcdn.com')) {
                      productData.images.push(img.url);
                    }
                  });
                }
              }
              
              // Build Color/Size options from that data
              if (data.sku || data.spec || data.options) {
                const skuData = data.sku || data.spec || data.options;
                if (skuData.colors || skuData.colorList) {
                  const colors = skuData.colors || skuData.colorList;
                  if (Array.isArray(colors)) {
                    optionGroups.set('Color', {
                      id: 'temu-color',
                      name: 'Color',
                      values: colors.map(color => ({
                        id: `color-${color.name || color.value}`,
                        value: color.name || color.value,
                        selected: false,
                        imageUrl: color.image || color.img || null
                      }))
                    });
                  }
                }
                
                if (skuData.sizes || skuData.sizeList) {
                  const sizes = skuData.sizes || skuData.sizeList;
                  if (Array.isArray(sizes)) {
                    optionGroups.set('Size', {
                      id: 'temu-size',
                      name: 'Size',
                      values: sizes.map(size => ({
                        id: `size-${size.name || size.value}`,
                        value: size.name || size.value,
                        selected: false,
                        imageUrl: null
                      }))
                    });
                  }
                }
              }
            }
          } catch (e) {
            // Continue to next script
          }
        }
      }
    } catch (e) {
      console.log('JSON parsing failed, using DOM');
    }
    
    // DOM fallback - use aria-label attributes (more stable than class names)
    if (productData.images.length === 0 || optionGroups.size === 0) {
      const temuRoot = document.querySelector('[class*="goodsDetail"], [data-testid*="goods"], ._1C4M6B, ._2Z2DJTUw, #goodsDetail') || document.body;
      
      // Images: Get ALL product images including description images
      if (productData.images.length === 0) {
        const imageUrls = new Set();
        
        // Main product images from gallery
        temuRoot.querySelectorAll('img[data-cui-image="1"], img[src*="kwcdn.com"]').forEach(img => {
          if (img.src && isLikelyProductImage(img.src, img.alt)) {
            // Clean URL - remove size parameters
            let cleanUrl = img.src.replace(/\?imageView2\/.*$/, '');
            imageUrls.add(cleanUrl);
          }
        });
        
        // Background images from gallery
        temuRoot.querySelectorAll('*').forEach(el => {
          const style = window.getComputedStyle(el);
          const bgImage = style.backgroundImage;
          if (bgImage && bgImage.includes('kwcdn.com')) {
            const urlMatch = bgImage.match(/url\(['"]?([^'"]+)['"]?\)/);
            if (urlMatch && isLikelyProductImage(urlMatch[1])) {
              let cleanUrl = urlMatch[1].replace(/\?imageView2\/.*$/, '');
              imageUrls.add(cleanUrl);
            }
          }
        });
        
        // Get description images - look for product detail sections
        const detailSections = temuRoot.querySelectorAll('[class*="detail"], [class*="description"], [class*="product-detail"]');
        detailSections.forEach(section => {
          section.querySelectorAll('img[src*="kwcdn.com"]').forEach(img => {
            if (img.src && isLikelyProductImage(img.src, img.alt)) {
              let cleanUrl = img.src.replace(/\?imageView2\/.*$/, '');
              imageUrls.add(cleanUrl);
            }
          });
        });
        
        productData.images = Array.from(imageUrls);
      }
      
      // Variants - use aria-label attributes (more stable than class names)
      if (optionGroups.size === 0) {
        // Color: use aria-label attributes
        const colorElements = document.querySelectorAll('[role="button"][aria-label]');
        const colors = [];
        
        colorElements.forEach(el => {
          const ariaLabel = el.getAttribute('aria-label')?.trim();
          
          if (ariaLabel && ariaLabel.length < 30) {
            // Check if it's a color (simple color names)
            const colorPatterns = [
              /^(Black|White|Red|Blue|Green|Yellow|Pink|Purple|Gray|Grey|Navy|Brown|Orange|Beige|Khaki|Olive|Maroon|Burgundy|Teal|Turquoise|Coral|Salmon|Ivory|Cream|Tan|Chocolate|Coffee|Wine|Rose|Lavender|Mint|Lime|Cyan|Magenta|Silver|Gold|Fluorescent|Khaki)$/i,
              /^(Light|Dark|Deep|Bright|Pale|Matte|Glossy|Metallic)\s+(Black|White|Red|Blue|Green|Yellow|Pink|Purple|Gray|Grey|Navy|Brown|Orange|Beige)$/i,
              /^(Nude|Camel|Denim|Charcoal|Pearl|Champagne|Bronze|Copper|Platinum|Emerald|Sapphire|Ruby|Amber|Jade|Onyx|Opal)$/i
            ];
            
            if (colorPatterns.some(pattern => pattern.test(ariaLabel))) {
              // Include nested swatch img as imageUrl
              let imageUrl = null;
              const img = el.querySelector('img');
              if (img && img.src) {
                imageUrl = img.src.replace(/\?imageView2\/.*$/, '');
              }
              
              const exists = colors.some(c => c.value.toLowerCase() === ariaLabel.toLowerCase());
              if (!exists) {
                colors.push({
                  id: `temu-color-${ariaLabel}`,
                  value: ariaLabel,
                  selected: false,
                  imageUrl: imageUrl
                });
              }
            }
          }
        });

        if (colors.length > 0) {
          optionGroups.set('Color', {
            id: 'temu-color',
            name: 'Color',
            values: colors
          });
        }
        
        // Size: use aria-label attributes
        const sizeElements = document.querySelectorAll('[role="button"][aria-label]');
        const sizes = [];
        
        sizeElements.forEach(el => {
          const ariaLabel = el.getAttribute('aria-label')?.trim();
          
          if (ariaLabel && ariaLabel.length < 30) {
            // Check if it's a size
            const sizePatterns = [
              /^(XS|S|M|L|XL|XXL|XXXL)$/i,
              /^(\d{1,2}(\.\d)?)$/,
              /^(US|EU|UK)\s*\d{1,2}(\.\d)?$/i,
              /^(\d{1,2}(\.\d)?\s*-\s*\d{1,2}(\.\d)?)$/,
              /^(US|EU|UK)\s*(\d{1,2}(\.\d)?\s*-\s*\d{1,2}(\.\d)?)$/i
            ];
            
            if (sizePatterns.some(pattern => pattern.test(ariaLabel))) {
              const exists = sizes.some(s => s.value.toLowerCase() === ariaLabel.toLowerCase());
              if (!exists) {
                sizes.push({
                  id: `temu-size-${ariaLabel}`,
                  value: ariaLabel,
                  selected: false,
                  imageUrl: null
                });
              }
            }
          }
        });

        if (sizes.length > 0) {
          optionGroups.set('Size', {
            id: 'temu-size',
            name: 'Size',
            values: sizes
          });
        }
      }
    }
    
    // Set result.shopifyOptions from optionGroups
    productData.shopifyOptions = Array.from(optionGroups.values());
    
    console.log(`🎯 Temu extraction: ${productData.images.length} images, ${productData.shopifyOptions.length} option groups`);
    productData.shopifyOptions.forEach(option => {
      console.log(`   ${option.name}: ${option.values.length} values`);
    });
    
    return productData;
  }
  
  // Improved platform detection
  function detectPlatform(url) {
    if (url.includes('aliexpress.com') || url.includes('aliexpress.us')) return 'aliexpress';
    if (url.includes('temu.com')) return 'temu';
    if (url.includes('1688.com')) return '1688';
    return 'unknown';
  }
  
  function watchUrlForBgExtract() {
    urlWatchLastHref = window.location.href;
    setInterval(() => {
      const href = window.location.href;
      if (href === urlWatchLastHref) return;
      urlWatchLastHref = href;
      const platform = detectPlatform(href);
      if (platform === 'unknown') return;
      resetBgExtract();
      dockPreviewFetchedForUrl = null;
      dockPreviewStoreId = '';
      importDock?.clearContext();
      lastPreviewProductData = null;
      lastPreviewPlatform = null;
      importCheckCache.clear();
      if (!importDock?.wrap || !importDock?.pill) return;
      setPillIdleMode(importDock.wrap, importDock.pill);
      readImportSettings().then((settings) => {
        void refreshKnownImportPill(settings.storeId);
        startBackgroundExtract(importDock.wrap, importDock.pill, settings, { force: true });
      });
    }, 500);
  }

  // Initialize when page loads
  function init() {
    window.addEventListener('brandr:sizechart-refined', (e) => {
      const pd = e.detail?.productData;
      if (pd && bgExtract.productData === pd) {
        onDockProductDataReady(pd);
      }
    });

    const url = window.location.href;
    const platform = detectPlatform(url);
    
    if (platform !== 'unknown') {
      // Wait for page to load
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', addImportButton);
      } else {
        setTimeout(addImportButton, 1000);
      }
      watchUrlForBgExtract();
    }
  }
  
  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message.type !== 'EXTRACT_FOR_AGENT' && message.type !== 'EXTRACT_FOR_IMPORT') return false;
      extractProductData()
        .then((productData) => {
          const res = { ok: true, productData };
          if (message.type === 'EXTRACT_FOR_AGENT' && globalThis.AgentPayload?.buildAgentImportPayload) {
            res.agentPayload = globalThis.AgentPayload.buildAgentImportPayload(
              productData,
              window.location.href,
              productData.platform
            );
          }
          sendResponse(res);
        })
        .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;
    });
  }

  init();
})();

// Add notification function
function showNotification(message, type = 'info') {
  // Remove existing notification
  const existingNotification = document.querySelector('.ai-employee-notification');
  if (existingNotification) {
    existingNotification.remove();
  }
  
  const notification = document.createElement('div');
  notification.className = 'ai-employee-notification';
  notification.textContent = String(message ?? ''); // never render server text as HTML

  const bgColor = type === 'success' ? '#30d158' : type === 'error' ? '#ff453a' : '#2c2c2e';
  const textColor = type === 'success' ? '#04210d' : '#ffffff';

  notification.style.cssText = `
    position: fixed;
    bottom: 24px;
    left: 50%;
    transform: translateX(-50%);
    background: ${bgColor};
    color: ${textColor};
    padding: 12px 16px;
    border-radius: 8px;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    font-size: 13px;
    font-weight: 500;
    line-height: 1.35;
    z-index: 1000000;
    max-width: min(420px, calc(100vw - 32px));
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
    animation: bxToastIn 0.2s ease-out;
  `;
  
  // Add CSS animation
  const style = document.createElement('style');
  style.textContent = `
    @keyframes bxToastIn { from { opacity: 0; } to { opacity: 1; } }
  `;
  document.head.appendChild(style);
  
  document.body.appendChild(notification);
  
  // Auto-remove after 5 seconds
  setTimeout(() => {
    if (notification.parentNode) {
      notification.style.animation = 'slideOut 0.3s ease-in';
      setTimeout(() => {
        if (notification.parentNode) {
          notification.remove();
        }
      }, 300);
    }
  }, 5000);
}
