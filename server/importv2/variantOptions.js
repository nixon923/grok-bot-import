/**
 * Option reconciliation for non-standard variants (Model, Style, Compatibility...).
 * Pure and deterministic: no DB, no AI. Repairs jobs whose shopifyOptions lost an
 * axis that variantCombinations still carries, and splits "A / B / C" labels whose
 * values themselves contain a slash.
 */
import { isColorOptionName, isSizeOptionName, isUniversalSizeToken } from './locale.js';

const CJK_OPTION_NAMES = [
  [/型号|适用型号|手机型号/, 'Model'],
  [/规格|款式/, 'Style'],
  [/材质/, 'Material'],
  [/尺寸|尺码/, 'Size'],
  [/颜色/, 'Color'],
];
const CJK = /[\u3400-\u9fff]/;
const DEVICE_RE = /\b(iphone|samsung|galaxy|pixel|ipad|airpods|huawei|xiaomi|redmi|oneplus|oppo|vivo|pro\s*max|ultra|plus|mini|a\d{2}|s\d{2})\b/i;
const ONE_SIZE_RE = /^(one\s*size|einheitsgr(ö|oe)(ß|ss)e|taille\s*unique|talla\s*[uú]nica|taglia\s*unica|os)$/i;

export function optionText(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v.trim();
  return String(v.name ?? v.value ?? '').trim();
}

export function inferOptionName(values, index, existingName) {
  const existing = String(existingName || '').trim();
  if (existing && !/^option\s*\d+$/i.test(existing)) {
    if (!CJK.test(existing)) return existing;
    for (const [re, name] of CJK_OPTION_NAMES) if (re.test(existing)) return name;
  }
  const vals = (values || []).map(optionText).filter(Boolean);
  if (vals.length) {
    if (vals.some((v) => DEVICE_RE.test(v))) return 'Model';
    const sizeLike = vals.filter((v) => isUniversalSizeToken(v) || ONE_SIZE_RE.test(v)).length;
    if (sizeLike / vals.length > 0.5) return 'Size';
  }
  return `Option ${index + 1}`;
}

/**
 * Split a variant label into option values without losing slashes that belong to a value.
 * "Blue / Samsung a17 / A18" with known first values ["Blue"] -> ["Blue", "Samsung a17 / A18"].
 */
export function splitVariantLabel(label, { expectedCount, knownFirstValues } = {}) {
  const text = String(label || '').trim();
  if (!text) return [];
  const known = [...new Set((knownFirstValues || []).map(optionText).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  const lower = text.toLowerCase();
  for (const first of known) {
    const prefix = `${first.toLowerCase()} / `;
    if (lower.startsWith(prefix)) {
      const rest = text.slice(prefix.length).trim();
      return rest ? [text.slice(0, first.length), rest] : [text.slice(0, first.length)];
    }
    const tight = `${first.toLowerCase()}/`;
    if (lower.startsWith(tight) && text.length > tight.length) {
      return [text.slice(0, first.length), text.slice(tight.length).trim()];
    }
  }
  const spaced = /\s+\/\s+/;
  const count = Number(expectedCount) || 0;
  if (count < 2) {
    const m = spaced.exec(text);
    if (!m) return [text];
    return [text.slice(0, m.index).trim(), text.slice(m.index + m[0].length).trim()].filter(Boolean);
  }
  const parts = text.split(spaced.test(text) ? spaced : /\s*\/\s*/).map((p) => p.trim()).filter(Boolean);
  if (parts.length <= count) return parts;
  return [...parts.slice(0, count - 1), parts.slice(count - 1).join(' / ')];
}

function comboValues(combo, opts, knownFirst) {
  const have = Array.isArray(combo?.optionValues)
    ? combo.optionValues.map((v) => String(v ?? '').trim())
    : [];
  const label = String(combo?.label || '').trim();
  if (!have.some(Boolean)) {
    if (!label) return [];
    const expected = opts.length >= 2 ? opts.length : (/\s+\/\s+/.test(label) ? 2 : 1);
    return splitVariantLabel(label, { expectedCount: expected, knownFirstValues: knownFirst });
  }
  // optionValues present but shorter than the label says: append the remainder as extra axes.
  const joined = have.filter(Boolean).join(' / ');
  if (label && label.length > joined.length && label.toLowerCase().startsWith(`${joined.toLowerCase()} / `)) {
    const rest = label.slice(joined.length + 3).trim();
    const missing = Math.max(1, opts.length - have.length);
    return [...have, ...splitVariantLabel(rest, { expectedCount: missing })];
  }
  return have;
}

/**
 * Returns { options, rows }.
 *  options: up to 3 { name, values, index, isColor, isSize }
 *  rows:    [{ optionValues, combo, rawIndex }] aligned to options
 * Does not mutate payload.
 */
export function reconcileOptionsFromVariants(payload) {
  const opts = Array.isArray(payload?.shopifyOptions) ? payload.shopifyOptions : [];
  let combos = Array.isArray(payload?.variantCombinations) ? payload.variantCombinations : [];
  if (!combos.length && Array.isArray(payload?.variants)) {
    combos = payload.variants.map((v) => {
      const optionValues = [];
      if (v.color || v.size) optionValues.push(String(v.color || '').trim(), String(v.size || '').trim());
      return { optionValues: optionValues.filter(Boolean), label: v.name || '', skuId: v.sku_id, price: v.price };
    });
  }
  const knownFirst = (opts[0]?.values || []).map(optionText);
  const parsed = combos.map((combo, rawIndex) => ({
    combo,
    rawIndex,
    optionValues: comboValues(combo, opts, knownFirst).filter((v, i, a) => v || a.slice(i + 1).some(Boolean)),
  }));
  const maxAxes = Math.min(3, Math.max(opts.length, ...parsed.map((r) => r.optionValues.length), 0));
  const hardCap = Math.max(opts.length, ...parsed.map((r) => r.optionValues.length), 0);
  if (hardCap > 3) {
    for (const r of parsed) {
      if (r.optionValues.length > 3) r.optionValues = [...r.optionValues.slice(0, 2), r.optionValues.slice(2).join(' / ')];
    }
  }
  const options = [];
  const keep = [];
  for (let k = 0; k < maxAxes; k += 1) {
    const seen = new Set();
    const values = [];
    for (const r of parsed) {
      const v = String(r.optionValues[k] || '').trim();
      if (v && !seen.has(v)) { seen.add(v); values.push(v); }
    }
    if (!parsed.length) {
      for (const v of opts[k]?.values || []) {
        const t = optionText(v);
        if (t && !seen.has(t)) { seen.add(t); values.push(t); }
      }
    }
    if (!values.length) continue;
    const name = inferOptionName(values, k, opts[k]?.name);
    options.push({ name, values, index: options.length, isColor: isColorOptionName(name), isSize: isSizeOptionName(name) });
    keep.push(k);
  }
  const rows = parsed.map((r) => ({
    optionValues: keep.map((k) => String(r.optionValues[k] || '').trim() || 'Standard'),
    combo: r.combo,
    rawIndex: r.rawIndex,
  }));
  return { options, rows };
}

/**
 * Repair payload.shopifyOptions / variantCombinations in place when an axis is missing.
 * Keeps existing option objects (images, renames) for axes that already exist.
 */
export function repairPayloadOptions(payload) {
  if (!payload || !Array.isArray(payload.variantCombinations) || !payload.variantCombinations.length) return payload;
  const { options, rows } = reconcileOptionsFromVariants(payload);
  const existing = Array.isArray(payload.shopifyOptions) ? payload.shopifyOptions : [];
  const sameShape = options.length === existing.length
    && rows.every((r) => r.optionValues.length === options.length
      && Array.isArray(r.combo.optionValues) && r.combo.optionValues.length === options.length);
  if (sameShape && options.every((o, i) => (existing[i].values || []).length)) return payload;
  payload.shopifyOptions = options.map((o) => {
    const prev = existing[o.index];
    if (prev && (prev.values || []).length) {
      const have = new Set(prev.values.map(optionText));
      const extra = o.values.filter((v) => !have.has(v)).map((v) => ({ name: v, value: v }));
      return { ...prev, name: o.name, values: [...prev.values, ...extra] };
    }
    return { ...(prev || {}), name: o.name, values: o.values.map((v) => ({ name: v, value: v })) };
  });
  for (const r of rows) {
    r.combo.optionValues = r.optionValues;
    r.combo.label = r.optionValues.filter(Boolean).join(' / ');
  }
  return payload;
}
