/**
 * Import Dock tags — click-to-select chips from the fixed category list
 * (WOMEN/MEN > CLOTHING, BOTTOMS, SHOES, BAGS, ACCESSORIES, plus HOME, MISC).
 * No typing, no niche slot. Third pill is an optional background/style from Prompts scenes.
 * Older 3-slot helpers below are kept only for tag-label conversions.
 */
(function (global) {
  'use strict';

    const SLOT_KEYS = ['category', 'middle', 'niche'];
  const SLOT_LABELS = { category: 'Category', middle: 'Type', niche: 'Niche' };

  let cachedTaxonomy = null;
  let taxonomyPromise = null;
  let bodySuggestEl = null;

  function norm(s) {
    return String(s || '').trim().toLowerCase();
  }

  function titleCaseTag(tag) {
    if (!tag) return '';
    return String(tag)
      .trim()
      .toLowerCase()
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }

  function isGeneralTierLabel(label) {
    const t = String(label || '').trim().toLowerCase();
    return !t || t === 'general' || t === 'all';
  }

  function childProductTypes(child) {
    return child?.productTypes?.length ? child.productTypes : ['All'];
  }

  function childModifiers(child) {
    return child?.modifiers?.length ? child.modifiers : [];
  }

  function tierDisplayLabel(value) {
    if (!value || value === 'All') return 'General';
    return value;
  }

  function findGroupByLabel(taxonomy, label) {
    return (taxonomy || []).find((g) => norm(g.label) === norm(label));
  }

  function findChildByLabel(group, label) {
    return group?.children?.find((c) => norm(c.label) === norm(label));
  }

  function listingTagsToLabels(tags) {
    const stored = (tags || []).map((t) => String(t).trim()).filter(Boolean);
    return {
      groupLabel: stored[0] ? titleCaseTag(stored[0]) : '',
      childLabel: stored[1] ? titleCaseTag(stored[1]) : '',
      productTypeLabel: stored[2] ? titleCaseTag(stored[2]) : 'General',
      modifierLabel: stored[3] ? titleCaseTag(stored[3]) : 'General'
    };
  }

  /** Up to 4 stored tags — modifier (niche) included when set. */
  function labelsToListingTags(labels) {
    const out = [];
    const g = (labels.groupLabel || '').trim();
    const c = (labels.childLabel || '').trim();
    const type = (labels.productTypeLabel || '').trim();
    const mod = (labels.modifierLabel || '').trim();
    if (g) out.push(g.toUpperCase());
    if (c) out.push(c.toUpperCase());
    if (type && !isGeneralTierLabel(type)) out.push(type.toUpperCase());
    if (mod && !isGeneralTierLabel(mod)) out.push(mod.toUpperCase());
    return out;
  }

  function classifierTagsToLabels(tags, taxonomy) {
    const stored = (tags || []).map((t) => String(t).trim().toUpperCase()).filter(Boolean);
    if (!stored.length) return listingTagsToLabels([]);

    const group = (taxonomy || []).find(
      (g) => norm(g.label) === norm(stored[0]) || g.id === stored[0].toLowerCase()
    );
    if (group && stored[1]) {
      const child =
        group.children.find((c) => norm(c.label) === norm(stored[1])) ||
        group.children.find((c) => c.id === stored[1].toLowerCase());
      if (child) {
        return {
          groupLabel: group.label,
          childLabel: child.label,
          productTypeLabel: stored[2] ? titleCaseTag(stored[2]) : 'General',
          modifierLabel: stored[3] ? titleCaseTag(stored[3]) : 'General'
        };
      }
    }

    return {
      groupLabel: titleCaseTag(stored[0]),
      childLabel: stored[1] ? titleCaseTag(stored[1]) : '',
      productTypeLabel: stored[2] ? titleCaseTag(stored[2]) : 'General',
      modifierLabel: stored[3] ? titleCaseTag(stored[3]) : 'General'
    };
  }

  /**
   * Suggestions per slot:
   * - category: group labels
   * - middle:   productTypes across all of the group's children + subcategory labels
   * - niche:    current child's modifiers
   */
  function getTagSuggestions(taxonomy, slotKey, groupLabel, childLabel, query) {
    const q = norm(query);
    if (slotKey === 'category') {
      return (taxonomy || []).map((g) => g.label).filter((l) => !q || norm(l).includes(q));
    }
    const group = findGroupByLabel(taxonomy, groupLabel);
    if (!group) return [];
    if (slotKey === 'middle') {
      const types = [];
      for (const child of group.children || []) {
        for (const t of childProductTypes(child)) {
          const label = String(t).trim();
          if (!label || isGeneralTierLabel(label)) continue;
          if (q && !norm(label).includes(q)) continue;
          if (!types.some((x) => norm(x) === norm(label))) types.push(label);
        }
      }
      const subs = (group.children || [])
        .map((c) => c.label)
        .filter((l) => !isGeneralTierLabel(l))
        .filter((l) => !q || norm(l).includes(q))
        .filter((l) => !types.some((t) => norm(t) === norm(l)));
      return [...types, ...subs];
    }
    const child = findChildByLabel(group, childLabel);
    if (!child) return [];
    return childModifiers(child)
      .map(tierDisplayLabel)
      .filter((l) => !isGeneralTierLabel(l))
      .filter((l) => !q || norm(l).includes(q));
  }

  /** [CATEGORY][SUB or TYPE][NICHE] — TYPE replaces SUB in the middle slot. */
  function buildThreeSlots(labels) {
    const typeEmpty = isGeneralTierLabel(labels.productTypeLabel);
    const modEmpty = isGeneralTierLabel(labels.modifierLabel);
    const middleLabel = typeEmpty
      ? (labels.childLabel || '').trim()
      : (labels.productTypeLabel || '').trim();
    return [
      {
        key: 'category',
        label: (labels.groupLabel || '').trim(),
        empty: !(labels.groupLabel || '').trim()
      },
      { key: 'middle', label: middleLabel, empty: !middleLabel, isType: !typeEmpty },
      {
        key: 'niche',
        label: modEmpty ? '' : (labels.modifierLabel || '').trim(),
        empty: modEmpty
      }
    ];
  }

  function slotClass(slot) {
    const base = 'agent-import-tag-slot';
    const niche = slot.key === 'niche' ? ' is-niche' : '';
    const empty = slot.empty ? ' is-empty' : '';
    return base + niche + empty;
  }

  function ensureBodySuggest() {
    if (bodySuggestEl) return bodySuggestEl;
    bodySuggestEl = document.createElement('div');
    bodySuggestEl.className = 'agent-import-tag-suggest agent-import-tag-suggest-body';
    bodySuggestEl.hidden = true;
    document.body.appendChild(bodySuggestEl);
    return bodySuggestEl;
  }

  function hideBodySuggest() {
    if (bodySuggestEl) {
      bodySuggestEl.hidden = true;
      bodySuggestEl.replaceChildren();
    }
  }

  function showBodySuggest(anchorEl, items, onPick) {
    const menu = ensureBodySuggest();
    menu.replaceChildren();
    if (!items.length) {
      menu.hidden = true;
      return;
    }
    const rect = anchorEl.getBoundingClientRect();
    menu.style.top = `${rect.bottom + 4}px`;
    menu.style.left = `${rect.left}px`;
    menu.style.minWidth = `${Math.max(rect.width, 120)}px`;

    items.slice(0, 12).forEach((item) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'agent-import-tag-suggest-item';
      btn.textContent = item;
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onPick(item);
      });
      menu.appendChild(btn);
    });
    menu.hidden = false;
  }

  // Fixed category list (mirrors server/importv2/categories.js FIXED_CATEGORIES).
  const FIXED_CATEGORIES = [
    'WOMEN>CLOTHING', 'WOMEN>BOTTOMS', 'WOMEN>SHOES', 'WOMEN>BAGS', 'WOMEN>ACCESSORIES',
    'MEN>CLOTHING', 'MEN>BOTTOMS', 'MEN>SHOES', 'MEN>BAGS', 'MEN>ACCESSORIES',
    'HOME', 'MISC'
  ];
  const DEPT_ALIASES = {
    CLOTHING: 'CLOTHING', APPAREL: 'CLOTHING', TOPS: 'CLOTHING', DRESSES: 'CLOTHING', OUTERWEAR: 'CLOTHING',
    SWIMWEAR: 'CLOTHING', SHIRTS: 'CLOTHING', BLOUSES: 'CLOTHING', TEES: 'CLOTHING', KNITS: 'CLOTHING',
    HOODS: 'CLOTHING', SETS: 'CLOTHING',
    BOTTOMS: 'BOTTOMS', BOTTOM: 'BOTTOMS', PANTS: 'BOTTOMS', TROUSERS: 'BOTTOMS', JEANS: 'BOTTOMS',
    SHORTS: 'BOTTOMS', JOGGERS: 'BOTTOMS', SKIRTS: 'BOTTOMS',
    SHOES: 'SHOES', FOOTWEAR: 'SHOES', HEELS: 'SHOES', SANDALS: 'SHOES', FLATS: 'SHOES', SNEAKERS: 'SHOES',
    BOOTS: 'SHOES', LOAFERS: 'SHOES',
    BAGS: 'BAGS', HANDBAGS: 'BAGS',
    ACCESSORIES: 'ACCESSORIES', JEWELLERY: 'ACCESSORIES', JEWELRY: 'ACCESSORIES', WATCHES: 'ACCESSORIES',
    BELTS: 'ACCESSORIES', HATS: 'ACCESSORIES', SCARVES: 'ACCESSORIES'
  };

  /** Map any tags (classifier / legacy / stored) to one fixed category path, or ''. */
  function toFixedCategory(tags) {
    const up = (tags || []).map((t) => String(t).trim().toUpperCase()).filter(Boolean);
    if (!up.length) return '';
    const joined = up.join('>');
    if (FIXED_CATEGORIES.includes(joined)) return joined;
    if (up.includes('HOME')) return 'HOME';
    const gender = up.find((t) => t === 'WOMEN' || t === 'MEN') || '';
    const dept = up.map((t) => DEPT_ALIASES[t]).find(Boolean) || '';
    if (gender && dept) return `${gender}>${dept}`;
    if (gender) return `${gender}>CLOTHING`;
    return dept ? `WOMEN>${dept}` : '';
  }

  function categoryToTags(cat) {
    return cat ? cat.split('>') : [];
  }

  function chipLabel(cat) {
    const parts = cat.split('>');
    return parts.length > 1 ? parts[1] : parts[0];
  }

  /** Hub taxonomy = fixed categories only (GET /plugin/v1/taxonomy). */
  async function loadTaxonomy() {
    if (cachedTaxonomy) return cachedTaxonomy;
    if (taxonomyPromise) return taxonomyPromise;
    taxonomyPromise = (async () => {
      try {
        const res = await global.BrandrApi.hubFetch('/plugin/v1/taxonomy');
        if (res.ok) {
          const data = await res.json();
          const cats = (data.categories || []).filter((c) => FIXED_CATEGORIES.includes(c));
          if (cats.length) {
            cachedTaxonomy = cats;
            return cachedTaxonomy;
          }
        }
      } catch (_) {}
      cachedTaxonomy = FIXED_CATEGORIES.slice();
      return cachedTaxonomy;
    })();
    return taxonomyPromise;
  }

  /**
   * Click-to-select category chips (no typing). Rows: WOMEN · MEN · OTHER.
   * Tags emitted: ['WOMEN','SHOES'] / ['HOME'] / ['MISC'].
   */
  function createChipTagEditor(container, options) {
    const opts = options || {};
    let categories = Array.isArray(opts.taxonomy) && opts.taxonomy.length && typeof opts.taxonomy[0] === 'string'
      ? opts.taxonomy : FIXED_CATEGORIES.slice();
    let selected = toFixedCategory(opts.tags || []);
    const onChange = opts.onChange || (() => {});

    const root = document.createElement('div');
    root.className = 'agent-import-cat-chips';
    container.appendChild(root);

    function emit() {
      onChange(categoryToTags(selected), { category: selected });
    }

    function render() {
      root.replaceChildren();
      const groups = [
        ['Women', categories.filter((c) => c.startsWith('WOMEN>'))],
        ['Men', categories.filter((c) => c.startsWith('MEN>'))],
        ['Other', categories.filter((c) => !c.includes('>'))]
      ];
      for (const [label, cats] of groups) {
        if (!cats.length) continue;
        const row = document.createElement('div');
        row.className = 'agent-import-cat-row';
        const lab = document.createElement('span');
        lab.className = 'agent-import-cat-row-label';
        lab.textContent = label;
        row.appendChild(lab);
        for (const cat of cats) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'agent-import-scene-chip agent-import-cat-chip' + (cat === selected ? ' selected' : '');
          btn.textContent = chipLabel(cat);
          btn.title = cat;
          btn.setAttribute('aria-pressed', String(cat === selected));
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (selected === cat) return;
            selected = cat;
            render();
            emit();
          });
          row.appendChild(btn);
        }
        root.appendChild(row);
      }
    }

    render();

    return {
      setTaxonomy(next) {
        if (Array.isArray(next) && next.length && typeof next[0] === 'string') categories = next;
        render();
      },
      setTagsFromClassifier(tags) {
        selected = toFixedCategory(tags);
        render();
        emit();
      },
      getTags() {
        return categoryToTags(selected);
      },
      getLabels() {
        return { category: selected };
      },
      destroy() {
        root.remove();
      }
    };
  }

  /** Compact 3-pill dropdowns: [GENDER][TYPE][BACKGROUND]. */
  function createPillTagEditor(container, options) {
    const opts = options || {};
    let categories = Array.isArray(opts.taxonomy) && opts.taxonomy.length ? opts.taxonomy : FIXED_CATEGORIES.slice();
    let selected = toFixedCategory(opts.tags || []);
    let scenes = normalizeScenes(opts.scenes);
    let scene = String(opts.backgroundName || '').trim();
    const onChange = opts.onChange || (() => {});
    const openMenus = [];
    const bodyMenus = [];
    const onDocClick = (e) => {
      if (e.target.closest('.agent-import-tag-pill-btn, .agent-import-tag-pill-menu')) return;
      closeMenus();
    };
    const onKey = (e) => { if (e.key === 'Escape') closeMenus(); };

    const root = document.createElement('div');
    root.className = 'agent-import-pill-tags';
    container.appendChild(root);
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onKey);

    function normalizeScenes(list) {
      return (Array.isArray(list) ? list : [])
        .map((s) => (typeof s === 'string' ? s : s && s.name))
        .map((s) => String(s || '').trim())
        .filter(Boolean);
    }

    function partsFromCategory(cat) {
      const segs = String(cat || '').split('>');
      return { group: segs[0] || 'WOMEN', child: segs[1] || 'CLOTHING' };
    }

    let { group, child } = partsFromCategory(selected);

    function emit() {
      selected = group === 'HOME' ? 'HOME' : group === 'MISC' ? 'MISC' : `${group}>${child}`;
      onChange(categoryToTags(selected), { category: selected, background: scene });
    }

    function closeMenus() {
      while (openMenus.length) {
        const menu = openMenus.pop();
        menu.hidden = true;
        menu.classList.remove('is-open');
        const btn = menu._pillBtn;
        if (btn) {
          btn.classList.remove('is-open');
          btn.setAttribute('aria-expanded', 'false');
        }
      }
    }

    function discardMenus() {
      closeMenus();
      for (const menu of bodyMenus) menu.remove();
      bodyMenus.length = 0;
    }

    function positionMenu(btn, menu) {
      const rect = btn.getBoundingClientRect();
      const width = Math.max(rect.width, 140);
      let left = rect.left;
      const maxLeft = Math.max(8, window.innerWidth - width - 8);
      if (left > maxLeft) left = maxLeft;
      menu.style.top = `${Math.round(rect.bottom + 4)}px`;
      menu.style.left = `${Math.round(left)}px`;
      menu.style.minWidth = `${Math.round(width)}px`;
    }

    function pill(label, values, value, onPick, { emptyLabel } = {}) {
      const wrap = document.createElement('div');
      wrap.className = 'agent-import-tag-pill';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'agent-import-tag-pill-btn';
      btn.textContent = value || label;
      btn.setAttribute('aria-haspopup', 'listbox');
      btn.setAttribute('aria-expanded', 'false');
      const menu = document.createElement('div');
      menu.className = 'agent-import-tag-pill-menu';
      menu.hidden = true;
      menu._pillBtn = btn;
      menu.setAttribute('role', 'listbox');

      for (const entry of values) {
        const v = typeof entry === 'string' ? entry : entry.value;
        const itemLabel = typeof entry === 'string' ? entry : entry.label;
        const item = document.createElement('button');
        item.type = 'button';
        item.setAttribute('role', 'option');
        item.textContent = itemLabel;
        if (!v) item.classList.add('is-empty');
        if ((v || '') === (value || '')) item.classList.add('is-selected');
        item.addEventListener('click', (e) => {
          e.stopPropagation();
          closeMenus();
          onPick(v);
          render();
          emit();
        });
        menu.appendChild(item);
      }

      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const willOpen = menu.hidden;
        closeMenus();
        if (willOpen) {
          positionMenu(btn, menu);
          menu.hidden = false;
          menu.classList.add('is-open');
          btn.classList.add('is-open');
          btn.setAttribute('aria-expanded', 'true');
          openMenus.push(menu);
        } else {
          btn.setAttribute('aria-expanded', 'false');
        }
      });
      document.body.appendChild(menu);
      bodyMenus.push(menu);
      wrap.append(btn);
      return wrap;
    }

    function childOptions() {
      const prefix = `${group}>`;
      return categories.filter((c) => c.startsWith(prefix)).map((c) => c.slice(prefix.length));
    }

    function styleOptions() {
      const opts = [{ value: '', label: 'AI decides' }];
      const names = scenes.slice();
      if (scene && !names.some((n) => n.toLowerCase() === scene.toLowerCase())) names.unshift(scene);
      for (const name of names) opts.push({ value: name, label: name });
      return opts;
    }

    function render() {
      discardMenus();
      root.replaceChildren();
      if (group === 'HOME' || group === 'MISC') {
        root.appendChild(pill('Group', ['WOMEN', 'MEN', 'HOME', 'MISC'], group, (v) => { group = v; child = 'CLOTHING'; }));
      } else {
        root.appendChild(pill('Group', ['WOMEN', 'MEN', 'HOME', 'MISC'], group, (v) => { group = v; child = v === 'HOME' || v === 'MISC' ? '' : 'CLOTHING'; }));
        const kids = childOptions();
        if (kids.length) root.appendChild(pill('Type', kids, child, (v) => { child = v; }));
      }
      // Always show the third background pill. Empty = AI decides.
      root.appendChild(pill('BACKGROUND', styleOptions(), scene, (v) => { scene = v || ''; }, { emptyLabel: 'BACKGROUND' }));
    }

    render();

    return {
      setTaxonomy(next) {
        if (Array.isArray(next) && next.length) categories = next;
        render();
      },
      setScenes(next) {
        scenes = normalizeScenes(next);
        render();
      },
      setTagsFromClassifier(tags) {
        selected = toFixedCategory(tags);
        ({ group, child } = partsFromCategory(selected));
        render();
        emit();
      },
      getTags() {
        return categoryToTags(selected);
      },
      getLabels() { return { category: selected, background: scene }; },
      destroy() {
        discardMenus();
        document.removeEventListener('click', onDocClick);
        document.removeEventListener('keydown', onKey);
        root.remove();
      },
    };
  }

  /**
   * Predict [GENDER, CATEGORY] tags from product title, extra keywords,
   * and variant size options.
   *
   * Signals used (in priority order):
   *   1. Size format: EU numbers 33–50 → SHOES; weight-based labels or
   *      letter sizes (S/M/L/XL…) → CLOTHING.
   *   2. Title / keyword scan for shoe/clothing/bag/accessories terms.
   *   3. Gender: Chinese 男/女, then English men/women keywords.
   *
   * Returns e.g. ['MEN', 'CLOTHING'] or ['WOMEN', 'SHOES'], or
   * fewer tags when signals are ambiguous.
   *
   * A manual pick by the user always wins (checked via tagsInitialized).
   *
   * @param {string} title
   * @param {string} keywords  — extra keywords (space- or comma-separated)
   * @param {Array<{name:string,values:Array<{value?:string,original?:string}>}>} sizeOptions
   * @returns {string[]}
   */
  function predictTagsFromProduct(title, keywords, sizeOptions) {
    const combined = String(title || '') + ' ' + String(keywords || '');
    const lower = combined.toLowerCase();

    // ── Category from size format (most reliable signal) ──────────────────
    let dept = '';
    for (const opt of (sizeOptions || [])) {
      if (typeof opt.name !== 'string') continue;
      if (!/size|尺码|尺寸/i.test(opt.name)) continue;
      const vals = (opt.values || []).map((v) =>
        String(v.value || v.original || '').trim()
      );
      // EU shoe sizes: ≥2 values that are bare integers 33–50
      const shoeNums = vals.filter((v) => {
        const n = Number(v);
        return Number.isInteger(n) && n >= 33 && n <= 50 && String(n) === v;
      });
      if (shoeNums.length >= 2) { dept = 'SHOES'; break; }
      // Weight-based: any value with kg/jin/斤 or "recommended weight"
      const hasWeight = vals.some(
        (v) => /\d[\s.,]*[-–]\s*\d[\s.,]*(kg|jin|斤|千克)/i.test(v) ||
               /recommended\s+weight/i.test(v)
      );
      if (hasWeight) { dept = 'CLOTHING'; break; }
      // Letter sizes (S/M/L/XL…): ≥2 values → clothing
      const letterSizes = vals.filter((v) =>
        /^(xs|s|m|l|xl|xxl|xxxl|[2-6]xl|one\s*size|free\s*size)$/i.test(v)
      );
      if (letterSizes.length >= 2) { dept = 'CLOTHING'; break; }
    }

    // ── Category from title/keywords if size format gave no signal ─────────
    if (!dept) {
      if (/\b(shoe|shoes|heel|heels|sandal|sandals|sneaker|sneakers|boot|boots|loafer|loafers|flat|flats|pump|pumps|mule|mules|stiletto)\b/.test(lower)) {
        dept = 'SHOES';
      } else if (/\b(jacket|coat|dress|dresses|pants|trousers|jeans|shorts|shirt|shirts|top|tops|blouse|blouses|hoodie|sweater|cardigan|skirt|tee|blazer|polo|vest)\b/.test(lower)) {
        dept = 'CLOTHING';
      } else if (/\b(bag|bags|handbag|handbags|tote|purse|backpack|clutch|satchel|crossbody)\b/.test(lower)) {
        dept = 'BAGS';
      } else if (/\b(accessories|accessory|sunglasses|hat|hats|belt|belts|scarf|scarves|watch|watches)\b/.test(lower)) {
        dept = 'ACCESSORIES';
      }
    }

    // ── Gender ─────────────────────────────────────────────────────────────
    let gender = '';
    // Chinese gender chars take priority
    if (/男/.test(combined)) gender = 'MEN';
    else if (/女/.test(combined)) gender = 'WOMEN';
    else if (/\b(men|man|mens|boy|boys|male)\b/.test(lower)) gender = 'MEN';
    else if (/\b(women|woman|womens|girl|girls|female|ladies|lady)\b/.test(lower)) gender = 'WOMEN';

    const tags = [];
    if (gender) tags.push(gender);
    if (dept) tags.push(dept);
    return tags;
  }

  global.ImportDockTags = {
    loadTaxonomy,
    createTagSlotEditor: createPillTagEditor,
    createChipTagEditor,
    createPillTagEditor,
    toFixedCategory,
    FIXED_CATEGORIES,
    listingTagsToLabels,
    labelsToListingTags,
    classifierTagsToLabels,
    predictTagsFromProduct
  };
})(typeof window !== 'undefined' ? window : global);
