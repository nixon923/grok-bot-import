/**
 * BRANDR Import Dock — unified column: hero pill + options panel (same width).
 */
(function (global) {
  'use strict';

  const STORAGE_KEY = 'generateImages';
  const GOOGLE_MODE_STORAGE_KEY = 'googleMode';
  const MIN_DESC_IMAGES = 3;

  function normalizeGoogleMode(value) {
    return String(value || '').trim() === 'full' ? 'full' : 'simple';
  }

  function readGoogleModePreference() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get([GOOGLE_MODE_STORAGE_KEY], (r) => {
          resolve(normalizeGoogleMode(r?.[GOOGLE_MODE_STORAGE_KEY]));
        });
      } catch (_) {
        resolve('simple');
      }
    });
  }

  function persistGoogleMode(value) {
    try {
      chrome.storage.local.set({ [GOOGLE_MODE_STORAGE_KEY]: normalizeGoogleMode(value) });
    } catch (_) {}
  }

  function setThumbImageSrc(img, url) {
    if (global.ExtensionImageSrc?.setExtensionImageSrc) {
      global.ExtensionImageSrc.setExtensionImageSrc(img, url);
    } else {
      img.src = String(url || '').trim();
    }
  }

  function readGenerateImagesPreference() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get([STORAGE_KEY], (r) => {
          resolve(r?.[STORAGE_KEY] === true);
        });
      } catch (_) {
        resolve(false);
      }
    });
  }

  function persistGenerateImages(value) {
    try {
      chrome.storage.local.set({ [STORAGE_KEY]: !!value });
    } catch (_) {}
  }

  const LISTING_IMAGE_ASPECT_RATIOS = ['1:1', '2:3', '3:4', '4:5'];

  function normalizeImageAspectRatio(value) {
    const t = String(value || '').trim();
    return LISTING_IMAGE_ASPECT_RATIOS.includes(t) ? t : '';
  }

  function isClothingTags(tags) {
    if (global.ExtensionClassify?.isClothingTags) {
      return global.ExtensionClassify.isClothingTags(tags);
    }
    const set = new Set([
      'CLOTHING', 'TOPS', 'DRESSES', 'BOTTOMS', 'PANTS', 'JEANS', 'SHORTS',
      'SKIRTS', 'SHIRTS', 'BLOUSES', 'TEES', 'KNITS', 'HOODS', 'SETS', 'OUTERWEAR', 'SWIMWEAR'
    ]);
    return (tags || []).some((t) => set.has(String(t).toUpperCase()));
  }

  function normalizeImageUrl(url) {
    return String(url || '')
      .trim()
      .replace(/^https?:\/\//i, '')
      .replace(/\/+$/, '')
      .toLowerCase();
  }

  function isDataImageUrl(url) {
    return typeof url === 'string' && url.startsWith('data:image/');
  }

  function isImageFile(file) {
    if (!file) return false;
    if (/^image\//i.test(file.type || '')) return true;
    return /\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name || '');
  }

  function imageFileFromDataTransfer(data) {
    if (!data) return null;
    const items = data.items ? Array.from(data.items) : [];
    for (const item of items) {
      if (item.kind === 'file' && /^image\//i.test(item.type || '')) {
        const file = item.getAsFile?.();
        if (file) return file;
      }
    }
    const files = data.files ? Array.from(data.files) : [];
    return files.find((file) => isImageFile(file)) || null;
  }

  function fileToSizeChartDataUrl(file) {
    const maxEdge = 1600;
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error || new Error('Could not read image'));
      reader.onload = () => {
        const src = String(reader.result || '');
        if (!isDataImageUrl(src)) {
          reject(new Error('Not an image'));
          return;
        }
        const img = new Image();
        img.onload = () => {
          const edge = Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height) || 1;
          const scale = Math.min(1, maxEdge / edge);
          const w = Math.max(1, Math.round((img.naturalWidth || img.width) * scale));
          const h = Math.max(1, Math.round((img.naturalHeight || img.height) * scale));
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            resolve(src);
            return;
          }
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          try {
            resolve(canvas.toDataURL('image/jpeg', 0.85));
          } catch (_) {
            resolve(src);
          }
        };
        img.onerror = () => resolve(src);
        img.src = src;
      };
      reader.readAsDataURL(file);
    });
  }

  function inferTagsFromProduct(productData, existingTags) {
    if (existingTags?.length) return existingTags;
    const title = productData?.productName || productData?.title || '';
    const keywords = (productData?.keywords || []).join(' ');
    const sizeOptions = productData?.shopifyOptions || [];
    const predict = global.ImportDockTags?.predictTagsFromProduct;
    if (predict) {
      const predicted = predict(title, keywords, sizeOptions);
      if (predicted?.length) return predicted;
    }
    const desc = productData?.description || '';
    const classify = global.ExtensionClassify?.classifyProduct;
    if (!classify || !title) return existingTags || [];
    const result = classify(title, desc);
    return result?.tags?.length ? result.tags : [];
  }

  function mergedImages(productData) {
    const images = (productData?.images || productData?.selectedImages || []).slice(0, 50);
    const descImages = (productData?.descriptionImages || []).slice(0, 80);
    const merged = [...images];
    for (const u of descImages) {
      if (u && !merged.includes(u)) merged.push(u);
    }
    return merged.slice(0, 130);
  }

  function optionsFromUrls(urls, productData) {
    const images = productData?.images || productData?.selectedImages || [];
    const galleryLen = images.length;
    const merged = mergedImages(productData);
    const seen = new Set();
    const opts = [];
    for (const url of urls) {
      const u = String(url || '').trim();
      if (!u) continue;
      const key = normalizeImageUrl(u);
      if (seen.has(key)) continue;
      seen.add(key);
      let idx = merged.findIndex((img) => normalizeImageUrl(img) === key);
      if (idx < 0) idx = galleryLen + opts.length;
      opts.push({ url: u, index: idx });
    }
    return opts;
  }

  function descriptionImageOptions(productData) {
    const seen = new Set();
    const urls = [];
    for (const url of productData?.descriptionImages || []) {
      const key = normalizeImageUrl(url);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      urls.push(url);
    }
    return optionsFromUrls(urls, productData);
  }

  function autoIndexFromUrl(options, url) {
    if (!url) return null;
    const match = options.find((o) => normalizeImageUrl(o.url) === normalizeImageUrl(url));
    return match ? match.index : null;
  }

  function resolveSizeChartImageIndex(mergedImages, { sizeChartImageUrl, sizeChartCandidates, descriptionImages }) {
    if (sizeChartImageUrl) {
      const target = normalizeImageUrl(sizeChartImageUrl);
      const idx = mergedImages.findIndex((u) => normalizeImageUrl(u) === target);
      if (idx >= 0) return idx;
    }
    if (Array.isArray(sizeChartCandidates)) {
      for (const cand of sizeChartCandidates) {
        const target = normalizeImageUrl(cand);
        const idx = mergedImages.findIndex((u) => normalizeImageUrl(u) === target);
        if (idx >= 0) return idx;
      }
    }
    let sizeChartImageIndex = null;
    mergedImages.forEach((imgUrl, i) => {
      if (sizeChartImageIndex != null) return;
      if (/尺码|size.?chart|sizechart|规格表/i.test(String(imgUrl))) {
        sizeChartImageIndex = i;
      }
    });
    if (sizeChartImageIndex == null && descriptionImages?.length > 0) {
      const galleryLen = mergedImages.length - descriptionImages.length;
      if (galleryLen >= 0 && galleryLen < mergedImages.length) {
        sizeChartImageIndex = galleryLen;
      }
    }
    return sizeChartImageIndex;
  }

  function buildOptionsFromCandidates(candidates, productData) {
    const options = optionsFromUrls(candidates, productData);
    if (!options.length || !productData) return { options, autoIndex: null };
    const merged = mergedImages(productData);
    const descImages = productData.descriptionImages || [];
    const autoIndex = resolveSizeChartImageIndex(merged, {
      sizeChartImageUrl: productData.sizeChartImageUrl,
      sizeChartCandidates: candidates,
      descriptionImages: descImages
    });
    return { options, autoIndex };
  }

  async function resolveSizeChartState(productData, previewCtx) {
    const ctx = previewCtx || {};

    const scraped = productData?.sizeChartCandidates || [];
    if (scraped.length) {
      const { options, autoIndex } = buildOptionsFromCandidates(scraped, productData);
      if (options.length) {
        let resolvedAutoIndex = autoIndex;
        if (resolvedAutoIndex == null) {
          resolvedAutoIndex = autoIndexFromUrl(options, productData?.sizeChartImageUrl);
        }
        if (resolvedAutoIndex == null && options.length === 1) {
          resolvedAutoIndex = options[0].index;
        }
        return { mode: 'detected', options, autoIndex: resolvedAutoIndex };
      }
    }

    if (Array.isArray(ctx.sizeChartOptions) && ctx.sizeChartOptions.length) {
      let autoIndex = ctx.sizeChartImageIndex ?? null;
      if (autoIndex == null) {
        autoIndex = autoIndexFromUrl(ctx.sizeChartOptions, productData?.sizeChartImageUrl);
      }
      if (autoIndex == null && ctx.sizeChartOptions.length === 1) {
        autoIndex = ctx.sizeChartOptions[0].index;
      }
      return { mode: 'detected', options: ctx.sizeChartOptions, autoIndex };
    }

    const descImages = productData?.descriptionImages || [];
    const detectUrls = global.Extract1688?.detectSizeChartFromUrls;
    if (detectUrls && descImages.length) {
      const result = detectUrls(descImages);
      const candidates = result?.sizeChartCandidates || [];
      if (candidates.length) {
        const { options, autoIndex } = buildOptionsFromCandidates(candidates, productData);
        if (options.length) {
          let resolvedAutoIndex = autoIndex ?? autoIndexFromUrl(options, result.sizeChartImageUrl);
          if (resolvedAutoIndex == null && options.length === 1) {
            resolvedAutoIndex = options[0].index;
          }
          return { mode: 'detected', options, autoIndex: resolvedAutoIndex };
        }
      }
    }

    const detect = global.Extract1688?.detectSizeChartFromImages;
    if (detect && descImages.length) {
      const result = await detect(descImages);
      const candidates = result?.sizeChartCandidates || [];
      if (candidates.length) {
        const { options, autoIndex } = buildOptionsFromCandidates(candidates, productData);
        if (options.length) {
          const resolvedAutoIndex = autoIndex ?? autoIndexFromUrl(options, result.sizeChartImageUrl);
          return { mode: 'detected', options, autoIndex: resolvedAutoIndex };
        }
      }
    }

    return { mode: 'detected', options: [], autoIndex: null };
  }

  /**
   * @param {object} options
   * @param {() => void} options.onImport
   * @param {(enabled: boolean) => void} [options.onToggleChange]
   * @param {(tags: string[]) => void} [options.onTagsChange]
   * @param {(index: number) => void} [options.onSizeChartPick]
   * @param {() => string} [options.pillIconHtml]
   */
  function createImportDock(options) {
    const opts = options || {};
    let activeDockStoreId = '';
    let readDockInstructions = () => dockState.instructions || '';
    let writeDockInstructions = () => {};

    const dockState = {
      generateImages: false,
      /** @type {'simple' | 'full'} */
      googleMode: 'simple',
      imageAspectRatio: '',
      instructions: '',
      tags: [],
      tagsInitialized: false,
      expanded: false,
      minimized: false,
      sizeChartImageIndex: null,
      sizeChartOptions: [],
      sizeChartMode: 'detected',
      manualPickUrl: null,
      pastedSizeChartDataUrl: null,
      productData: null,
      previewCtx: {},
      descImagesPending: false,
      extractReady: false,
      knownImported: false,
      allStoreStatuses: []
    };

    let tagEditor = null;
    let flashTimeout = null;
    let sizeChartResolveGen = 0;
    let sizeChartPickerEl = null;
    let sizeChartModalEl = null;
    let idleLabelText = 'BRANDR IMPORT';

    const dockRoot = document.createElement('div');
    dockRoot.className = 'agent-import-dock';

    const wrap = document.createElement('div');
    wrap.className = 'agent-import-pill-wrap';

    const pill = document.createElement('button');
    pill.type = 'button';
    pill.id = 'agent-import-pill';
    pill.className = 'agent-import-pill';

    const labelSpan = document.createElement('span');
    labelSpan.className = 'pill-label';
    labelSpan.textContent = 'BRANDR IMPORT';

    wrap.appendChild(pill);
    dockRoot.appendChild(wrap);

    const warningsHost = document.createElement('div');
    warningsHost.className = 'agent-import-warnings-host';
    warningsHost.hidden = true;
    warningsHost.setAttribute('role', 'status');
    dockRoot.appendChild(warningsHost);

    const optionsHost = document.createElement('div');
    optionsHost.className = 'agent-import-options-host';

    const optionsPanel = document.createElement('div');
    optionsPanel.className = 'agent-import-options-panel';

    const toggleRow = document.createElement('div');
    toggleRow.className = 'agent-import-options-toggle-row';

    const toggleLabel = document.createElement('span');
    toggleLabel.className = 'agent-import-options-label';
    toggleLabel.textContent = 'Generate images';

    const switchLabel = document.createElement('label');
    switchLabel.className = 'agent-import-switch';

    const toggleInput = document.createElement('input');
    toggleInput.type = 'checkbox';
    toggleInput.setAttribute('aria-label', 'Generate images');

    const slider = document.createElement('span');
    slider.className = 'agent-import-switch-slider';

    switchLabel.appendChild(toggleInput);
    switchLabel.appendChild(slider);
    toggleRow.appendChild(toggleLabel);
    toggleRow.appendChild(switchLabel);
    optionsPanel.appendChild(toggleRow);

    // googleMode toggle removed — always simple SEO title path

    // Merged photo shape control — sets both crop shape and image aspect ratio
    const shapeRow = document.createElement('div');
    shapeRow.className = 'agent-import-aspect-row';

    const shapeLabel = document.createElement('span');
    shapeLabel.className = 'agent-import-options-label';
    shapeLabel.textContent = 'Photo shape';

    const shapeBtns = document.createElement('div');
    shapeBtns.className = 'agent-import-aspect-btns';
    shapeBtns.setAttribute('role', 'group');
    shapeBtns.setAttribute('aria-label', 'Photo shape');

    function syncShapeButtons() {
      shapeBtns.querySelectorAll('.agent-import-aspect-btn').forEach((btn) => {
        const val = btn.dataset.shape || '';
        const active = val === (dockState.photoShape || '');
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
      });
    }

    [
      { value: '', label: 'Auto', title: 'Majority of supplier photos, default 1:1' },
      { value: '1:1', label: '1:1', title: 'Square' },
      { value: '4:5', label: '4:5', title: 'Feed 4:5' },
      { value: '2:3', label: '2:3', title: 'Tall 2:3' },
      { value: '3:4', label: '3:4', title: 'Portrait 3:4' },
    ].forEach(({ value, label, title }) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'agent-import-aspect-btn';
      btn.dataset.shape = value;
      btn.textContent = label;
      btn.title = title;
      btn.setAttribute('aria-label', title);
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        dockState.photoShape = value;
        // Ratio is for AI generation and tray preview only — never pre-crop.
        dockState.photoShapeLocked = false;
        dockState.imageAspectRatio = normalizeImageAspectRatio(value || '1:1');
        syncShapeButtons();
      });
      shapeBtns.appendChild(btn);
    });
    syncShapeButtons();

    shapeRow.appendChild(shapeLabel);
    shapeRow.appendChild(shapeBtns);
    optionsPanel.appendChild(shapeRow);

    // Store multi-select chips
    const storeRow = document.createElement('div');
    storeRow.className = 'agent-import-store-row';

    const storeLabel = document.createElement('span');
    storeLabel.className = 'agent-import-options-label';
    storeLabel.textContent = 'Store';

    const storeChipsHost = document.createElement('div');
    storeChipsHost.className = 'agent-import-store-chips';

    const storeStatusListEl = document.createElement('div');
    storeStatusListEl.className = 'bx-store-status-list';
    storeStatusListEl.hidden = true;

    function renderStoreStatusList(rows) {
      if (!rows || !rows.length) {
        storeStatusListEl.hidden = true;
        storeStatusListEl.replaceChildren();
        return;
      }
      storeStatusListEl.hidden = false;
      storeStatusListEl.replaceChildren();
      rows.forEach((row) => {
        const line = document.createElement('div');
        line.className = `bx-store-status-row bx-store-status-${row.tone}`;
        if (row.tooltip) line.title = row.tooltip;
        const icon = document.createElement('span');
        icon.className = 'bx-store-status-icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = row.icon === 'check' ? '✓' : row.icon === 'x' ? '✗' : '–';
        const nameEl = document.createElement('span');
        nameEl.className = 'bx-store-status-name';
        nameEl.textContent = row.name;
        line.appendChild(icon);
        line.appendChild(nameEl);
        storeStatusListEl.appendChild(line);
      });
    }

    // Legacy select kept hidden for compat with existing code that reads storeSelect.value
    const storeSelect = document.createElement('select');
    storeSelect.className = 'agent-import-store-select';
    storeSelect.setAttribute('aria-label', 'Shopify store');
    storeSelect.disabled = true;
    storeSelect.hidden = true;

    // Track selected store slugs (multi-select). Persisted to storage; never auto-selects all.
    let selectedStoreIds = [];
    let storeIdsRestored = false; // true once we've loaded from storage

    const storeMarket = document.createElement('p');
    storeMarket.className = 'agent-import-store-market';
    storeMarket.hidden = true;

    // F: Unique images per store — hidden because oncePerGroup() in pipeline.js shares
    // images across stores in the same group. Wiring a true per-store image split would
    // require >40 lines of changes to imagePipeline2.js and createImportGroup.
    // Hide the checkbox until that work is done; always returns false below.
    const uniqueImagesRow = document.createElement('label');
    uniqueImagesRow.className = 'agent-import-unique-images-row';
    uniqueImagesRow.hidden = true; // hidden — not yet wired
    uniqueImagesRow.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:12px;color:#a0a0ab;cursor:pointer;padding:2px 0;';

    const uniqueImagesInput = document.createElement('input');
    uniqueImagesInput.type = 'checkbox';
    uniqueImagesInput.checked = false;
    uniqueImagesInput.addEventListener('change', (e) => e.stopPropagation());

    const uniqueImagesLabel = document.createElement('span');
    uniqueImagesLabel.textContent = 'Unique images per store';
    uniqueImagesRow.appendChild(uniqueImagesInput);
    uniqueImagesRow.appendChild(uniqueImagesLabel);

    storeRow.appendChild(storeLabel);
    storeRow.appendChild(storeChipsHost);
    storeRow.appendChild(storeSelect);
    optionsPanel.appendChild(storeRow);
    optionsPanel.appendChild(storeMarket);
    optionsPanel.appendChild(uniqueImagesRow);

    // Scenes row (between tags and variants, populated after tag change)
    const scenesRow = document.createElement('div');
    scenesRow.className = 'agent-import-scenes-row';
    scenesRow.hidden = true;
    let selectedBackgrounds = [];

    function renderSceneChips(scenes) {
      scenesRow.replaceChildren();
      if (!scenes || !scenes.length) {
        scenesRow.hidden = true;
        return;
      }
      const sceneLabel = document.createElement('span');
      sceneLabel.className = 'agent-import-options-label';
      sceneLabel.textContent = 'Scene';
      sceneLabel.style.marginRight = '4px';
      scenesRow.appendChild(sceneLabel);
      scenes.forEach((scene) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'agent-import-scene-chip';
        chip.textContent = scene.name;
        chip.dataset.sceneId = scene.id;
        chip.dataset.sceneName = scene.name;
        const isSelected = selectedBackgrounds.includes(scene.name);
        if (isSelected) chip.classList.add('selected');
        chip.addEventListener('click', (e) => {
          e.stopPropagation();
          const name = scene.name;
          if (selectedBackgrounds.includes(name)) {
            selectedBackgrounds = selectedBackgrounds.filter((n) => n !== name);
            chip.classList.remove('selected');
          } else {
            selectedBackgrounds.push(name);
            chip.classList.add('selected');
          }
        });
        scenesRow.appendChild(chip);
      });
      scenesRow.hidden = false;
    }

    let lastScenePath = null;
    function loadScenesForPath(tagsPath) {
      if (!tagsPath) {
        lastScenePath = '';
        scenesRow.hidden = true;
        tagEditor?.setScenes?.([]);
        return;
      }
      if (tagsPath === lastScenePath) return;
      lastScenePath = tagsPath;
      // Scenes come from the hub's prompt library (Hub mode only).
      global.BrandrApi.hubFetch(`/plugin/v1/prompts/scenes?path=${encodeURIComponent(tagsPath)}`)
        .then((r) => r.ok ? r.json() : null)
        .then((data) => {
          const list = data?.scenes || [];
          tagEditor?.setScenes?.(list);
          scenesRow.hidden = true;
        })
        .catch(() => {
          scenesRow.hidden = true;
          tagEditor?.setScenes?.([]);
        });
    }

    const NOTES_KEY = 'storeInstructionNotes';
    let dockMode = 'hub';
    const storesCacheKey = () => (dockMode === 'local' ? 'storesCache' : 'storesCacheHub');

    const storeStatus = document.createElement('p');
    storeStatus.className = 'agent-import-store-status';
    storeStatus.hidden = true;
    function setStoreStatus(text) {
      storeStatus.textContent = text || '';
      storeStatus.hidden = !text;
    }

    /** Stores for the current mode: local app /api/stores (array) or hub /plugin/v1/stores. */
    async function fetchStoresForMode() {
      dockMode = await global.BrandrApi.getMode();
      if (dockMode === 'local') {
        const res = await global.BrandrApi.localFetch('/api/stores');
        if (!res.ok) throw new Error(res.error || 'Local app not reachable');
        const list = await res.json();
        return Array.isArray(list) ? list : [];
      }
      const res = await global.BrandrApi.hubFetch('/plugin/v1/stores');
      if (!res.ok) throw new Error(res.error || `Hub returned ${res.status}`);
      const body = await res.json();
      return (body.stores || []).map((st) => ({ id: st.slug, name: st.name || st.slug }));
    }

    function refreshStoreMarket(storeId) {
      if (!storeId) {
        storeMarket.textContent = '';
        storeMarket.hidden = true;
        return;
      }
      storeMarket.textContent = '';
      storeMarket.hidden = true;
      if (dockMode !== 'local') return;
      // Local app only (same call as the original plugin).
      global.BrandrApi.localFetch(`/api/pipeline/stores/${encodeURIComponent(storeId)}/publish-defaults`)
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (activeDockStoreId !== storeId) return;
          const line = data && data.copySummary ? String(data.copySummary) : '';
          storeMarket.textContent = line;
          storeMarket.hidden = !line;
        })
        .catch(() => {});
    }

    function persistInstructions(storeId) {
      if (!storeId) return;
      const text = readDockInstructions();
      try {
        chrome.storage.local.get([NOTES_KEY], (r) => {
          const notes = { ...(r?.[NOTES_KEY] || {}) };
          notes[storeId] = text;
          chrome.storage.local.set({ [NOTES_KEY]: notes });
        });
      } catch (_) {}
    }

    function restoreInstructions(storeId) {
      try {
        chrome.storage.local.get([NOTES_KEY], (r) => {
          if (activeDockStoreId !== storeId) return;
          const notes = r?.[NOTES_KEY] || {};
          const text = typeof notes[storeId] === 'string' ? notes[storeId] : '';
          writeDockInstructions(text);
        });
      } catch (_) {}
    }

    function switchDockStore(storeId, notify) {
      const id = storeId ? String(storeId) : '';
      if (!id || id === activeDockStoreId) {
        if (id) refreshStoreMarket(id);
        return;
      }
      if (activeDockStoreId) persistInstructions(activeDockStoreId);
      activeDockStoreId = id;
      restoreInstructions(id);
      refreshStoreMarket(id);
      if (notify && typeof opts.onStoreChange === 'function') opts.onStoreChange(id);
    }

    function pickStoreId(stores, preferred) {
      const list = Array.isArray(stores) ? stores : [];
      if (preferred && list.some((s) => String(s.id) === String(preferred))) {
        return String(preferred);
      }
      return list[0] ? String(list[0].id) : '';
    }

    function fillStoreSelect(stores, selectedId) {
      // Fill hidden legacy select
      storeSelect.replaceChildren();
      (stores || []).forEach((s) => {
        const opt = document.createElement('option');
        opt.value = String(s.id);
        opt.textContent = s.name || s.id;
        storeSelect.appendChild(opt);
      });
      const next = pickStoreId(stores, selectedId);
      if (next) storeSelect.value = next;
      storeSelect.disabled = !(stores && stores.length);

      // Render multi-select chips
      storeChipsHost.replaceChildren();
      if (!stores || !stores.length) return;
      const listed = new Set(stores.map((s) => String(s.id)));
      selectedStoreIds = selectedStoreIds.filter((id) => listed.has(id));
      if (dockMode === 'local') {
        // The original local app imports to one store at a time.
        selectedStoreIds = [next || String(stores[0].id)];
      }
      // Hub mode: keep whatever was restored from storage (may be empty = none selected).
      // Never auto-select all stores.
      (stores || []).forEach((s) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'agent-import-store-chip';
        chip.textContent = s.name || s.id;
        chip.dataset.storeId = String(s.id);
        const isSelected = selectedStoreIds.includes(String(s.id));
        if (isSelected) chip.classList.add('selected');
        chip.addEventListener('click', (e) => {
          e.stopPropagation();
          const id = String(s.id);
          if (dockMode === 'local') {
            selectedStoreIds = [id];
            storeChipsHost.querySelectorAll('.agent-import-store-chip').forEach((c) => {
              c.classList.toggle('selected', c.dataset.storeId === id);
            });
          } else if (selectedStoreIds.includes(id)) {
            // Don't deselect last store
            if (selectedStoreIds.length > 1) {
              selectedStoreIds = selectedStoreIds.filter((x) => x !== id);
              chip.classList.remove('selected');
            }
          } else {
            selectedStoreIds.push(id);
            chip.classList.add('selected');
          }
          // Sync legacy select to first selected; persist multi-selection
          if (selectedStoreIds.length) {
            storeSelect.value = selectedStoreIds[0];
            switchDockStore(selectedStoreIds[0], true);
            try { chrome.storage.local.set({ storeId: selectedStoreIds[0], selectedStores: selectedStoreIds }); } catch (_) {}
          } else {
            try { chrome.storage.local.set({ selectedStores: [] }); } catch (_) {}
          }
        });
        storeChipsHost.appendChild(chip);
      });
      paintStorePushBadges();
    }

    function paintStorePushBadges() {
      const statusMap = new Map((dockState.allStoreStatuses || []).map((row) => [String(row.storeId || row.slug || ''), row]));
      storeChipsHost.querySelectorAll('.agent-import-store-chip').forEach((chip) => {
        const id = chip.dataset.storeId;
        const row = statusMap.get(id);
        const isImported = row ? (row.imported || row.pushed) : false;
        chip.classList.toggle('is-pushed', !!(row?.pushed));
        chip.classList.toggle('is-imported-status', isImported);
        // Remove old badge first
        chip.querySelector('.agent-import-pushed-badge')?.remove();
        chip.querySelector('.agent-import-status-badge')?.remove();
        if (isImported) {
          const mark = document.createElement('span');
          mark.className = 'agent-import-pushed-badge';
          mark.textContent = row?.pushed ? '✓' : '·';
          mark.title = row?.source ? `source: ${row.source}` : (row?.status || 'imported');
          chip.appendChild(mark);
        }
      });
    }

    function setOfferStatus(stores) {
      dockState.allStoreStatuses = stores || [];
      dockState.pushedStores = (stores || []).filter((row) => row.pushed || row.shopifyProductId);
      paintStorePushBadges();
      if (global.ImportStatus?.deriveStoreListRows) {
        renderStoreStatusList(global.ImportStatus.deriveStoreListRows(stores || []));
      }
      const names = dockState.pushedStores.map((row) => row.storeName || row.name).filter(Boolean);
      if (names.length) setPillKnownImportedMode(names.join(', '));
    }

    function loadDockStores() {
      global.BrandrApi.getMode().then((mode) => {
        dockMode = mode;
        syncModeUi();
        const key = storesCacheKey();
        chrome.storage.local.get(['storeId', key, 'selectedStores'], (r) => {
          // Restore previously saved multi-selection; don't auto-select all
          if (!storeIdsRestored) {
            storeIdsRestored = true;
            if (Array.isArray(r?.selectedStores)) {
              selectedStoreIds = r.selectedStores.map(String);
            }
          }
          const cached = Array.isArray(r?.[key]) ? r[key] : [];
          if (cached.length) fillStoreSelect(cached, r?.storeId);
          else storeChipsHost.replaceChildren();
          fetchStoresForMode()
            .then((stores) => {
              if (mode !== dockMode) return;
              if (!stores.length) {
                setStoreStatus(mode === 'local' ? 'The local app has no stores yet.' : 'No stores on the hub yet.');
                return;
              }
              setStoreStatus('');
              try { chrome.storage.local.set({ [key]: stores }); } catch (_) {}
              chrome.storage.local.get(['storeId', 'selectedStores'], (fresh) => {
                // Merge any freshly loaded selection
                if (Array.isArray(fresh?.selectedStores) && fresh.selectedStores.length) {
                  selectedStoreIds = fresh.selectedStores.map(String);
                }
                const saved = fresh?.storeId ? String(fresh.storeId) : '';
                const next = pickStoreId(stores, saved || r?.storeId);
                fillStoreSelect(stores, next);
                if (!next) return;
                if (selectedStoreIds.length) switchDockStore(selectedStoreIds[0], false);
                else switchDockStore(next, false);
                const savedIsListed = stores.some((s) => String(s.id) === saved);
                if (!savedIsListed && next) {
                  try { chrome.storage.local.set({ storeId: next }); } catch (_) {}
                }
              });
            })
            .catch((err) => {
              if (mode !== dockMode) return;
              setStoreStatus(String(err?.message || err));
              if (!cached.length) storeSelect.disabled = true;
            });
        });
      });
    }

    storeSelect.addEventListener('change', () => {
      const id = storeSelect.value;
      if (!id) return;
      switchDockStore(id, true);
      try {
        chrome.storage.local.set({ storeId: id });
      } catch (_) {}
    });

    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        if (changes.importMode || changes.pluginToken || changes.hubBaseUrl || changes.localBaseUrl) {
          selectedStoreIds = [];
          loadDockStores();
          return;
        }
        const cacheChange = changes[storesCacheKey()];
        if (changes.storeId || cacheChange) {
          const stores =
            cacheChange?.newValue ||
            (storeSelect.options.length
              ? [...storeSelect.options].map((o) => ({ id: o.value, name: o.textContent }))
              : []);
          const sid = changes.storeId?.newValue || storeSelect.value;
          if (Array.isArray(cacheChange?.newValue) || changes.storeId) {
            const key = storesCacheKey();
            chrome.storage.local.get(['storeId', key], (r) => {
              fillStoreSelect(
                Array.isArray(r?.[key]) ? r[key] : stores,
                r?.storeId || sid
              );
              if (changes.storeId) switchDockStore(r?.storeId || sid, true);
            });
          }
        }
      });
    } catch (_) {}

    loadDockStores();

    // Tags row: minimize on the left, 3-slot editor, expand on the right.
    const tagsExpand = document.createElement('div');
    tagsExpand.className = 'agent-import-tags-expand';

    const minimizeBtn = document.createElement('button');
    minimizeBtn.type = 'button';
    minimizeBtn.className = 'agent-import-minimize-btn';
    minimizeBtn.setAttribute('aria-label', 'Hide import dock');
    minimizeBtn.title = 'Hide dock';
    minimizeBtn.innerHTML =
      '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true"><path d="M3.5 2 6.5 5 3.5 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    tagsExpand.appendChild(minimizeBtn);

    const tagsSlotHost = document.createElement('div');
    tagsSlotHost.className = 'agent-import-tags-host';
    tagsExpand.appendChild(tagsSlotHost);

    const expandBtn = document.createElement('button');
    expandBtn.type = 'button';
    expandBtn.className = 'agent-import-expand-btn';
    expandBtn.setAttribute('aria-label', 'More options');
    expandBtn.setAttribute('aria-expanded', 'false');
    expandBtn.innerHTML =
      '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true"><path d="M2 3.5 5 6.5 8 3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    tagsExpand.appendChild(expandBtn);
    optionsPanel.appendChild(tagsExpand);

    // Everything below tags lives in the expandable section (collapsed by default).
    const expandedSection = document.createElement('div');
    expandedSection.className = 'agent-import-expanded';
    expandedSection.hidden = true;
    optionsPanel.appendChild(expandedSection);

    const restoreTab = document.createElement('button');
    restoreTab.type = 'button';
    restoreTab.className = 'agent-import-dock-tab';
    restoreTab.hidden = true;
    restoreTab.setAttribute('aria-label', 'Show import dock');
    restoreTab.title = 'Show dock';
    restoreTab.innerHTML =
      '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true"><path d="M6.5 2 3.5 5 6.5 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

    function setExpanded(expanded) {
      dockState.expanded = !!expanded;
      expandedSection.hidden = false; // sections are always shown; each one collapses on its own
      expandBtn.setAttribute('aria-expanded', dockState.expanded ? 'true' : 'false');
      expandBtn.classList.toggle('is-open', dockState.expanded);
    }

    function setMinimized(minimized) {
      dockState.minimized = !!minimized;
      dockRoot.classList.toggle('is-minimized', dockState.minimized);
      restoreTab.hidden = !dockState.minimized;
      minimizeBtn.setAttribute('aria-pressed', dockState.minimized ? 'true' : 'false');
    }

    expandBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setExpanded(!dockState.expanded);
    });

    minimizeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setMinimized(true);
    });

    restoreTab.addEventListener('click', (e) => {
      e.stopPropagation();
      applyLayout('sticky-sidebar');
    });

    const keywordsSection = document.createElement('div');
    keywordsSection.className = 'agent-import-keywords-section';

    const keywordsHeader = document.createElement('div');
    keywordsHeader.className = 'agent-import-keywords-header';
    keywordsHeader.textContent = 'Extra keywords (optional)';

    const keywordsInput = document.createElement('input');
    keywordsInput.type = 'text';
    keywordsInput.className = 'agent-import-keywords-input';
    keywordsInput.placeholder = 'Optional: leather heels, chunky heel…';
    keywordsInput.setAttribute('aria-label', 'Keywords (comma separated)');
    keywordsInput.addEventListener('keydown', (e) => e.stopPropagation());
    keywordsInput.addEventListener('click', (e) => e.stopPropagation());

    keywordsSection.appendChild(keywordsHeader);
    keywordsSection.appendChild(keywordsInput);
    expandedSection.appendChild(keywordsSection);

    // F: Dev-only "Copy payload" — copies the exact JSON the dock would send (token redacted)
    if (typeof window !== 'undefined' && (window.location?.hostname === 'localhost' || window.location?.hostname === '127.0.0.1' || String(window.location?.href || '').includes('1688.com'))) {
      const copyPayloadBtn = document.createElement('button');
      copyPayloadBtn.type = 'button';
      copyPayloadBtn.className = 'agent-import-copy-payload-btn';
      copyPayloadBtn.style.cssText = 'margin:4px 0;padding:2px 6px;font-size:11px;color:#a1a1a6;background:transparent;border:1px solid rgba(255,255,255,0.08);border-radius:4px;cursor:pointer;';
      copyPayloadBtn.textContent = 'Copy payload';
      copyPayloadBtn.title = 'Dev: copy exact JSON this dock would send (token redacted)';
      copyPayloadBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        try {
          const buildV2Payload = global.AgentPayload?.buildV2DockPayload;
          if (!buildV2Payload) { copyPayloadBtn.textContent = 'No payload builder'; return; }
          const pd = dockState.productData;
          if (!pd) { copyPayloadBtn.textContent = 'No product data'; return; }
          const selectedStores = typeof getSelectedStores === 'function' ? getSelectedStores() : [];
          const dockStateSnap = {
            stores: selectedStores,
            generate: !!(dockState.generateImages),
            backgrounds: [],
            uniqueImagesPerStore: false,
            tags: tagEditor?.getTags?.() || [],
            note: readDockInstructions?.() || '',
            variantEdits: variantsSection?.getVariantEdits?.() || null,
            customShoeSizes: variantsSection?.getCustomShoeSizes?.() || [],
            sizeChartImageUrl: null,
            sizeChartSkipped: false,
          };
          const payload = buildV2Payload(pd, dockState.url || window.location.href, dockState.platform || 'unknown', dockStateSnap);
          // Redact token (never in payload anyway, but be safe)
          delete payload.token;
          navigator.clipboard.writeText(JSON.stringify(payload, null, 2)).then(() => {
            copyPayloadBtn.textContent = 'Copied ✓';
            setTimeout(() => { copyPayloadBtn.textContent = 'Copy payload'; }, 1500);
          }).catch(() => { copyPayloadBtn.textContent = 'Copy failed'; });
        } catch (err) {
          copyPayloadBtn.textContent = 'Error: ' + err.message;
        }
      });
      expandedSection.appendChild(copyPayloadBtn);
    }

    function parseKeywords() {
      return keywordsInput.value
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean)
        .slice(0, 12);
    }

    const variantsHost = document.createElement('div');
    variantsHost.className = 'agent-import-variants-host';
    expandedSection.appendChild(variantsHost);
    const variantsSection = global.ImportDockVariants?.createVariantsSection?.(variantsHost, {
      getTags: () => tagEditor?.getTags?.() || dockState.tags || [],
    }) || null;

    const sizeChartSection = document.createElement('div');
    sizeChartSection.className = 'agent-import-size-chart-section';
    sizeChartSection.hidden = true;
    sizeChartSection.tabIndex = 0;
    sizeChartSection.setAttribute('aria-label', 'Size chart. Click, then paste an image, or drop one here.');

    const sizeChartHeaderRow = document.createElement('div');
    sizeChartHeaderRow.className = 'agent-import-size-chart-header-row';

    const sizeChartHeader = document.createElement('div');
    sizeChartHeader.className = 'agent-import-size-chart-header';
    sizeChartHeader.textContent = 'Size chart';

    const sizeChartExpandBtn = document.createElement('button');
    sizeChartExpandBtn.type = 'button';
    sizeChartExpandBtn.className = 'agent-import-size-chart-expand';
    sizeChartExpandBtn.setAttribute('aria-label', 'Expand size chart images');
    sizeChartExpandBtn.textContent = '↗';

    sizeChartHeaderRow.appendChild(sizeChartHeader);
    sizeChartHeaderRow.appendChild(sizeChartExpandBtn);

    const sizeChartEmpty = document.createElement('div');
    sizeChartEmpty.className = 'agent-import-size-chart-empty';
    sizeChartEmpty.textContent = 'No description images yet. Paste or drop a size chart.';
    sizeChartEmpty.hidden = true;

    const sizeChartThumbs = document.createElement('div');
    sizeChartThumbs.className = 'agent-import-size-chart-thumbs';

    const sizeChartLoading = document.createElement('div');
    sizeChartLoading.className = 'agent-import-size-chart-loading';
    sizeChartLoading.textContent = 'Loading description images…';
    sizeChartLoading.hidden = true;

    const sizeChartPasteHint = document.createElement('div');
    sizeChartPasteHint.className = 'agent-import-size-chart-paste-hint';
    sizeChartPasteHint.textContent = 'Click here, then Ctrl+V, or drop an image';

    sizeChartSection.appendChild(sizeChartHeaderRow);
    sizeChartSection.appendChild(sizeChartThumbs);
    sizeChartSection.appendChild(sizeChartEmpty);
    sizeChartSection.appendChild(sizeChartLoading);
    sizeChartSection.appendChild(sizeChartPasteHint);
    expandedSection.appendChild(sizeChartSection);

    readDockInstructions = () => '';
    writeDockInstructions = () => {};

    // Enter key on the dock triggers import (not when focus is in textarea/input)
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const tag = e.target?.tagName;
      if (tag === 'TEXTAREA' || tag === 'INPUT') return;
      if (!dockRoot.contains(e.target)) return;
      e.preventDefault();
      opts.onImport?.();
    }, true);

    // ── Layout: sticky header · scrolling body · sticky Send footer ──────────
    optionsHost.appendChild(optionsPanel);
    dockRoot.classList.add('bx-dock');
    const SECTIONS_KEY = 'dockSectionsCollapsed';
    let collapsedSections = {};

    function makeSection(key, title, children, defaultCollapsed) {
      const sec = document.createElement('div');
      sec.className = 'bx-sec is-open';
      sec.dataset.sec = key;
      const head = document.createElement('button');
      head.type = 'button';
      head.className = 'bx-sec-head';
      const t = document.createElement('span');
      t.className = 'bx-sec-title';
      t.textContent = title;
      const meta = document.createElement('span');
      meta.className = 'bx-sec-meta';
      const chev = document.createElement('span');
      chev.className = 'bx-chev';
      chev.setAttribute('aria-hidden', 'true');
      chev.textContent = '▾';
      head.appendChild(t);
      head.appendChild(meta);
      head.appendChild(chev);
      const secBody = document.createElement('div');
      secBody.className = 'bx-sec-body';
      children.forEach((c) => c && secBody.appendChild(c));
      sec.appendChild(head);
      sec.appendChild(secBody);
      function setOpen(open, persist) {
        sec.classList.toggle('is-open', open);
        secBody.hidden = !open;
        head.setAttribute('aria-expanded', String(open));
        if (persist) {
          collapsedSections[key] = !open;
          try { chrome.storage.local.set({ [SECTIONS_KEY]: collapsedSections }); } catch (_) {}
        }
      }
      head.addEventListener('click', (e) => {
        e.stopPropagation();
        setOpen(!sec.classList.contains('is-open'), true);
      });
      setOpen(!defaultCollapsed, false);
      return { el: sec, body: secBody, meta, setOpen, defaultCollapsed: !!defaultCollapsed };
    }

    // Header
    const header = document.createElement('div');
    header.className = 'bx-header';
    const grip = document.createElement('span');
    grip.className = 'bx-grip';
    grip.setAttribute('aria-hidden', 'true');
    grip.textContent = '⠿';
    const title = document.createElement('span');
    title.className = 'bx-title';
    title.textContent = 'BRANDR';
    const modeSeg = document.createElement('div');
    modeSeg.className = 'bx-seg';
    modeSeg.setAttribute('role', 'group');
    modeSeg.setAttribute('aria-label', 'Send to');
    const modeBtns = {};
    [['hub', 'Hub', 'Send to moarbrands.com'], ['local', 'Local', 'Send to the app on this PC']].forEach(([val, label, tip]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'bx-seg-btn';
      b.textContent = label;
      b.title = tip;
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        if (dockMode === val) return;
        dockMode = val;
        syncModeUi();
        void global.BrandrApi.setMode(val); // storage listener reloads stores
      });
      modeBtns[val] = b;
      modeSeg.appendChild(b);
    });
    const miniBtn = document.createElement('button');
    miniBtn.type = 'button';
    miniBtn.className = 'bx-icon-btn';
    miniBtn.title = 'Minimise';
    miniBtn.setAttribute('aria-label', 'Minimise panel');
    miniBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M2.5 6h7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
    header.appendChild(grip);
    header.appendChild(title);
    header.appendChild(modeSeg);
    header.appendChild(miniBtn);

    function syncModeUi() {
      Object.entries(modeBtns).forEach(([val, b]) => {
        const on = val === dockMode;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', String(on));
      });
      dockRoot.classList.toggle('is-local', dockMode === 'local');
      uniqueImagesRow.hidden = true; // F: always hidden — not yet wired to oncePerGroup
      if (storeSec) storeSec.meta.textContent = dockMode === 'local' ? 'one store' : '';
    }

    // Options card (toggles), not collapsible
    const optionsCard = document.createElement('div');
    optionsCard.className = 'bx-card bx-options';
    [toggleRow, shapeRow].forEach((n) => optionsCard.appendChild(n));

    uniqueImagesRow.removeAttribute('style');
    const storeSec = makeSection('store', 'Store', [storeChipsHost, storeStatusListEl, storeSelect, storeStatus, storeMarket, uniqueImagesRow], false);
    const tagsSec = makeSection('tags', 'Tags', [tagsSlotHost], false);
    keywordsHeader.hidden = true;
    const keywordsSec = makeSection('keywords', 'Keywords', [keywordsSection], false);
    // Size chart keeps its own header row; make that header collapse it.
    sizeChartSection.classList.add('bx-sec', 'is-open');
    sizeChartHeaderRow.classList.add('bx-sec-head');
    sizeChartHeaderRow.setAttribute('role', 'button');
    sizeChartHeaderRow.addEventListener('click', (e) => {
      if (e.target === sizeChartExpandBtn || sizeChartExpandBtn.contains(e.target)) return;
      e.stopPropagation();
      const open = !sizeChartSection.classList.contains('is-open');
      sizeChartSection.classList.toggle('is-open', open);
      collapsedSections.sizechart = !open;
      try { chrome.storage.local.set({ [SECTIONS_KEY]: collapsedSections }); } catch (_) {}
    });
    // Rebuild the panel: store · tags (category+style) · shape · keywords · variants · size chart
    tagsExpand.hidden = true;
    expandedSection.hidden = false;
    optionsPanel.replaceChildren(
      storeSec.el,
      tagsSec.el,
      optionsCard,
      keywordsSec.el,
      variantsHost,
      sizeChartSection
    );
    tagsExpand.appendChild(minimizeBtn);
    tagsExpand.appendChild(expandBtn);

    const sectionsByKey = { store: storeSec, tags: tagsSec, keywords: keywordsSec };
    try {
      chrome.storage.local.get([SECTIONS_KEY], (r) => {
        collapsedSections = { ...(r?.[SECTIONS_KEY] || {}) };
        Object.entries(sectionsByKey).forEach(([k, sec]) => {
          if (k in collapsedSections) sec.setOpen(!collapsedSections[k], false);
        });
        if (collapsedSections.sizechart) sizeChartSection.classList.remove('is-open');
      });
    } catch (_) {}

    const bodyEl = document.createElement('div');
    bodyEl.className = 'bx-body';
    bodyEl.appendChild(warningsHost);
    bodyEl.appendChild(optionsHost);
    const footer = document.createElement('div');
    footer.className = 'bx-footer';
    footer.appendChild(wrap);
    dockRoot.replaceChildren(header, bodyEl, footer);

    // miniBtn now minimizes the whole dock (hides to edge tab)
    miniBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      applyLayout('minimized');
    });

    syncModeUi();

    const DOCK_WIDTH_KEY = 'brandrDockWidth';
    const LAYOUT_KEY = 'brandrDockLayout'; // 'sticky-sidebar' | 'minimized'
    let currentLayout = 'sticky-sidebar'; // default

    function applyLayout(layout) {
      // Treat side-panel (or any unknown leftover) as sticky-sidebar
      if (layout !== 'minimized') layout = 'sticky-sidebar';
      currentLayout = layout;
      dockRoot.classList.remove('is-layout-hidden');
      dockRoot.style.left = '';
      dockRoot.style.top = '';
      dockRoot.style.height = '';

      if (layout === 'minimized') {
        dockRoot.classList.add('is-layout-hidden');
        setMinimized(true);
        moveFooterInline(true);
      } else {
        // 'sticky-sidebar' — default right card
        setMinimized(false);
        moveFooterInline(true);
      }

      updateLayoutBtn();
      try { chrome.storage.local.set({ [LAYOUT_KEY]: layout }); } catch (_) {}
    }

    // Move the Send footer inline (under Size section) or back to sticky
    function moveFooterInline(inline) {
      if (inline) {
        // Move footer into the body, right after sizeChartSection
        const target = sizeChartSection.parentNode;
        if (target && footer.parentNode !== target) {
          target.insertBefore(footer, sizeChartSection.nextSibling);
        }
        footer.classList.add('bx-footer-inline');
      } else {
        // Move footer back as the last child of dockRoot
        if (footer.parentNode !== dockRoot) {
          dockRoot.appendChild(footer);
        }
        footer.classList.remove('bx-footer-inline');
      }
    }

    const layoutBtn = document.createElement('button');
    layoutBtn.type = 'button';
    layoutBtn.className = 'bx-pin';
    function updateLayoutBtn() {
      if (currentLayout === 'minimized') {
        layoutBtn.textContent = '▭';
        layoutBtn.title = 'Minimized — click to restore';
      } else {
        layoutBtn.textContent = '⫢';
        layoutBtn.title = 'Sticky card — click to minimize';
      }
    }
    layoutBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      applyLayout(currentLayout === 'minimized' ? 'sticky-sidebar' : 'minimized');
    });
    header.insertBefore(layoutBtn, header.firstChild?.nextSibling || null);


    try {
      chrome.storage.local.get([DOCK_WIDTH_KEY, LAYOUT_KEY], (r) => {
        const w = Number(r?.[DOCK_WIDTH_KEY]);
        if (Number.isFinite(w) && w >= 260) dockRoot.style.width = `${Math.min(520, w)}px`;
        const saved = r?.[LAYOUT_KEY];
        // side-panel or any unknown value → treat as sticky-sidebar
        applyLayout(saved === 'minimized' ? 'minimized' : 'sticky-sidebar');
      });
    } catch (_) { updateLayoutBtn(); }
    const resizeHandle = document.createElement('div');
    resizeHandle.className = 'agent-import-dock-resize';
    resizeHandle.title = 'Drag to resize';
    let resizing = null;
    resizeHandle.addEventListener('pointerdown', (e) => {
      resizing = { startX: e.clientX, startW: dockRoot.offsetWidth };
      resizeHandle.setPointerCapture?.(e.pointerId);
      e.preventDefault();
    });
    resizeHandle.addEventListener('pointermove', (e) => {
      if (!resizing) return;
      const delta = resizing.startX - e.clientX;
      const w = Math.min(520, Math.max(260, resizing.startW + delta));
      dockRoot.style.width = `${w}px`;
    });
    resizeHandle.addEventListener('pointerup', () => {
      if (!resizing) return;
      try { chrome.storage.local.set({ [DOCK_WIDTH_KEY]: dockRoot.offsetWidth }); } catch (_) {}
      resizing = null;
    });
    dockRoot.prepend(resizeHandle);

    document.body.appendChild(dockRoot);
    document.body.appendChild(restoreTab);

    const WARN_ICON_SVG =
      '<svg class="agent-import-warnings-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
      '<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<path d="M12 9v4M12 17h.01" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
      '</svg>';

    function syncWarningsVisibility() {
      const hasContent = warningsHost.childElementCount > 0;
      warningsHost.hidden = !hasContent || optionsHost.hidden;
    }

    function renderWarnings(productData) {
      warningsHost.replaceChildren();
      const items = global.ImportSupplierWarnings?.getWarningItems?.(productData) || [];
      if (!items.length) {
        syncWarningsVisibility();
        return;
      }

      const strip = document.createElement('div');
      strip.className = 'agent-import-warnings';

      const iconWrap = document.createElement('span');
      iconWrap.className = 'agent-import-warnings-icon-wrap';
      iconWrap.innerHTML = WARN_ICON_SVG;
      strip.appendChild(iconWrap);

      const list = document.createElement('ul');
      list.className = 'agent-import-warnings-list';
      for (const item of items) {
        const li = document.createElement('li');
        li.dataset.warningId = item.id;
        li.textContent = item.line;
        list.appendChild(li);
      }
      strip.appendChild(list);
      warningsHost.appendChild(strip);
      syncWarningsVisibility();
    }

    function clearWarnings() {
      warningsHost.replaceChildren();
      warningsHost.hidden = true;
    }

    function insertPillIcon() {
      const iconHtml = opts.pillIconHtml?.() || '';
      if (iconHtml) pill.insertAdjacentHTML('afterbegin', iconHtml);
    }

    function insertPillCheck() {
      const check = document.createElement('span');
      check.className = 'pill-check';
      check.setAttribute('aria-hidden', 'true');
      check.textContent = '✓';
      pill.insertAdjacentElement('afterbegin', check);
    }

    pillIdleHtml();

    pill.addEventListener('click', () => opts.onImport?.());

    wrap.addEventListener('mouseenter', () => {
      if (pill.dataset.mode === 'known-imported') {
        wrap.classList.add('is-hover-reimport');
        labelSpan.textContent = 'Import Again?';
        return;
      }
      if (
        !dockState.extractReady ||
        wrap.classList.contains('is-ready') ||
        wrap.classList.contains('is-loading') ||
        wrap.classList.contains('is-success') ||
        pill.dataset.mode === 'review' ||
        pill.dataset.mode === 'imported'
      ) {
        return;
      }
      wrap.classList.add('is-hover-ready');
      labelSpan.textContent = 'READY';
    });

    wrap.addEventListener('mouseleave', () => {
      if (wrap.classList.contains('is-hover-reimport')) {
        wrap.classList.remove('is-hover-reimport');
        if (pill.dataset.mode === 'known-imported') {
          labelSpan.textContent = 'IMPORTED';
        }
        return;
      }
      if (!wrap.classList.contains('is-hover-ready')) return;
      wrap.classList.remove('is-hover-ready');
      if (pill.dataset.mode !== 'ready' && pill.dataset.mode !== 'imported') {
        labelSpan.textContent = idleLabelText;
      }
    });

    optionsHost.addEventListener('click', (e) => e.stopPropagation());
    toggleRow.addEventListener('click', (e) => e.stopPropagation());

    optionsPanel.classList.add('is-expanded');

    function ensureTagEditor(taxonomy) {
      if (tagEditor) {
        tagEditor.setTaxonomy(taxonomy);
        return tagEditor;
      }
      if (!global.ImportDockTags?.createTagSlotEditor) return null;
      tagEditor = global.ImportDockTags.createTagSlotEditor(tagsSlotHost, {
        taxonomy,
        tags: dockState.tags,
        onChange: (tags, meta) => {
          dockState.tags = tags;
          dockState.tagsInitialized = true;
          const bg = meta?.background || '';
          selectedBackgrounds = bg ? [bg] : [];
          void updateSizeChartVisibility();
          opts.onTagsChange?.(tags);
          // Load scene presets for the category path only (not the style tag).
          const path = meta?.category || (global.ImportDockTags.toFixedCategory?.(tags) || '');
          if (path) loadScenesForPath(path);
          else tagEditor?.setScenes?.([]);
          variantsSection?.renderVariants?.();
        }
      });
      const initialPath = global.ImportDockTags.toFixedCategory?.(dockState.tags) || '';
      if (initialPath) loadScenesForPath(initialPath);
      return tagEditor;
    }

    async function initTagEditor(classifierTags) {
      const taxonomy = await global.ImportDockTags?.loadTaxonomy?.();
      const editor = ensureTagEditor(taxonomy || []);
      if (editor && classifierTags?.length && !dockState.tagsInitialized) {
        editor.setTagsFromClassifier(classifierTags);
        dockState.tags = editor.getTags();
        dockState.tagsInitialized = true;
      }
    }

    toggleInput.addEventListener('change', () => {
      dockState.generateImages = toggleInput.checked;
      persistGenerateImages(toggleInput.checked);
      // aspect row removed — shape control is always visible
      opts.onToggleChange?.(toggleInput.checked);
    });

    // googleMode is always 'simple' — no toggle needed

    function setToggleChecked(checked) {
      dockState.generateImages = !!checked;
      toggleInput.checked = !!checked;
      // aspect row removed — shape control is always visible
    }

    function setGoogleMode(_mode) {
      // Always simple — toggle removed
      dockState.googleMode = 'simple';
    }

    function resolveEffectiveTags() {
      const editorTags = tagEditor?.getTags?.();
      const base = editorTags?.length ? editorTags : dockState.tags;
      return inferTagsFromProduct(dockState.productData, base);
    }

    function getAllSizeChartPickOptions() {
      const seen = new Set();
      const out = [];
      const add = (opt) => {
        const key = normalizeImageUrl(opt.url);
        if (!key || seen.has(key)) return;
        seen.add(key);
        out.push(opt);
      };
      dockState.sizeChartOptions.forEach(add);
      descriptionImageOptions(dockState.productData).forEach(add);
      return out;
    }

    function isPastedSizeChartActive() {
      return dockState.sizeChartMode !== 'none' && isDataImageUrl(dockState.pastedSizeChartDataUrl);
    }

    function selectSizeChartOption(opt) {
      dockState.pastedSizeChartDataUrl = null;
      if (
        dockState.sizeChartMode !== 'none' &&
        dockState.sizeChartImageIndex === opt.index &&
        normalizeImageUrl(dockState.manualPickUrl || '') === normalizeImageUrl(opt.url)
      ) {
        dockState.sizeChartImageIndex = null;
        dockState.manualPickUrl = null;
        dockState.sizeChartMode = 'detected';
      } else {
        dockState.sizeChartImageIndex = opt.index;
        dockState.manualPickUrl = opt.url;
        dockState.sizeChartMode = 'detected';
        opts.onSizeChartPick?.(opt.index);
      }
      renderSizeChartThumbs();
      if (sizeChartModalEl && !sizeChartModalEl.hidden) renderSizeChartModalGrid();
    }

    function setSizeChartSkipped(skipped) {
      if (skipped) {
        dockState.sizeChartMode = 'none';
        dockState.sizeChartImageIndex = null;
        dockState.manualPickUrl = null;
      } else {
        dockState.sizeChartMode = 'detected';
      }
      renderSizeChartThumbs();
      if (sizeChartModalEl && !sizeChartModalEl.hidden) renderSizeChartModalGrid();
    }

    function hideSizeChartModal() {
      if (!sizeChartModalEl) return;
      sizeChartModalEl.hidden = true;
    }

    function renderSizeChartModalGrid() {
      if (!sizeChartModalEl) return;
      const gridHost = sizeChartModalEl.querySelector('.agent-import-size-chart-modal-grid');
      const skipInput = sizeChartModalEl.querySelector('.agent-import-size-chart-modal-skip-input');
      const titleEl = sizeChartModalEl.querySelector('.agent-import-size-chart-modal-title');
      if (!gridHost) return;
      gridHost.replaceChildren();
      const imgOpts = getAllSizeChartPickOptions();
      if (titleEl) {
        const pasted = isDataImageUrl(dockState.pastedSizeChartDataUrl) ? 1 : 0;
        const count = imgOpts.length + pasted;
        titleEl.textContent = count
          ? `Choose size chart image · ${count}`
          : 'Choose size chart image';
      }
      if (isDataImageUrl(dockState.pastedSizeChartDataUrl)) {
        const pastedBtn = document.createElement('button');
        pastedBtn.type = 'button';
        pastedBtn.className = 'agent-import-size-chart-modal-item is-pasted';
        if (isPastedSizeChartActive()) pastedBtn.classList.add('is-selected');
        const pastedImg = document.createElement('img');
        pastedImg.alt = 'Pasted size chart';
        pastedImg.src = dockState.pastedSizeChartDataUrl;
        pastedBtn.appendChild(pastedImg);
        pastedBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          dockState.sizeChartMode = 'detected';
          dockState.sizeChartImageIndex = null;
          dockState.manualPickUrl = null;
          renderSizeChartThumbs();
          renderSizeChartModalGrid();
        });
        gridHost.appendChild(pastedBtn);
      }
      imgOpts.forEach((opt) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'agent-import-size-chart-modal-item';
        if (
          dockState.sizeChartMode !== 'none' &&
          dockState.sizeChartImageIndex === opt.index
        ) {
          btn.classList.add('is-selected');
        }
        const img = document.createElement('img');
        img.alt = '';
        setThumbImageSrc(img, opt.url);
        btn.appendChild(img);
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          selectSizeChartOption(opt);
        });
        gridHost.appendChild(btn);
      });
      if (skipInput) {
        skipInput.checked = dockState.sizeChartMode === 'none';
      }
    }

    function showSizeChartModal() {
      if (!sizeChartModalEl) {
        sizeChartModalEl = document.createElement('div');
        sizeChartModalEl.className = 'agent-import-size-chart-modal';
        sizeChartModalEl.hidden = true;
        sizeChartModalEl.innerHTML = `
          <div class="agent-import-size-chart-modal-backdrop" data-close="1"></div>
          <div class="agent-import-size-chart-modal-panel" role="dialog" aria-label="Size chart images">
            <div class="agent-import-size-chart-modal-title">Choose size chart image</div>
            <div class="agent-import-size-chart-modal-grid"></div>
            <label class="agent-import-size-chart-modal-skip">
              <input type="checkbox" class="agent-import-size-chart-modal-skip-input" />
              <span>No size chart for this product</span>
            </label>
          </div>`;
        document.body.appendChild(sizeChartModalEl);
        sizeChartModalEl.querySelector('[data-close]')?.addEventListener('click', hideSizeChartModal);
        const skipInput = sizeChartModalEl.querySelector('.agent-import-size-chart-modal-skip-input');
        skipInput?.addEventListener('change', () => {
          setSizeChartSkipped(!!skipInput.checked);
        });
        document.addEventListener('keydown', (e) => {
          if (e.key === 'Escape' && sizeChartModalEl && !sizeChartModalEl.hidden) hideSizeChartModal();
        });
      }
      renderSizeChartModalGrid();
      sizeChartModalEl.hidden = false;
    }

    sizeChartExpandBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      showSizeChartModal();
    });

    function applyPastedSizeChart(dataUrl) {
      if (!isDataImageUrl(dataUrl)) return;
      dockState.pastedSizeChartDataUrl = dataUrl;
      dockState.manualPickUrl = null;
      dockState.sizeChartImageIndex = null;
      dockState.sizeChartMode = 'detected';
      if (dockState.minimized) setMinimized(false);
      setExpanded(true);
      sizeChartEmpty.hidden = true;
      renderSizeChartThumbs();
      if (sizeChartModalEl && !sizeChartModalEl.hidden) renderSizeChartModalGrid();
    }

    async function acceptSizeChartFile(file) {
      if (!isImageFile(file)) return;
      try {
        const dataUrl = await fileToSizeChartDataUrl(file);
        applyPastedSizeChart(dataUrl);
      } catch (_) {}
    }

    function pasteEventTargetsText(e) {
      const target = e.target instanceof Element ? e.target : e.target?.parentElement;
      return !!target?.closest?.('input, textarea, [contenteditable="true"]');
    }

    function pasteShouldSetSizeChart(e) {
      if (sizeChartSection.hidden) return false;
      if (pasteEventTargetsText(e)) return false;
      if (sizeChartSection.contains(e.target)) return true;
      if (sizeChartModalEl && !sizeChartModalEl.hidden && sizeChartModalEl.contains(e.target)) return true;
      if (sizeChartSection.matches(':hover')) return true;
      const active = document.activeElement;
      if (active && (sizeChartSection.contains(active) || active === sizeChartSection)) return true;
      return dockRoot.contains(e.target);
    }

    sizeChartSection.addEventListener('dragover', (e) => {
      if (sizeChartSection.hidden) return;
      const types = e.dataTransfer?.types ? Array.from(e.dataTransfer.types) : [];
      if (!types.includes('Files') && !imageFileFromDataTransfer(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      sizeChartSection.classList.add('is-dragover');
    });
    sizeChartSection.addEventListener('dragleave', () => {
      sizeChartSection.classList.remove('is-dragover');
    });
    sizeChartSection.addEventListener('drop', (e) => {
      sizeChartSection.classList.remove('is-dragover');
      if (sizeChartSection.hidden) return;
      const file = imageFileFromDataTransfer(e.dataTransfer);
      if (!file) return;
      e.preventDefault();
      e.stopPropagation();
      void acceptSizeChartFile(file);
    });
    document.addEventListener('paste', (e) => {
      const file = imageFileFromDataTransfer(e.clipboardData);
      if (!file || !pasteShouldSetSizeChart(e)) return;
      e.preventDefault();
      e.stopPropagation();
      void acceptSizeChartFile(file);
    }, true);

    function hideSizeChartPicker() {
      if (sizeChartPickerEl) {
        sizeChartPickerEl.hidden = true;
        sizeChartPickerEl.replaceChildren();
      }
    }

    function ensureSizeChartPicker() {
      if (sizeChartPickerEl) return sizeChartPickerEl;
      sizeChartPickerEl = document.createElement('div');
      sizeChartPickerEl.className = 'agent-import-size-chart-picker';
      sizeChartPickerEl.hidden = true;
      document.body.appendChild(sizeChartPickerEl);
      document.addEventListener('mousedown', (e) => {
        if (
          sizeChartPickerEl &&
          !sizeChartPickerEl.hidden &&
          !sizeChartPickerEl.contains(e.target) &&
          !e.target.closest('.agent-import-size-chart-add')
        ) {
          hideSizeChartPicker();
        }
      });
      return sizeChartPickerEl;
    }

    function isDescImagesLoading() {
      const pd = dockState.productData;
      const descCount = pd?.descriptionImages?.length || 0;
      return (
        dockState.descImagesPending ||
        (pd?.partialReason === 'incomplete' && descCount < MIN_DESC_IMAGES)
      );
    }

    function showSizeChartPicker(anchorEl) {
      const picker = ensureSizeChartPicker();
      const imgOpts = descriptionImageOptions(dockState.productData);
      picker.replaceChildren();
      const rect = anchorEl.getBoundingClientRect();
      picker.style.top = `${rect.bottom + 6}px`;
      picker.style.left = `${Math.max(8, rect.right - 220)}px`;
      if (!imgOpts.length) {
        const msg = document.createElement('div');
        msg.className = 'agent-import-size-chart-picker-empty';
        msg.textContent = isDescImagesLoading()
          ? 'Loading description images…'
          : 'No description images yet. Open the product 详情 tab.';
        picker.appendChild(msg);
        picker.hidden = false;
        return;
      }
      imgOpts.forEach((opt) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'agent-import-size-chart-picker-item';
        if (dockState.sizeChartImageIndex === opt.index) {
          btn.classList.add('is-selected');
        }
        const img = document.createElement('img');
        img.alt = '';
        setThumbImageSrc(img, opt.url);
        btn.appendChild(img);
        btn.addEventListener('mousedown', (e) => {
          e.preventDefault();
          e.stopPropagation();
          selectSizeChartOption(opt);
          hideSizeChartPicker();
        });
        picker.appendChild(btn);
      });
      picker.hidden = false;
    }

    async function refreshSizeChartOptions() {
      if (!dockState.productData) {
        dockState.sizeChartOptions = [];
        dockState.sizeChartMode = 'detected';
        return;
      }

      const gen = ++sizeChartResolveGen;
      const loading = isDescImagesLoading();
      sizeChartLoading.hidden = !loading;
      sizeChartEmpty.hidden = true;
      sizeChartThumbs.replaceChildren();

      const state = await resolveSizeChartState(dockState.productData, dockState.previewCtx);
      if (gen !== sizeChartResolveGen) return;

      dockState.sizeChartOptions = state.options;
      if (dockState.sizeChartMode !== 'none') {
        dockState.sizeChartMode = state.mode;
      }

      const stillLoading = isDescImagesLoading();
      const descCount = dockState.productData?.descriptionImages?.length || 0;
      const exhausted = !stillLoading && descCount === 0 && state.options.length === 0;

      sizeChartLoading.hidden = !stillLoading;
      sizeChartEmpty.hidden = !exhausted || isDataImageUrl(dockState.pastedSizeChartDataUrl);
      if (exhausted) {
        sizeChartEmpty.textContent = 'No description images yet. Paste or drop a size chart.';
      }

      if (isPastedSizeChartActive()) {
        dockState.sizeChartImageIndex = null;
        dockState.manualPickUrl = null;
      } else if (dockState.sizeChartMode !== 'none' && dockState.manualPickUrl) {
        const match = getAllSizeChartPickOptions().find(
          (o) => normalizeImageUrl(o.url) === normalizeImageUrl(dockState.manualPickUrl)
        );
        if (match) dockState.sizeChartImageIndex = match.index;
      } else if (
        state.autoIndex != null &&
        dockState.sizeChartImageIndex == null &&
        dockState.sizeChartMode !== 'none'
      ) {
        dockState.sizeChartImageIndex = state.autoIndex;
        const match = state.options.find((o) => o.index === state.autoIndex);
        if (match) dockState.manualPickUrl = match.url;
      }
    }

    function renderSizeChartThumbs() {
      sizeChartThumbs.replaceChildren();
      const optsList = dockState.sizeChartOptions.slice(0, 5);
      const descCount = dockState.productData?.descriptionImages?.length || 0;

      const renderThumb = (opt) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'agent-import-size-chart-thumb';
        if (dockState.sizeChartImageIndex === opt.index) {
          btn.classList.add('is-selected');
        }
        const img = document.createElement('img');
        img.alt = '';
        setThumbImageSrc(img, opt.url);
        btn.appendChild(img);
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          selectSizeChartOption(opt);
        });
        sizeChartThumbs.appendChild(btn);
      };

      if (isDataImageUrl(dockState.pastedSizeChartDataUrl)) {
        const pastedBtn = document.createElement('button');
        pastedBtn.type = 'button';
        pastedBtn.className = 'agent-import-size-chart-thumb is-pasted';
        pastedBtn.title = isPastedSizeChartActive()
          ? 'Pasted size chart. Click to remove.'
          : 'Use pasted size chart';
        if (isPastedSizeChartActive()) pastedBtn.classList.add('is-selected');
        const pastedImg = document.createElement('img');
        pastedImg.alt = 'Pasted size chart';
        pastedImg.src = dockState.pastedSizeChartDataUrl;
        pastedBtn.appendChild(pastedImg);
        pastedBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (isPastedSizeChartActive()) {
            dockState.pastedSizeChartDataUrl = null;
          } else {
            dockState.sizeChartMode = 'detected';
            dockState.sizeChartImageIndex = null;
            dockState.manualPickUrl = null;
          }
          renderSizeChartThumbs();
          if (sizeChartModalEl && !sizeChartModalEl.hidden) renderSizeChartModalGrid();
        });
        sizeChartThumbs.appendChild(pastedBtn);
      }

      optsList.forEach(renderThumb);

      const manualUrl = dockState.manualPickUrl;
      const inList = manualUrl && optsList.some(
        (o) => normalizeImageUrl(o.url) === normalizeImageUrl(manualUrl)
      );
      if (manualUrl && !inList && dockState.sizeChartImageIndex != null) {
        renderThumb({ url: manualUrl, index: dockState.sizeChartImageIndex });
      }

      const loading = isDescImagesLoading();
      const exhausted = !loading && descCount === 0;

      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'agent-import-size-chart-thumb agent-import-size-chart-add';
      addBtn.setAttribute('aria-label', 'Choose from description images');
      addBtn.textContent = '+';
      if (exhausted) {
        addBtn.classList.add('is-disabled');
        addBtn.disabled = true;
        addBtn.title = 'Open the 详情 tab or wait for images to load';
      } else {
        addBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          showSizeChartPicker(addBtn);
        });
      }
      sizeChartThumbs.appendChild(addBtn);
    }

    async function updateSizeChartVisibility() {
      const effectiveTags = resolveEffectiveTags();
      if (!dockState.tags.length && effectiveTags.length) {
        dockState.tags = effectiveTags;
      }

      const clothing = isClothingTags(effectiveTags);
      if (!clothing) {
        sizeChartSection.hidden = true;
        hideSizeChartPicker();
        return;
      }

      sizeChartSection.hidden = false;
      await refreshSizeChartOptions();
      renderSizeChartThumbs();
    }

    function flashSizeChartSection() {
      setExpanded(true);
      sizeChartSection.classList.add('is-flash');
      clearTimeout(flashTimeout);
      flashTimeout = setTimeout(() => {
        sizeChartSection.classList.remove('is-flash');
      }, 1800);
    }

    function validateImportReady() {
      if (dockState.sizeChartMode === 'none') return { ok: true };
      if (isPastedSizeChartActive()) return { ok: true };
      const clothing = isClothingTags(resolveEffectiveTags());
      const descCount = dockState.productData?.descriptionImages?.length || 0;
      const canPick = dockState.sizeChartOptions.length >= 1 || descCount >= 1;
      if (clothing && canPick && dockState.sizeChartImageIndex == null) {
        return { ok: false, flashSizeChart: true };
      }
      return { ok: true };
    }

    function setPillLabel(text) {
      labelSpan.textContent = text;
    }

    function pillIdleHtml() {
      pill.replaceChildren();
      insertPillIcon();
      pill.appendChild(labelSpan);
      idleLabelText = 'BRANDR IMPORT';
      labelSpan.textContent = idleLabelText;
    }

    function pillReviewHtml() {
      pill.replaceChildren();
      insertPillIcon();
      pill.appendChild(labelSpan);
      labelSpan.textContent = 'REVIEW';
    }

    function setPillState(mode) {
      wrap.classList.remove('is-loading', 'is-success', 'is-error', 'is-ready', 'is-hover-ready');
      if (mode === 'loading') {
        wrap.classList.add('is-loading');
        pill.disabled = true;
      } else if (mode === 'success') {
        wrap.classList.add('is-success');
        pill.disabled = true;
      } else if (mode === 'error') {
        wrap.classList.add('is-error');
        pill.disabled = false;
      } else {
        pill.disabled = false;
      }
    }

    function restoreActionablePill() {
      dockState.knownImported = false;
      wrap.classList.remove(
        'is-known-imported',
        'is-hover-reimport',
        'is-success',
        'is-loading',
        'is-imported-pop'
      );
      pill.disabled = false;
      optionsHost.hidden = false;
      syncWarningsVisibility();
      if (dockState.extractReady) setPillReadyMode();
      else setPillIdleMode();
    }

    function setPillReadyMode() {
      if (dockState.knownImported) return;
      optionsHost.hidden = false;
      syncWarningsVisibility();
      wrap.classList.remove('is-loading', 'is-success', 'is-error', 'is-hover-ready');
      wrap.classList.add('is-ready');
      pill.classList.remove('is-review');
      pill.disabled = false;
      pill.dataset.mode = 'ready';
      pill.replaceChildren();
      insertPillIcon();
      pill.appendChild(labelSpan);
      labelSpan.textContent = 'READY';
    }

    function setPillReviewMode() {
      optionsHost.hidden = false;
      syncWarningsVisibility();
      wrap.classList.remove('is-loading', 'is-success', 'is-error', 'is-ready');
      pill.classList.add('is-review');
      pill.disabled = false;
      pill.dataset.mode = 'review';
      pillReviewHtml();
    }

    function setPillIdleMode() {
      if (dockState.knownImported) {
        setPillKnownImportedMode();
        return;
      }
      optionsHost.hidden = false;
      syncWarningsVisibility();
      wrap.classList.remove('is-loading', 'is-success', 'is-error', 'is-ready', 'is-hover-ready');
      pill.classList.remove('is-review');
      pill.disabled = false;
      pill.dataset.mode = '';
      pillIdleHtml();
    }

    function setPillImportedMode() {
      optionsHost.hidden = true;
      syncWarningsVisibility();
      wrap.classList.remove('is-loading', 'is-error', 'is-ready', 'is-hover-ready', 'is-known-imported', 'is-hover-reimport');
      wrap.classList.add('is-success');
      pill.classList.remove('is-review');
      pill.disabled = false; // allow re-import
      pill.dataset.mode = 'imported';
      pill.replaceChildren();
      insertPillCheck();
      pill.appendChild(labelSpan);
      const now = new Date();
      const time = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      labelSpan.textContent = `Imported ✓ ${time}`;
      wrap.classList.add('is-imported-pop');
      setTimeout(() => wrap.classList.remove('is-imported-pop'), 600);
    }

    function setPillKnownImportedMode(storeLabel) {
      dockState.knownImported = true;
      optionsHost.hidden = false;
      syncWarningsVisibility();
      wrap.classList.remove('is-loading', 'is-error', 'is-ready', 'is-hover-ready', 'is-success', 'is-hover-reimport');
      wrap.classList.add('is-known-imported');
      pill.classList.remove('is-review');
      pill.disabled = false;
      pill.dataset.mode = 'known-imported';
      pill.replaceChildren();
      insertPillCheck();
      pill.appendChild(labelSpan);
      // Show "Pushed ✓" if pushed to Shopify, otherwise "Imported ✓"
      const pushed = (dockState.pushedStores || []).length > 0;
      if (pushed) {
        labelSpan.textContent = storeLabel ? `Pushed ✓ ${storeLabel}` : 'Pushed ✓';
      } else {
        labelSpan.textContent = storeLabel ? `Imported ✓ ${storeLabel}` : 'Imported ✓';
      }
    }

    function clearKnownImportedMode() {
      const mode = pill.dataset.mode;
      dockState.knownImported = false;
      wrap.classList.remove('is-known-imported', 'is-hover-reimport');
      if (mode === 'known-imported' || mode === 'imported') {
        restoreActionablePill();
      }
    }

    function setExtractReady(ready) {
      dockState.extractReady = !!ready;
      wrap.classList.toggle('is-extract-ready', dockState.extractReady);
      if (!ready) wrap.classList.remove('is-hover-ready');
      if (ready && dockState.productData) renderWarnings(dockState.productData);
    }

    function setLoadingLabel(text) {
      optionsHost.hidden = false;
      syncWarningsVisibility();
      pill.replaceChildren();
      insertPillIcon();
      pill.appendChild(labelSpan);
      labelSpan.textContent = text;
    }

    function notifyDescriptionImagesUpdated(productData) {
      if (!productData) return;
      if (dockState.productData) {
        dockState.productData = {
          ...dockState.productData,
          descriptionImages:
            productData.descriptionImages || dockState.productData.descriptionImages,
          images: productData.images || dockState.productData.images
        };
      } else {
        dockState.productData = productData;
      }
      void updateSizeChartVisibility();
    }

    function notifyProductReady(productData) {
      if (!productData) return;
      dockState.imageAspectRatio = '';
      dockState.photoShape = '';
      dockState.photoShapeLocked = false;
      syncShapeButtons();
      dockState.productData = productData;
      const inferred = inferTagsFromProduct(productData, dockState.tags);
      if (!dockState.tagsInitialized && inferred.length) {
        dockState.tags = inferred;
      }
      void initTagEditor(dockState.tags);
      if (variantsSection && productData.shopifyOptions?.length) {
        variantsSection.setProductData(productData);
      }
      renderWarnings(productData);
      void updateSizeChartVisibility();
    }

    async function updateContext(ctx) {
      const c = ctx || {};
      if (c.imagePool) dockState.previewCtx.imagePool = c.imagePool;
      if (Array.isArray(c.sizeChartOptions)) {
        dockState.previewCtx.sizeChartOptions = c.sizeChartOptions;
      }
      if (c.sizeChartImageIndex != null) {
        dockState.previewCtx.sizeChartImageIndex = c.sizeChartImageIndex;
      }
      if (Array.isArray(c.tags)) {
        dockState.tags = c.tags;
        if (!dockState.tagsInitialized) {
          await initTagEditor(c.tags);
        }
      }
      if (c.sizeChartImageIndex != null && dockState.sizeChartImageIndex == null) {
        dockState.sizeChartImageIndex = c.sizeChartImageIndex;
        const match = (c.sizeChartOptions || dockState.sizeChartOptions || []).find(
          (o) => o.index === c.sizeChartImageIndex
        );
        if (match?.url) dockState.manualPickUrl = match.url;
      }
      // Keywords field stays empty by default — user types if they want hints
      // (auto-fill removed per A6)
      await updateSizeChartVisibility();
    }

    function setDescImagesPending(pending) {
      dockState.descImagesPending = !!pending;
      void updateSizeChartVisibility();
    }

    function clearContext() {
      sizeChartResolveGen += 1;
      dockState.tags = [];
      dockState.tagsInitialized = false;
      keywordsInput.value = '';
      setExpanded(false);
      variantsSection?.clear();
      clearWarnings();
      dockState.sizeChartOptions = [];
      dockState.sizeChartImageIndex = null;
      dockState.sizeChartMode = 'detected';
      dockState.manualPickUrl = null;
      dockState.pastedSizeChartDataUrl = null;
      dockState.productData = null;
      dockState.previewCtx = {};
      dockState.descImagesPending = false;
      dockState.extractReady = false;
      dockState.knownImported = false;
      dockState.imageAspectRatio = '';
      dockState.photoShape = '';
      dockState.photoShapeLocked = false;
      syncShapeButtons();
      wrap.classList.remove('is-extract-ready', 'is-hover-ready', 'is-known-imported', 'is-hover-reimport');
      sizeChartSection.hidden = true;
      sizeChartThumbs.replaceChildren();
      sizeChartLoading.hidden = true;
      sizeChartEmpty.hidden = true;
      hideSizeChartPicker();
      hideSizeChartModal();
      if (tagEditor) {
        tagEditor.setTagsFromClassifier([]);
      }
    }

    readGenerateImagesPreference().then((val) => {
      setToggleChecked(val);
      void global.ImportDockTags?.loadTaxonomy?.();
    });
    readGoogleModePreference().then((val) => {
      setGoogleMode(val);
    });
    syncShapeButtons();

    optionsHost.addEventListener('mouseenter', () => {
      void global.ImportDockTags?.loadTaxonomy?.();
    }, { once: true });

    return {
      host: dockRoot,
      optionsHost,
      wrap,
      pill,
      getGenerateImages: () => dockState.generateImages,
      getGoogleMode: () => dockState.googleMode,
      getImageAspectRatio: () => dockState.imageAspectRatio,
      getInstructions: () => dockState.instructions.trim(),
      getTags: () => tagEditor?.getTags?.() || dockState.tags,
      getTitleKeywords: () => parseKeywords(),
      getVariantEdits: () =>
        variantsSection?.getVariantEdits?.() || { excludedValueIds: [], renames: {}, imageOverrides: {} },
      getSizeShiftDown2: () => !!variantsSection?.getSizeShiftDown2?.(),
      getSizeShiftDown1: () => !!variantsSection?.getSizeShiftDown1?.(),
      getSizeShiftDown3: () => !!variantsSection?.getSizeShiftDown3?.(),
      getShoeEuRange: () => variantsSection?.getShoeEuRange?.() || null,
      getSizeChartImageIndex: () => {
        if (dockState.sizeChartMode === 'none') return null;
        if (isPastedSizeChartActive()) return null;
        if (dockState.manualPickUrl) {
          const match = getAllSizeChartPickOptions().find(
            (o) => normalizeImageUrl(o.url) === normalizeImageUrl(dockState.manualPickUrl)
          );
          if (match) return match.index;
        }
        return dockState.sizeChartImageIndex;
      },
      getSizeChartImageUrl: () => {
        if (dockState.sizeChartMode === 'none') return null;
        if (isPastedSizeChartActive()) return dockState.pastedSizeChartDataUrl;
        if (dockState.manualPickUrl) return dockState.manualPickUrl;
        const idx = dockState.sizeChartImageIndex;
        if (idx == null) return null;
        const match = getAllSizeChartPickOptions().find((o) => o.index === idx);
        return match?.url || null;
      },
      getSizeChartSkipped: () => dockState.sizeChartMode === 'none',
      getStoreId: () => activeDockStoreId,
      getSelectedStores: () => selectedStoreIds.slice(),
      getBackgrounds: () => {
        const bg = tagEditor?.getLabels?.()?.background;
        if (bg) return [bg];
        return selectedBackgrounds.slice();
      },
      getUniqueImagesPerStore: () => uniqueImagesInput.checked,
      getPhotoShape: () => dockState.photoShape || null,
      isPhotoShapeLocked: () => !!dockState.photoShapeLocked,
      resetPillForStoreSwitch: restoreActionablePill,
      setExtractReady,
      setToggleChecked,
      setGoogleMode,
      setPillState,
      setPillReadyMode,
      setPillReviewMode,
      setPillIdleMode,
      setPillImportedMode,
      setPillKnownImportedMode,
      setOfferStatus,
      clearKnownImportedMode,
      setLoadingLabel,
      setPillLabel,
      updateContext,
      clearContext,
      notifyProductReady,
      notifyDescriptionImagesUpdated,
      setDescImagesPending,
      validateImportReady,
      flashSizeChartSection
    };
  }

  global.ImportDock = {
    createImportDock,
    readGenerateImagesPreference,
    persistGenerateImages,
    readGoogleModePreference,
    persistGoogleMode
  };
})(typeof window !== 'undefined' ? window : global);
