/**
 * 3-slot tag editor for Import Dock — [CATEGORY][SUB or TYPE][NICHE].
 * Storage is 4-tier (category, subcategory, productType, modifier); the
 * middle slot collapses sub/type (TYPE replaces SUBCATEGORY when set) and
 * NICHE (modifier) is the only violet slot. Mirrors the app's
 * ListingTagInput / buildThreeEditorSlots logic.
 */
(function (global) {
  'use strict';

  const TAXONOMY_API = '/api/pipeline/extension-taxonomy'; // local app only; hub mode uses the built-in default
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

  async function loadTaxonomy() {
    if (cachedTaxonomy) return cachedTaxonomy;
    if (taxonomyPromise) return taxonomyPromise;

    taxonomyPromise = (async () => {
      try {
        const res = await global.BrandrApi.localFetch(TAXONOMY_API);
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.taxonomy) && data.taxonomy.length) {
            cachedTaxonomy = data.taxonomy;
            return cachedTaxonomy;
          }
        }
      } catch (_) {}
      cachedTaxonomy = global.ExtensionTaxonomyDefault || [];
      return cachedTaxonomy;
    })();

    return taxonomyPromise;
  }

  function createThreeTagEditor(container, options) {
    const opts = options || {};
    let taxonomy = opts.taxonomy || [];
    let labels = opts.labels || listingTagsToLabels(opts.tags || []);
    let activeSlot = null;
    let draft = '';
    let onChange = opts.onChange || (() => {});

    const slotsRow = document.createElement('div');
    slotsRow.className = 'agent-import-tag-slots';
    container.appendChild(slotsRow);

    document.addEventListener('mousedown', (e) => {
      if (bodySuggestEl && !bodySuggestEl.contains(e.target) && !slotsRow.contains(e.target)) {
        hideBodySuggest();
      }
    });

    function emit() {
      onChange(labelsToListingTags(labels), labels);
    }

    function refreshSuggest(anchorEl) {
      const suggestions = getTagSuggestions(
        taxonomy,
        activeSlot,
        labels.groupLabel,
        labels.childLabel,
        draft
      );
      showBodySuggest(anchorEl, suggestions, (picked) => commitValue(picked));
    }

    function commitValue(value) {
      if (activeSlot === null) return;
      const trimmed = String(value || '').trim();
      if (!trimmed && activeSlot !== 'niche') return;

      if (activeSlot === 'category') {
        const g = findGroupByLabel(taxonomy, trimmed);
        labels = {
          groupLabel: trimmed,
          childLabel: g?.children?.[0]?.label || '',
          productTypeLabel: 'General',
          modifierLabel: 'General'
        };
      } else if (activeSlot === 'middle') {
        const group = findGroupByLabel(taxonomy, labels.groupLabel);
        const ownerChild = group?.children?.find((c) =>
          childProductTypes(c).some((t) => norm(String(t)) === norm(trimmed))
        );
        const matchedChild = findChildByLabel(group, trimmed);
        if (ownerChild) {
          // Known product type → set its subcategory + type.
          labels = { ...labels, childLabel: ownerChild.label, productTypeLabel: trimmed };
        } else if (matchedChild) {
          // Known subcategory → set it, clear type.
          labels = { ...labels, childLabel: matchedChild.label, productTypeLabel: 'General' };
        } else {
          // New value → treat as a type under the current subcategory.
          labels = { ...labels, productTypeLabel: trimmed };
        }
      } else {
        labels = { ...labels, modifierLabel: trimmed || 'General' };
      }

      activeSlot = null;
      draft = '';
      hideBodySuggest();
      render();
      emit();
    }

    function openSlot(slotKey, anchorEl, initialDraft) {
      activeSlot = slotKey;
      draft = initialDraft || '';
      render();
      const input = slotsRow.querySelector('input.agent-import-tag-slot');
      if (input) {
        setTimeout(() => {
          input.focus();
          refreshSuggest(input);
        }, 0);
      } else if (anchorEl) {
        refreshSuggest(anchorEl);
      }
    }

    function render() {
      slotsRow.replaceChildren();
      const editorSlots = buildThreeSlots(labels);

      editorSlots.forEach((slot) => {
        const wrap = document.createElement('div');
        wrap.className = 'agent-import-tag-slot-wrap';

        if (activeSlot === slot.key) {
          const input = document.createElement('input');
          input.type = 'text';
          input.className = slotClass(slot);
          input.value = draft;
          input.placeholder = SLOT_LABELS[slot.key];
          input.addEventListener('input', () => {
            draft = input.value;
            refreshSuggest(input);
          });
          input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ',') {
              e.preventDefault();
              commitValue(draft);
            } else if (e.key === 'Escape') {
              activeSlot = null;
              draft = '';
              hideBodySuggest();
              render();
            } else if (e.key === 'Backspace' && !draft && slot.key === 'niche') {
              commitValue('');
            }
          });
          input.addEventListener('blur', () => {
            setTimeout(() => {
              if (activeSlot !== slot.key) return;
              if (slot.key === 'niche' && !draft.trim()) {
                activeSlot = null;
                hideBodySuggest();
                render();
                return;
              }
              if (draft.trim()) commitValue(draft);
              else {
                activeSlot = null;
                hideBodySuggest();
                render();
              }
            }, 150);
          });
          wrap.appendChild(input);
        } else {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = slotClass(slot);
          btn.textContent = slot.empty ? SLOT_LABELS[slot.key] : slot.label.toUpperCase();
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            openSlot(slot.key, btn, slot.empty ? '' : slot.label);
          });
          wrap.appendChild(btn);
        }

        slotsRow.appendChild(wrap);
      });
    }

    render();

    return {
      setTaxonomy(next) {
        taxonomy = next || [];
        render();
      },
      setTagsFromClassifier(tags) {
        labels = classifierTagsToLabels(tags, taxonomy);
        render();
        emit();
      },
      getTags() {
        return labelsToListingTags(labels);
      },
      getLabels() {
        return { ...labels };
      },
      destroy() {
        hideBodySuggest();
      }
    };
  }

  global.ImportDockTags = {
    loadTaxonomy,
    createTagSlotEditor: createThreeTagEditor,
    createThreeTagEditor,
    listingTagsToLabels,
    labelsToListingTags,
    classifierTagsToLabels
  };
})(typeof window !== 'undefined' ? window : global);
