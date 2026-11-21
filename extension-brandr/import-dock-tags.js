/**
 * Import Dock tags — click-to-select chips from the fixed category list
 * (WOMEN/MEN > CLOTHING, BOTTOMS, SHOES, BAGS, ACCESSORIES, plus HOME, MISC).
 * No typing, no niche slot. Style/background is the scene chip row in import-dock.js.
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

  /** Compact 3-pill dropdowns: gender/group · category · style background. */
  function createPillTagEditor(container, options) {
    const opts = options || {};
    let categories = Array.isArray(opts.taxonomy) && opts.taxonomy.length ? opts.taxonomy : FIXED_CATEGORIES.slice();
    let selected = toFixedCategory(opts.tags || []);
    const scenes = Array.isArray(opts.scenes) ? opts.scenes : [];
    let scene = opts.backgroundName || '';
    const onChange = opts.onChange || (() => {});

    const root = document.createElement('div');
    root.className = 'agent-import-pill-tags';
    container.appendChild(root);

    function partsFromCategory(cat) {
      const segs = String(cat || '').split('>');
      return { group: segs[0] || 'WOMEN', child: segs[1] || 'CLOTHING' };
    }

    let { group, child } = partsFromCategory(selected);

    function emit() {
      selected = group === 'HOME' ? 'HOME' : group === 'MISC' ? 'MISC' : `${group}>${child}`;
      const tags = categoryToTags(selected);
      if (scene) tags.push(scene.toUpperCase());
      onChange(tags, { category: selected, background: scene });
    }

    function pill(label, values, value, onPick) {
      const wrap = document.createElement('div');
      wrap.className = 'agent-import-pill';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'agent-import-pill-btn';
      btn.textContent = value || label;
      const menu = document.createElement('div');
      menu.className = 'agent-import-pill-menu';
      menu.hidden = true;
      for (const v of values) {
        const item = document.createElement('button');
        item.type = 'button';
        item.textContent = v;
        item.addEventListener('click', (e) => {
          e.stopPropagation();
          menu.hidden = true;
          onPick(v);
          render();
          emit();
        });
        menu.appendChild(item);
      }
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        menu.hidden = !menu.hidden;
      });
      wrap.append(btn, menu);
      return wrap;
    }

    function childOptions() {
      const prefix = `${group}>`;
      return categories.filter((c) => c.startsWith(prefix)).map((c) => c.slice(prefix.length));
    }

    function render() {
      root.replaceChildren();
      if (group === 'HOME' || group === 'MISC') {
        root.appendChild(pill('Group', ['WOMEN', 'MEN', 'HOME', 'MISC'], group, (v) => { group = v; child = 'CLOTHING'; }));
      } else {
        root.appendChild(pill('Group', ['WOMEN', 'MEN', 'HOME', 'MISC'], group, (v) => { group = v; child = v === 'HOME' || v === 'MISC' ? '' : 'CLOTHING'; }));
        const kids = childOptions();
        if (kids.length) root.appendChild(pill('Type', kids, child, (v) => { child = v; }));
      }
      if (scenes.length) {
        root.appendChild(pill('Style', scenes, scene || 'Style', (v) => { scene = v; }));
      }
    }

    render();

    return {
      setTaxonomy(next) {
        if (Array.isArray(next) && next.length) categories = next;
        render();
      },
      setTagsFromClassifier(tags) {
        selected = toFixedCategory(tags);
        ({ group, child } = partsFromCategory(selected));
        render();
        emit();
      },
      getTags() {
        const tags = categoryToTags(selected);
        if (scene) tags.push(scene.toUpperCase());
        return tags;
      },
      getLabels() { return { category: selected, background: scene }; },
      destroy() { root.remove(); },
    };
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
    classifierTagsToLabels
  };
})(typeof window !== 'undefined' ? window : global);
