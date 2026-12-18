/**
 * Review-panel variant edits. Mutates the job payload that Shopify push reads
 * (shopifyOptions + variantCombinations + variant_pricing).
 */
import { sortUniqueSizeValues } from './variantSort.js';
import { isColorOptionName, isSizeOptionName } from './locale.js';
import { repairPayloadOptions } from './variantOptions.js';

export function optionValueName(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v.trim();
  return String(v.name || v.value || '').trim();
}

export function findOptionIndex(options, kind) {
  const list = options || [];
  const want = String(kind || '').trim().toLowerCase();
  if (want === 'colour' || want === 'color') {
    return list.findIndex((o) => isColorOptionName(o.name || ''));
  }
  if (want === 'size') {
    return list.findIndex((o) => isSizeOptionName(o.name || ''));
  }
  const byName = list.findIndex((o) => String(o.name || '').trim().toLowerCase() === want);
  if (byName >= 0) return byName;
  if (/^\d+$/.test(want) && Number(want) < list.length) return Number(want);
  return -1;
}

function ensureArrays(payload) {
  if (!Array.isArray(payload.shopifyOptions)) payload.shopifyOptions = [];
  if (!Array.isArray(payload.variantCombinations)) payload.variantCombinations = [];
}

function materialize(payload) {
  ensureArrays(payload);
  // A job whose shopifyOptions lost an axis (Model, Style...) is repaired from its combos on first edit.
  repairPayloadOptions(payload);
  const colourIdx = findOptionIndex(payload.shopifyOptions, 'colour');
  const cleaned = (payload._cleanedColours || []).map((n) => String(n || '').trim()).filter(Boolean);
  if (colourIdx < 0 && cleaned.length && !payload.variantCombinations.length) {
    payload.shopifyOptions.unshift({
      name: 'Color',
      values: cleaned.map((n) => ({ name: n, value: n })),
    });
  }
  if (payload.variantCombinations.length) return;
  const lists = payload.shopifyOptions.map((o) => (o.values || []).map(optionValueName).filter(Boolean));
  if (!lists.length || lists.some((list) => !list.length)) return;
  let tuples = [[]];
  for (const list of lists) tuples = tuples.flatMap((t) => list.map((v) => [...t, v]));
  const price = Number(payload.cost_cny || payload.unitPriceRMB || 0) || null;
  const weight = Number(payload.weight_g || 0) || null;
  payload.variantCombinations = tuples.map((optionValues, i) => ({
    optionValues,
    label: optionValues.join(' / '),
    skuId: `sku-${i + 1}`,
    price,
    weight,
  }));
}

function resolveStored(payload, opt, display) {
  const want = String(display || '').trim();
  const values = (opt?.values || []).map(optionValueName);
  if (values.includes(want)) return want;
  const lower = want.toLowerCase();
  const ci = values.find((v) => v.toLowerCase() === lower);
  if (ci) return ci;
  const renames = payload._colourRenames || {};
  for (const [from, to] of Object.entries(renames)) {
    if (String(to).trim().toLowerCase() === lower && values.includes(from)) return from;
  }
  const cleaned = payload._cleanedColours || [];
  const idx = cleaned.findIndex((n) => String(n).trim().toLowerCase() === lower);
  if (idx >= 0 && values[idx]) return values[idx];
  return want;
}

function dropCleaned(payload, raw, display) {
  const cleaned = [...(payload._cleanedColours || [])];
  const names = [display, raw, payload._colourRenames?.[raw]].filter(Boolean).map((n) => String(n).trim().toLowerCase());
  payload._cleanedColours = cleaned.filter((n) => !names.includes(String(n).trim().toLowerCase()));
  const images = payload.image_pipeline?.variantImages;
  if (images) {
    for (const key of Object.keys(images)) {
      if (names.includes(String(key).trim().toLowerCase())) delete images[key];
    }
  }
}

function comboLabel(combo) {
  return combo?.label || (combo?.optionValues || []).filter(Boolean).join(' / ');
}

function dropSkus(payload, skus, labels) {
  const skuSet = new Set(skus.filter(Boolean).map(String));
  const labelSet = new Set(labels.filter(Boolean));
  const groups = payload.variant_pricing?.groups;
  if (groups) {
    for (const g of groups) {
      if (g.sku_ids) g.sku_ids = g.sku_ids.filter((id) => !skuSet.has(String(id)));
      if (g.titles) g.titles = g.titles.filter((t) => !labelSet.has(t));
    }
  }
  if (payload.variantPricesStock) {
    for (const label of labelSet) delete payload.variantPricesStock[label];
  }
}

function siblingPrice(payload, sibling) {
  if (!sibling) return {};
  const table = payload.variantPricesStock || {};
  const fromTable = sibling.label ? table[sibling.label] : null;
  return {
    price: sibling.price ?? fromTable?.price ?? null,
    weight: sibling.weight ?? fromTable?.weight ?? null,
    inventory: sibling.inventory ?? fromTable?.stock ?? null,
    table: fromTable,
  };
}

function attachGroup(payload, skuId, donorSku, label) {
  const groups = payload.variant_pricing?.groups;
  if (!groups?.length || !skuId) return;
  const group = groups.find((g) => (g.sku_ids || []).map(String).includes(String(donorSku || ''))) || groups[0];
  group.sku_ids = [...(group.sku_ids || [])];
  if (!group.sku_ids.map(String).includes(String(skuId))) group.sku_ids.push(skuId);
  if (label) {
    group.titles = [...(group.titles || [])];
    if (!group.titles.includes(label)) group.titles.push(label);
  }
}

function pruneUnusedValues(payload) {
  const combos = payload.variantCombinations || [];
  for (const [idx, opt] of (payload.shopifyOptions || []).entries()) {
    const used = new Set(combos.map((c) => String((c.optionValues || [])[idx] || '').trim()).filter(Boolean));
    const removed = (opt.values || []).map(optionValueName).filter((name) => name && !used.has(name));
    opt.values = (opt.values || []).filter((v) => used.has(optionValueName(v)));
    for (const raw of removed) dropCleaned(payload, raw, raw);
  }
}

function syncFallbackVariants(payload) {
  const opts = payload.shopifyOptions || [];
  const colorIdx = findOptionIndex(opts, 'colour');
  const sizeIdx = findOptionIndex(opts, 'size');
  const variants = (payload.variantCombinations || []).map((combo) => ({
    color: colorIdx >= 0 ? String((combo.optionValues || [])[colorIdx] || '').trim() : '',
    size: sizeIdx >= 0 ? String((combo.optionValues || [])[sizeIdx] || '').trim() : '',
    optionValues: (combo.optionValues || []).map((v) => String(v || '').trim()),
    name: comboLabel(combo),
    sku_id: combo.skuId || '',
    price: combo.price ?? null,
  }));
  payload.variants = variants;
  if (payload.stage1 && typeof payload.stage1 === 'object') payload.stage1.variants = variants;
}

function sortSizeValues(payload) {
  const idx = findOptionIndex(payload.shopifyOptions, 'size');
  if (idx < 0) return;
  const opt = payload.shopifyOptions[idx];
  const names = (opt.values || []).map(optionValueName).filter(Boolean);
  const numeric = names.length > 0 && names.every((n) => /^-?\d+(\.\d+)?$/.test(n));
  const ordered = sortUniqueSizeValues(names, { shoe: numeric });
  const byName = new Map((opt.values || []).map((v) => [optionValueName(v).toLowerCase(), v]));
  opt.values = ordered.map((n) => byName.get(String(n).toLowerCase())).filter(Boolean);
}

function slugPart(value) {
  const s = String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return s.slice(0, 32) || 'x';
}

function nextSku(optionValues, used) {
  const base = optionValues.filter(Boolean).map(slugPart).join('-') || 'variant';
  let skuId = base;
  let n = 2;
  while (used.has(skuId)) {
    skuId = `${base}-${n}`;
    n += 1;
  }
  used.add(skuId);
  return skuId;
}

function optionKindName(kind) {
  const want = String(kind || '').toLowerCase();
  if (want === 'size') return 'Size';
  return 'Color';
}

export function addOptionValue(payload, { option, name, imageUrl } = {}) {
  const label = String(name || '').trim();
  if (!label) return { error: 'Name required' };
  materialize(payload);
  let idx = findOptionIndex(payload.shopifyOptions, option);
  let createdAxis = false;
  if (idx < 0) {
    const created = { name: optionKindName(option), values: [] };
    if (String(option || '').toLowerCase() === 'size') payload.shopifyOptions.push(created);
    else payload.shopifyOptions.unshift(created);
    idx = payload.shopifyOptions.indexOf(created);
    createdAxis = true;
    for (const combo of payload.variantCombinations) {
      const optionValues = [...(combo.optionValues || [])];
      optionValues.splice(idx, 0, label);
      combo.optionValues = optionValues;
      combo.label = optionValues.filter(Boolean).join(' / ');
    }
  }
  const opt = payload.shopifyOptions[idx];
  if ((opt.values || []).some((v) => optionValueName(v).toLowerCase() === label.toLowerCase())) {
    return { error: 'That option value already exists' };
  }
  const entry = { name: label, value: label };
  if (imageUrl) entry.imageUrl = imageUrl;
  opt.values = [...(opt.values || []), entry];

  if (createdAxis && payload.variantCombinations.length) {
    const colourIdx = findOptionIndex(payload.shopifyOptions, 'colour');
    if (idx === colourIdx) {
      const cleaned = [...(payload._cleanedColours || [])];
      if (!cleaned.some((n) => String(n).trim().toLowerCase() === label.toLowerCase())) cleaned.push(label);
      payload._cleanedColours = cleaned;
    }
    syncFallbackVariants(payload);
    return { ok: true, added: payload.variantCombinations.length };
  }

  const others = payload.shopifyOptions.map((_, i) => i).filter((i) => i !== idx);
  const existing = payload.variantCombinations || [];
  let tuples = [[]];
  if (others.length) {
    const seen = new Set();
    tuples = [];
    for (const combo of existing) {
      const parts = others.map((i) => String((combo.optionValues || [])[i] || '').trim());
      if (parts.some((p) => !p)) continue;
      const key = parts.join('\0');
      if (seen.has(key)) continue;
      seen.add(key);
      tuples.push(parts);
    }
    if (!tuples.length) {
      tuples = [[]];
      for (const i of others) {
        const vals = (payload.shopifyOptions[i].values || []).map(optionValueName).filter(Boolean);
        tuples = tuples.flatMap((t) => (vals.length ? vals.map((v) => [...t, v]) : [t]));
      }
    }
  }

  const used = new Set(existing.map((c) => String(c.skuId || '')));
  const created = [];
  tuples.forEach((tuple) => {
    const optionValues = new Array(payload.shopifyOptions.length).fill('');
    optionValues[idx] = label;
    others.forEach((optIdx, tupleIdx) => { optionValues[optIdx] = tuple[tupleIdx] || ''; });
    const sibling = existing.find((c) => others.every((optIdx, tupleIdx) => String((c.optionValues || [])[optIdx] || '').trim() === optionValues[optIdx])) || existing[0] || null;
    const inherited = siblingPrice(payload, sibling);
    const skuId = nextSku(optionValues, used);
    const combo = {
      optionValues,
      label: optionValues.filter(Boolean).join(' / '),
      skuId,
      price: inherited.price,
      weight: inherited.weight,
      inventory: inherited.inventory,
      imageUrl: imageUrl || '',
    };
    created.push(combo);
    if (inherited.table) {
      payload.variantPricesStock = { ...(payload.variantPricesStock || {}), [combo.label]: { ...inherited.table } };
    }
    attachGroup(payload, skuId, sibling?.skuId, combo.label);
  });
  payload.variantCombinations = [...existing, ...created];

  const colourIdx = findOptionIndex(payload.shopifyOptions, 'colour');
  if (idx === colourIdx) {
    const cleaned = [...(payload._cleanedColours || [])];
    if (!cleaned.some((n) => String(n).trim().toLowerCase() === label.toLowerCase())) cleaned.push(label);
    payload._cleanedColours = cleaned;
    if (imageUrl) {
      payload.image_pipeline = payload.image_pipeline || {};
      payload.image_pipeline.variantImages = { ...(payload.image_pipeline.variantImages || {}), [label]: imageUrl };
    }
  }
  sortSizeValues(payload);
  syncFallbackVariants(payload);
  return { ok: true, added: created.length, skuIds: created.map((c) => c.skuId) };
}

export function renameOptionValue(payload, { option, from, to } = {}) {
  const prev = String(from || '').trim();
  const nextName = String(to || '').trim();
  if (!prev || !nextName) return { error: 'Name required' };
  if (prev.toLowerCase() === nextName.toLowerCase()) return { ok: true, renamed: 0 };
  materialize(payload);
  const idx = findOptionIndex(payload.shopifyOptions, option);
  if (idx < 0) return { error: 'Option not found' };
  const opt = payload.shopifyOptions[idx];
  if ((opt.values || []).some((v) => optionValueName(v).toLowerCase() === nextName.toLowerCase())) {
    return { error: 'That option value already exists' };
  }
  let renamed = 0;
  opt.values = (opt.values || []).map((v) => {
    if (optionValueName(v).toLowerCase() !== prev.toLowerCase()) return v;
    renamed += 1;
    return { ...v, name: nextName, value: nextName };
  });
  if (!renamed) return { error: 'Value not found' };
  for (const combo of payload.variantCombinations || []) {
    const parts = [...(combo.optionValues || [])];
    if (String(parts[idx] || '').trim().toLowerCase() === prev.toLowerCase()) {
      parts[idx] = nextName;
      combo.optionValues = parts;
      combo.label = parts.filter(Boolean).join(' / ');
    }
  }
  if (findOptionIndex(payload.shopifyOptions, 'colour') === idx) {
    payload._cleanedColours = (payload._cleanedColours || []).map((n) => (
      String(n).trim().toLowerCase() === prev.toLowerCase() ? nextName : n
    ));
    const images = payload.image_pipeline?.variantImages;
    if (images?.[prev] != null && images[nextName] == null) {
      images[nextName] = images[prev];
      delete images[prev];
    }
  }
  sortSizeValues(payload);
  syncFallbackVariants(payload);
  return { ok: true, renamed };
}

export function removeOptionValue(payload, { option, value } = {}) {
  const display = String(value || '').trim();
  if (!display) return { error: 'Value required' };
  materialize(payload);
  const idx = findOptionIndex(payload.shopifyOptions, option);
  if (idx < 0) return { error: 'Option not found' };
  const opt = payload.shopifyOptions[idx];
  const raw = resolveStored(payload, opt, display);
  const before = opt.values || [];
  const nextValues = before.filter((v) => optionValueName(v).toLowerCase() !== raw.toLowerCase());
  if (nextValues.length === before.length) return { error: 'Value not found' };
  opt.values = nextValues;
  const removed = [];
  const kept = [];
  for (const combo of payload.variantCombinations || []) {
    const part = String((combo.optionValues || [])[idx] || '').trim();
    if (part.toLowerCase() === raw.toLowerCase()) removed.push(combo);
    else kept.push(combo);
  }
  payload.variantCombinations = kept;
  dropSkus(payload, removed.map((c) => c.skuId), removed.map(comboLabel));
  dropCleaned(payload, raw, display);
  if (!opt.values.length) {
    payload.shopifyOptions.splice(idx, 1);
    payload.variantCombinations = payload.variantCombinations.map((combo) => {
      const optionValues = (combo.optionValues || []).filter((_, i) => i !== idx);
      return { ...combo, optionValues, label: optionValues.filter(Boolean).join(' / ') };
    });
  }
  sortSizeValues(payload);
  syncFallbackVariants(payload);
  return { ok: true, removed: removed.length };
}

export function updateVariantFields(payload, { skuId, salePrice, sku } = {}) {
  materialize(payload);
  const want = String(skuId || '').trim();
  const combo = (payload.variantCombinations || []).find((c) => String(c.skuId || '') === want);
  if (!combo) return { error: 'Variant not found' };
  if (salePrice != null && salePrice !== '') {
    const n = Number(salePrice);
    if (!(n > 0)) return { error: 'Price required' };
    combo.sale_price = Math.round(n * 100) / 100;
  }
  if (sku != null) {
    const next = String(sku).trim();
    if (!next) return { error: 'SKU required' };
    const clash = (payload.variantCombinations || []).some((c) => c !== combo && String(c.skuId || '') === next);
    if (clash) return { error: 'SKU already used' };
    const prev = String(combo.skuId || '');
    combo.skuId = next;
    for (const group of payload.variant_pricing?.groups || []) {
      if (!Array.isArray(group.sku_ids)) continue;
      group.sku_ids = group.sku_ids.map((id) => (String(id) === prev ? next : id));
    }
  }
  syncFallbackVariants(payload);
  return { ok: true, skuId: combo.skuId, salePrice: combo.sale_price ?? null };
}

export function setComboImage(payload, { skuId, imageUrl } = {}) {
  materialize(payload);
  const want = String(skuId || '').trim();
  const combo = (payload.variantCombinations || []).find((c) => String(c.skuId || '') === want);
  if (!combo) return { error: 'Variant not found' };
  const url = String(imageUrl || '').trim();
  combo.imageUrl = url;
  const colourIdx = findOptionIndex(payload.shopifyOptions, 'colour');
  if (colourIdx >= 0) {
    const colour = String((combo.optionValues || [])[colourIdx] || '').trim();
    const opt = payload.shopifyOptions[colourIdx];
    opt.values = (opt.values || []).map((v) => {
      if (optionValueName(v).toLowerCase() !== colour.toLowerCase()) return v;
      const name = optionValueName(v);
      return { ...v, name, value: v.value || name, imageUrl: url };
    });
    if (colour && url) {
      payload.image_pipeline = payload.image_pipeline || {};
      payload.image_pipeline.variantImages = { ...(payload.image_pipeline.variantImages || {}), [colour]: url };
    }
  }
  return { ok: true };
}

/** Set the Review/push thumbnail for a colour (and renamed aliases). */
export function setColourVariantImage(payload, { colour, imageUrl } = {}) {
  materialize(payload);
  const name = String(colour || '').trim();
  const url = String(imageUrl || '').trim();
  if (!name || !url) return { error: 'colour and imageUrl required' };
  const colourIdx = findOptionIndex(payload.shopifyOptions, 'colour');
  const keys = new Set([name]);
  for (const [from, to] of Object.entries(payload._colourRenames || {})) {
    if (from.toLowerCase() === name.toLowerCase()) keys.add(to);
    if (to.toLowerCase() === name.toLowerCase()) keys.add(from);
  }
  const wanted = new Set([...keys].map((k) => String(k).trim().toLowerCase()).filter(Boolean));
  payload.image_pipeline = payload.image_pipeline || {};
  const variantImages = { ...(payload.image_pipeline.variantImages || {}) };
  for (const key of keys) variantImages[key] = url;
  payload.image_pipeline.variantImages = variantImages;
  if (colourIdx >= 0) {
    const opt = payload.shopifyOptions[colourIdx];
    opt.values = (opt.values || []).map((v) => {
      const n = optionValueName(v);
      if (!wanted.has(n.toLowerCase())) return v;
      return { ...v, name: n, value: v.value || n, imageUrl: url };
    });
  }
  if (colourIdx >= 0) {
    for (const combo of payload.variantCombinations || []) {
      const cname = String((combo.optionValues || [])[colourIdx] || '').trim();
      if (wanted.has(cname.toLowerCase())) combo.imageUrl = url;
    }
  }
  return { ok: true };
}

/** Replace the variant slice the review editor sends. Push reads these fields. */
export function applyVariantDraft(payload, draft = {}) {
  if (!draft || typeof draft !== 'object') return { error: 'Draft required' };
  if (Array.isArray(draft.shopifyOptions)) payload.shopifyOptions = draft.shopifyOptions;
  if (Array.isArray(draft.variantCombinations)) payload.variantCombinations = draft.variantCombinations;
  if (Array.isArray(draft._cleanedColours)) payload._cleanedColours = draft._cleanedColours;
  if (draft.variant_pricing) payload.variant_pricing = draft.variant_pricing;
  if (draft.variantPricesStock) payload.variantPricesStock = draft.variantPricesStock;
  if (draft._colourRenames) payload._colourRenames = draft._colourRenames;
  if (draft.image_pipeline?.variantImages) {
    payload.image_pipeline = { ...(payload.image_pipeline || {}), variantImages: draft.image_pipeline.variantImages };
  }
  sortSizeValues(payload);
  syncFallbackVariants(payload);
  return { ok: true, count: (payload.variantCombinations || []).length };
}

export function removeVariant(payload, { label, skuId } = {}) {
  materialize(payload);
  const wantLabel = String(label || '').trim();
  const wantSku = String(skuId || '').trim();
  if (!wantLabel && !wantSku) return { error: 'Variant required' };
  const removed = [];
  const kept = [];
  for (const combo of payload.variantCombinations || []) {
    const hit = (wantSku && String(combo.skuId || '') === wantSku)
      || (wantLabel && comboLabel(combo) === wantLabel);
    if (hit) removed.push(combo);
    else kept.push(combo);
  }
  if (!removed.length) return { error: 'Variant not found' };
  payload.variantCombinations = kept;
  dropSkus(payload, removed.map((c) => c.skuId), removed.map(comboLabel));
  pruneUnusedValues(payload);
  syncFallbackVariants(payload);
  return { ok: true, removed: removed.length };
}
