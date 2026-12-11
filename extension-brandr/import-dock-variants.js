/**
 * BRANDR Import Dock — variants section.
 * Stacked hierarchy: color rows (36px thumb + name + include icon) and
 * chip rows for the remaining options (tap chip to exclude).
 *
 * Interactions:
 *  - include/exclude ONLY via the checkbox icon (never the row)
 *  - click the name to rename inline (names are pre-cleaned like the app)
 *  - Tab while renaming jumps to the next color name (Shift+Tab for previous)
 *  - click Low · N to highlight which sizes are low for that color (click again to clear)
 *  - click the thumbnail to open a minimal gallery and swap/add the image sent to AI
 *
 * Edits contract (consumed by AgentPayload.applyVariantEdits):
 *   getVariantEdits() → {
 *     excludedValueIds: string[],
 *     renames: { [valueId]: newName },
 *     imageOverrides: { [valueId]: imageUrl }
 *   }
 */
(function (global) {
  'use strict';

  function isColorOptionName(name) {
    return /color|colour|颜色|色系/i.test(String(name || ''));
  }

  function isSizeOptionName(name) {
    if (global.VariantNormalize1688?.isSizeProp?.(name)) return true;
    // D4: match option names that contain size-related terms (not exact only)
    return /size|尺码|尺寸|码数|身高|体重/i.test(String(name || ''));
  }

  /** Apparel ladder for “2 down” remaps (M→XS … 5XL→3XL). */
  const APPAREL_SIZE_LADDER = [
    'XXXS',
    'XXS',
    'XS',
    'S',
    'M',
    'L',
    'XL',
    'XXL',
    'XXXL',
    '4XL',
    '5XL',
    '6XL',
    '7XL',
    '8XL'
  ];

  const APPAREL_SIZE_ALIASES = {
    '2XL': 'XXL',
    '3XL': 'XXXL',
    'XXXXL': '4XL',
    '2X': 'XXL',
    '3X': 'XXXL',
    '4X': '4XL',
    '5X': '5XL',
    '6X': '6XL',
    '7X': '7XL',
    '8X': '8XL'
  };

  function normalizeApparelSizeKey(raw) {
    const key = String(raw || '')
      .trim()
      .toUpperCase()
      .replace(/\s+/g, '');
    if (!key) return '';
    return APPAREL_SIZE_ALIASES[key] || key;
  }

  /** Shift letter size one step down; XXXL output becomes 3XL. */
  function shiftApparelSizeDown1(raw) {
    const key = normalizeApparelSizeKey(raw);
    const idx = APPAREL_SIZE_LADDER.indexOf(key);
    if (idx < 1) return null;
    let out = APPAREL_SIZE_LADDER[idx - 1];
    if (out === 'XXXL') out = '3XL';
    return out;
  }

  /** Shift letter size two steps down; XXXL output becomes 3XL. */
  function shiftApparelSizeDown2(raw) {
    const key = normalizeApparelSizeKey(raw);
    const idx = APPAREL_SIZE_LADDER.indexOf(key);
    if (idx < 2) return null;
    let out = APPAREL_SIZE_LADDER[idx - 2];
    if (out === 'XXXL') out = '3XL';
    return out;
  }

  function shiftApparelSizeDown3(raw) {
    const key = normalizeApparelSizeKey(raw);
    const idx = APPAREL_SIZE_LADDER.indexOf(key);
    if (idx < 3) return null;
    let out = APPAREL_SIZE_LADDER[idx - 3];
    if (out === 'XXXL') out = '3XL';
    return out;
  }

  const ShoeEu = () => global.ShoeEuParse || null;

  function isShoeSizeOption(opt, tags) {
    if (!opt || !isSizeOptionName(opt.name)) return false;
    const api = ShoeEu();
    if (!api) return false;
    return api.shouldUseShoeEuUi(tags || [], opt.values);
  }

  function setThumbImageSrc(img, url) {
    if (global.ExtensionImageSrc?.setExtensionImageSrc) {
      global.ExtensionImageSrc.setExtensionImageSrc(img, url);
    } else {
      img.src = String(url || '').trim();
    }
  }

  function titleCase(s) {
    return String(s || '')
      .toLowerCase()
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }

  /**
   * Clean a raw variant SIZE name:
   * - Strip "recommended weight <range>kg" and similar suffixes.
   * - Strip standalone weight annotations like "35-50kg", "62.5-70jin".
   * - Strip Chinese characters.
   * - Strip parenthetical remarks.
   * - Uppercase the result.
   *
   * Examples:
   *   "M recommended weight 35-50kg"      → "M"
   *   "Xl recommended weight 62.5-70kg"   → "XL"
   *   "2xl recommended weight 70-77.5kg"  → "2XL"
   */
  function cleanSizeName(raw) {
    let s = String(raw || '').trim();
    if (!s) return s;
    // Strip fullwidth parenthetical blocks e.g. （建议体重60-70kg）
    s = s.replace(/\s*（[^）]*）/g, '');
    // D5: strip "recommended <value> lbs/lb/pounds/cm/height/身高"-style annotations
    s = s.replace(/\s*recommended\s+[\d.,\s\-–—~/～lbspcmheight身高体重千克斤]+/gi, '');
    // Strip "recommended weight <numbers>kg/jin/…"
    s = s.replace(/\s*recommended\s+weight\s+[\d.,\s\-–—~/～kgjin斤千克]+/gi, '');
    // Strip weight/height annotations: "155 lbs", "170cm", etc.
    s = s.replace(/\s*[\d.,]+\s*(lbs?|pounds?|cm|height|身高|体重)\b/gi, '');
    // Strip weight ranges with units: " 35-50kg", "60-70kg"
    s = s.replace(/\s*[\d.,]+\s*[-–—~/～至]\s*[\d.,]+\s*(kg|jin|斤|千克|g|lbs?|cm)\b/gi, '');
    // Strip lone weight values: " 50kg"
    s = s.replace(/\s*[\d.,]+\s*(kg|jin|斤|千克)\b/gi, '');
    // Strip Chinese characters (CJK ranges)
    s = s.replace(/[\u2e80-\u2eff\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/g, '');
    // Strip ASCII parenthetical remarks
    s = s.replace(/\s*\([^)]*\)/g, '');
    s = s.trim().replace(/\s+/g, ' ').toUpperCase();
    return s || String(raw || '').trim().toUpperCase();
  }

  /**
   * Clean a raw variant color name the way the app displays it:
   * strip model/style codes ("F503", "8817#", "K88-2"), collapse
   * whitespace, map to canonical colors via VariantNormalize1688 when
   * possible, and title-case the result.
   */
  function cleanVariantName(raw) {
    let s = String(raw || '').trim();
    if (!s) return s;

    // Drop tokens that look like model/style codes (contain digits mixed
    // with letters/#/-, or are pure long digit runs) — but never drop
    // everything.
    const tokens = s.split(/\s+/);
    const kept = tokens.filter(
      (t) => !/^[#\w-]*\d{2,}[#\w-]*$/.test(t) || /^(one|two)$/i.test(t)
    );
    if (kept.length) s = kept.join(' ');

    s = s.replace(/^[\s\-–—_/#.]+|[\s\-–—_/#.]+$/g, '').replace(/\s+/g, ' ');
    if (!s) s = String(raw || '').trim();

    const normalizeColor = global.VariantNormalize1688?.normalizeColor;
    if (normalizeColor) {
      const mapped = normalizeColor(s);
      if (mapped) s = mapped;
    }
    return titleCase(s);
  }

  function normalizeImageUrl(url) {
    return String(url || '')
      .trim()
      .replace(/^https?:\/\//i, '')
      .replace(/\/+$/, '')
      .toLowerCase();
  }

  function createVariantsSection(host, callbacks) {
    const cbs = callbacks || {};

    const state = {
      options: [],            // [{id, name, isColor, values:[{id, value, original, imageUrl, originalImageUrl, suspect}]}]
      combos: [],             // raw variantCombinations
      imagePool: [],          // candidate urls for the swap gallery
      excluded: new Set(),    // valueId strings
      renames: new Map(),     // valueId → newName (vs cleaned display name)
      imageOverrides: new Map(), // valueId → url
      sizeShiftDown1: false,
      sizeShiftDown1Ids: new Set(), // valueIds remapped by the 1↓ toggle
      sizeShiftDown2: false,
      sizeShiftDown2Ids: new Set(), // valueIds remapped by the 2↓ toggle
      sizeShiftDown3: false,
      sizeShiftDown3Ids: new Set(),
      /** User dragged color rows — export colorValueOrder for first-variant image gen. */
      colorOrderDirty: false,
      /** Color valueId whose low-stock SKUs are highlighted on size chips. */
      lowStockFocusColorId: null,
      /** EU integers selected in shoe picker (35–47). */
      shoeEuSelected: new Set(),
      shoeEuDragFrom: null,
      /** User-typed EU sizes (halves allowed, 33–50). Sent to server for hand-built variants. */
      customShoeSizes: new Set(),
      productKey: '',
      expanded: true,
      showAll: false
    };

    function computeProductKey(pd) {
      const spu = pd?.spuCode || pd?.offerMeta?.spuCode;
      if (spu) return `spu:${spu}`;
      const ids = (pd?.shopifyOptions || [])
        .flatMap((o) => (o.values || []).map((v) => String(v.id)))
        .filter(Boolean)
        .sort()
        .join(',');
      if (ids) return `ids:${ids}`;
      return String(pd?.url || pd?.title || '').trim();
    }

    let galleryEl = null;
    let galleryForValueId = null;

    const section = document.createElement('div');
    section.className = 'agent-import-variants-section bx-sec is-open';
    section.hidden = true;

    const headerRow = document.createElement('button');
    headerRow.type = 'button';
    headerRow.className = 'agent-import-variants-header bx-sec-head';

    const headerLabel = document.createElement('span');
    headerLabel.className = 'agent-import-variants-header-label';
    headerLabel.textContent = 'Variants';

    const headerSummary = document.createElement('span');
    headerSummary.className = 'agent-import-variants-header-summary';

    const headerChevron = document.createElement('span');
    headerChevron.className = 'agent-import-variants-chevron';
    headerChevron.setAttribute('aria-hidden', 'true');
    headerChevron.textContent = '▾';

    headerRow.appendChild(headerLabel);
    headerRow.appendChild(headerSummary);
    headerRow.appendChild(headerChevron);

    const body = document.createElement('div');
    body.className = 'agent-import-variants-body bx-sec-body';

    section.appendChild(headerRow);
    section.appendChild(body);
    host.appendChild(section);

    // Size (and any other non-color option) chips live in their own section.
    const sizeSection = document.createElement('div');
    sizeSection.className = 'agent-import-size-section bx-sec is-open';
    sizeSection.hidden = true;
    const sizeHead = document.createElement('button');
    sizeHead.type = 'button';
    sizeHead.className = 'bx-sec-head';
    const sizeHeadLabel = document.createElement('span');
    sizeHeadLabel.className = 'agent-import-variants-header-label';
    sizeHeadLabel.textContent = 'Size';
    const sizeHeadSummary = document.createElement('span');
    sizeHeadSummary.className = 'agent-import-variants-header-summary';
    const sizeHeadChevron = document.createElement('span');
    sizeHeadChevron.className = 'agent-import-variants-chevron';
    sizeHeadChevron.setAttribute('aria-hidden', 'true');
    sizeHeadChevron.textContent = '▾';
    sizeHead.appendChild(sizeHeadLabel);
    sizeHead.appendChild(sizeHeadSummary);
    sizeHead.appendChild(sizeHeadChevron);
    const sizeBody = document.createElement('div');
    sizeBody.className = 'bx-sec-body agent-import-size-body';
    sizeSection.appendChild(sizeHead);
    sizeSection.appendChild(sizeBody);
    host.appendChild(sizeSection);
    sizeHead.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = !sizeSection.classList.contains('is-open');
      sizeSection.classList.toggle('is-open', open);
      sizeBody.hidden = !open;
    });

    headerRow.addEventListener('click', (e) => {
      e.stopPropagation();
      state.expanded = !state.expanded;
      body.hidden = !state.expanded;
      section.classList.toggle('is-expanded', state.expanded);
      section.classList.toggle('is-open', state.expanded);
      if (!state.expanded) hideGallery();
    });

    function includedValues(opt) {
      return opt.values.filter((v) => !state.excluded.has(v.id));
    }

    function comboIncluded(combo) {
      const parts = combo?.optionValues || [];
      return !parts.some((part, pos) => {
        const opt = state.options[pos];
        if (!opt) return false;
        const key = String(part || '').trim();
        return opt.values.some((v) => v.original === key && state.excluded.has(v.id));
      });
    }

    function includedSkuCount() {
      if (state.combos.length) return state.combos.filter(comboIncluded).length;
      return state.options.reduce(
        (acc, opt) => acc * Math.max(includedValues(opt).length, 1),
        state.options.length ? 1 : 0
      );
    }

    function updateSummary() {
      const parts = [];
      const colorOpt = state.options.find((o) => o.isColor);
      if (colorOpt) {
        const n = includedValues(colorOpt).length;
        parts.push(`${n} ${/colour/i.test(colorOpt.name) ? 'colours' : 'colors'}`);
      } else if (state.options[0]) {
        const n = includedValues(state.options[0]).length;
        parts.push(`${n} ${n === 1 ? 'option' : 'options'}`);
      }
      const skus = includedSkuCount();
      if (skus > 0) parts.push(`${skus} SKU${skus === 1 ? '' : 's'}`);
      headerSummary.textContent = parts.join(' · ');
      const colorOptForSize = state.options.find((o) => o.isColor) || state.options[0];
      const restForSize = state.options.filter((o) => o !== colorOptForSize);
      sizeHeadSummary.textContent = restForSize
        .map((o) => `${includedValues(o).length}/${o.values.length}`)
        .join(' · ');
    }

    function notifyChange() {
      updateSummary();
      cbs.onChange?.(getVariantEdits());
    }

    function displayName(v) {
      return state.renames.get(v.id) || v.value;
    }

    function shownName(v) {
      const stored = displayName(v);
      let node = null;
      const id = String(v.id).replace(/"/g, '');
      try { node = section.querySelector(`[data-value-id="${id}"] .agent-import-variant-name`); } catch { node = null; }
      const shown = String(node?.innerText || node?.textContent || '').replace(/\s+/g, ' ').trim();
      if (shown && !/[\u3400-\u9fff]/.test(shown)) return shown;
      return stored;
    }

    function displayImageUrl(v) {
      return state.imageOverrides.get(v.id) || v.imageUrl;
    }

    function canExclude(opt, valueId) {
      // Keep at least one value included per option.
      return includedValues(opt).some((v) => v.id !== valueId);
    }

    function toggleExcluded(opt, v, rowEl) {
      const cb = rowEl.querySelector('input[type="checkbox"]');
      if (state.excluded.has(v.id)) {
        state.excluded.delete(v.id);
        rowEl.classList.remove('is-excluded');
        if (cb) cb.checked = true;
      } else {
        if (!canExclude(opt, v.id)) {
          rowEl.classList.add('is-shake');
          setTimeout(() => rowEl.classList.remove('is-shake'), 320);
          if (cb) cb.checked = true;
          return;
        }
        state.excluded.add(v.id);
        rowEl.classList.add('is-excluded');
        if (cb) cb.checked = false;
      }
      notifyChange();
    }

    function getColorNameEditOrder() {
      const colorOpt = state.options.find((o) => o.isColor) || state.options[0];
      if (!colorOpt) return [];
      return colorOpt.values.map((val) => val.id);
    }

    function finishRename(input, v, nameEl) {
      if (!input.parentNode) return;
      const next = input.value.trim();
      if (next && next !== v.value) {
        state.renames.set(v.id, next);
      } else {
        state.renames.delete(v.id);
      }
      nameEl.textContent = displayName(v);
      nameEl.classList.toggle('is-renamed', state.renames.has(v.id));
      if (input.isConnected) input.replaceWith(nameEl);
      notifyChange();
    }

    function focusNextVariantRename(currentValueId, reverse) {
      const order = getColorNameEditOrder();
      const idx = order.indexOf(currentValueId);
      if (idx < 0) return;
      const nextIdx = reverse ? idx - 1 : idx + 1;
      if (nextIdx < 0 || nextIdx >= order.length) return;
      const nextId = order[nextIdx];
      const nextRow = body.querySelector(`.agent-import-variant-row[data-value-id="${nextId}"]`);
      const nextNameEl = nextRow?.querySelector('.agent-import-variant-name');
      if (!nextRow || !nextNameEl) return;
      const colorOpt = state.options.find((o) => o.isColor) || state.options[0];
      const nextValue = colorOpt?.values.find((val) => val.id === nextId);
      if (nextValue) startRename(nextValue, nextNameEl, nextRow);
    }

    function startRename(v, nameEl, rowEl) {
      if (rowEl.querySelector('.agent-import-variant-rename-input')) return;
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'agent-import-variant-rename-input';
      input.value = displayName(v);
      input.setAttribute('aria-label', 'Rename variant');
      input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          input.blur();
          return;
        }
        if (e.key === 'Escape') {
          input.value = displayName(v);
          input.blur();
          return;
        }
        if (e.key === 'Tab') {
          e.preventDefault();
          finishRename(input, v, nameEl);
          focusNextVariantRename(v.id, e.shiftKey);
        }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          finishRename(input, v, nameEl);
          focusNextVariantRename(v.id, e.key === 'ArrowUp');
        }
      });
      input.addEventListener('click', (e) => e.stopPropagation());
      input.addEventListener('blur', () => {
        finishRename(input, v, nameEl);
      });
      nameEl.replaceWith(input);
      input.focus();
      input.select();
    }

    // ---- minimal image swap gallery ----

    function hideGallery() {
      if (galleryEl) {
        galleryEl.hidden = true;
        galleryEl.replaceChildren();
      }
      galleryForValueId = null;
    }

    function ensureGallery() {
      if (galleryEl) return galleryEl;
      galleryEl = document.createElement('div');
      galleryEl.className = 'agent-import-variant-gallery';
      galleryEl.hidden = true;
      document.body.appendChild(galleryEl);
      document.addEventListener('mousedown', (e) => {
        if (
          galleryEl &&
          !galleryEl.hidden &&
          !galleryEl.contains(e.target) &&
          !e.target.closest('.agent-import-variant-thumb-btn')
        ) {
          hideGallery();
        }
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && galleryEl && !galleryEl.hidden) hideGallery();
      });
      return galleryEl;
    }

    function galleryUrls(v) {
      const seen = new Set();
      const urls = [];
      const push = (u) => {
        const key = normalizeImageUrl(u);
        if (!key || seen.has(key)) return;
        seen.add(key);
        urls.push(String(u).trim());
      };
      if (v.originalImageUrl) push(v.originalImageUrl);
      for (const opt of state.options) {
        for (const val of opt.values) {
          if (val.originalImageUrl) push(val.originalImageUrl);
        }
      }
      for (const u of state.imagePool) push(u);
      return urls.slice(0, 24);
    }

    function showGallery(v, anchorEl, thumbImg) {
      if (galleryForValueId === v.id && galleryEl && !galleryEl.hidden) {
        hideGallery();
        return;
      }
      const menu = ensureGallery();
      menu.replaceChildren();
      galleryForValueId = v.id;

      const urls = galleryUrls(v);
      if (!urls.length) {
        hideGallery();
        return;
      }

      const rect = anchorEl.getBoundingClientRect();
      const menuWidth = Math.min(420, window.innerWidth - 16);
      menu.style.width = `${menuWidth}px`;
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - menuWidth - 8));
      const top = Math.min(rect.bottom + 6, Math.max(8, window.innerHeight - 280));
      menu.style.top = `${top}px`;
      menu.style.left = `${left}px`;

      const current = normalizeImageUrl(displayImageUrl(v));
      urls.forEach((url) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'agent-import-variant-gallery-item';
        if (normalizeImageUrl(url) === current) btn.classList.add('is-selected');
        const img = document.createElement('img');
        img.alt = '';
        setThumbImageSrc(img, url);
        btn.appendChild(img);
        btn.addEventListener('mousedown', (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (normalizeImageUrl(url) === normalizeImageUrl(v.originalImageUrl)) {
            state.imageOverrides.delete(v.id);
          } else {
            state.imageOverrides.set(v.id, url);
          }
          const nextUrl = displayImageUrl(v);
          if (thumbImg) {
            if (nextUrl) setThumbImageSrc(thumbImg, nextUrl);
            else thumbImg.removeAttribute('src');
          }
          if (anchorEl) {
            anchorEl.classList.toggle('is-empty', !nextUrl);
            anchorEl.setAttribute(
              'aria-label',
              nextUrl
                ? `Change image for ${displayName(v)}`
                : `Add image for ${displayName(v)}`
            );
          }
          hideGallery();
          notifyChange();
        });
        menu.appendChild(btn);
      });
      menu.hidden = false;
    }

    // ---- rows ----

    const LOW_STOCK_THRESHOLD = 30;

    /** @returns {{ count: number, lowest: number }|null} */
    function lowStockInfoForColorValue(colorOpt, colorValue) {
      const colorIndex = state.options.indexOf(colorOpt);
      if (colorIndex < 0) return null;
      const key = String(colorValue.original || '').trim();
      if (!key) return null;
      let count = 0;
      let lowest = Infinity;
      for (const combo of state.combos) {
        const part = String(combo?.optionValues?.[colorIndex] ?? '').trim();
        if (part !== key) continue;
        if (combo.inventory == null) continue;
        const inv = Number(combo.inventory);
        if (!Number.isFinite(inv) || inv >= LOW_STOCK_THRESHOLD) continue;
        count += 1;
        if (inv < lowest) lowest = inv;
      }
      if (count === 0) return null;
      return { count, lowest };
    }

    /**
     * For a focused color, map secondary option valueIds → lowest under-threshold inventory.
     * @returns {Map<string, number>}
     */
    function lowStockSecondaryInventoryByValueId(colorOpt, colorValue) {
      const map = new Map();
      const colorIndex = state.options.indexOf(colorOpt);
      if (colorIndex < 0) return map;
      const colorKey = String(colorValue.original || '').trim();
      if (!colorKey) return map;

      for (const combo of state.combos) {
        const colorPart = String(combo?.optionValues?.[colorIndex] ?? '').trim();
        if (colorPart !== colorKey) continue;
        if (combo.inventory == null) continue;
        const inv = Number(combo.inventory);
        if (!Number.isFinite(inv) || inv >= LOW_STOCK_THRESHOLD) continue;

        for (let i = 0; i < state.options.length; i += 1) {
          if (i === colorIndex) continue;
          const opt = state.options[i];
          const part = String(combo?.optionValues?.[i] ?? '').trim();
          if (!part) continue;
          const match = opt.values.find((val) => val.original === part);
          if (!match) continue;
          const prev = map.get(match.id);
          if (prev == null || inv < prev) map.set(match.id, inv);
        }
      }
      return map;
    }

    function setLowStockFocus(colorValueId) {
      state.lowStockFocusColorId =
        state.lowStockFocusColorId === colorValueId ? null : colorValueId;
      if (!state.expanded) {
        state.expanded = true;
        body.hidden = false;
        section.classList.add('is-expanded');
      }
      render();
      if (state.lowStockFocusColorId) {
        const chipRow = body.querySelector('.agent-import-variant-chip-row');
        chipRow?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    }

    function renderValueRow(opt, v, opts) {
      const showLowStock = !!(opts && opts.showLowStock);
      const row = document.createElement('div');
      row.className = 'agent-import-variant-row';
      row.dataset.valueId = v.id;
      if (v.suspect) row.classList.add('is-suspect');
      if (state.excluded.has(v.id)) row.classList.add('is-excluded');
      if (state.lowStockFocusColorId === v.id) row.classList.add('is-low-stock-focus');

      const handle = document.createElement('span');
      handle.className = 'agent-import-variant-drag-handle';
      handle.draggable = true;
      handle.setAttribute('aria-hidden', 'true');
      handle.title = 'Drag to set first variant for image gen';
      handle.textContent = '⋮⋮';
      row.appendChild(handle);

      // Include/exclude ONLY via this icon.
      const checkLabel = document.createElement('label');
      checkLabel.className = 'agent-import-variant-check';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !state.excluded.has(v.id);
      cb.tabIndex = -1;
      cb.setAttribute('aria-label', `Include ${displayName(v)}`);
      const box = document.createElement('span');
      box.className = 'agent-import-variant-checkbox';
      checkLabel.appendChild(cb);
      checkLabel.appendChild(box);
      cb.addEventListener('change', (e) => {
        e.stopPropagation();
        // Revert native toggle; toggleExcluded owns the state.
        cb.checked = !cb.checked;
        toggleExcluded(opt, v, row);
      });
      checkLabel.addEventListener('click', (e) => e.stopPropagation());
      row.appendChild(checkLabel);

      const thumbUrl = displayImageUrl(v);
      const thumbBtn = document.createElement('button');
      thumbBtn.type = 'button';
      thumbBtn.className = 'agent-import-variant-thumb-btn';
      thumbBtn.tabIndex = -1;
      if (!thumbUrl) thumbBtn.classList.add('is-empty');
      thumbBtn.setAttribute(
        'aria-label',
        thumbUrl ? `Change image for ${displayName(v)}` : `Add image for ${displayName(v)}`
      );
      const thumbImg = document.createElement('img');
      thumbImg.className = 'agent-import-variant-thumb';
      thumbImg.alt = '';
      if (thumbUrl) setThumbImageSrc(thumbImg, thumbUrl);
      thumbBtn.appendChild(thumbImg);
      thumbBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        showGallery(v, thumbBtn, thumbImg);
      });
      row.appendChild(thumbBtn);

      // Click the name to rename.
      const nameEl = document.createElement('button');
      nameEl.type = 'button';
      nameEl.className = 'agent-import-variant-name';
      nameEl.textContent = displayName(v);
      nameEl.setAttribute('aria-label', `Rename ${displayName(v)}`);
      if (state.renames.has(v.id)) nameEl.classList.add('is-renamed');
      nameEl.addEventListener('click', (e) => {
        e.stopPropagation();
        startRename(v, nameEl, row);
      });
      row.appendChild(nameEl);

      if (v.suspect) {
        const flag = document.createElement('span');
        flag.className = 'agent-import-variant-suspect-flag';
        flag.title = 'Looks like a non-product label — unchecked by default';
        flag.textContent = '?';
        row.appendChild(flag);
      }

      if (showLowStock) {
        const info = lowStockInfoForColorValue(opt, v);
        if (info) {
          const badge = document.createElement('button');
          badge.type = 'button';
          badge.className = 'agent-import-variant-low-stock';
          if (state.lowStockFocusColorId === v.id) badge.classList.add('is-active');
          badge.textContent = `Low · ${info.lowest}`;
          badge.title =
            state.lowStockFocusColorId === v.id
              ? 'Hide low-stock sizes'
              : `Show low-stock sizes (${info.count} SKU${info.count === 1 ? '' : 's'} under 30)`;
          badge.setAttribute(
            'aria-label',
            state.lowStockFocusColorId === v.id
              ? `Hide low-stock sizes for ${displayName(v)}`
              : `Show low-stock sizes for ${displayName(v)}`
          );
          badge.setAttribute('aria-pressed', String(state.lowStockFocusColorId === v.id));
          badge.addEventListener('click', (e) => {
            e.stopPropagation();
            setLowStockFocus(v.id);
          });
          row.appendChild(badge);
        }
      }

      return row;
    }

    /** Move color value `fromId` so it sits before `beforeId` (or at end if beforeId is null). */
    function reorderColorValue(opt, fromId, beforeId) {
      if (!opt?.values?.length || fromId === beforeId) return false;
      const fromIdx = opt.values.findIndex((v) => v.id === fromId);
      if (fromIdx < 0) return false;
      const [item] = opt.values.splice(fromIdx, 1);
      let toIdx =
        beforeId == null ? opt.values.length : opt.values.findIndex((v) => v.id === beforeId);
      if (toIdx < 0) toIdx = opt.values.length;
      opt.values.splice(toIdx, 0, item);
      state.colorOrderDirty = true;
      return true;
    }

    function bindColorRowDrag(rowsHost, opt) {
      let dragId = null;

      rowsHost.addEventListener('dragstart', (e) => {
        const handle = e.target?.closest?.('.agent-import-variant-drag-handle');
        const row = handle?.closest?.('.agent-import-variant-row');
        if (!row || !rowsHost.contains(row)) {
          e.preventDefault();
          return;
        }
        dragId = row.dataset.valueId || null;
        if (!dragId) {
          e.preventDefault();
          return;
        }
        row.classList.add('is-dragging');
        try {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', dragId);
        } catch (_) {}
      });

      rowsHost.addEventListener('dragend', () => {
        dragId = null;
        rowsHost
          .querySelectorAll('.agent-import-variant-row.is-dragging, .is-drag-over, .is-drag-over-below')
          .forEach((el) => {
            el.classList.remove('is-dragging', 'is-drag-over', 'is-drag-over-below');
          });
      });

      rowsHost.addEventListener('dragover', (e) => {
        if (!dragId) return;
        e.preventDefault();
        try {
          e.dataTransfer.dropEffect = 'move';
        } catch (_) {}
        const row = e.target?.closest?.('.agent-import-variant-row');
        rowsHost.querySelectorAll('.is-drag-over, .is-drag-over-below').forEach((el) => {
          if (el !== row) el.classList.remove('is-drag-over', 'is-drag-over-below');
        });
        if (row && row.dataset.valueId !== dragId) {
          const rect = row.getBoundingClientRect();
          const insertBefore = e.clientY < rect.top + rect.height / 2;
          row.classList.toggle('is-drag-over', insertBefore);
          row.classList.toggle('is-drag-over-below', !insertBefore);
        }
      });

      rowsHost.addEventListener('dragleave', (e) => {
        const row = e.target?.closest?.('.agent-import-variant-row');
        if (row && !row.contains(e.relatedTarget)) {
          row.classList.remove('is-drag-over', 'is-drag-over-below');
        }
      });

      rowsHost.addEventListener('drop', (e) => {
        e.preventDefault();
        const row = e.target?.closest?.('.agent-import-variant-row');
        const fromId = dragId || (() => {
          try {
            return e.dataTransfer.getData('text/plain');
          } catch (_) {
            return null;
          }
        })();
        let beforeId = null;
        if (row?.dataset?.valueId) {
          const rect = row.getBoundingClientRect();
          const insertBefore = e.clientY < rect.top + rect.height / 2;
          if (insertBefore) {
            beforeId = row.dataset.valueId;
          } else {
            const next = row.nextElementSibling;
            beforeId = next?.dataset?.valueId || null;
          }
        }
        rowsHost.querySelectorAll('.is-drag-over, .is-drag-over-below, .is-dragging').forEach((el) => {
          el.classList.remove('is-drag-over', 'is-drag-over-below', 'is-dragging');
        });
        if (!fromId || fromId === beforeId) return;
        if (reorderColorValue(opt, fromId, beforeId)) {
          render();
          notifyChange();
        }
      });
    }

    function clearSizeShiftDown1Renames() {
      for (const id of state.sizeShiftDown1Ids) {
        state.renames.delete(id);
      }
      state.sizeShiftDown1Ids = new Set();
      state.sizeShiftDown1 = false;
    }

    function clearSizeShiftDown2Renames() {
      for (const id of state.sizeShiftDown2Ids) {
        state.renames.delete(id);
      }
      state.sizeShiftDown2Ids = new Set();
      state.sizeShiftDown2 = false;
    }

    function applySizeShiftDown1(opt) {
      clearSizeShiftDown2Renames();
      clearSizeShiftDown1Renames();
      const applied = new Set();
      for (const v of opt.values) {
        const base = v.value;
        const next = shiftApparelSizeDown1(base);
        if (!next || next === base) continue;
        state.renames.set(v.id, next);
        applied.add(v.id);
      }
      state.sizeShiftDown1Ids = applied;
      state.sizeShiftDown1 = applied.size > 0;
    }

    function applySizeShiftDown2(opt) {
      clearSizeShiftDown1Renames();
      clearSizeShiftDown2Renames();
      const applied = new Set();
      for (const v of opt.values) {
        // Shift from cleaned/normalized value (not an earlier size-shift rename).
        const base = v.value;
        const next = shiftApparelSizeDown2(base);
        if (!next || next === base) continue;
        state.renames.set(v.id, next);
        applied.add(v.id);
      }
      state.sizeShiftDown2Ids = applied;
      state.sizeShiftDown2 = applied.size > 0;
    }

    function toggleSizeShiftDown1(opt) {
      if (state.sizeShiftDown1) {
        clearSizeShiftDown1Renames();
      } else {
        applySizeShiftDown1(opt);
      }
      render();
      notifyChange();
    }

    function toggleSizeShiftDown2(opt) {
      if (state.sizeShiftDown2) {
        clearSizeShiftDown2Renames();
      } else {
        applySizeShiftDown2(opt);
      }
      render();
      notifyChange();
    }

    function clearSizeShiftDown3Renames() {
      for (const id of state.sizeShiftDown3Ids) state.renames.delete(id);
      state.sizeShiftDown3Ids = new Set();
      state.sizeShiftDown3 = false;
    }

    function applySizeShiftDown3(opt) {
      clearSizeShiftDown1Renames();
      clearSizeShiftDown2Renames();
      clearSizeShiftDown3Renames();
      const applied = new Set();
      for (const v of opt.values) {
        const base = v.value;
        const next = shiftApparelSizeDown3(base);
        if (!next || next === base) continue;
        state.renames.set(v.id, next);
        applied.add(v.id);
      }
      state.sizeShiftDown3Ids = applied;
      state.sizeShiftDown3 = applied.size > 0;
    }

    function toggleSizeShiftDown3(opt) {
      if (state.sizeShiftDown3) clearSizeShiftDown3Renames();
      else applySizeShiftDown3(opt);
      render();
      notifyChange();
    }

    function syncShoeSupplierExclusions(opt, valueEuMap) {
      const selected = state.shoeEuSelected;
      for (const v of opt.values) {
        const eu = valueEuMap.get(String(v.id)) || [];
        if (eu.length === 0) {
          // Unparseable supplier label — leave inclusion/exclusion as the user set it.
          // These values show up in the supplier-label chip row and default to included.
          continue;
        }
        if (eu.some((n) => selected.has(n))) {
          state.excluded.delete(v.id);
        } else {
          state.excluded.add(v.id);
        }
      }
    }

    function initShoeEuSelectionFromSupplier(opt) {
      const api = ShoeEu();
      if (!api) return;
      const { map, all } = api.buildSupplierValueEuMap(opt.values);
      state.shoeSupplierEuMap = map;
      const { min, max } = api.inferAutoEuRange(all);
      state.shoeEuSelected = new Set();
      for (let eu = min; eu <= max; eu++) state.shoeEuSelected.add(eu);
      syncShoeSupplierExclusions(opt, map);
    }

    function renderShoeEuChipRow(opt) {
      const api = ShoeEu();
      const wrap = document.createElement('div');
      wrap.className = 'agent-import-variant-chip-row';
      const minEu = api?.EU_SHOE_CHIP_MIN ?? 35;
      const maxEu = api?.EU_SHOE_CHIP_MAX ?? 47;

      const labelRow = document.createElement('div');
      labelRow.className = 'agent-import-variant-chip-label-row';
      const label = document.createElement('div');
      label.className = 'agent-import-variant-chip-label';
      label.textContent = `${opt.name} (EU)`;
      labelRow.appendChild(label);
      wrap.appendChild(labelRow);

      const chips = document.createElement('div');
      chips.className = 'agent-import-variant-chips agent-import-shoe-eu-chips';

      const valueEuMap = state.shoeSupplierEuMap || api?.buildSupplierValueEuMap(opt.values)?.map;

      function euList() {
        const out = [];
        for (let e = minEu; e <= maxEu; e++) out.push(e);
        return out;
      }

      function paintChips() {
        [...chips.children].forEach((el) => {
          const eu = Number(el.dataset.eu);
          el.classList.toggle('is-excluded', !state.shoeEuSelected.has(eu));
          el.setAttribute('aria-pressed', String(state.shoeEuSelected.has(eu)));
        });
      }

      function applyEuRange(loIdx, hiIdx) {
        const list = euList();
        const lo = Math.min(loIdx, hiIdx);
        const hi = Math.max(loIdx, hiIdx);
        state.shoeEuSelected = new Set(list.slice(lo, hi + 1));
        syncShoeSupplierExclusions(opt, valueEuMap);
        paintChips();
        notifyChange();
      }

      chips.addEventListener('mousedown', (e) => {
        const chip = e.target.closest('.agent-import-variant-chip');
        if (!chip) return;
        state.shoeEuDragFrom = [...chips.children].indexOf(chip);
        const onUp = () => {
          state.shoeEuDragFrom = null;
          window.removeEventListener('mouseup', onUp);
        };
        window.addEventListener('mouseup', onUp);
      });
      chips.addEventListener('mouseover', (e) => {
        if (state.shoeEuDragFrom == null || (e.buttons & 1) !== 1) return;
        const chip = e.target.closest('.agent-import-variant-chip');
        if (!chip) return;
        const idx = [...chips.children].indexOf(chip);
        applyEuRange(state.shoeEuDragFrom, idx);
      });
      chips.addEventListener('touchstart', (e) => {
        const chip = e.target.closest('.agent-import-variant-chip');
        if (!chip) return;
        e.preventDefault();
        state.shoeEuDragFrom = [...chips.children].indexOf(chip);
      }, { passive: false });
      chips.addEventListener('touchmove', (e) => {
        if (state.shoeEuDragFrom == null) return;
        e.preventDefault();
        const touch = e.touches[0];
        const el = document.elementFromPoint(touch.clientX, touch.clientY);
        const chip = el && el.closest('.agent-import-variant-chip');
        if (!chip || !chips.contains(chip)) return;
        const idx = [...chips.children].indexOf(chip);
        applyEuRange(state.shoeEuDragFrom, idx);
      }, { passive: false });
      chips.addEventListener('touchend', () => { state.shoeEuDragFrom = null; });

      for (let eu = minEu; eu <= maxEu; eu++) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'agent-import-variant-chip';
        chip.dataset.eu = String(eu);
        chip.textContent = String(eu);
        if (!state.shoeEuSelected.has(eu)) chip.classList.add('is-excluded');
        chip.setAttribute('aria-pressed', String(state.shoeEuSelected.has(eu)));
        chip.addEventListener('click', (e) => {
          e.stopPropagation();
          if (state.shoeEuDragFrom != null) return;
          if (state.shoeEuSelected.has(eu)) state.shoeEuSelected.delete(eu);
          else state.shoeEuSelected.add(eu);
          syncShoeSupplierExclusions(opt, valueEuMap);
          paintChips();
          notifyChange();
        });
        chips.appendChild(chip);
      }
      wrap.appendChild(chips);

      // Supplier-label chip sub-row for values whose labels didn't parse to EU numbers.
      // These default to included and can be toggled off.
      const unparseableValues = opt.values.filter((v) => {
        const eu = valueEuMap?.get(String(v.id)) || [];
        return eu.length === 0;
      });
      if (unparseableValues.length) {
        const subRow = document.createElement('div');
        subRow.className = 'agent-import-variant-chip-label-row';
        subRow.style.marginTop = '4px';
        const subLabel = document.createElement('div');
        subLabel.className = 'agent-import-variant-chip-label';
        subLabel.style.fontSize = '11px';
        subLabel.textContent = 'Supplier sizes (not mapped to EU)';
        subRow.appendChild(subLabel);
        wrap.appendChild(subRow);

        const supplierChips = document.createElement('div');
        supplierChips.className = 'agent-import-variant-chips';
        for (const v of unparseableValues) {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'agent-import-variant-chip';
          chip.dataset.valueId = String(v.id);
          chip.textContent = v.value || v.original || String(v.id);
          if (state.excluded.has(v.id)) chip.classList.add('is-excluded');
          chip.setAttribute('aria-pressed', String(!state.excluded.has(v.id)));
          chip.addEventListener('click', (e) => {
            e.stopPropagation();
            if (state.excluded.has(v.id)) {
              state.excluded.delete(v.id);
              chip.classList.remove('is-excluded');
              chip.setAttribute('aria-pressed', 'true');
            } else {
              // Don't exclude the last remaining size value
              const anyOtherIncluded = opt.values.some((ov) => ov.id !== v.id && !state.excluded.has(ov.id));
              if (!anyOtherIncluded) {
                chip.classList.add('is-shake');
                setTimeout(() => chip.classList.remove('is-shake'), 320);
                return;
              }
              state.excluded.add(v.id);
              chip.classList.add('is-excluded');
              chip.setAttribute('aria-pressed', 'false');
            }
            notifyChange();
          });
          supplierChips.appendChild(chip);
        }
        wrap.appendChild(supplierChips);
      }

      // Custom sizes input: user can type explicit EU numbers (e.g. "36 37.5 40")
      // that will be passed to the server to build hand-made variants.
      const customRow = document.createElement('div');
      customRow.style.marginTop = '6px';
      const customLabel = document.createElement('label');
      customLabel.className = 'agent-import-variant-chip-label';
      customLabel.style.fontSize = '11px';
      customLabel.textContent = 'Custom sizes (EU, e.g. 36 37 38 40): ';
      const customInput = document.createElement('input');
      customInput.type = 'text';
      customInput.className = 'agent-import-variant-rename-input';
      customInput.style.width = '160px';
      customInput.style.marginLeft = '4px';
      customInput.placeholder = '36 37 38 40';
      customInput.setAttribute('aria-label', 'Custom EU shoe sizes');
      // Populate from current state
      if (state.customShoeSizes.size) {
        customInput.value = [...state.customShoeSizes].sort((a, b) => a - b).join(' ');
      }
      customInput.addEventListener('change', () => {
        const nums = customInput.value
          .split(/[\s,]+/)
          .map((s) => parseFloat(s.trim()))
          .filter((n) => Number.isFinite(n) && n >= 33 && n <= 50);
        state.customShoeSizes = new Set(nums);
        notifyChange();
      });
      customInput.addEventListener('click', (e) => e.stopPropagation());
      customLabel.appendChild(customInput);
      customRow.appendChild(customLabel);
      wrap.appendChild(customRow);

      return wrap;
    }

    function renderChipRow(opt, lowStockByValueId, tags) {
      if (isShoeSizeOption(opt, tags)) {
        return renderShoeEuChipRow(opt);
      }

      const wrap = document.createElement('div');
      wrap.className = 'agent-import-variant-chip-row';
      if (lowStockByValueId?.size) wrap.classList.add('is-showing-low-stock');

      const labelRow = document.createElement('div');
      labelRow.className = 'agent-import-variant-chip-label-row';

      const label = document.createElement('div');
      label.className = 'agent-import-variant-chip-label';
      label.textContent = opt.name;
      labelRow.appendChild(label);

      if (isSizeOptionName(opt.name)) {
        const shiftBtns = document.createElement('div');
        shiftBtns.className = 'agent-import-size-shift-btns';

        const shift1Btn = document.createElement('button');
        shift1Btn.type = 'button';
        shift1Btn.className = 'agent-import-size-shift-btn';
        if (state.sizeShiftDown1) shift1Btn.classList.add('is-active');
        shift1Btn.textContent = '1↓';
        shift1Btn.title = 'Size 1 down: M→S … 5XL→4XL';
        shift1Btn.setAttribute(
          'aria-label',
          'Shift clothing sizes 1 down (M to S through 5XL to 4XL)'
        );
        shift1Btn.setAttribute('aria-pressed', String(!!state.sizeShiftDown1));
        shift1Btn.addEventListener('click', (e) => {
          e.stopPropagation();
          toggleSizeShiftDown1(opt);
        });
        shiftBtns.appendChild(shift1Btn);

        const shift2Btn = document.createElement('button');
        shift2Btn.type = 'button';
        shift2Btn.className = 'agent-import-size-shift-btn';
        if (state.sizeShiftDown2) shift2Btn.classList.add('is-active');
        shift2Btn.textContent = '2↓';
        shift2Btn.title = 'Size 2 down: M→XS … 5XL→3XL';
        shift2Btn.setAttribute(
          'aria-label',
          'Shift clothing sizes 2 down (M to XS through 5XL to 3XL)'
        );
        shift2Btn.setAttribute('aria-pressed', String(!!state.sizeShiftDown2));
        shift2Btn.addEventListener('click', (e) => {
          e.stopPropagation();
          toggleSizeShiftDown2(opt);
        });
        shiftBtns.appendChild(shift2Btn);

        const shift3Btn = document.createElement('button');
        shift3Btn.type = 'button';
        shift3Btn.className = 'agent-import-size-shift-btn';
        if (state.sizeShiftDown3) shift3Btn.classList.add('is-active');
        shift3Btn.textContent = '3↓';
        shift3Btn.title = 'Size 3 down';
        shift3Btn.setAttribute('aria-pressed', String(!!state.sizeShiftDown3));
        shift3Btn.addEventListener('click', (e) => {
          e.stopPropagation();
          toggleSizeShiftDown3(opt);
        });
        shiftBtns.appendChild(shift3Btn);

        labelRow.appendChild(shiftBtns);
      }

      wrap.appendChild(labelRow);

      const chips = document.createElement('div');
      chips.className = 'agent-import-variant-chips';

      for (const v of opt.values) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'agent-import-variant-chip';
        if (v.suspect) chip.classList.add('is-suspect');
        if (state.excluded.has(v.id)) chip.classList.add('is-excluded');
        const lowInv = lowStockByValueId?.get(v.id);
        if (lowInv != null) {
          chip.classList.add('is-low-stock');
          chip.textContent = `${displayName(v)} · ${lowInv}`;
          chip.title = `Low stock for focused color (${lowInv} units) — click to exclude`;
        } else {
          chip.textContent = displayName(v);
        }
        chip.setAttribute('aria-pressed', String(!state.excluded.has(v.id)));
        chip.addEventListener('click', (e) => {
          e.stopPropagation();
          if (state.excluded.has(v.id)) {
            state.excluded.delete(v.id);
            chip.classList.remove('is-excluded');
          } else {
            if (!canExclude(opt, v.id)) {
              chip.classList.add('is-shake');
              setTimeout(() => chip.classList.remove('is-shake'), 320);
              return;
            }
            state.excluded.add(v.id);
            chip.classList.add('is-excluded');
          }
          chip.setAttribute('aria-pressed', String(!state.excluded.has(v.id)));
          notifyChange();
        });
        chips.appendChild(chip);
      }
      wrap.appendChild(chips);
      return wrap;
    }

    const COLLAPSED_ROWS = 3;

    function render() {
      body.replaceChildren();
      sizeBody.replaceChildren();
      if (!state.options.length) {
        section.hidden = true;
        sizeSection.hidden = true;
        return;
      }
      section.hidden = false;

      const colorOpt = state.options.find((o) => o.isColor) || state.options[0];
      const rest = state.options.filter((o) => o !== colorOpt);

      let lowStockByValueId = null;
      if (state.lowStockFocusColorId) {
        const focusVal = colorOpt.values.find((v) => v.id === state.lowStockFocusColorId);
        if (focusVal) {
          lowStockByValueId = lowStockSecondaryInventoryByValueId(colorOpt, focusVal);
        } else {
          state.lowStockFocusColorId = null;
        }
      }

      const rowsHost = document.createElement('div');
      rowsHost.className = 'agent-import-variant-rows';
      for (const v of colorOpt.values) {
        rowsHost.appendChild(renderValueRow(colorOpt, v, { showLowStock: true }));
      }
      bindColorRowDrag(rowsHost, colorOpt);
      body.appendChild(rowsHost);

      const total = colorOpt.values.length;
      if (total > COLLAPSED_ROWS) {
        rowsHost.classList.toggle('is-truncated', !state.showAll);
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'agent-import-variants-more';
        more.textContent = state.showAll ? 'Show less' : `Show all (${total})`;
        more.addEventListener('click', (e) => {
          e.stopPropagation();
          state.showAll = !state.showAll;
          rowsHost.classList.toggle('is-truncated', !state.showAll);
          more.textContent = state.showAll ? 'Show less' : `Show all (${total})`;
          if (!state.showAll) hideGallery();
        });
        body.appendChild(more);
      }

      const tags = cbs.getTags?.() || [];
      for (const opt of rest) {
        sizeBody.appendChild(renderChipRow(opt, lowStockByValueId, tags));
      }
      sizeSection.hidden = rest.length === 0;
      sizeHeadLabel.textContent = rest.length === 1 ? (rest[0].name || 'Size') : 'Size';
      sizeHeadSummary.textContent = rest.length
        ? rest.map((o) => `${includedValues(o).length}/${o.values.length}`).join(' · ')
        : '';

      updateSummary();
    }

    function setProductData(productData) {
      const pd = productData || {};
      const nextKey = computeProductKey(pd);
      const sameProduct = !!nextKey && nextKey === state.productKey;
      const prevExcluded = sameProduct ? new Set(state.excluded) : null;
      const prevRenames = sameProduct ? new Map(state.renames) : null;
      const prevImageOverrides = sameProduct ? new Map(state.imageOverrides) : null;
      const prevSizeShiftDown1 = sameProduct ? state.sizeShiftDown1 : false;
      const prevSizeShiftDown1Ids = sameProduct ? new Set(state.sizeShiftDown1Ids) : null;
      const prevSizeShiftDown2 = sameProduct ? state.sizeShiftDown2 : false;
      const prevSizeShiftDown2Ids = sameProduct ? new Set(state.sizeShiftDown2Ids) : null;
      const prevColorOrderDirty = sameProduct ? state.colorOrderDirty : false;
      const prevColorOrder =
        sameProduct && prevColorOrderDirty
          ? (state.options.find((o) => o.isColor) || state.options[0])?.values.map((v) => v.id) || null
          : null;
      const sourceOptions = pd.shopifyOptions || [];
      state.options = sourceOptions
        .map((opt, i) => {
          const isColor =
            isColorOptionName(opt.name) || (opt.values || []).some((v) => v.imageUrl);
          return {
            id: String(opt.id || `option-${i + 1}`),
            name: String(opt.name || 'Option'),
            isColor,
            values: (opt.values || [])
              .filter((v) => v.id != null && String(v.value || '').trim())
              .map((v) => {
                const original = String(v.value).trim();
                return {
                  id: String(v.id),
                  value: isColor ? cleanVariantName(original) : cleanSizeName(original),
                  original,
                  imageUrl: v.imageUrl || null,
                  originalImageUrl: v.imageUrl || null,
                  suspect: !!v.suspect
                };
              })
          };
        })
        .filter((opt) => opt.values.length > 0);
      if (prevColorOrder?.length) {
        const colorOpt = state.options.find((o) => o.isColor) || state.options[0];
        if (colorOpt) {
          const byId = new Map(colorOpt.values.map((v) => [v.id, v]));
          const ordered = [];
          for (const id of prevColorOrder) {
            const hit = byId.get(id);
            if (hit) {
              ordered.push(hit);
              byId.delete(id);
            }
          }
          for (const v of byId.values()) ordered.push(v);
          colorOpt.values = ordered;
          state.colorOrderDirty = true;
        }
      } else {
        state.colorOrderDirty = false;
      }
      state.combos = pd.variantCombinations || [];
      state.imagePool = [
        ...(pd.images || pd.selectedImages || []),
        ...(pd.descriptionImages || [])
      ].filter(Boolean);

      state.productKey = nextKey;
      const valueIds = new Set(state.options.flatMap((opt) => opt.values.map((v) => v.id)));

      if (sameProduct && prevExcluded) {
        state.excluded = new Set([...prevExcluded].filter((id) => valueIds.has(id)));
        state.renames = new Map([...prevRenames].filter(([id]) => valueIds.has(id)));
        state.imageOverrides = new Map([...prevImageOverrides].filter(([id]) => valueIds.has(id)));
        state.sizeShiftDown1Ids = new Set(
          [...(prevSizeShiftDown1Ids || [])].filter((id) => valueIds.has(id) && state.renames.has(id))
        );
        state.sizeShiftDown1 = prevSizeShiftDown1 && state.sizeShiftDown1Ids.size > 0;
        state.sizeShiftDown2Ids = new Set(
          [...(prevSizeShiftDown2Ids || [])].filter((id) => valueIds.has(id) && state.renames.has(id))
        );
        state.sizeShiftDown2 = prevSizeShiftDown2 && state.sizeShiftDown2Ids.size > 0;
        if (state.sizeShiftDown1 && state.sizeShiftDown2) {
          // Prefer the more recent exclusive mode if both somehow survived.
          clearSizeShiftDown2Renames();
        }
        if (state.lowStockFocusColorId && !valueIds.has(state.lowStockFocusColorId)) {
          state.lowStockFocusColorId = null;
        }
      } else {
        state.showAll = false;
        state.excluded = new Set();
        state.renames = new Map();
        state.imageOverrides = new Map();
        state.sizeShiftDown1 = false;
        state.sizeShiftDown1Ids = new Set();
        state.sizeShiftDown2 = false;
        state.sizeShiftDown2Ids = new Set();
        state.lowStockFocusColorId = null;
        state.shoeEuSelected = new Set();
        state.customShoeSizes = new Set();
        state.shoeSupplierEuMap = null;
        for (const opt of state.options) {
          for (const v of opt.values) {
            // D3: auto-exclude suspect values for colours only; keep suspect sizes included (flagged ⚠)
            const isSizeOpt = isSizeOptionName(opt.name);
            if (v.suspect && !isSizeOpt && canExclude(opt, v.id)) state.excluded.add(v.id);
          }
        }
      }
      const tags = cbs.getTags?.() || [];
      for (const opt of state.options) {
        if (isShoeSizeOption(opt, tags)) {
          if (!sameProduct || !state.shoeEuSelected.size) initShoeEuSelectionFromSupplier(opt);
          state.sizeShiftDown1 = false;
          state.sizeShiftDown2 = false;
          state.sizeShiftDown3 = false;
          state.sizeShiftDown1Ids = new Set();
          state.sizeShiftDown2Ids = new Set();
          state.sizeShiftDown3Ids = new Set();
          break;
        }
      }
      hideGallery();
      render();
    }

    function clear() {
      state.options = [];
      state.combos = [];
      state.imagePool = [];
      state.excluded = new Set();
      state.renames = new Map();
      state.imageOverrides = new Map();
      state.sizeShiftDown1 = false;
      state.sizeShiftDown1Ids = new Set();
      state.sizeShiftDown2 = false;
      state.sizeShiftDown2Ids = new Set();
      state.colorOrderDirty = false;
      state.lowStockFocusColorId = null;
      state.shoeEuSelected = new Set();
      state.customShoeSizes = new Set();
      state.shoeSupplierEuMap = null;
      state.productKey = '';
      state.expanded = true;
      state.showAll = false;
      body.hidden = false;
      section.classList.add('is-open');
      body.replaceChildren();
      sizeBody.replaceChildren();
      section.hidden = true;
      sizeSection.hidden = true;
      headerSummary.textContent = '';
      hideGallery();
    }

    function getVariantEdits() {
      const renames = {};
      const imageOverrides = {};
      for (const opt of state.options) {
        for (const v of opt.values) {
          // D2: take names from state (state.renames then cleaned value), not from DOM text.
          // If a user rename exists, use it; otherwise use cleaned v.value.
          // Only emit a rename if it differs from the original raw value.
          const name = state.renames.get(v.id) || v.value;
          if (name && name !== v.original) renames[v.id] = name;
          const url = state.imageOverrides.get(v.id);
          if (url) imageOverrides[v.id] = url;
        }
      }
      const out = {
        excludedValueIds: [...state.excluded],
        renames,
        imageOverrides
      };
      if (state.colorOrderDirty) {
        const colorOpt = state.options.find((o) => o.isColor) || state.options[0];
        if (colorOpt?.values?.length) {
          out.colorValueOrder = colorOpt.values.map((v) => v.id);
        }
      }
      if (state.shoeEuSelected?.size) {
        const nums = [...state.shoeEuSelected].sort((a, b) => a - b);
        out.shoeEuMin = nums[0];
        out.shoeEuMax = nums[nums.length - 1];
      }
      if (state.customShoeSizes?.size) {
        out.customShoeSizes = [...state.customShoeSizes].sort((a, b) => a - b);
      }
      return out;
    }

    function getShoeEuRange() {
      if (!state.shoeEuSelected?.size) return null;
      const nums = [...state.shoeEuSelected].sort((a, b) => a - b);
      return { min: nums[0], max: nums[nums.length - 1] };
    }

    function renderVariants() {
      const tags = cbs.getTags?.() || [];
      for (const opt of state.options) {
        if (isShoeSizeOption(opt, tags) && !state.shoeEuSelected.size) {
          initShoeEuSelectionFromSupplier(opt);
        }
      }
      render();
    }

    return {
      el: section,
      setProductData,
      clear,
      getVariantEdits,
      renderVariants,
      getSizeShiftDown1: () => !!state.sizeShiftDown1,
      getSizeShiftDown2: () => !!state.sizeShiftDown2,
      getSizeShiftDown3: () => !!state.sizeShiftDown3,
      getShoeEuRange,
      getCustomShoeSizes: () => state.customShoeSizes?.size ? [...state.customShoeSizes].sort((a, b) => a - b) : [],
      hasVariants: () => state.options.length > 0
    };
  }

  global.ImportDockVariants = { createVariantsSection };
})(typeof window !== 'undefined' ? window : global);
