/**
 * Import v2 — Shopify push logic.
 * Uses GraphQL Admin API 2025-01.
 * Always creates DRAFT products. Never sends tags.
 * Taxonomy category is applied via productUpdate after productSet (draft only).
 * Per-store sequential queue. Idempotent.
 */

import path from 'node:path';
import fs from 'node:fs';
import { shopifyAdminFetch, shopifyHttpTimeoutMs, withTimeout } from '../shopifyAuth.js';
import { getStore } from '../db.js';
import { dataDirectory, mediaDir } from '../media.js';
import { translateVariant, isColorOptionName, isSizeOptionName, canonicalEnVariant, translateOptionLabel, normalizeLang } from './locale.js';
import { quoteFromCogsV2 } from '../pricing.js';
import { landedFromSupplier, detectShippingRoute } from '../charmPricing.js';
import { normalizeCnVariant } from './locale.js';
import { repairPayloadOptions, splitVariantLabel } from './variantOptions.js';
import { detectShoeListing, expandShoeVariants } from './shoeSizes.js';
import { shoeChartForListing } from './shoeSizeChartHtml.js';
import { isClothingProduct, applyShiftDown, sizeChartHtmlForListing } from './sizeChart.js';
import { addProductToCollections } from './shopifyCollections.js';
import { filterPayloadToSelectedVariants } from './selectedVariants.js';
import { SHOPIFY_API_VERSION } from '../shopifyVersion.js';
import { generatedUrlForOption, finalizePushedImportJob } from './pipeline.js';
import { unreferencedTokens } from './sharedFiles.js';
import { buildPanelImages, isSizeChartEntry } from './panelImages.js';
import { stampColourPicks, variantImageAllowed, planVariantMedia, resolveVariantMedia, sourceKey as imageSourceKey } from './colourMatch.js';
import { unwrapProxiedUrl, supplierHostAllowed, readSupplierImage } from './imageProxy.js';
import { capCompareAt, compareForTier } from '../compareTiers.js';
import { resolveTaxonomyGid, pickDeepestTaxonomySuggestion } from './categories.js';
import { loadSharedSizeChart } from './sharedSizeChart.js';

function gidSuffix(gid) {
  return String(gid || '').replace(/^gid:\/\/shopify\/TaxonomyCategory\//, '');
}
import { sortVariantsCanonical, sortUniqueSizeValues, colorOrderFromVariants } from './variantSort.js';
import { normColour } from './colourMatch.js';

const API_VERSION = SHOPIFY_API_VERSION;

// Per-store promise queues for sequential push (different stores run in parallel)
const _storeQueues = new Map();
// Job ids currently queued or running in this process (used by the stuck-push watchdog).
const _activePushes = new Set();

export function isPushActive(jobId) {
  return _activePushes.has(jobId);
}

/** Clear all store queues (for tests). */
export function resetStoreQueues() {
  _storeQueues.clear();
  _activePushes.clear();
}

/**
 * Enqueue a Shopify push for a job.
 * Jobs for the same store run sequentially; different stores run in parallel.
 */
export function enqueueShopifyPush(db, jobId, storeRow, options = {}) {
  const slug = storeRow?.slug || 'default';
  const existing = _storeQueues.get(slug) ?? Promise.resolve();
  const run = () => pushV2Job(db, jobId, storeRow, options).catch((err) => {
    const reason = safeErr(err?.message) || 'push_failed';
    try {
      const row = db.prepare('SELECT shopify_product_id, lane FROM intake_jobs WHERE id=?').get(jobId);
      if (row && !row.shopify_product_id) {
        db.prepare("UPDATE intake_jobs SET lane='failed', shopify_push_error=?, updated_at=? WHERE id=?").run(reason, new Date().toISOString(), jobId);
      }
    } catch { /* the push itself already records failures */ }
    throw err;
  });
  _activePushes.add(jobId);
  const next = existing.then(run, run);
  const done = () => { _activePushes.delete(jobId); };
  next.then(done, done);
  _storeQueues.set(slug, next.catch(() => {}));
  return next;
}

// ── Utilities ────────────────────────────────────────────────────────────────

function normalizeDomain(store) {
  return String(store.shopify_domain || store.shop_domain || '')
    .replace(/^https?:\/\//, '').replace(/\/$/, '');
}

function redactTokens(s) {
  return String(s || '')
    .replace(/X-Shopify-Access-Token[^\n]*/gi, '[token]')
    .replace(/shp[as]t?_[A-Za-z0-9_]{6,}/g, '[token]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{10,}/gi, '[token]');
}

function safeErr(msg) {
  return redactTokens(String(msg || '')).slice(0, 300);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export const DEFAULT_CHANNEL_NAMES = ['Online Store', 'Point of Sale', 'Shop', 'Google & YouTube'];

export function defaultStockQuantity(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 300;
}

export function inventoryQuantityInput(locationId, quantity) {
  if (!locationId) return null;
  return [{ locationId, name: 'available', quantity: defaultStockQuantity(quantity) }];
}

export function parseChannelList(value) {
  const names = String(value || '').split(',').map((part) => part.trim()).filter(Boolean);
  return names.length ? names : DEFAULT_CHANNEL_NAMES.slice();
}

export function pickPublicationIds(nodes, wanted = DEFAULT_CHANNEL_NAMES) {
  const list = Array.isArray(nodes) ? nodes : [];
  const ids = [];
  for (const want of wanted) {
    const key = String(want || '').toLowerCase();
    const hit = list.find((node) => {
      const name = String(node?.name || '').toLowerCase();
      if (key === 'shop') return name === 'shop';
      if (key.includes('google')) return name.includes('google') || name.includes('youtube');
      return key && name.includes(key);
    });
    if (hit?.id && !ids.includes(hit.id)) ids.push(hit.id);
  }
  return ids;
}

export function publicationScopeMissing(error) {
  return /publication|access denied|not authorized|scope|read_publications|write_publications/i.test(String(error?.message || error || ''));
}

const locationCache = new Map();
const publicationCache = new Map();

function recordPushWarning(db, jobId, message) {
  try {
    const row = db.prepare('SELECT flags_json FROM intake_jobs WHERE id=?').get(jobId);
    const flags = JSON.parse(row?.flags_json || '[]');
    const list = Array.isArray(flags) ? flags : [];
    list.push({ type: 'soft', code: 'shopify_warning', message: String(message || '').slice(0, 300) });
    db.prepare('UPDATE intake_jobs SET flags_json=? WHERE id=?').run(JSON.stringify(list), jobId);
  } catch { /* the push still continues */ }
}

async function storeLocationId(db, store, fetchImpl) {
  const key = store?.slug || store?.shopify_domain || 'store';
  if (locationCache.has(key)) return locationCache.get(key);
  const { data } = await gqlV2(db, store, `query { locations(first: 5) { nodes { id isActive } } }`, {}, fetchImpl);
  const nodes = data?.locations?.nodes || [];
  const id = (nodes.find((node) => node.isActive) || nodes[0])?.id || '';
  if (id) locationCache.set(key, id);
  return id;
}

async function publishDefaultChannels(db, store, productId, channelList, fetchImpl) {
  const key = store?.slug || store?.shopify_domain || 'store';
  let nodes = publicationCache.get(key);
  if (!nodes) {
    const { data } = await gqlV2(db, store, `query { publications(first: 25) { nodes { id name } } }`, {}, fetchImpl);
    nodes = data?.publications?.nodes || [];
    publicationCache.set(key, nodes);
  }
  const ids = pickPublicationIds(nodes, parseChannelList(channelList));
  if (!ids.length || !productId) return;
  const { data: published } = await gqlV2(db, store, `mutation publishablePublish($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) {
      userErrors { field message }
    }
  }`, {
    id: productId,
    input: ids.map((publicationId) => ({ publicationId })),
  }, fetchImpl);
  const errors = published?.publishablePublish?.userErrors || [];
  if (errors.length) throw new Error(errors.map((e) => e.message).join('; '));
}

function isRealUrl(s) {
  return /^https?:\/\/.{4,}/.test(String(s || ''));
}

function normColourKey(value) {
  return normColour(value);
}

/** Token from Kie `/m/{token}` or explicit img.token. Pipeline paths are files, not tokens. */
export function mediaTokenFromReference(img) {
  if (img?.token && !String(img.token).includes('/')) return String(img.token).trim();
  const url = String(img?.source_url || img?.url || '');
  if (url.includes('/m/pipeline/')) return '';
  const m = url.match(/\/m\/([A-Za-z0-9_-]+)/);
  return m?.[1] || '';
}

/** SKUs we accept on read-back: variant.sku or the inventory item Shopify actually stores. */
export function skusPresent(expectedSkus, nodes) {
  const have = new Set();
  for (const node of nodes || []) {
    for (const value of [node?.sku, node?.inventoryItem?.sku]) {
      const sku = String(value || '').trim();
      if (sku) have.add(sku);
    }
  }
  return (expectedSkus || []).map((sku) => String(sku || '').trim()).filter((sku) => sku && !have.has(sku));
}

async function readImageBytesForPush(item, dataDir, fetchImpl) {
  if (item.bytes) return item.bytes;
  // (1) Local file on disk — pipeline file or generated token
  if (item.filePath && fs.existsSync(item.filePath)) {
    return fs.readFileSync(item.filePath);
  }
  // Try pipeline URL → resolve to file (use push dataDir first, then global)
  if (item.pipelineUrl) {
    const pFile = pipelineFileFromUrl(item.pipelineUrl, dataDir) || pipelineFileFromUrl(item.pipelineUrl);
    if (pFile && fs.existsSync(pFile)) return fs.readFileSync(pFile);
  }
  const token = item.trackId;
  if (token) {
    const filePath = path.join(mediaDir(dataDir), `${token}.jpg`);
    if (fs.existsSync(filePath)) return fs.readFileSync(filePath);
  }
  // (2) & (3) Remote fetch — unwrap /img?u= before fetching; never fetch a proxy path
  const rawUrl = unwrapProxiedUrl(item.fetchUrl || '');
  if (rawUrl && isRealUrl(rawUrl)) {
    if (supplierHostAllowed(rawUrl)) {
      // Use readSupplierImage which sends the required 1688 Referer header
      const { bytes } = await readSupplierImage(rawUrl, fetchImpl);
      return bytes;
    }
    const resp = await fetchImpl(rawUrl, { signal: AbortSignal.timeout(60_000) });
    if (!resp.ok) throw new Error(`fetch image HTTP ${resp.status}`);
    const buf = typeof resp.arrayBuffer === 'function'
      ? Buffer.from(await resp.arrayBuffer())
      : Buffer.from(await resp.text());
    return buf;
  }
  return null;
}

function pipelineFileFromUrl(url, dataDir) {
  const match = String(url || '').split('?')[0].match(/\/m\/pipeline\/([^/]+)\/([^/]+)$/);
  if (!match) return '';
  const baseDir = dataDir || dataDirectory();
  const root = path.join(baseDir, 'pipeline-images');
  const file = path.join(root, match[1], match[2]);
  return file.startsWith(root + path.sep) ? file : '';
}

/**
 * Review order: the same list the desk shows (generated, crops, then supplier), not raw gallery-then-generated.
 */
export function buildReviewMediaQueue(payload, jobId = '') {
  stampColourPicks(payload);
  const rows = [...buildPanelImages(payload, jobId)];
  const seen = new Set(rows.map((img) => img.file || img.url || img.id));
  for (const img of [...(payload?.image_pipeline?.gallery || []), ...(payload?.generated_images || [])]) {
    const key = img.file || img.url || img.id;
    if (!key || seen.has(key)) continue;
    if (!img.file && !img.url && !img.pipeline_url) continue;
    if (isSizeChartEntry(img, payload)) continue;
    seen.add(key);
    rows.push(img);
  }
  const queue = [];
  const queued = new Set();
  for (const img of rows) {
    const url = String(img.url || '');
    const source = String(img.source_url || '');
    const fromUrl = pipelineFileFromUrl(url) || pipelineFileFromUrl(img.pipeline_url);
    const filePath = img.file || fromUrl || '';
    const token = mediaTokenFromReference(img);
    const key = filePath || url || token;
    if (!key || queued.has(key)) continue;
    queued.add(key);
    const fetchUrl = isRealUrl(source) ? source : (isRealUrl(url) ? url : '');
    queue.push({
      dedupeKey: key,
      trackId: token || img.id || path.basename(String(filePath || 'image.jpg'), '.jpg'),
      filePath: filePath || '',
      fetchUrl,
      alt: img.alt || img.colour || '',
      colour: img.colour || '',
      filename: img.filename || `${token || img.id || 'image'}.jpg`,
      sourceKey: imageSourceKey(source || url || img.id),
    });
  }
  const scUrl = payload?.sizeChartImageUrl || payload?.size_chart_image_url || '';
  return scUrl ? queue.filter((item) => item.fetchUrl !== scUrl && item.dedupeKey !== scUrl) : queue;
}

function buildColourToMediaMap(uploadedMedia, renames = {}, payload = null, lang = 'en') {
  const map = {};
  const renameRaw = (raw) => {
    const key = String(raw || '').trim();
    if (!key) return key;
    return renames[key] || renames[normalizeCnVariant(key)] || key;
  };
  // Language-bridged keys (Schwarz ↔ Black); exact names always win over these.
  const canonical = {};
  const put = (colourName, mediaId) => {
    const colour = String(colourName).trim();
    map[normColourKey(colour)] = mediaId;
    const canon = normColourKey(canonicalEnVariant(colour));
    if (canon) canonical[canon] = mediaId;
    for (const [from, to] of Object.entries(renames || {})) {
      if (normColourKey(to) === normColourKey(colour)) map[normColourKey(from)] = mediaId;
      if (normColourKey(from) === normColourKey(colour)) map[normColourKey(to)] = mediaId;
    }
  };
  // Gallery colour tags first (the older, looser link)...
  for (const row of uploadedMedia) {
    if (!row.mediaId || !row.colour) continue;
    put(row.colour, row.mediaId);
  }
  // ...then the thumbnail the person actually picked for each colour always wins,
  // so changing a thumbnail links the new photo and not a stale tag on the old one.
  if (payload) {
    const colorOpt = (payload.shopifyOptions || []).find((o) => isColorOptionName(o.name || ''));
    for (const value of colorOpt?.values || []) {
      const colour = value.name || value.value;
      if (!colour) continue;
      const resolved = resolveVariantMedia(payload, colour);
      if (!resolved?.sourceKey) continue;
      const row = uploadedMedia.find((r) => r.mediaId && r.sourceKey && r.sourceKey === resolved.sourceKey);
      if (row) {
        put(colour, row.mediaId);
        // Also key by translateVariant(renameColour(raw)) — exactly as parseVariants builds option values.
        // The Shopify variant's selectedOptions.value is translated (e.g. 黑色 → Black), so
        // linkVariantColourMedia must find the entry under the same key.
        const translated = translateVariant(renameRaw(colour), lang);
        if (translated && normColourKey(translated) !== normColourKey(colour)) {
          map[normColourKey(translated)] = row.mediaId;
        }
      }
    }
  }
  for (const [key, mediaId] of Object.entries(canonical)) if (!(key in map)) map[key] = mediaId;
  return map;
}

// ── GraphQL helper ────────────────────────────────────────────────────────────

/**
 * Execute a GraphQL mutation/query against the 2025-01 Admin API.
 * Automatically throttles when the cost bucket drops below 20%.
 */
async function gqlV2(db, store, query, variables, fetchImpl, { maxRetries = 3 } = {}) {
  const domain = normalizeDomain(store);
  const url = `https://${domain}/admin/api/${API_VERSION}/graphql.json`;

  let lastError;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    if (attempt > 0) {
      const backoff = Math.min(1000 * Math.pow(2, attempt - 1), 10_000);
      await sleep(backoff);
    }

    let response;
    try {
      response = await shopifyAdminFetch(db, store, url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables }),
      }, { fetchImpl });
    } catch (fetchErr) {
      lastError = fetchErr;
      continue;
    }

    let text;
    try {
      text = await withTimeout(Promise.resolve(response.text()), shopifyHttpTimeoutMs(), 'Shopify response');
    } catch (readErr) {
      lastError = readErr;
      continue;
    }

    // Retry on 429 (rate limit) or 5xx (server error)
    if (response.status === 429 || response.status >= 500) {
      lastError = new Error(`Shopify GQL ${response.status}: ${redactTokens(text).slice(0, 200)}`);
      lastError.statusCode = response.status;
      continue;
    }

    if (!response.ok) {
      throw new Error(`Shopify GQL ${response.status}: ${redactTokens(text).slice(0, 300)}`);
    }

    let parsed;
    try { parsed = JSON.parse(text); } catch { throw new Error('Shopify returned non-JSON'); }

    // Throttle: sleep if bucket < 20%
    const throttle = parsed?.extensions?.cost?.throttleStatus;
    if (throttle) {
      const pct = throttle.currentlyAvailable / (throttle.maximumAvailable || 1);
      if (pct < 0.2) {
        const restoreRate = throttle.restoreRate || 50;
        const needed = (0.2 - pct) * throttle.maximumAvailable;
        await sleep(Math.min(Math.ceil((needed / restoreRate) * 1000) + 200, 10_000));
      }
    }

    if (parsed?.errors?.length) {
      throw new Error(`Shopify GQL errors: ${parsed.errors.map((e) => e.message).join('; ')}`);
    }
    return { data: parsed.data || {}, extensions: parsed.extensions || {} };
  }

  // All retries exhausted
  throw lastError || new Error('Shopify GQL failed after retries');
}

// ── Variant parsing ───────────────────────────────────────────────────────────

function variantPriceFromGroups(payload, variant) {
  const vp = payload?.variant_pricing;
  if (!vp?.groups?.length || vp.mode !== 'grouped') return null;
  const sku = String(variant.sku_id || '').trim();
  if (!sku) return null;
  const group = vp.groups.find((g) => (g.sku_ids || []).includes(sku));
  if (!group) return null;
  const price = Number(group.price);
  return price > 0 ? { price, cost_cny: group.cost_cny, weight_g: group.weight_g } : null;
}

function parseVariants(payload, stage1, lang = 'en') {
  if (payload) {
    filterPayloadToSelectedVariants(payload);
    // Rebuild any option axis (Model, Style...) that variantCombinations carries but shopifyOptions lost.
    repairPayloadOptions(payload);
  }
  const colourRenames = payload?._colourRenames || {};
  const renameColour = (raw) => {
    const key = String(raw || '').trim();
    if (!key) return key;
    return colourRenames[key] || colourRenames[normalizeCnVariant(key)] || key;
  };
  // Prefer the plugin's real SKU list (shopifyOptions + variantCombinations)
  const combos = payload?.variantCombinations;
  const opts = payload?.shopifyOptions;
  const priceStock = payload?.variantPricesStock || {};

  const generated = payload?.generated_images || [];

  if (Array.isArray(combos) && combos.length && Array.isArray(opts) && opts.length) {
    // Identify color vs size option indices
    const colorIdx = opts.findIndex((o) => isColorOptionName(o.name || ''));
    const sizeIdx = opts.findIndex((o) => isSizeOptionName(o.name || ''));
    // Any other option (Style, Length, Material...) rides along, up to Shopify's three options.
    const extraIdxs = opts.map((_, i) => i).filter((i) => i !== colorIdx && i !== sizeIdx)
      .slice(0, Math.max(0, 3 - (colorIdx >= 0 ? 1 : 0) - (sizeIdx >= 0 ? 1 : 0)));
    // Build image map: colour value → imageUrl
    const colorImageMap = {};
    if (colorIdx >= 0) {
      for (const v of opts[colorIdx].values || []) {
        if (v.imageUrl) colorImageMap[normalizeCnVariant(v.value)] = v.imageUrl;
      }
    }

    // Pre-pass: assign unique translated names to each distinct raw colour.
    // Two different source colours that translate to the same English name get "Green", "Green 2", etc.
    // The same source colour appearing multiple times (across different sizes) always keeps the same name.
    const rawToDisplayed = new Map();
    const translatedCounts = new Map();
    for (const combo of combos) {
      const parts = combo.optionValues || [];
      const rawColor = colorIdx >= 0 ? String(parts[colorIdx] || '').trim() : '';
      if (!rawColor || rawToDisplayed.has(rawColor)) continue;
      const translated = rawColor ? translateVariant(renameColour(rawColor), lang) : 'Default';
      if (!translated || translated === 'Default') { rawToDisplayed.set(rawColor, 'Default'); continue; }
      const norm = translated.toLowerCase();
      const n = (translatedCounts.get(norm) || 0) + 1;
      translatedCounts.set(norm, n);
      rawToDisplayed.set(rawColor, n === 1 ? translated : `${translated} ${n}`);
    }

    return combos.map((combo, i) => {
      const parts = combo.optionValues || [];
      const rawColor = colorIdx >= 0 ? String(parts[colorIdx] || '').trim() : '';
      const rawSize = sizeIdx >= 0 ? String(parts[sizeIdx] || '').trim() : '';
      const color = rawColor ? (rawToDisplayed.get(rawColor) || translateVariant(renameColour(rawColor), lang) || 'Default') : 'Default';
      // Localized size words (One Size ↔ Einheitsgröße) translate; codes like M, 38, US 8 pass through.
      const size = rawSize && /\p{L}{3,}/u.test(rawSize) ? (translateVariant(rawSize, lang) || rawSize) : (rawSize || '');
      const extras = extraIdxs.map((i) => ({
        name: translateOptionLabel(opts[i].name, lang),
        value: String(parts[i] || '').trim() ? (translateVariant(String(parts[i]).trim(), lang) || String(parts[i]).trim()) : '',
      })).filter((e) => e.name && e.value);
      const key = combo.label || parts.join(' / ');
      const ps = priceStock[key] || {};
      const skuId = String(combo.skuId || ps.skuId || '').trim();
      // Per-SKU supplier price first (the combo's own price), then the price/stock table.
      const costCny = Number(combo.price) || Number(ps.price) || Number(ps.costCny) || 0;
      const salePrice = Number(combo.sale_price) > 0 ? Number(combo.sale_price) : null;
      const weightG = Number(combo.weight) || Number(ps.weight) || 0;
      const stock = combo.inventory != null ? Number(combo.inventory) : (ps.stock != null ? Number(ps.stock) : null);
      const candidate = combo.imageUrl
        || colorImageMap[normalizeCnVariant(rawColor)]
        || generatedUrlForOption(rawColor, generated, colourRenames)
        || '';
      const imageUrl = variantImageAllowed(candidate, payload) ? candidate : '';
      return { color, size, ...(extras.length ? { extras } : {}), sku_id: skuId || String(i + 1), price: null, salePrice, costCny, weightG, stock, imageUrl, rawColor };
    });
  }

  // Fallback: stage1 or payload.variants
  const src = (Array.isArray(stage1?.variants) && stage1.variants.length > 0)
    ? stage1.variants
    : (Array.isArray(payload?.variants) ? payload.variants : []);

  return src.map((v, i) => {
    let color = String(v.color || '').trim();
    let size = String(v.size || '').trim();

    if (!color && !size && v.name) {
      const parts = splitVariantLabel(v.name, { expectedCount: 2 });
      color = parts[0]?.trim() || '';
      size = parts[1]?.trim() || '';
    }

    const rawColorFallback = color; // preserve before translation for dedup grouping
    color = color ? translateVariant(renameColour(color), lang) : 'Default';

    const sku_id = String(v.sku_id || v.supplier_sku_id || v.variant_id || '').trim();
    const price = v.price != null ? String(v.price) : null;

    return { color, size, sku_id, price, imageUrl: '', rawColor: rawColorFallback || undefined };
  });
}

// ── Supplier image collection ─────────────────────────────────────────────────

/**
 * Collect supplier gallery + variant image URLs, deduped, in order.
 * Main gallery first, then variant-specific images not already in the gallery.
 */
function collectSupplierImageUrls(payload) {
  const seen = new Set();
  const urls = [];
  function add(url) {
    const u = String(url || '').trim();
    if (u && isRealUrl(u) && !seen.has(u)) { seen.add(u); urls.push(u); }
  }
  // Main gallery
  const images = payload.images || [];
  for (const img of images) {
    add(typeof img === 'string' ? img : img?.url);
  }
  // Variant images (colour swatches from shopifyOptions)
  for (const opt of payload.shopifyOptions || []) {
    for (const v of opt.values || []) {
      add(v.imageUrl);
    }
  }
  return urls;
}

// ── productSet input builder ──────────────────────────────────────────────────

/**
 * Build the ProductSetInput.
 * No category (set separately after push). No tags.
 * Uses descriptionHtml (not bodyHtml). Includes seo.title.
 * supplier_url metafield only added when value is a valid HTTP URL.
 */
/** True when there is a single colour and dropping the colour option leaves variants distinct. */
export function dropSingleColourOption(colorValues, sizeValues, variantCount) {
  if ((colorValues || []).length > 1) return false;
  return (sizeValues || []).length > 0 || variantCount <= 1;
}

function buildProductSetInput(payload, stage1, copy, offerId, colorLabel, sizeLabel, store, opts = {}) {
  const lang = store?._lang || 'en';
  const market = String(store?.market || 'US').toUpperCase();
  const tags = payload?.tags || stage1?.tags || [];
  let variants = parseVariants(payload, stage1, lang);
  const categoryBlob = [stage1?.category, stage1?.department, payload?.category, payload?.category_path].filter(Boolean).join(' ');
  const locale = store?.locale || store?.lang || store?._lang || '';
  const shoeChart = shoeChartForListing({ tags, category: categoryBlob, market, locale, lang });
  // Clothing/shoe size logic only runs when the listing really has a Size axis (never on Model/Style).
  const hasSizeAxis = variants.some((v) => v.size);
  let shoeListing = detectShoeListing(tags) || Boolean(shoeChart);

  // Shoe size expansion: EU/CN → US or UK labels per market
  let extraChartHtml = '';
  if (shoeListing) {
    const hasWomen = tags.some((t) => /^WOMEN$/i.test(t)) || /\bWOMEN\b/.test(categoryBlob.toUpperCase());
    const hasMen = (tags.some((t) => /^MEN$/i.test(t)) || /\bMEN\b/.test(categoryBlob.toUpperCase())) && !hasWomen;
    const shoeGender = hasMen ? 'men' : hasWomen ? 'women' : null;
    // S15: shoe size option label — "Size (US)" or "Size (UK)" per market
    const isUkMarket = market === 'UK' || String(locale).toLowerCase().includes('en-gb');
    // Only English stores get the "Size (US/UK)" label; other languages keep their own size label.
    if (hasSizeAxis && (normalizeLang(lang) === 'en' || normalizeLang(lang) === 'en-GB')) sizeLabel = isUkMarket ? 'Size (UK)' : 'Size (US)';
    if (!shoeGender) {
      // Cannot expand without knowing gender — will be surfaced as a doubt upstream.
      // Still append the women's chart as a fallback.
      extraChartHtml = shoeChart || shoeChartForListing({ tags: ['WOMEN', 'SHOES'], market, locale, lang });
    } else {
      if (hasSizeAxis && !payload._shoe_market) {
        // Only re-expand if the pipeline hasn't already done shoe size expansion.
        // When _shoe_market is set, variantCombinations already has US/UK sizes; re-expanding
        // would clobber user edits (deleted/renamed sizes).
        const expandedVariants = expandShoeVariants(variants, isUkMarket ? 'UK' : market, shoeGender, offerId);
        if (expandedVariants.length) variants = expandedVariants;
      }
      extraChartHtml = shoeChart || shoeChartForListing({ tags, category: categoryBlob, gender: shoeGender, market, locale, lang });
    }
  } else if (isClothingProduct(tags)) {
    // Apply sizeShiftDown — CN runs small, shift labels in Western sizing.
    // The plugin may have already renamed option values (variantCombinations path).
    // If the shopifyOptions Size values already match the shifted labels, skip to avoid double-shift.
    const rawSizes = variants.map((v) => v.size);
    const shifted = applyShiftDown(rawSizes, payload);
    const alreadyShifted = !hasSizeAxis || rawSizes.length > 0 && rawSizes.every((s, i) => s === shifted[i]);
    if (!alreadyShifted) {
      variants = variants.map((v, i) => ({ ...v, size: shifted[i] ?? v.size }));
    }
    // Prefer AI-extracted size chart HTML (from Gemini image parsing) over JSON-to-HTML
    // Always the store's own size chart markup (h3 + table.size-chart), never inline-styled.
    extraChartHtml = sizeChartHtmlForListing(payload, stage1, { lang });
  }

  variants = sortVariantsCanonical(variants, { shoe: shoeListing });

  // ── Deduplicate: enforce unique (colour, size) ────────────────────────────
  // After canonical sort, before building productOptions and variant inputs.
  //
  // Pre-sweep: sync _colourRenames for combos-path pre-pass renames.
  //   parseVariants already assigns "Green 2" for the 2nd rawColor that maps to "Green"
  //   but doesn't record it in _colourRenames. Without this, buildColourToMediaMap
  //   would translate "草绿" → "Green" instead of "Green 2".
  // Pass 1: rename colour-name collisions from DIFFERENT source colours (fallback path).
  // Pass 2: drop identical rows (same raw colour + same size) — keep the one with
  //   salePrice or costCny, record a push warning for each dropped row.
  // Guard: throw before productSet if any (colour, size) is still duplicated.
  {
    // Pre-sweep: combos pre-pass already baked "Green 2" into v.color but
    // didn't update _colourRenames. Fix that now so buildColourToMediaMap maps correctly.
    for (const v of variants) {
      if (!v.rawColor || !v.color || v.color === 'Default') continue;
      const baseRenames = payload?._colourRenames || {};
      const straightRaw = baseRenames[v.rawColor] || v.rawColor;
      const straightTranslated = translateVariant(straightRaw, lang);
      if (straightTranslated && normColour(straightTranslated) !== normColour(v.color)) {
        if (!payload._colourRenames) payload._colourRenames = {};
        payload._colourRenames[v.rawColor] = v.color;
      }
    }

    const nc = (s) => normColour(s);
    const extraKey = (v) => (v.extras || []).map((e) => `|${nc(e.value)}`).join('');

    // Pass 1: build rawColor → finalDisplayName for colour-name collisions.
    // Groups all variants by rawColor first so every size of the same source colour
    // gets the same display name ("Green S/M/L" not "Green S / Green 2 M / …").
    // Different rawColors that translate to the same English name → "Green", "Green 2", etc.
    const rawToFinal = new Map(); // rawColor → final display name
    const normColorToFirst = new Map(); // nc(color) → { raw, display }
    const baseCount = new Map();        // displayName → suffix counter

    for (const v of variants) {
      if (v.color === 'Default') continue;
      const nck = nc(v.color);
      const thisRaw = v.rawColor ?? null;
      // If this rawColor already has an assigned name, skip
      if (thisRaw !== null && rawToFinal.has(thisRaw)) continue;
      if (!normColorToFirst.has(nck)) {
        normColorToFirst.set(nck, { raw: thisRaw, display: v.color });
        baseCount.set(v.color, 1);
        if (thisRaw !== null) rawToFinal.set(thisRaw, v.color);
      } else {
        const first = normColorToFirst.get(nck);
        const diff = thisRaw !== null && first.raw !== null && thisRaw !== first.raw;
        if (diff) {
          const baseName = first.display;
          const n = (baseCount.get(baseName) || 1) + 1;
          baseCount.set(baseName, n);
          const newColor = `${baseName} ${n}`;
          rawToFinal.set(thisRaw, newColor);
          // Update _colourRenames so buildColourToMediaMap finds the photo
          if (!payload._colourRenames) payload._colourRenames = {};
          payload._colourRenames[thisRaw] = newColor;
          normColorToFirst.set(nc(newColor), { raw: thisRaw, display: newColor });
        } else if (thisRaw !== null) {
          // Same rawColor as first → keep same display name
          rawToFinal.set(thisRaw, first.display);
        }
        // thisRaw === null: no rawColor info — leave unchanged, pass 2 dedupes if truly identical
      }
    }

    // Apply pass 1 renames
    variants = variants.map((v) => {
      if (v.color === 'Default') return v;
      const thisRaw = v.rawColor ?? null;
      if (thisRaw !== null) {
        const finalColor = rawToFinal.get(thisRaw);
        if (finalColor && finalColor !== v.color) return { ...v, color: finalColor };
      }
      return v;
    });

    // Pass 2: drop identical (colour, size) pairs — keep the row with salePrice/costCny.
    const seen = new Map(); // key → winning index in deduped
    const deduped = [];
    for (const v of variants) {
      const key = `${nc(v.color)}|${nc(v.size)}${extraKey(v)}`;
      if (!seen.has(key)) {
        seen.set(key, deduped.length);
        deduped.push(v);
      } else {
        const wi = seen.get(key);
        const winner = deduped[wi];
        const vP = (v.salePrice != null && Number(v.salePrice) > 0) || Number(v.costCny) > 0;
        const wP = (winner.salePrice != null && Number(winner.salePrice) > 0) || Number(winner.costCny) > 0;
        if (vP && !wP) deduped[wi] = v;
        const label = v.size ? `${v.color} / ${v.size}` : v.color;
        if (opts?.db && opts?.jobId) {
          recordPushWarning(opts.db, opts.jobId, `Dropped duplicate variant ${label}`);
        }
      }
    }

    // Guard: throw before calling productSet if any duplicate survives
    const guard = new Set();
    for (const v of deduped) {
      const key = `${nc(v.color)}|${nc(v.size)}${extraKey(v)}`;
      if (guard.has(key)) {
        throw new Error(`Duplicate variant after dedup: ${v.color}${v.size ? ` / ${v.size}` : ''}`);
      }
      guard.add(key);
    }

    variants = deduped;
  }

  const colorValues = colorOrderFromVariants(variants);
  const sizeValues = sortUniqueSizeValues(variants.map((v) => v.size).filter(Boolean), { shoe: shoeListing });

  const productOptions = [];
  // Extra options (Style/Length/Material...) in first-seen order.
  const extraOptions = [];
  for (const v of variants) {
    for (const e of v.extras || []) {
      let opt = extraOptions.find((o) => o.name === e.name);
      if (!opt) { opt = { name: e.name, values: [] }; extraOptions.push(opt); }
      if (!opt.values.includes(e.value)) opt.values.push(e.value);
    }
  }
  const hasDefaultOnly = colorValues.length === 1 && colorValues[0] === 'Default' && !sizeValues.length && !extraOptions.length;

  // One colour is not a choice: sell it by size only. (Keep a lone colour option only
  // when it is the only thing telling several variants apart.)
  const dropColour = dropSingleColourOption(colorValues, sizeValues, variants.length);
  const firstSupplierUrl = dropColour ? (collectSupplierImageUrls(payload)[0] || '') : '';

  if (!hasDefaultOnly) {
    if (colorValues.length && !dropColour) {
      productOptions.push({ name: colorLabel, values: colorValues.map((n) => ({ name: n })) });
    }
    if (sizeValues.length) {
      productOptions.push({ name: sizeLabel, values: sizeValues.map((n) => ({ name: n })) });
    }
    for (const e of extraOptions) {
      if (productOptions.length >= 3) break;
      productOptions.push({ name: e.name, values: e.values.map((n) => ({ name: n })) });
    }
  }

  // Pricing: Review price (copy.price) takes priority over re-quoting from cost.
  // Strict order per variant: (a) combo.sale_price, (b) group price, (c) copy.price, (d) live quote.
  const costCny = Number(payload.cost_cny || payload.price_cny || payload.unitPriceRMB || 0);
  const domesticCny = Number(payload.domesticShippingRMB || 0);
  const baseWeightG = Number(payload.weightG || payload.weight_g || 0) || (variants.find((v) => v.weightG > 0)?.weightG || 0);
  const route = detectShippingRoute(payload.tags || []);
  let basePrice = null;
  let basePriceSource = 'quote';
  let baseLanded = 0;
  const landedOverride = payload.landed_cost_override && Number(payload.landed_cost) > 0
    ? Number(payload.landed_cost)
    : 0;

  // Always compute baseLanded — feeds inventoryItem.cost regardless of price source
  if (landedOverride > 0) {
    baseLanded = landedOverride;
  } else if (costCny > 0 && store) {
    baseLanded = landedFromSupplier(costCny, store, { domesticCny, weightG: baseWeightG || undefined, route });
  }

  // (c) Review price: copy.price / copy.sale_price wins over re-quoting
  const reviewPrice = Number(copy.price || 0) > 0
    ? Number(copy.price)
    : Number(copy.sale_price || 0) > 0 ? Number(copy.sale_price) : null;
  if (reviewPrice) {
    basePrice = String(reviewPrice);
    basePriceSource = 'copy';
  } else if (baseLanded > 0) {
    // (d) Fall back to live quote when no Review price
    const quote = quoteFromCogsV2(baseLanded, store);
    if (quote.price) { basePrice = String(quote.price); basePriceSource = 'quote'; }
  }
  // If still no price, fail — never push a placeholder.

  const variantInputs = variants.length
    ? variants.map((v, i) => {
        const sku = v.sku_id ? `${offerId}-${v.sku_id}` : `${offerId}-${i + 1}`;
        // Per-SKU pricing: if variant has its own cost, price from that.
        const editedSale = v.salePrice != null && Number(v.salePrice) > 0;
        let price = editedSale ? String(v.salePrice) : basePrice;
        let vLandedCost = baseLanded;
        const grouped = variantPriceFromGroups(payload, v);
        if (!editedSale && grouped?.price > 0) {
          price = String(grouped.price);
          if (!landedOverride && grouped.cost_cny > 0 && store) {
            vLandedCost = landedFromSupplier(grouped.cost_cny, store, {
              domesticCny, weightG: (grouped.weight_g || v.weightG || baseWeightG) || undefined, route,
            });
          }
        } else if (!editedSale && !landedOverride && v.costCny > 0 && store) {
          vLandedCost = landedFromSupplier(v.costCny, store, { domesticCny, weightG: (v.weightG || baseWeightG) || undefined, route });
          // Per-variant cost quote only overrides price when copy.price is NOT set;
          // when reviewPrice exists it's already in basePrice and must not be overridden.
          if (!reviewPrice) {
            const vQuote = quoteFromCogsV2(vLandedCost, store);
            if (vQuote.price) price = String(vQuote.price);
          }
        } else if (!editedSale && v.price != null) {
          price = String(v.price);
        }
        const optionValues = [];
        if (productOptions.some((o) => o.name === colorLabel)) {
          optionValues.push({ optionName: colorLabel, name: v.color });
        }
        if (productOptions.some((o) => o.name === sizeLabel) && v.size) {
          optionValues.push({ optionName: sizeLabel, name: v.size });
        }
        for (const e of v.extras || []) {
          if (productOptions.some((o) => o.name === e.name)) optionValues.push({ optionName: e.name, name: e.value });
        }
        // Single colour: every variant shows the first image.
        const variantImage = dropColour ? firstSupplierUrl : v.imageUrl;
        const file = opts.withFiles && variantImage && isRealUrl(variantImage)
          ? { originalSource: variantImage, contentType: 'IMAGE', alt: dropColour ? '' : (v.color || '') }
          : null;
        const weightG = Number(v.weightG || payload.weight_g || payload.weightG || 0);
        const inventoryItem = {
          sku,
          tracked: false,
          ...(vLandedCost > 0 ? { cost: vLandedCost.toFixed(2) } : {}),
          ...(weightG > 0 ? { measurement: { weight: { value: weightG, unit: 'GRAMS' } } } : {}),
        };
        const sale = Number(price || basePrice);
        const tier = copy.compare_tier || copy.compareTier || 'deep';
        const compareAt = tier === 'none' ? null : capCompareAt(sale, compareForTier(sale, tier));
        return {
          price: price || basePrice,
          sku,
          inventoryPolicy: 'DENY',
          ...(compareAt ? { compareAtPrice: Number(compareAt).toFixed(2) } : {}),
          ...(optionValues.length ? { optionValues } : {}),
          ...(file ? { file } : {}),
          inventoryItem,
        };
      })
    : [{
      price: basePrice,
      sku: `${offerId}-1`,
      ...((() => {
        const tier = copy.compare_tier || copy.compareTier || 'deep';
        const compareAt = tier === 'none' ? null : capCompareAt(Number(basePrice), compareForTier(Number(basePrice), tier));
        return compareAt ? { compareAtPrice: Number(compareAt).toFixed(2) } : {};
      })()),
      inventoryItem: { sku: `${offerId}-1`, tracked: false, ...(baseLanded > 0 ? { cost: baseLanded.toFixed(2) } : {}) },
    }];

  const metafields = [
    { namespace: 'moar', key: 'offer_id', value: offerId, type: 'single_line_text_field' },
  ];
  const supplierUrl = String(payload.url || payload.supplier_url || '');
  if (isRealUrl(supplierUrl)) {
    metafields.push({ namespace: 'moar', key: 'supplier_url', value: supplierUrl, type: 'url' });
    metafields.push({ namespace: 'custom', key: 'source_url', value: supplierUrl, type: 'url' });
  }
  // R77: gmc_description metafield removed — Simprosys syncs product description to GMC
  // S15: store original EU shoe sizes in metafield for reference
  if (shoeListing) {
    const euSizes = [...new Set(variants.map((v) => v._eu).filter((e) => e != null))].sort((a, b) => a - b);
    if (euSizes.length) {
      metafields.push({ namespace: 'moar', key: 'shoe_eu_sizes', value: euSizes.join(','), type: 'single_line_text_field' });
    }
  }

  const descriptionHtml = (copy.description_html || '') + (extraChartHtml ? `\n${extraChartHtml}` : '');

  const input = {
    title: copy.title || stage1?.keyword_phrase || 'Product',
    descriptionHtml,
    status: 'DRAFT',
    // Vendor = the store's own name (the invented brand stays in the title).
    vendor: store?.name || copy.brand_name || '',
    seo: {
      title: copy.seo_title || copy.title || '',
    },
    ...((() => {
      const type = String(copy.product_type || '').trim();
      return type && !type.includes('>') ? { productType: type.slice(0, 255) } : {};
    })()),
    metafields,
    ...(productOptions.length ? { productOptions } : {}),
    variants: variantInputs,
  };

  // Supplier images (gallery + colour images) go in with the product so each colour's
  // photo can be linked to its variants. Only on create, when no AI images exist.
  if (opts.withFiles) {
    const urls = collectSupplierImageUrls(payload);
    for (const v of variantInputs) {
      if (v.file && !urls.includes(v.file.originalSource)) urls.push(v.file.originalSource);
    }
    if (urls.length) {
      input.files = urls.map((u) => ({ originalSource: u, contentType: 'IMAGE', alt: input.title }));
    }
  }

  return { input, variantInputs, singleColour: dropColour, basePriceSource };
}

const TAXONOMY_UPDATE_MUTATION = `
  mutation productUpdateTaxonomy($product: ProductUpdateInput!) {
    productUpdate(product: $product) {
      product { id category { id } }
      userErrors { field message }
    }
  }
`;

export function buildTaxonomyUpdateInput(productId, taxonomyGid) {
  if (!productId || !taxonomyGid) return null;
  return {
    product: {
      id: productId,
      status: 'DRAFT',
      category: taxonomyGid,
    },
  };
}

async function applyProductTaxonomy(db, store, productId, taxonomyGid, fetchImpl) {
  const input = buildTaxonomyUpdateInput(productId, taxonomyGid);
  if (!input) return { ok: true, skipped: true };
  const { data } = await gqlV2(db, store, TAXONOMY_UPDATE_MUTATION, input, fetchImpl);
  const errors = data?.productUpdate?.userErrors || [];
  if (errors.length) {
    return { ok: false, errors: errors.map((e) => e.message || String(e.field)) };
  }
  return { ok: true };
}

const CATEGORY_SUGGEST_QUERY = `
  query productCategorySuggestions($input: ProductCategorySuggestionsInput!) {
    productCategorySuggestions(input: $input) {
      productCategorySuggestions {
        productCategory {
          productTaxonomyNode { id fullName }
        }
      }
    }
  }
`;

export async function resolvePushTaxonomyGid(db, store, {
  categoryId, title = '', keyword = '', descriptionHtml = '', storedGid = '',
}, fetchImpl) {
  const refined = resolveTaxonomyGid(categoryId, { title, keyword });
  const fallback = refined || storedGid || '';
  // No base GID → no confident category; skip Shopify suggestions to avoid wrong leaf.
  if (!fallback) return '';
  if (!title) return fallback;

  try {
    const { data } = await gqlV2(db, store, CATEGORY_SUGGEST_QUERY, {
      input: {
        title,
        descriptionHtml: String(descriptionHtml || '').slice(0, 2000),
      },
    }, fetchImpl);
    const list = data?.productCategorySuggestions?.productCategorySuggestions || [];
    return pickDeepestTaxonomySuggestion(list, fallback) || fallback;
  } catch {
    return fallback;
  }
}

const METAFIELD_DEF_MUTATION = `
  mutation metafieldDefinitionCreate($definition: MetafieldDefinitionInput!) {
    metafieldDefinitionCreate(definition: $definition) {
      createdDefinition { id }
      userErrors { field message code }
    }
  }
`;

export function metafieldErrorIsIdempotent(errors) {
  return (errors || []).every((e) => /taken|already|exists|duplicate|in use/i.test(`${e.message || ''} ${e.code || ''}`));
}

async function ensureMetafieldDefinition(db, store, { name, key, type }, fetchImpl) {
  const { data } = await gqlV2(db, store, METAFIELD_DEF_MUTATION, {
    definition: {
      name,
      namespace: 'custom',
      key,
      type,
      ownerType: 'PRODUCT',
    },
  }, fetchImpl);
  const errors = data?.metafieldDefinitionCreate?.userErrors || [];
  if (!errors.length) return;
  const ignorable = metafieldErrorIsIdempotent(errors);
  if (!ignorable) {
    throw new Error(`metafieldDefinitionCreate: ${errors.map((e) => e.message).join('; ')}`);
  }
}

async function ensureSourceUrlMetafieldDefinition(db, store, fetchImpl) {
  await ensureMetafieldDefinition(db, store, { name: 'Source URL', key: 'source_url', type: 'url' }, fetchImpl);
}

// R77: ensureGmcDescriptionMetafieldDefinition removed — no gmc metafield

const VARIANT_APPEND_MEDIA_MUTATION = `
  mutation productVariantAppendMedia($productId: ID!, $variantMedia: [ProductVariantAppendMediaInput!]!) {
    productVariantAppendMedia(productId: $productId, variantMedia: $variantMedia) {
      productVariants { id }
      userErrors { field message }
    }
  }
`;

/** Single-colour listings: every variant gets the first image as its thumbnail. */
async function linkFirstMediaToVariants(db, store, productId, variantNodes, firstMediaId, fetchImpl) {
  if (!firstMediaId) return;
  const variantMedia = (variantNodes || []).filter((v) => v?.id).map((v) => ({ variantId: v.id, mediaIds: [firstMediaId] }));
  if (!variantMedia.length) return;
  const { data } = await gqlV2(db, store, VARIANT_APPEND_MEDIA_MUTATION, { productId, variantMedia }, fetchImpl);
  const errors = data?.productVariantAppendMedia?.userErrors || [];
  if (errors.length) throw new Error(`productVariantAppendMedia: ${errors[0].message}`);
}

async function linkVariantColourMedia(db, store, productId, variantNodes, colorLabel, colourToMediaId, fetchImpl) {
  if (!colourToMediaId || !Object.keys(colourToMediaId).length) return;
  const variantMedia = [];

  for (const v of variantNodes || []) {
    const colorOpt = (v.selectedOptions || []).find((o) => o.name === colorLabel);
    const colour = colorOpt?.value;
    if (!colour) continue;
    const mediaId = colourToMediaId[normColourKey(colour)] || colourToMediaId[normColourKey(canonicalEnVariant(colour))];
    if (!mediaId) continue;
    variantMedia.push({ variantId: v.id, mediaIds: [mediaId] });
  }
  if (!variantMedia.length) return;

  const { data } = await gqlV2(db, store, VARIANT_APPEND_MEDIA_MUTATION, {
    productId,
    variantMedia,
  }, fetchImpl);
  const errors = data?.productVariantAppendMedia?.userErrors || [];
  if (errors.length) throw new Error(`productVariantAppendMedia: ${errors[0].message}`);
}

// ── Shared productSet mutation ────────────────────────────────────────────────

const SET_MUTATION = `
  mutation productSet($synchronous: Boolean!, $input: ProductSetInput!) {
    productSet(synchronous: $synchronous, input: $input) {
      product {
        id handle
        variants(first: 100) { nodes { id sku selectedOptions { name value } } }
      }
      userErrors { field message code }
    }
  }
`;

// ── Idempotency ───────────────────────────────────────────────────────────────

/**
 * Check if a product with this offer_id metafield already exists on the store.
 * Falls back to SKU prefix search.
 * Returns { id, handle } or null.
 */
async function findExistingProduct(db, store, offerId, fetchImpl) {
  const q = `
    query checkOfferExists($query: String!) {
      products(first: 1, query: $query) {
        nodes { id handle }
      }
    }
  `;
  try {
    const { data } = await gqlV2(db, store, q, {
      query: `metafield:moar.offer_id:${offerId}`,
    }, fetchImpl);
    const node = data?.products?.nodes?.[0];
    if (node) return node;
  } catch { /* ignore — fall through to SKU check */ }

  try {
    const { data: data2 } = await gqlV2(db, store, q, {
      query: `sku:${offerId}-*`,
    }, fetchImpl);
    return data2?.products?.nodes?.[0] || null;
  } catch {
    return null;
  }
}

// ── Image upload ──────────────────────────────────────────────────────────────

const STAGED_UPLOAD_MUTATION = `
  mutation stagedUploadsCreate($input: [StagedUploadInput!]!) {
    stagedUploadsCreate(input: $input) {
      stagedTargets { url resourceUrl parameters { name value } }
      userErrors { field message }
    }
  }
`;

async function uploadStagedJpeg(db, store, { bytes, filename }, fetchImpl) {
  const { data: stageData } = await gqlV2(db, store, STAGED_UPLOAD_MUTATION, {
    input: [{
      filename,
      mimeType: 'image/jpeg',
      fileSize: String(bytes.length),
      resource: 'IMAGE',
      httpMethod: 'POST',
    }],
  }, fetchImpl);
  const stageErrors = stageData?.stagedUploadsCreate?.userErrors || [];
  if (stageErrors.length) throw new Error(stageErrors[0].message);

  const target = stageData?.stagedUploadsCreate?.stagedTargets?.[0];
  if (!target) throw new Error('No staged target returned');

  const form = new FormData();
  for (const p of target.parameters) form.append(p.name, p.value);
  form.append('file', new Blob([bytes], { type: 'image/jpeg' }), filename);
  const uploadResp = await fetchImpl(target.url, {
    method: 'POST', body: form, signal: AbortSignal.timeout(60_000),
  });
  if (!uploadResp.ok) {
    const txt = await uploadResp.text().catch(() => '');
    throw new Error(`S3 upload HTTP ${uploadResp.status}: ${txt.slice(0, 200)}`);
  }
  return { resourceUrl: target.resourceUrl };
}

/** Upload Review-order media one file at a time; returns { token, mediaId, colour } rows. */
async function uploadReviewMediaSequential(db, store, productId, queue, dataDir, fetchImpl) {
  const uploadedMedia = [];
  for (const item of queue) {
    let bytes;
    try {
      bytes = await readImageBytesForPush(item, dataDir, fetchImpl);
    } catch (readErr) {
      console.warn(`[shopifyPush] media read skipped ${item.trackId}: ${readErr.message}`);
      continue;
    }
    if (!bytes?.length) continue;

    try {
      const staged = await uploadStagedJpeg(db, store, { bytes, filename: item.filename }, fetchImpl);
      const mediaIds = await attachMedia(db, store, productId, [{
        originalSource: staged.resourceUrl,
        mediaContentType: 'IMAGE',
        alt: item.alt || '',
      }], fetchImpl);
      uploadedMedia.push({
        token: item.trackId,
        mediaId: mediaIds[0] || null,
        colour: item.colour || '',
        sourceKey: item.sourceKey || '',
      });
    } catch (imgErr) {
      console.warn(`[shopifyPush] media upload skipped ${item.trackId}: ${imgErr.message}`);
    }
  }
  return uploadedMedia;
}

async function uploadMissingVariantMedia(db, store, productId, payload, uploadedMedia, dataDir, fetchImpl) {
  const warnings = [];
  for (const plan of planVariantMedia(payload, uploadedMedia)) {
    if (plan.skip) {
      warnings.push(plan.warning);
      continue;
    }
    if (!plan.upload) continue;
    try {
      const bytes = await readImageBytesForPush({
        filePath: plan.filePath || pipelineFileFromUrl(plan.pipelineUrl),
        fetchUrl: plan.fetchUrl,
      }, dataDir, fetchImpl);
      if (!bytes?.length) {
        warnings.push(`No image for ${plan.colour}`);
        continue;
      }
      const staged = await uploadStagedJpeg(db, store, { bytes, filename: `${plan.colour || 'variant'}.jpg` }, fetchImpl);
      const ids = await attachMedia(db, store, productId, [{
        originalSource: staged.resourceUrl,
        mediaContentType: 'IMAGE',
        alt: plan.colour || '',
      }], fetchImpl);
      if (!ids[0]) {
        warnings.push(`No image for ${plan.colour}`);
        continue;
      }
      uploadedMedia.push({ mediaId: ids[0], colour: plan.colour, sourceKey: plan.sourceKey || '' });
    } catch (err) {
      warnings.push(`No image for ${plan.colour}: ${safeErr(err.message)}`);
    }
  }
  return warnings;
}

async function readVariantNodes(db, store, productId, fetchImpl) {
  const query = `query($id: ID!) { product(id: $id) { variants(first: 100) { nodes { id selectedOptions { name value } } } } }`;
  const { data } = await gqlV2(db, store, query, { id: productId }, fetchImpl);
  return data?.product?.variants?.nodes || [];
}

/**
 * Upload pipeline-processed images via staged uploads.
 * Each gallery entry must have a `file` path to a local JPEG.
 */
async function uploadPipelineImages(db, store, gallery, fetchImpl) {
  const uploaded = [];
  for (const img of gallery) {
    if (!img.file || !fs.existsSync(img.file)) continue;
    let bytes;
    try { bytes = fs.readFileSync(img.file); } catch { continue; }
    const filename = img.filename || path.basename(img.file);

    try {
      const staged = await uploadStagedJpeg(db, store, { bytes, filename }, fetchImpl);
      uploaded.push({ resourceUrl: staged.resourceUrl, alt: img.alt || '', imageId: img.id });
    } catch (imgErr) {
      console.warn(`[shopifyPush] pipeline image upload skipped for ${filename}: ${imgErr.message}`);
    }
  }
  return uploaded;
}

async function attachMedia(db, store, productId, mediaItems, fetchImpl) {
  const mutation = `
    mutation productCreateMedia($productId: ID!, $media: [CreateMediaInput!]!) {
      productCreateMedia(productId: $productId, media: $media) {
        media { ... on MediaImage { id } }
        mediaUserErrors { field message }
      }
    }
  `;
  const { data } = await gqlV2(db, store, mutation, { productId, media: mediaItems }, fetchImpl);
  const errors = data?.productCreateMedia?.mediaUserErrors || [];
  if (errors.length) throw new Error(`productCreateMedia: ${errors[0].message}`);
  return (data?.productCreateMedia?.media || []).map((m) => m?.id).filter(Boolean);
}

// ── Media READY polling (§1.5) ───────────────────────────────────────────────

/**
 * Poll product.media.status until all are READY (or timeout).
 * Returns { allReady, failed: string[] }.
 */
async function pollMediaReady(db, store, productId, fetchImpl, maxMs = 60_000) {
  const q = `
    query mediaStatus($id: ID!) {
      product(id: $id) {
        media(first: 50) {
          nodes { id status ... on MediaImage { id status } }
        }
      }
    }
  `;
  const start = Date.now();
  let backoff = 1000;
  while (Date.now() - start < maxMs) {
    try {
      const { data } = await gqlV2(db, store, q, { id: productId }, fetchImpl);
      const nodes = data?.product?.media?.nodes || [];
      if (!nodes.length) return { allReady: true, failed: [] };
      const pending = nodes.filter((n) => n.status === 'PROCESSING' || n.status === 'UPLOADED');
      const failed = nodes.filter((n) => n.status === 'FAILED').map((n) => n.id);
      if (!pending.length) return { allReady: failed.length === 0, failed };
    } catch { /* retry */ }
    await sleep(backoff);
    backoff = Math.min(backoff * 1.5, 5000);
  }
  return { allReady: false, failed: ['timeout'] };
}

// ── Read-back and verify ──────────────────────────────────────────────────────

async function readProductBack(db, store, productId, fetchImpl) {
  const q = `
    query readProductBack($id: ID!, $cursor: String) {
      product(id: $id) {
        id handle status
        seo { title }
        variants(first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes { id sku price inventoryItem { sku } selectedOptions { name value } media(first: 1) { nodes { id } } }
        }
        media(first: 50) { nodes { id mediaContentType } }
        collections(first: 25) { nodes { id title } }
      }
    }
  `;
  const { data } = await gqlV2(db, store, q, { id: productId, cursor: null }, fetchImpl);
  const product = data?.product || null;
  if (!product) return null;
  const nodes = [...(product.variants?.nodes || [])];
  let page = product.variants?.pageInfo;
  let guard = 0;
  while (page?.hasNextPage && page.endCursor && guard < 20) {
    guard += 1;
    const next = await gqlV2(db, store, q, { id: productId, cursor: page.endCursor }, fetchImpl);
    const more = next.data?.product?.variants;
    nodes.push(...(more?.nodes || []));
    page = more?.pageInfo;
  }
  product.variants = { ...(product.variants || {}), nodes };
  return product;
}

async function reorderMedia(db, store, productId, moves, fetchImpl) {
  const mutation = `
    mutation productReorderMedia($id: ID!, $moves: [MoveInput!]!) {
      productReorderMedia(id: $id, moves: $moves) {
        job { id }
        mediaUserErrors { message }
      }
    }
  `;
  const { data } = await gqlV2(db, store, mutation, { id: productId, moves }, fetchImpl);
  const errors = data?.productReorderMedia?.mediaUserErrors || [];
  if (errors.length) throw new Error(`productReorderMedia: ${errors[0].message}`);
}

/**
 * Verify a pushed product. No category check (set separately).
 * Image order compared by actual returned media IDs, not just count.
 * Returns { verified, verifyErrors, mediaTokensToDelete }.
 * Caller must delete tokens ONLY on verified===true.
 */
async function verifyProduct(db, store, productId, { copy, variantInputs, uploadedMedia, expectFiles = 0, jobId = null, colourToMediaId = null, colorLabel = 'Color' }, fetchImpl) {
  const verifyErrors = [];

  const product = await readProductBack(db, store, productId, fetchImpl);
  if (!product) {
    return { verified: false, verifyErrors: ['Read-back returned no product'], mediaTokensToDelete: [] };
  }

  if (product.status !== 'DRAFT') {
    verifyErrors.push(`Status is ${product.status}, expected DRAFT`);
  }

  const expectedSeo = String(copy.seo_title || copy.title || '');
  if (expectedSeo && product.seo?.title !== expectedSeo) {
    verifyErrors.push(`SEO title mismatch: expected "${expectedSeo}", got "${product.seo?.title || ''}"`);
  }

  const missingSkus = skusPresent(variantInputs.map((v) => v.sku), product.variants?.nodes);
  for (const sku of missingSkus) verifyErrors.push(`SKU missing: ${sku}`);

  if (expectFiles > 0 && !(product.media?.nodes || []).length) {
    verifyErrors.push(`No images on product (expected ${expectFiles} supplier images)`);
  }

  // Image order: compare actual returned media IDs in sequence (not just count)
  const mediaTokensToDelete = uploadedMedia.map((u) => u.token);
  const expectedMediaIds = uploadedMedia.map((u) => u.mediaId).filter(Boolean);

  if (expectedMediaIds.length > 1) {
    const returnedMediaIds = (product.media?.nodes || []).map((m) => m.id);
    const orderMatches = expectedMediaIds.every((id, i) => returnedMediaIds[i] === id);
    if (!orderMatches) {
      const moves = expectedMediaIds.map((id, i) => ({ id, newPosition: String(i) }));
      try {
        await reorderMedia(db, store, productId, moves, fetchImpl);
        const product2 = await readProductBack(db, store, productId, fetchImpl);
        const afterReorder = (product2?.media?.nodes || []).map((m) => m.id);
        const stillWrong = expectedMediaIds.some((id, i) => afterReorder[i] !== id);
        if (stillWrong) verifyErrors.push('image_order_mismatch (reorder attempted, still wrong)');
      } catch (reorderErr) {
        verifyErrors.push(`image_order_mismatch: ${safeErr(reorderErr.message)}`);
      }
    }
  }

  // Price readback: non-fatal warning on mismatch — does not affect verified flag
  if (jobId) {
    const variantNodes = product.variants?.nodes || [];
    for (const vinput of variantInputs) {
      const returned = variantNodes.find((n) => n.inventoryItem?.sku === vinput.sku || n.sku === vinput.sku);
      if (returned?.price !== undefined) {
        const expected = Number(vinput.price).toFixed(2);
        const actual = Number(returned.price).toFixed(2);
        if (expected !== actual) {
          recordPushWarning(db, jobId, `Price mismatch sku ${vinput.sku}: pushed ${expected}, Shopify returned ${actual}`);
        }
      }
    }
  }

  // Variant image check: soft warning when a colour that had a planned photo has no thumbnail
  if (colourToMediaId && Object.keys(colourToMediaId).length) {
    for (const v of product.variants?.nodes || []) {
      const colorOpt = (v.selectedOptions || []).find((o) => o.name === colorLabel);
      const colour = colorOpt?.value;
      if (!colour) continue;
      if (!colourToMediaId[normColourKey(colour)] && !colourToMediaId[normColourKey(canonicalEnVariant(colour))]) continue;
      if (!v.media?.nodes?.[0]?.id) {
        if (jobId) recordPushWarning(db, jobId, `Variant image missing: ${colour}`);
      }
    }
  }

  return { verified: verifyErrors.length === 0, verifyErrors, mediaTokensToDelete };
}

// ── Media cleanup ─────────────────────────────────────────────────────────────

function deleteMediaTokens(dataDir, tokens, { db = null, jobId = '' } = {}) {
  const mDir = mediaDir(dataDir);
  // Another store's job for the same product may still show these files.
  const removable = db && jobId ? unreferencedTokens(db, jobId, tokens) : tokens;
  for (const token of removable) {
    if (!token) continue;
    try { fs.unlinkSync(path.join(mDir, `${token}.jpg`)); } catch { /* ignore */ }
  }
}

// ── Fix existing product via productSet, then verify ─────────────────────────

/**
 * Re-apply productSet on an existing product (by id) to fix SEO/title/variants,
 * then verify. Sets lane=done ONLY on verified===true; lane=failed with reason otherwise.
 * Never creates a second product.
 */
async function fixAndVerify(db, storeRow, {
  jobId, storeSlug, productId, productHandle, payload, copy, stage1, offerId, uploadedMedia, dataDir,
}, fetchImpl, stamp) {
  const storeRules = db.prepare('SELECT language, color_option_label, size_option_label FROM store_rules WHERE store_slug=?').get(storeSlug) || {};
  const ruleLang = normalizeLang(storeRules.language || storeRow.language || 'en');
  const colorLabel = storeRules.color_option_label || translateOptionLabel('Color', ruleLang);
  const sizeLabel = storeRules.size_option_label || translateOptionLabel('Size', ruleLang);

  const storeForPricing = { ...storeRow, _lang: ruleLang };
  const { input: baseInput, variantInputs, singleColour, basePriceSource } = buildProductSetInput(payload, stage1, copy, offerId, colorLabel, sizeLabel, storeForPricing, { db, jobId });
  console.log(`[push] price job=${jobId} store=${storeSlug} source=${basePriceSource} price=${variantInputs[0]?.price ?? 'none'} cogs_target=${storeRow.cogs_target_pct ?? 'default'}`);

  saveProductId(db, jobId, productId);

  // Use productSet with the existing product id to fix any mismatches
  try {
    await gqlV2(db, storeRow, SET_MUTATION, {
      synchronous: true,
      input: { id: productId, ...baseInput },
    }, fetchImpl);
  } catch (fixErr) {
    console.warn(`[shopifyPush] fixAndVerify productSet failed for ${productId}: ${safeErr(fixErr.message)}`);
  }

  let linkedMedia = uploadedMedia || [];
  let colourToMediaId = {};
  if (!linkedMedia.length) {
    const queue = buildReviewMediaQueue(payload, jobId);
    linkedMedia = queue.length
      ? await uploadReviewMediaSequential(db, storeRow, productId, queue, dataDir, fetchImpl)
      : [];
  }
  const storeLang = storeForPricing._lang || 'en';

  // Poll READY before linking — Shopify rejects productVariantAppendMedia for non-ready media
  if (linkedMedia.length > 0) {
    const { allReady, failed: failedMedia } = await pollMediaReady(db, storeRow, productId, fetchImpl);
    if (!allReady) {
      const reason = failedMedia.length ? `media_failed: ${failedMedia.join(', ')}` : 'media_timeout';
      recordPushWarning(db, jobId, reason);
      console.warn(`[shopifyPush] fixAndVerify ${reason} for product ${productId}`);
    }
  }

  if (singleColour) {
    const nodes = await readVariantNodes(db, storeRow, productId, fetchImpl);
    try {
      await linkFirstMediaToVariants(db, storeRow, productId, nodes, linkedMedia.find((m) => m.mediaId)?.mediaId, fetchImpl);
    } catch (linkErr) {
      const msg = `First image link failed: ${safeErr(linkErr.message)}`;
      recordPushWarning(db, jobId, msg);
      console.warn(`[shopifyPush] fixAndVerify ${msg}`);
    }
  } else {
    const variantWarnings = await uploadMissingVariantMedia(db, storeRow, productId, payload, linkedMedia, dataDir, fetchImpl);
    for (const warning of variantWarnings) recordPushWarning(db, jobId, warning);
    const nodes = await readVariantNodes(db, storeRow, productId, fetchImpl);
    colourToMediaId = buildColourToMediaMap(linkedMedia, payload._colourRenames || {}, payload, storeLang);
    try {
      await linkVariantColourMedia(db, storeRow, productId, nodes, colorLabel, colourToMediaId, fetchImpl);
    } catch (linkErr) {
      const msg = `Variant colour link failed: ${safeErr(linkErr.message)}`;
      recordPushWarning(db, jobId, msg);
      console.warn(`[shopifyPush] fixAndVerify ${msg}`);
    }
  }

  const { verified, verifyErrors, mediaTokensToDelete } = await verifyProduct(
    db, storeRow, productId, { copy, variantInputs, uploadedMedia: linkedMedia, colourToMediaId, colorLabel, jobId }, fetchImpl,
  );

  const domain = normalizeDomain(storeRow);
  const adminUrl = `https://${domain}/admin/products/${productId.replace(/[^0-9]/g, '')}`;

  if (verified) {
    if (mediaTokensToDelete.length && dataDir) {
      deleteMediaTokens(dataDir, mediaTokensToDelete, { db, jobId });
    }
    finalizePushedImportJob(db, jobId, productId, { dataDir });
  } else {
    db.prepare(`UPDATE intake_jobs SET shopify_product_id=?, lane='failed', shopify_push_error=?, updated_at=? WHERE id=?`)
      .run(productId, verifyFailureMessage(verifyErrors), stamp(), jobId);
  }

  return {
    shopify_product_id: productId,
    handle: productHandle || productId,
    admin_url: adminUrl,
    verified,
    already_existed: true,
    errors: verifyErrors,
  };
}

// ── Retry path (job already has a shopify_product_id) ────────────────────────

async function retryVerify(db, job, storeRow, { payload, copy, stage1, offerId, dataDir, fetchImpl, stamp }) {
  const jobId = job.id;
  const storeSlug = job.store_slug;
  let productId = job.shopify_product_id;
  let productHandle;

  // Try to confirm the product still exists
  const product = await readProductBack(db, storeRow, productId, fetchImpl).catch(() => null);

  if (!product) {
    // Search by metafield then SKU prefix
    const found = await findExistingProduct(db, storeRow, offerId, fetchImpl);
    if (found) {
      productId = found.id;
      productHandle = found.handle;
    } else {
      // Clear stale product id — ready for a fresh push on next retry
      db.prepare("UPDATE intake_jobs SET shopify_product_id='', lane='failed', shopify_push_error=?, updated_at=? WHERE id=?")
        .run('Previously pushed product not found on Shopify — ready for fresh push', stamp(), jobId);
      throw new Error('Previously pushed product not found. Cleared product ID for fresh retry.');
    }
  } else {
    productHandle = product.handle;
  }

  return fixAndVerify(db, storeRow, {
    jobId, storeSlug, productId, productHandle, payload, copy, stage1, offerId, uploadedMedia: [], dataDir,
  }, fetchImpl, stamp);
}

// ── Main push ─────────────────────────────────────────────────────────────────

/**
 * Push a single v2 job to Shopify as a DRAFT product.
 *
 * @param {Object} db
 * @param {string} jobId
 * @param {Object} storeRow  — ignored for credentials; reloaded via getStore(job.store_slug) each run
 * @param {Object} [options]
 * @param {Function} [options.fetchImpl]
 * @param {string}  [options.dataDir]
 * @param {boolean} [options.mock]
 */
async function liveShopifyProductId(db, job, store, offerId, fetchImpl) {
  if (job.shopify_product_id) {
    const product = await readProductBack(db, store, job.shopify_product_id, fetchImpl).catch(() => null);
    if (product?.id) return product.id;
  }
  const found = await findExistingProduct(db, store, offerId, fetchImpl).catch(() => null);
  return found?.id || '';
}

export function pushDeadlineMs() {
  const n = Number(process.env.SHOPIFY_PUSH_DEADLINE_MS);
  return Number.isFinite(n) && n > 0 ? n : 6 * 60_000;
}

/**
 * Push a job with an overall deadline. When it passes, the job ends as failed
 * ("Push timed out at <step>") and keeps any product id already created, so Retry
 * runs fixAndVerify on the same draft instead of creating a second one.
 */
export async function pushV2Job(db, jobId, storeRow, options = {}) {
  const ctx = { step: 'start', aborted: false };
  const deadlineMs = options.deadlineMs ?? pushDeadlineMs();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ctx.aborted = true;
      const err = new Error(`Push timed out at ${ctx.step}`);
      err.isPushDeadline = true;
      reject(err);
    }, deadlineMs);
  });
  try {
    return await Promise.race([pushV2JobInner(db, jobId, storeRow, options, ctx), deadline]);
  } catch (err) {
    if (err?.isPushDeadline) {
      try {
        db.prepare("UPDATE intake_jobs SET lane='failed', shopify_push_error=?, updated_at=? WHERE id=? AND lane='pushing'")
          .run(safeErr(err.message), new Date().toISOString(), jobId);
      } catch { /* best effort */ }
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function saveProductId(db, jobId, productId) {
  if (!productId) return;
  try {
    db.prepare('UPDATE intake_jobs SET shopify_product_id=?, updated_at=? WHERE id=?').run(productId, new Date().toISOString(), jobId);
  } catch { /* best effort */ }
}

function verifyFailureMessage(errors) {
  const reason = (Array.isArray(errors) ? errors : [errors]).filter(Boolean).join('; ') || 'verify_failed';
  return `Draft created in Shopify, check: ${reason}`.slice(0, 600);
}

async function pushV2JobInner(db, jobId, storeRow, options = {}, ctx = { step: '', aborted: false }) {
  const isMock = options.mock || process.env.IMPORT_V2_MOCK === '1';
  const baseFetch = options.fetchImpl || fetch;
  const fetchImpl = (...args) => {
    if (ctx.aborted) throw new Error('Push aborted after deadline');
    return baseFetch(...args);
  };
  const setStep = (name) => { ctx.step = name; };
  const dataDir = options.dataDir || dataDirectory();
  const stamp = () => new Date().toISOString();

  const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(jobId);
  if (!job) throw new Error(`Job not found: ${jobId}`);

  // Always hydrate from DB (decrypt client id/secret) — same path as Settings Test connection.
  storeRow = getStore(db, job.store_slug);
  if (!storeRow) throw new Error(`Store not found: ${job.store_slug}`);

  let payload;
  try { payload = JSON.parse(job.payload_json || '{}'); } catch { payload = {}; }

  const copy = payload.copy || {};
  const stage1 = payload.stage1 || {};
  const generatedImages = payload.generated_images || [];
  const offerId = String(payload.spuCode || payload.offer_id || payload.id || jobId);

  // ── Mock ───────────────────────────────────────────────────────────────────
  if (isMock) {
    db.prepare(`UPDATE intake_jobs SET stage='done', lane='done', shopify_product_id=?, shopify_push_error='', updated_at=? WHERE id=?`)
      .run('mock_123', stamp(), jobId);
    return { shopify_product_id: 'mock_123', handle: 'mock-product', admin_url: '', verified: true, mock: true, errors: [] };
  }

  // ── Real push ──────────────────────────────────────────────────────────────
  db.prepare("UPDATE intake_jobs SET lane='pushing', updated_at=? WHERE id=?").run(stamp(), jobId);

  // Re-push detection: the route clears shopify_product_id and writes push_history.
  // When push_history is non-empty, this is a re-push — always create a NEW product.
  const pushHistory = JSON.parse(job.push_history_json || '[]');
  const isRepush = Array.isArray(pushHistory) && pushHistory.length > 0;

  try {
    // A repush normally creates a NEW product. If that new product was already created
    // (id saved on the job by an interrupted push), finish it instead of creating another.
    if (isRepush && job.shopify_product_id) {
      setStep('checking saved draft');
      const saved = await readProductBack(db, storeRow, job.shopify_product_id, fetchImpl).catch(() => null);
      if (saved?.id) {
        setStep('fixing saved draft');
        return await fixAndVerify(db, storeRow, {
          jobId, storeSlug: job.store_slug, productId: saved.id, productHandle: saved.handle || '',
          payload, copy, stage1, offerId, uploadedMedia: [], dataDir,
        }, fetchImpl, stamp);
      }
    }
    if (!isRepush) {
      // First push: check for existing product (idempotency).
      setStep('checking existing product');
      const liveId = await liveShopifyProductId(db, job, storeRow, offerId, fetchImpl);
      if (liveId) {
        setStep('fixing existing product');
        return await fixAndVerify(db, storeRow, {
          jobId,
          storeSlug: job.store_slug,
          productId: liveId,
          productHandle: '',
          payload, copy, stage1, offerId,
          uploadedMedia: [],
          dataDir,
        }, fetchImpl, stamp);
      }
      if (job.shopify_product_id) {
        db.prepare("UPDATE intake_jobs SET shopify_product_id='', updated_at=? WHERE id=?").run(stamp(), jobId);
      }

      // Idempotency: check if product already exists on this store
      const existing = await findExistingProduct(db, storeRow, offerId, fetchImpl);
      if (existing) {
        setStep('fixing existing product');
        return await fixAndVerify(db, storeRow, {
          jobId,
          storeSlug: job.store_slug,
          productId: existing.id,
          productHandle: existing.handle,
          payload, copy, stage1, offerId,
          uploadedMedia: [],
          dataDir,
        }, fetchImpl, stamp);
      }
    }

    // Build input (no category)
    const storeRules = db.prepare('SELECT language, color_option_label, size_option_label, default_stock, default_channels FROM store_rules WHERE store_slug=?').get(job.store_slug) || {};
    const pushLang = normalizeLang(storeRules.language || storeRow.language || 'en');
    const colorLabel = storeRules.color_option_label || translateOptionLabel('Color', pushLang);
    const sizeLabel = storeRules.size_option_label || translateOptionLabel('Size', pushLang);

    // Load shared clothing size chart if the payload doesn't already have one.
    if (!payload.ai_size_chart_html && isClothingProduct(payload.tags || stage1?.tags || [])) {
      const sharedChart = loadSharedSizeChart(db, job);
      if (sharedChart?.chart_html) {
        payload.ai_size_chart_html = sharedChart.chart_html;
        if (sharedChart.shift_applied != null) payload.ai_size_chart_shift_applied = sharedChart.shift_applied;
      }
    }

    const storeForPricing = { ...storeRow, _lang: pushLang };
    const reviewMediaQueue = buildReviewMediaQueue(payload, job.id);
    const hasReviewMedia = reviewMediaQueue.length > 0;
    // Only fall back to raw supplier URLs when Review has no local/generated media to upload
    const useSupplierFiles = !hasReviewMedia;
    const { input: productSetInput, variantInputs, singleColour, basePriceSource } = buildProductSetInput(
      payload, stage1, copy, offerId, colorLabel, sizeLabel, storeForPricing, {
        withFiles: useSupplierFiles,
        db,
        jobId,
      },
    );
    console.log(`[push] price job=${jobId} store=${job.store_slug} source=${basePriceSource} price=${variantInputs[0]?.price ?? 'none'} cogs_target=${storeRow.cogs_target_pct ?? 'default'}`);

    if (isRealUrl(String(payload.url || payload.supplier_url || ''))) {
      await ensureSourceUrlMetafieldDefinition(db, storeRow, fetchImpl);
    }
    // R77: gmc_description metafield creation removed

    // If no variant has a price, pricing failed — go to failed lane.
    if (variantInputs.some((v) => !v.price)) {
      throw new Error('Pricing failed: no cost or price could be determined for one or more variants.');
    }

    // Create product via productSet
    setStep('creating product');
    const { data: setData } = await gqlV2(db, storeRow, SET_MUTATION, {
      synchronous: true,
      input: productSetInput,
    }, fetchImpl);

    const setErrors = setData?.productSet?.userErrors || [];
    if (setErrors.length) {
      throw new Error(`productSet errors: ${setErrors.map((e) => `${e.field}: ${e.message}`).join('; ')}`);
    }
    const created = setData?.productSet?.product;
    if (!created?.id) throw new Error('productSet returned no product id');
    const productId = created.id;
    saveProductId(db, jobId, productId);

    setStep('sales channels');
    try {
      await withTimeout(publishDefaultChannels(db, storeRow, productId, storeRules.default_channels, fetchImpl), 45_000, 'Publishing channels');
    } catch (channelErr) {
      const message = publicationScopeMissing(channelErr)
        ? 'Sales channels were not set. The Shopify token needs read_publications and write_publications.'
        : `Sales channels were not set: ${safeErr(channelErr.message)}`;
      recordPushWarning(db, jobId, message);
    }

    setStep('category');
    const storedTaxonomy = job.suggested_taxonomy_gid
      || payload.suggested_taxonomy_gid
      || payload.copy?.suggested_taxonomy_gid
      || '';
    const taxonomyGid = await resolvePushTaxonomyGid(db, storeRow, {
      categoryId: stage1?.category,
      title: copy.title || stage1?.keyword_phrase || '',
      keyword: stage1?.keyword_phrase || '',
      descriptionHtml: copy.description_html || '',
      storedGid: storedTaxonomy,
    }, fetchImpl);
    let taxonomyErrors = [];
    if (taxonomyGid) {
      const tax = await applyProductTaxonomy(db, storeRow, productId, taxonomyGid, fetchImpl);
      if (!tax.ok) taxonomyErrors = tax.errors || ['taxonomy_update_failed'];
    }

    // Upload Review-order media sequentially (gallery hero first, then generated colour shots)
    setStep('uploading images');
    const uploadedMedia = hasReviewMedia
      ? await uploadReviewMediaSequential(db, storeRow, productId, reviewMediaQueue, dataDir, fetchImpl)
      : [];
    const orderedIds = uploadedMedia.map((u) => u.mediaId).filter(Boolean);
    if (orderedIds.length > 1) {
      try {
        await reorderMedia(db, storeRow, productId, orderedIds.map((id, i) => ({ id, newPosition: String(i) })), fetchImpl);
      } catch (orderErr) {
        console.warn(`[shopifyPush] reorder before verify: ${safeErr(orderErr.message)}`);
      }
    }
    // No Review media: supplier gallery + colour images were sent in productSet.files.

    const colourRenames = payload._colourRenames || {};
    const variantNodes = created.variants?.nodes || [];
    const storeLang = storeForPricing._lang || 'en';

    // Poll READY before linking — Shopify rejects productVariantAppendMedia for non-ready media
    if (uploadedMedia.length > 0) {
      setStep('waiting for images');
      const { allReady, failed: failedMedia } = await pollMediaReady(db, storeRow, productId, fetchImpl);
      if (!allReady) {
        const reason = failedMedia.length ? `media_failed: ${failedMedia.join(', ')}` : 'media_timeout';
        recordPushWarning(db, jobId, reason);
        console.warn(`[shopifyPush] ${reason} for product ${productId}`);
      }
    }

    setStep('linking variant images');
    if (singleColour) {
      try {
        await linkFirstMediaToVariants(db, storeRow, productId, variantNodes, orderedIds[0], fetchImpl);
      } catch (linkErr) {
        const msg = `First image link failed: ${safeErr(linkErr.message)}`;
        recordPushWarning(db, jobId, msg);
        console.warn(`[shopifyPush] ${msg}`);
      }
    }
    const variantWarnings = singleColour
      ? []
      : await uploadMissingVariantMedia(db, storeRow, productId, payload, uploadedMedia, dataDir, fetchImpl);
    for (const warning of variantWarnings) recordPushWarning(db, jobId, warning);
    const colourToMediaId = singleColour ? {} : buildColourToMediaMap(uploadedMedia, colourRenames, payload, storeLang);
    if (colourToMediaId && Object.keys(colourToMediaId).length && variantNodes.length) {
      try {
        await linkVariantColourMedia(db, storeRow, productId, variantNodes, colorLabel, colourToMediaId, fetchImpl);
      } catch (linkErr) {
        const msg = `Variant colour link failed: ${safeErr(linkErr.message)}`;
        recordPushWarning(db, jobId, msg);
        console.warn(`[shopifyPush] ${msg}`);
      }
    }

    // Verify (status, SEO title, SKUs, image order, variant thumbnails)
    setStep('verifying');
    const { verified, verifyErrors, mediaTokensToDelete } = await verifyProduct(
      db, storeRow, productId, { copy, variantInputs, uploadedMedia, expectFiles: (productSetInput.files || []).length, colourToMediaId, colorLabel, jobId }, fetchImpl,
    );

    // Write DB — lane=done ONLY when verified, else lane=failed; always save product_id for retry
    const pushExtraErr = taxonomyErrors.length ? taxonomyErrors.join('; ') : '';
    const combinedVerify = [...verifyErrors, ...taxonomyErrors];

    // Collections are part of the draft, including when a later verify step fails.
    const storeRulesFull = db.prepare('SELECT * FROM store_rules WHERE store_slug=?').get(job.store_slug) || {};
    const categoryTokens = [
      ...(stage1?.category ? String(stage1.category).split(/[-\s>]+/) : []),
      ...(stage1?.gender ? [stage1.gender] : []),
      ...(stage1?.department ? [stage1.department] : []),
      ...(Array.isArray(payload.tags) ? payload.tags : []),
      ...(copy.product_type ? String(copy.product_type).split(/[\s/>]+/) : []),
    ].filter(Boolean);
    const gqlForCollections = (q, v) => gqlV2(db, storeRow, q, v, fetchImpl);
    setStep('collections');
    try {
      const { added: colAdded } = await withTimeout(addProductToCollections(gqlForCollections, job.store_slug, productId, {
        categoryTokens,
        autoGmcCollection: storeRulesFull.auto_gmc_collection || '',
      }), 45_000, 'Adding collections');
      if (colAdded.length > 0) {
        db.prepare(`UPDATE intake_jobs SET collections_added_json=?, updated_at=? WHERE id=?`)
          .run(JSON.stringify(colAdded), stamp(), jobId);
      }
    } catch (err) {
      console.warn('[collections] error:', err.message);
    }

    if (verified && !taxonomyErrors.length) {
      if (mediaTokensToDelete.length > 0) {
        deleteMediaTokens(dataDir, mediaTokensToDelete, { db, jobId });
      }
      finalizePushedImportJob(db, jobId, productId, { dataDir });
    } else {
      const errMsg = verifyFailureMessage([...verifyErrors, pushExtraErr]);
      db.prepare(`UPDATE intake_jobs SET shopify_product_id=?, lane='failed', shopify_push_error=?, updated_at=? WHERE id=?`)
        .run(productId, errMsg, stamp(), jobId);
    }

    // Index into lookup table so the new product is immediately searchable
    try {
      const { upsertFromPush } = await import('../lookup/sync.js');
      upsertFromPush(db, {
        store_slug: storeRow.slug,
        shopify_product_id: productId,
        handle: created.handle || '',
        title: copy.title || '',
        supplier_url: String(payload.url || payload.supplier_url || ''),
        offer_id: String(payload.offer_id || payload.spuCode || ''),
        vendor: storeRow.name || '',
        image_url: (created.media?.nodes?.[0]?.image?.url) || '',
        skus: (created.variants?.nodes || []).map((v) => v.sku || '').filter(Boolean).join(' '),
      });
    } catch (hookErr) {
      console.warn('[lookup] push hook failed:', hookErr.message);
    }

    const domain = normalizeDomain(storeRow);
    const adminUrl = `https://${domain}/admin/products/${productId.replace(/[^0-9]/g, '')}`;
    return {
      shopify_product_id: productId,
      handle: created.handle,
      admin_url: adminUrl,
      verified: verified && !taxonomyErrors.length,
      errors: combinedVerify,
    };

  } catch (err) {
    if (ctx.aborted) throw err; // the deadline wrapper records the failure
    const reason = safeErr(err.message);
    db.prepare("UPDATE intake_jobs SET lane='failed', shopify_push_error=?, updated_at=? WHERE id=?")
      .run(reason, stamp(), jobId);
    throw err;
  }
}

// ── Stuck "pushing" recovery ─────────────────────────────────────────────────

export const PUSH_INTERRUPTED_MESSAGE = 'Push was interrupted by a restart — press Retry';

/**
 * Recover jobs left on lane='pushing' (restart, deploy, hung push).
 * - Has a product id, or the draft is found on Shopify: re-enqueue the push (fixAndVerify, no new product).
 * - Otherwise: lane='failed' with a retryable message.
 * @param {number} staleMs  only jobs not updated for this long (0 = all, used at boot)
 */
export async function recoverStuckPushes(db, { staleMs = 0, fetchImpl, dataDir, enqueue = enqueueShopifyPush } = {}) {
  const cutoff = new Date(Date.now() - staleMs).toISOString();
  let rows = [];
  try {
    rows = db.prepare("SELECT * FROM intake_jobs WHERE lane='pushing' AND updated_at <= ?").all(cutoff);
  } catch { return { requeued: [], failed: [] }; }
  const requeued = [];
  const failed = [];
  const stamp = () => new Date().toISOString();
  const failJob = (id, message) => {
    db.prepare("UPDATE intake_jobs SET lane='failed', shopify_push_error=?, updated_at=? WHERE id=? AND lane='pushing'").run(message, stamp(), id);
    failed.push(id);
  };
  for (const job of rows) {
    if (isPushActive(job.id)) continue;
    const storeRow = getStore(db, job.store_slug);
    if (!storeRow) { failJob(job.id, 'Store not found'); continue; }
    let hasProduct = !!job.shopify_product_id;
    if (!hasProduct) {
      let history = [];
      try { history = JSON.parse(job.push_history_json || '[]'); } catch { /* ignore */ }
      const isRepush = Array.isArray(history) && history.length > 0;
      if (!isRepush) {
        try {
          const payload = JSON.parse(job.payload_json || '{}');
          const offerId = String(payload.spuCode || payload.offer_id || payload.id || job.id);
          const found = await withTimeout(
            findExistingProduct(db, storeRow, offerId, fetchImpl || fetch),
            shopifyHttpTimeoutMs() * 2, 'Shopify lookup',
          );
          if (found?.id) {
            saveProductId(db, job.id, found.id);
            hasProduct = true;
          }
        } catch { /* fall through to failed */ }
      }
    }
    if (!hasProduct) { failJob(job.id, PUSH_INTERRUPTED_MESSAGE); continue; }
    requeued.push(job.id);
    console.warn(`[push-recovery] re-enqueue push for job ${job.id}`);
    enqueue(db, job.id, storeRow, { dataDir, fetchImpl }).catch((err) => {
      console.warn(`[push-recovery] push failed for ${job.id}: ${safeErr(err?.message)}`);
    });
  }
  return { requeued, failed };
}

/** Run recovery at boot, then every minute for jobs stuck longer than the deadline + 2 min. */
export function startPushWatchdog(db, { dataDir, intervalMs = 60_000, fetchImpl } = {}) {
  const run = (staleMs) => recoverStuckPushes(db, { staleMs, dataDir, fetchImpl })
    .catch((err) => console.warn('[push-recovery]', safeErr(err?.message)));
  void run(0);
  const timer = setInterval(() => { void run(pushDeadlineMs() + 120_000); }, intervalMs);
  timer.unref?.();
  return timer;
}

// ── activateShopifyProduct ──────────────────────────────────────────────────
/**
 * Activate a pushed Shopify product (set status ACTIVE).
 * Requires write_products scope (already required by the push flow).
 * On failure: returns { ok: false, error } — the caller records a soft warning.
 * Mock mode: returns { ok: true, mock: true, status: 'ACTIVE' } without network.
 */
export async function activateShopifyProduct(db, store, productId, fetchImpl = fetch) {
  const isMock = process.env.IMPORT_V2_MOCK === '1';
  if (isMock) return { ok: true, mock: true, status: 'ACTIVE' };

  const domain = normalizeDomain(store);
  const token = store.access_token;
  if (!domain || !token) return { ok: false, error: 'Store not configured for Shopify push.' };

  const mutation = `mutation productUpdate($input: ProductInput!) {
    productUpdate(input: $input) {
      product { id status }
      userErrors { field message }
    }
  }`;
  try {
    const r = await shopifyAdminFetch(domain, token, mutation, {
      input: { id: productId, status: 'ACTIVE' },
    }, fetchImpl);
    const errors = r?.data?.productUpdate?.userErrors || [];
    if (errors.length) return { ok: false, error: errors.map((e) => e.message).join('; ') };
    const status = r?.data?.productUpdate?.product?.status || 'ACTIVE';
    return { ok: true, status };
  } catch (err) {
    return { ok: false, error: safeErr(err.message) };
  }
}

/**
 * Write a push_log row. Used by the MCP push tool and desk approve route.
 */
export function writePushLog(db, { jobId, storeSlug, mode, actor, status, shopifyProductId = '', note = '' }) {
  const s = new Date().toISOString();
  try {
    db.prepare(`
      INSERT INTO push_log (job_id, store_slug, mode, actor, status, shopify_product_id, note, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(jobId, storeSlug, mode, actor, status, shopifyProductId, note, s, s);
  } catch { /* table may not exist on first run before schema migration */ }
}

/**
 * Update the most recent push_log row for a job (started → done/failed).
 */
export function updatePushLog(db, { jobId, status, shopifyProductId = '', note = '' }) {
  const s = new Date().toISOString();
  try {
    const row = db.prepare(
      "SELECT id FROM push_log WHERE job_id = ? AND status = 'started' ORDER BY id DESC LIMIT 1"
    ).get(jobId);
    if (row) {
      db.prepare(
        'UPDATE push_log SET status = ?, shopify_product_id = COALESCE(NULLIF(?, \'\'), shopify_product_id), note = CASE WHEN ? != \'\' THEN ? ELSE note END, updated_at = ? WHERE id = ?'
      ).run(status, shopifyProductId, note, note, s, row.id);
    }
  } catch { /* non-critical */ }
}

// Test-only exports
export const _test = {
  parseVariants,
  buildProductSetInput,
  collectSupplierImageUrls,
  buildTaxonomyUpdateInput,
  buildReviewMediaQueue,
  skusPresent,
  metafieldErrorIsIdempotent,
  buildColourToMediaMap,
  mediaTokenFromReference,
};
