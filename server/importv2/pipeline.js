import { detectShoeListing, shoeSizeRangeSummary, applyMarketShoeSizes, expandShoeSizeRanges, SHOE_SIZE_CHART_WOMEN, SHOE_SIZE_CHART_MEN, parseCnSize } from './shoeSizes.js';
import { jobTab } from './reviewQueue.js';
import { englishizeListing } from './listingText.js';
import { translatePayloadOptions, normalizeLang } from './locale.js';
import { upsertImportRegistry } from './importRegistry.js';
import { dataDirectory } from '../media.js';
import { loadCopyPromptsForV2 } from '../db.js';
/**
 * Import v2 — Unified pipeline.
 *
 * One source product → one import_group → N intake_jobs (one per store).
 * Images are prepared once (shared). Copy is generated once per store.
 * Price is per store currency. Confidence + lanes assigned per job.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { computeConfidence, assignLane, generateDoubts } from './confidence.js';
import { withStageRetry, stubV2Copy, runUnderstand, runWrite, runSeoTitle, validateSeoTitle, callV2Model, descriptionPlainText, buildUnderstandSystem, buildUnderstandUser, buildV2ListingPrompt, normalizeUnderstand, parseListingResult, descDistance } from './copyV2.js';
import { holdForClaude, shouldHoldForClaude } from '../copyQueue.js';
import { lintSeoTitle } from './seoLint.js';
import { listActiveLearnRulesForPrompt } from './learn.js';
import { generateV2Images, supplierColourOptions } from './imageGen.js';
import { filterPayloadToSelectedVariants } from './selectedVariants.js';
import { productSku, variantSku, v2Metafields, isColorOptionName, isSizeOptionName } from './locale.js';
import { deriveProductType, resolveTaxonomyGid } from './categories.js';
import { generateBrandName, listingAudience, loadRecentBrands, recordBrandUsage } from './brandName.js';
import { isClothingProduct, isBagProduct, addDimensionsBullet, parseSizeChartReply, SIZE_CHART_JSON_FORMAT } from './sizeChart.js';
import { runImagePipeline2 } from './imagePipeline2.js';
import { applyPipelineEconomics } from './pipelineEconomics.js';
import { charmPrice, effectiveEnding } from '../pricing.js';
import { buildVariantPricing } from './variantPricing.js';
import { mergeSizeChartCandidates, extractSizeChartFromImage } from './sizeChartApi.js';
import { postProcessCopy } from '../copyPostProcess.js';
import { normColour, colourMatches } from './colourMatch.js';
import { adoptPipelineFiles, adoptGeneratedImages, removePipelineFolder, sweepBorrowedFolders, unreferencedTokens } from './sharedFiles.js';
import { loadSourceGallerySnapshot, applySnapshotToPayload, listingSourceKey, syncGalleryFromJob } from './sharedGallery.js';
import { loadSharedSizeChart, saveSharedSizeChart } from './sharedSizeChart.js';
import { finishJob } from './finish.js';

/** Map a supplier option label to generated image URL via renames + case-insensitive match. */
export function generatedUrlForOption(rawName, generatedImages, renames = {}) {
  if (!rawName || !Array.isArray(generatedImages) || !generatedImages.length) return null;
  const aliases = new Set([String(rawName).trim()]);
  for (const [from, to] of Object.entries(renames)) {
    if (normColour(from) === normColour(rawName)) aliases.add(to);
    if (normColour(to) === normColour(rawName)) aliases.add(from);
  }
  const cleaned = payloadCleanedName(rawName, renames);
  if (cleaned) aliases.add(cleaned);
  const wanted = new Set([...aliases].map(normColour).filter(Boolean));
  const hit = generatedImages.find((g) => g.colour && g.url && colourMatches(wanted, g.colour));
  return hit?.url || null;
}

function payloadCleanedName(rawName, renames) {
  for (const [from, to] of Object.entries(renames || {})) {
    if (normColour(from) === normColour(rawName)) return to;
  }
  return null;
}

export function applyGeneratedVariantThumbs(payload, generatedImages) {
  if (!Array.isArray(generatedImages) || !generatedImages.length) return;
  const renames = payload._colourRenames || {};
  const pipe = payload.image_pipeline || {};
  const variantImages = { ...(pipe.variantImages || {}) };

  for (const img of generatedImages) {
    if (img.colour && img.url) {
      variantImages[img.colour] = img.url;
      for (const [from, to] of Object.entries(renames)) {
        if (normColour(to) === normColour(img.colour)) variantImages[from] = img.url;
        if (normColour(from) === normColour(img.colour)) variantImages[to] = img.url;
      }
    }
  }

  const colorOpt = (payload.shopifyOptions || []).find((o) => isColorOptionName(o.name || ''));
  if (colorOpt?.values) {
    colorOpt.values = colorOpt.values.map((v) => {
      const name = v.name || v.value;
      const url = generatedUrlForOption(name, generatedImages, renames);
      if (url) {
        variantImages[name] = url;
        const cleaned = payloadCleanedName(name, renames);
        if (cleaned) variantImages[cleaned] = url;
        return { ...v, imageUrl: url };
      }
      return v;
    });
  }

  for (const colourName of payload._cleanedColours || []) {
    const url = generatedUrlForOption(colourName, generatedImages, renames);
    if (!url) continue;
    variantImages[colourName] = url;
    for (const [from, to] of Object.entries(renames)) {
      if (normColour(to) === normColour(colourName)) variantImages[from] = url;
      if (normColour(from) === normColour(colourName)) variantImages[to] = url;
    }
    if (colorOpt?.values) {
      for (const v of colorOpt.values) {
        const n = v.name || v.value;
        if (n === colourName || normColour(n) === normColour(colourName)) {
          v.imageUrl = url;
        }
      }
    }
  }

  pipe.variantImages = variantImages;
  payload.image_pipeline = pipe;
}

function syncSizeChartCandidates(payload) {
  payload.sizeChartCandidates = mergeSizeChartCandidates(payload, payload.image_pipeline);
}

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function randomId() {
  return randomBytes(6).toString('hex');
}

function now() {
  return new Date().toISOString();
}

/**
 * Create an import group and fan out to multiple stores.
 * This is the entry point for POST /api/v2/import.
 *
 * @param {Object} db — SQLite database
 * @param {Object} params
 * @param {string} params.url — source URL
 * @param {string} params.offer_id — 1688 offer ID
 * @param {string} params.source — 'plugin'|'finds'|'picks'|'spy'|'bot'
 * @param {string[]} params.stores — store slugs to import to
 * @param {Object} params.settings — { image_mode, aspect, variants, tags, keywords, ... }
 * @param {Object} params.scraped — scraped product data (title, images, variants, cost, etc.)
 * @returns {{ group_id: string, jobs: Object[] }}
 */

/**
 * Part 4: Inject plugin-supplied custom EU shoe sizes into variantCombinations BEFORE
 * applyMarketShoeSizes, so they convert to the store's US/UK labels along with supplier sizes.
 *
 * Reads payload.customShoeSizes (top-level) or payload.scraped?.customShoeSizes (fallback).
 * Clamps to 33–50 (half sizes allowed). Records doubts on payload._customSizeDoubts for the
 * later variant cleanup step to flush into variantCleanupDoubts.
 *
 * A custom EU size that:
 *   - is not on the store's chart → Doubt custom_shoe_size_unmapped (dropped)
 *   - rounds to the same EU as an existing or earlier custom size → same Doubt (deduped)
 *   - is otherwise valid → added with fresh unique IDs, Doubt custom_shoe_size
 */
function _injectCustomShoeSizes(payload, store) {
  const rawCustom = payload.customShoeSizes
    || payload.scraped?.customShoeSizes;
  if (!Array.isArray(rawCustom) || !rawCustom.length) return;
  const customEuSizes = rawCustom.map(Number).filter((n) => Number.isFinite(n) && n >= 33 && n <= 50);
  if (!customEuSizes.length) return;

  const doubts = [];
  payload._customSizeDoubts = doubts;

  try {
    const tags = payload.tags || [];
    const category = [payload.category, payload.category_path].filter(Boolean).join(' ');
    // E: when listing is not detected as shoes, record a doubt instead of silently returning
    if (!detectShoeListing(tags) && !/SHOES|FOOTWEAR/i.test(category)) {
      doubts.push({ code: 'custom_shoe_size_ignored', message: 'customShoeSizes were provided but this listing was not detected as shoes — sizes ignored' });
      return;
    }

    const opts = payload.shopifyOptions || [];
    const sizeIdx = opts.findIndex((o) => isSizeOptionName(o.name || ''));
    if (sizeIdx < 0 || !Array.isArray(payload.variantCombinations)) return;
    const sizeOpt = opts[sizeIdx];

    const market = String(store?.market || '').toUpperCase() === 'UK' ? 'UK' : 'US';
    const blob = [...tags, category].join(' ').toUpperCase();
    const gender = /\bMEN\b/.test(blob) && !/\bWOMEN\b/.test(blob) ? 'men' : 'women';
    const chart = gender === 'men' ? SHOE_SIZE_CHART_MEN : SHOE_SIZE_CHART_WOMEN;

    // Build set of EU integer keys already covered by existing combos
    const existingEuKeys = new Set();
    for (const combo of payload.variantCombinations) {
      const eu = parseCnSize(String((combo.optionValues || [])[sizeIdx] || ''));
      if (eu != null) existingEuKeys.add(Math.round(eu));
    }

    const colorOpt = opts.find((o) => isColorOptionName(o.name || ''));
    const colorValues = colorOpt?.values || [];
    const colorOptIdx = colorOpt ? opts.indexOf(colorOpt) : -1;

    // Keep the custom size on the payload so Review can display "added by hand"
    payload._customShoeSizeEu = [...customEuSizes];

    for (const eu of customEuSizes) {
      const roundedEu = Math.round(eu);
      const isHalf = eu !== roundedEu;
      if (!chart[roundedEu]) {
        doubts.push({ code: 'custom_shoe_size_unmapped', message: `Custom size EU ${eu} is not on the ${market} ${gender} shoe chart` });
        continue;
      }
      if (existingEuKeys.has(roundedEu)) {
        doubts.push({ code: 'custom_shoe_size_unmapped', message: `Custom size EU ${eu} maps to the same ${market} size as an existing EU ${roundedEu} — skipped to avoid duplicate variants` });
        continue;
      }
      existingEuKeys.add(roundedEu);

      // E: half-size rounding doubt — eu isn't on the chart but Math.round(eu) is
      if (isHalf) {
        doubts.push({ code: 'custom_shoe_size_half_rounded', message: `EU ${eu} is a half size; rounded to EU ${roundedEu} for the ${market} ${gender} chart` });
      }

      // Add EU size value (applyMarketShoeSizes will convert it to US/UK)
      sizeOpt.values.push({ id: `ceu${eu}`, name: String(eu), value: String(eu) });
      doubts.push({ code: 'custom_shoe_size', message: `Size ${eu} was added by hand — check it exists at the supplier` });

      // Build combinations (colour × custom size) with fresh unique IDs
      if (colorValues.length > 0) {
        for (const cv of colorValues) {
          const colorLabel = String(cv.value || cv.name || '').trim();
          const donor = payload.variantCombinations
            .filter((c) => {
              const colPart = String((c.optionValues || [])[colorOptIdx] ?? '').trim();
              return colPart === colorLabel && c.variant_stock !== false;
            })
            .sort((a, b) => (Number(a.price) || 9999) - (Number(b.price) || 9999))[0];
          const newParts = Array(opts.length).fill('');
          for (let i = 0; i < opts.length; i++) {
            if (i === sizeIdx) newParts[i] = String(eu);
            else if (i === colorOptIdx) newParts[i] = colorLabel;
            else newParts[i] = String((donor?.optionValues || [])[i] || '');
          }
          const uid = `custom_eu${eu}_${colorLabel.replace(/\s+/g, '_')}_${randomBytes(4).toString('hex')}`;
          payload.variantCombinations.push({
            ...(donor || {}),
            optionValues: newParts,
            label: newParts.filter(Boolean).join(' / '),
            skuId: uid,
            skuCode: uid,
            id: uid,
            _custom: true,
            variant_stock: true,
          });
        }
      } else {
        // No colour axis
        const donor = [...payload.variantCombinations].sort((a, b) => (Number(a.price) || 9999) - (Number(b.price) || 9999))[0];
        const newParts = [...(donor?.optionValues || [])];
        if (sizeIdx >= 0) newParts[sizeIdx] = String(eu);
        const uid = `custom_eu${eu}_${randomBytes(4).toString('hex')}`;
        payload.variantCombinations.push({
          ...(donor || {}),
          optionValues: newParts,
          label: newParts.filter(Boolean).join(' / '),
          skuId: uid,
          skuCode: uid,
          id: uid,
          _custom: true,
          variant_stock: true,
        });
      }
    }
  } catch (err) {
    console.warn(`[pipeline] custom shoe size injection failed: ${err.message}`);
    doubts.push({ code: 'custom_shoe_sizes_failed', message: `Custom shoe sizes could not be applied: ${err.message}` });
  }
}

/**
 * Fold plugin/API intake fields into the job payload processV2Job actually reads.
 * The raw scraped blob alone is not enough: settings, tags, note, and size chart
 * live next to `scraped` on POST /api/v2/import.
 */
function asImageList(images) {
  if (!Array.isArray(images)) return [];
  return images.map((img) => {
    if (typeof img === 'string') return { url: img, type: 'gallery' };
    if (img && typeof img === 'object') {
      return { ...img, url: img.url || img.src || '', type: img.type || 'gallery' };
    }
    return null;
  }).filter((img) => img && img.url);
}

function buildJobPayload({ scraped = {}, settings = {}, tags, note, source = 'plugin', offer_id = '' } = {}) {
  const images = asImageList(scraped.images);
  const sizeChartUrl = scraped.sizeChartImageUrl || scraped.size_chart_image_url || null;
  if (sizeChartUrl && !images.some((img) => img.url === sizeChartUrl)) {
    images.push({ url: sizeChartUrl, type: 'description' });
  }
  const sizeChart = scraped.size_chart
    || (sizeChartUrl ? { image_url: sizeChartUrl } : null);
  // Hero thumbnail for queue/background UI (first gallery image)
  const heroUrl = images.find((i) => i.type === 'gallery')?.url || images[0]?.url || null;

  return {
    ...scraped,
    images,
    thumbnail_url: heroUrl,
    settings: settings || {},
    tags: Array.isArray(tags) ? tags : (Array.isArray(scraped.tags) ? scraped.tags : []),
    note: note || scraped.note || '',
    size_chart: sizeChart,
    size_chart_paste: scraped.size_chart_paste || null,
    size_chart_image_url: sizeChartUrl,
    source,
    offer_id: offer_id || scraped.offer_id || '',
    shopifyOptions: scraped.shopifyOptions || scraped.shopify_options,
    cost_cny: scraped.cost_cny,
    cost_usd: scraped.cost_usd,
    competitor_url: scraped.competitor_url,
    competitor_price_converted: scraped.converted_price || scraped.competitor_price_converted,
    competitor_currency: scraped.competitor_currency,
    spy_use_store_shoe_chart: scraped.spy_use_store_shoe_chart,
  };
}

const groupMediaInflight = new Map();
const sizeChartInflight = new Map();
// Bag dimensions read from a size chart image, per source + image (one call for all stores).
const bagDimensionsCache = new Map();
const understandInflight = new Map();

/**
 * Stores in one import group whose Stage 1 (understand) call would be identical: same
 * language and the exact same model input (learned rules, product text, examples, size
 * system, photos). Empty when the job has no group.
 */
export function understandShareKey(job, storeRules, store, learnRules = [], { product = {}, examples = [], imageUrls = [] } = {}) {
  if (!job?.group_id) return '';
  const lang = String(storeRules?.language || store?.language || 'en').toLowerCase();
  const input = [
    buildUnderstandSystem(learnRules || []),
    buildUnderstandUser({ product, storeRules, examples }),
    ...(imageUrls || []),
  ].join('\n\u0000');
  return `${job.group_id}|${lang}|${hashString(input).toString(36)}|${input.length}`;
}

/** A sibling job's Vertex/Gemini Stage 1 with the same share key, or null. */
function loadSharedUnderstand(db, job, shareKey) {
  let rows = [];
  try {
    rows = db.prepare('SELECT payload_json FROM intake_jobs WHERE group_id = ? AND id != ?').all(job.group_id, job.id);
  } catch { return null; }
  for (const row of rows) {
    let p;
    try { p = JSON.parse(row.payload_json || '{}'); } catch { continue; }
    const s1 = p?.stage1;
    if (s1 && typeof s1 === 'object' && s1.share_key === shareKey && !s1._error && s1.keyword_phrase && s1.source !== 'claude') {
      return { ...s1, tokens_used: 0, shared_from_group: true };
    }
  }
  return null;
}

/** Photo step that should run again on Retry: the scan failed, or Kie errored / skipped colours. */
function groupMediaFailed(result) {
  if (!result || typeof result !== 'object') return false;
  const scanFailed = (result.imageResult?.flags || []).some((f) => f?.code === 'image_pipeline_failed');
  const kie = result.kieImages;
  const kieFailed = !!kie && ((kie.errors?.length || 0) > 0 || (kie.skipped?.length || 0) > 0);
  return scanFailed || kieFailed;
}

const GROUP_MEDIA_KEEP_MS = 15 * 60_000;

/**
 * One supplier scan / crop / image generation per import group. Copy stays per store.
 * A failed result is dropped as soon as it settles, so Retry runs the photo step again
 * (it used to stay cached until a restart). A good result is kept for siblings for a while;
 * after that they read it from the group row.
 */
export function oncePerGroup(groupId, run) {
  if (!groupId) return Promise.resolve().then(run);
  if (!groupMediaInflight.has(groupId)) {
    const pending = Promise.resolve().then(run);
    const forget = () => { if (groupMediaInflight.get(groupId) === pending) groupMediaInflight.delete(groupId); };
    pending.then((result) => {
      if (groupMediaFailed(result)) forget();
      else setTimeout(forget, GROUP_MEDIA_KEEP_MS).unref?.();
    }, forget);
    groupMediaInflight.set(groupId, pending);
  }
  return groupMediaInflight.get(groupId);
}

export function createImportGroup(db, params) {
  const {
    url = '',
    source = 'plugin',
    stores = [],
    settings = {},
    scraped = {},
    tags,
    note,
    dataDir = dataDirectory(),
    existing_group_id,
  } = params;

  // A1: resolve offer_id from URL for 1688 offers if not explicitly provided.
  let offer_id = params.offer_id || '';
  if (!offer_id && url) {
    // Same regex as lookup/sync.js:extractOfferId
    const s = String(url).trim();
    const m = s.match(/\/offer\/(\d+)/);
    if (m) offer_id = m[1];
    else if (/^\d{6,}$/.test(s)) offer_id = s;
  }

  if (!stores.length) throw new Error('At least one store is required.');

  const stamp = now();

  let groupId;
  if (existing_group_id) {
    // Use existing group (shared across stores for same spy product)
    groupId = existing_group_id;
  } else {
    groupId = `ig_${randomId()}`;
    // Create the import group
    db.prepare(`
      INSERT INTO import_groups (id, source, source_url, offer_id, settings_json, images_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, '[]', ?, ?)
    `).run(groupId, source, url, offer_id, JSON.stringify({
        ...(settings || {}),
        ...(Array.isArray(tags) ? { tags } : {}),
        ...(note ? { note } : {}),
      }), stamp, stamp);
  }

  // Create one intake_job per store
  const jobs = [];
  for (const storeSlug of stores) {
    const jobId = `ij_${randomId()}`;
    const urlKey = canonicalUrlKey(url, offer_id);

    // Check for duplicates (same url_key + store).
    // Allow re-import if existing job is in doubt or failed state.
    const existing = db.prepare(
      'SELECT id, lane FROM intake_jobs WHERE url_key = ? AND store_slug = ?'
    ).get(urlKey, storeSlug);

    if (existing) {
      if (existing.lane === 'pushing') {
        jobs.push({ id: existing.id, store_slug: storeSlug, deduped: true, busy: true });
        continue;
      }
      deleteImportJob(db, existing.id, { dataDir });
    }

    db.prepare(`
      INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'queued', ?, '', ?, ?, ?)
    `).run(
      jobId, url, urlKey, storeSlug, source, groupId,
      JSON.stringify(buildJobPayload({ scraped, settings, tags, note, source, offer_id })), stamp, stamp,
    );

    jobs.push({ id: jobId, store_slug: storeSlug, deduped: false });
  }

  return { group_id: groupId, jobs };
}

/**
 * Brief for the Claude copy queue: the same prompts Vertex would get, in one task.
 * Claude returns { understand, listing } to copy_submit.
 */
export function buildClaudeV2Brief(db, { job, payload, store, storeRules, storeSlug }) {
  const images = payload.images || [];
  const galleryUrls = images.filter((img) => img.type === 'gallery' || !img.type).map((img) => img.url).filter(Boolean);
  const refUrls = (payload._competitor_reference_images || []).map((img) => img?.url).filter(Boolean);
  const sizeChartImg = payload.size_chart_image_url || payload.sizeChartImageUrl
    || images.find((img) => img.type === 'description' && (img.url || '').toLowerCase().includes('size'))?.url || '';
  // Claude reads the size chart too (same compact JSON as the Vertex call), so no extra model call.
  const chartTags = payload.tags || [];
  const chartKind = isClothingProduct(chartTags) && !detectShoeListing(chartTags) ? 'clothing'
    : isBagProduct(chartTags, [payload.category, payload.category_path].filter(Boolean).join(' ')) ? 'bag' : '';
  const chartDone = chartKind === 'clothing' ? Boolean(payload.ai_size_chart_html) : Boolean(payload.ai_dimensions);
  const sizeChartTask = sizeChartImg && chartKind && !chartDone
    ? { image_url: sizeChartImg, kind: chartKind, format: SIZE_CHART_JSON_FORMAT }
    : null;
  const examples = db.prepare('SELECT title, seo_title, keyword_phrase FROM example_listings WHERE store_slug = ? ORDER BY created_at DESC LIMIT 3').all(storeSlug);
  const learnRules = listActiveLearnRulesForPrompt(db, storeSlug);
  const productType = deriveProductType(payload.tags, '');
  const brandGender = listingAudience({
    tags: payload.tags,
    category: [payload.category, payload.category_path].filter(Boolean).join(' '),
    productType,
  });
  const brandName = payload.brand_name || generateBrandName({
    gender: brandGender,
    avoid: loadRecentBrands(db, storeSlug),
    tags: payload.tags,
    productType,
  });
  const provisional = {
    keyword_phrase: payload.title_en || payload.title || '',
    variants: (payload.variants || []).map((v) => ({ color: v.color || v.colour || '', size: v.size || '' })),
    features: [],
    gender: brandGender,
  };
  const listing = buildV2ListingPrompt({
    product: provisional,
    payload,
    store: store || { name: storeSlug, market: 'US' },
    storeRules,
    brandName,
    productType,
    learnRules,
    examples,
    toneStats: {},
    houseRules: storeRules?.return_note || '',
    copyPrompts: loadCopyPromptsForV2(db),
  });
  return {
    pipeline: 'v2',
    source: job.source || payload.source || '',
    store: { slug: storeSlug, name: store?.name || storeSlug, market: store?.market || 'US', language: storeRules?.language || store?.language || 'en' },
    brand_name: brandName,
    product_type: productType,
    image_urls: [...galleryUrls.slice(0, 3), ...refUrls.slice(0, 2), sizeChartTask ? '' : sizeChartImg].filter(Boolean).slice(0, 4),
    size_chart: sizeChartTask,
    understand: { system: buildUnderstandSystem(learnRules), user: buildUnderstandUser({ product: payload, storeRules, examples }) },
    listing,
    instructions: [
      'Look at the product photos (copy_get_task returns them) and read the supplier text.',
      'Step 1: write the "understand" JSON exactly as understand.system describes.',
      'Step 2: write the "listing" JSON exactly as listing.system describes, using listing.user and your step 1 (your keyword_phrase, features and variants replace the provisional ones).',
      `The title starts with the brand name "${brandName}". The description is 650-950 characters of plain text.`,
      ...(sizeChartTask ? [sizeChartTask.kind === 'bag'
        ? 'A size chart photo is attached: add "size_chart" to the listing JSON as {"dimensions":{...}} in brief.size_chart.format. Leave it out if the photo shows no dimensions.'
        : 'A size chart photo is attached: add "size_chart" to the listing JSON in brief.size_chart.format. Keep every size row exactly as printed; do not shift sizes. Leave it out if you cannot read it.'] : []),
      'Call copy_submit with { job_id, understand, listing }. Prices are set in code; never write a price.',
    ],
  };
}

function parseJsonObject(value, label) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  const text = String(value || '').replace(/```json|```/gi, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error(`${label} is not a JSON object.`);
  return JSON.parse(text.slice(start, end + 1));
}

/**
 * Validate Claude's copy for a parked v2 job and store it so the pipeline reuses it.
 * Throws with the problems so Claude can fix and resubmit.
 */
export function acceptClaudeV2Copy(db, jobId, body = {}, brief = {}) {
  const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(jobId);
  if (!job) throw new Error('Import not found.');
  let payload;
  try { payload = JSON.parse(job.payload_json || '{}'); } catch { payload = {}; }
  const problems = [];
  const warnings = [];
  let understand = {};
  let listing = {};
  try { understand = parseJsonObject(body.understand, 'understand'); } catch (error) { problems.push(error.message); }
  try { listing = parseJsonObject(body.listing, 'listing'); } catch (error) { problems.push(error.message); }
  if (problems.length) throw new Error(problems.join(' '));
  if (!String(understand.keyword_phrase || '').trim()) problems.push('understand.keyword_phrase is empty.');
  const stage1 = normalizeUnderstand(understand, payload);
  const brandName = brief.brand_name || payload.brand_name || '';
  let toneStats = {};
  try {
    const rows = db.prepare('SELECT tone, SUM(count) as total FROM tone_stats WHERE store_slug = ? AND category = ? GROUP BY tone').all(job.store_slug, stage1.category);
    toneStats = Object.fromEntries(rows.map((r) => [r.tone, r.total]));
  } catch { toneStats = {}; }
  let result = null;
  try {
    result = parseListingResult(JSON.stringify(listing), brandName, toneStats);
  } catch (error) {
    problems.push(`listing: ${error.message}`);
  }
  if (result && !result.title) problems.push('listing.title is empty.');
  if (result && !result.description_html) problems.push('listing.description is empty.');
  if (result && brandName && !String(result.title || '').toLowerCase().startsWith(brandName.toLowerCase())) {
    problems.push(`The title must start with the brand name "${brandName}".`);
  }
  if (problems.length) throw new Error(problems.join(' '));
  const chars = descriptionPlainText(result.description_html).length;
  if (descDistance(chars) > 0) warnings.push(`Description is ${chars} characters; the target is 650-950.`);
  result.source = 'claude';
  result.claude_written = true;
  result.tokens_used = 0;
  result.product_type = brief.product_type || result.product_type;
  result.description_chars = chars;
  // Optional size chart Claude read from the chart photo. Unreadable → left for the Vertex call.
  const chartReply = listing.size_chart ?? body.size_chart;
  if (chartReply && brief.size_chart) {
    const read = parseSizeChartReply(chartReply);
    if (brief.size_chart.kind === 'clothing' && read.html) {
      payload.ai_size_chart_html = read.html;
      payload.ai_size_chart_shift_applied = 0;
      saveSharedSizeChart(db, job, { html: read.html, imageUrl: brief.size_chart.image_url || '', shiftApplied: 0 });
    } else if (brief.size_chart.kind === 'bag' && read.dimensions) {
      payload.ai_dimensions = read.dimensions;
    } else {
      warnings.push('size_chart could not be read; the desk will read the chart photo itself.');
    }
  }
  payload.stage1 = { ...stage1, source: 'claude', tokens_used: 0 };
  payload.copy = result;
  if (brandName) payload.brand_name = brandName;
  db.prepare('UPDATE intake_jobs SET payload_json = ?, stage = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(payload), 'queued', now(), jobId);
  return { title: result.title, warnings, resumeOptions: { reuseWork: { stage1: true, copy: true } } };
}

/**
 * Canonical URL key for deduplication.
 */
function canonicalUrlKey(url, offerId) {
  if (offerId) return `offer:${offerId}`;
  // Strip query params for dedup
  try {
    const parsed = new URL(url);
    return parsed.origin + parsed.pathname;
  } catch {
    return url || `unknown:${randomId()}`;
  }
}

/**
 * Process a single intake job through the v2 pipeline.
 * Called after the group is created, typically by the job runner.
 *
 * @param {Object} db
 * @param {string} jobId — intake_jobs.id
 * @param {Object} options
 * @param {Object|null} options.vertex — resolved Vertex config ({ project, location, credentials, apiKey })
 * @param {Object|null} options.geminiPool — Gemini key pool (createGeminiPool())
 * @param {Object|null} options.kiePool — Kie key pool (createKiePool())
 * @param {Object|null} options.visionResult — pre-computed vision result (or mock)
 * @param {Object|null} options.imageResult — pre-computed image pipeline result
 * @param {boolean} options.mock — use mock mode (overrides keys)
 * @returns {Promise<Object>} — { job_id, lane, confidence, flags }
 */
export async function processV2Job(db, jobId, options = {}) {
  const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(jobId);
  if (!job) throw new Error(`Job not found: ${jobId}`);

  const storeSlug = job.store_slug;
  const storeRules = db.prepare('SELECT * FROM store_rules WHERE store_slug = ?').get(storeSlug);
  const setJobStage = (stage) => {
    try { db.prepare('UPDATE intake_jobs SET stage = ?, updated_at = ? WHERE id = ?').run(stage, now(), jobId); } catch { /* ignore */ }
  };
  if (job.stage === 'queued' || !job.stage) setJobStage('copy');
  const readyThreshold = storeRules?.ready_threshold || 0.85;

  // Parse the scraped payload
  let payload;
  try {
    payload = JSON.parse(job.payload_json || '{}');
  } catch {
    payload = {};
  }
  filterPayloadToSelectedVariants(payload);

  if (job.source === 'spy' || payload.source === 'spy') {
    payload.source = 'spy';
    const storeEarly = db.prepare('SELECT * FROM stores WHERE slug = ?').get(storeSlug);
    try {
      const { applySpyJobPayload } = await import('../spy/v2Import.js');
      applySpyJobPayload(payload, storeEarly);
      filterPayloadToSelectedVariants(payload);
    } catch { /* spy prep optional */ }

    // Spy inspiration: separate reference-only competitor images from pushable ones
    const allImages = payload.images || [];
    const referenceImages = allImages.filter((img) => img?.reference_only);
    const pushableImages = allImages.filter((img) => !img?.reference_only);
    if (referenceImages.length && !pushableImages.length) {
      // No pushable images — keep references for copy/vision; Kie generates on demand
      payload._competitor_reference_images = referenceImages;
    } else if (pushableImages.length) {
      payload.images = pushableImages;
    }
  }

  // Get the group for shared images
  let group = null;
  if (job.group_id) {
    group = db.prepare('SELECT * FROM import_groups WHERE id = ?').get(job.group_id);
  }

  // Settings/tags/note may live on the group if an older job payload is scrape-only
  if (group) {
    let groupSettings = {};
    try { groupSettings = JSON.parse(group.settings_json || '{}'); } catch { groupSettings = {}; }
    if (!payload.settings || typeof payload.settings !== 'object') payload.settings = groupSettings;
    if ((!Array.isArray(payload.tags) || !payload.tags.length) && Array.isArray(groupSettings.tags)) {
      payload.tags = groupSettings.tags;
    }
    if (!payload.note && groupSettings.note) payload.note = groupSettings.note;
  }

  // Build context for confidence
  const isApparel = isApparelCategory(payload.category || payload.tags);
  const needsSizeChart = isApparel && !isFootwearOrBags(payload.category || payload.tags);
  const isSpy = job.source === 'spy' || payload.source === 'spy';
  const hasSupplierCost = Number(payload.cost_cny || payload.price_cny || payload.unitPriceRMB || payload.cost_usd || 0) > 0;
  const hasVariantCost = Array.isArray(payload.variants) && payload.variants.some((v) => Number(v.price) > 0);
  // Spy variant prices are competitor retail, not supplier COGS.
  const hasCost = hasSupplierCost || (!isSpy && hasVariantCost);
  const spyRetail = isSpy && Number(payload.competitor_price_converted || payload.price || 0) > 0;
  const hasSizeChart = Boolean(payload.size_chart || payload.size_chart_paste);
  const variants = extractVariantColours(payload.variants);

  // Image flags are computed after the image pipeline runs (see below)

  const store = db.prepare('SELECT * FROM stores WHERE slug = ?').get(storeSlug);
  const useMock = options.mock || process.env.IMPORT_V2_MOCK === '1';
  const targetLang = normalizeLang(storeRules?.language || store?.language || 'en');
  englishizeListing(payload, targetLang);
  // R93: option labels + values into the store language (any source language, either direction)
  let optionLearnedAliases = [];
  try {
    optionLearnedAliases = db.prepare("SELECT before, after FROM learn_rules WHERE store_slug IN (?, '*') AND kind = 'alias' AND active = 1 AND before IS NOT NULL").all(storeSlug);
  } catch { optionLearnedAliases = []; }
  const optionTranslation = translatePayloadOptions(payload, { lang: targetLang, storeRules, learnedAliases: optionLearnedAliases });
  // Split range sizes ("35-36") into one EU size each, limited to the sizes picked in the plugin
  expandShoeSizeRanges(payload);
  // Part 4: inject custom shoe sizes BEFORE applyMarketShoeSizes so they convert to US/UK
  _injectCustomShoeSizes(payload, store || {});
  applyMarketShoeSizes(payload, store || {});

  const hasRealKeys = !useMock && (options.vertex || options.geminiPool);

  // R93: one optional model call for option words the dictionary did not know. Never fails the job.
  let optionAiTranslations = null;
  if (hasRealKeys && (optionTranslation.unresolvedLabels.length || optionTranslation.unresolvedValues.length)) {
    const { translateUnresolvedOptions } = await import('./copyV2.js');
    const aiTranslations = await translateUnresolvedOptions({
      labels: optionTranslation.unresolvedLabels,
      values: optionTranslation.unresolvedValues,
      targetLang,
      vertex: options.vertex,
      geminiPool: options.geminiPool,
    });
    if (aiTranslations) translatePayloadOptions(payload, { lang: targetLang, storeRules, learnedAliases: optionLearnedAliases, aiTranslations });
    optionAiTranslations = aiTranslations;
  }
  // Words still not in the store language after the dictionary (and the model, when keys are set).
  const untranslatedOptions = targetLang === 'en' || targetLang === 'en-GB' ? [] : [
    ...optionTranslation.unresolvedLabels.filter((l) => !optionAiTranslations?.labels?.[l]),
    ...optionTranslation.unresolvedValues.filter((v) => !optionAiTranslations?.values?.[v]),
  ];

  // Stage 1 — Understand
  // R87: on a retry after a failure, reuse the saved stage1/copy only when the failed step came after them.
  const reuseWork = options.reuseWork || {};
  const reusableStage1 = reuseWork.stage1 && payload.stage1 && typeof payload.stage1 === 'object' && !payload.stage1._error && payload.stage1.keyword_phrase
    ? payload.stage1 : null;
  const reusableCopy = reuseWork.copy && reusableStage1 && payload.copy?.title && payload.copy?.description_html
    ? payload.copy : null;
  let stage1 = options.stage1 || reusableStage1 || null;

  // Claude copy queue: park here until a Claude session writes the copy (or the wait runs out).
  if (!stage1 && !useMock && shouldHoldForClaude(db, jobId, options)) {
    const brief = buildClaudeV2Brief(db, { job, payload, store, storeRules, storeSlug });
    holdForClaude(db, { jobId, pipeline: 'v2', storeSlug, title: payload.title_en || payload.title || '', brief });
    db.prepare("UPDATE intake_jobs SET stage = 'awaiting_claude', lane = '', updated_at = ? WHERE id = ?").run(now(), jobId);
    return { job_id: jobId, group_id: job.group_id, store_slug: storeSlug, lane: '', stage: 'awaiting_claude', awaiting_claude: true, confidence: 0, flags: [] };
  }

  if (hasRealKeys && !stage1) {
    // Pick the hero + first detail image for understanding
    const images = payload.images || [];
    const galleryUrls = images.filter((img) => img.type === 'gallery' || !img.type).map((img) => img.url).filter(Boolean);
    const sizeChartImg = images.find((img) => img.type === 'description' && (img.url || '').toLowerCase().includes('size'))?.url;
    const imageUrls = [...galleryUrls.slice(0, 2), sizeChartImg].filter(Boolean);

    const examples = db.prepare('SELECT title, seo_title, keyword_phrase FROM example_listings WHERE store_slug = ? ORDER BY created_at DESC LIMIT 3').all(storeSlug);
    const learnRules = listActiveLearnRulesForPrompt(db, storeSlug);

    try {
      // One understand call per group for stores that read the product the same way
      // (same language, size system and learned rules). Copy stays one call per store.
      // First run only: a reprocess asks for a fresh read, so it never borrows a sibling's.
      const shareKey = payload.stage1 ? '' : understandShareKey(job, storeRules, store, learnRules, { product: payload, examples, imageUrls });
      const shared = shareKey ? loadSharedUnderstand(db, job, shareKey) : null;
      if (shared) {
        stage1 = shared;
      } else {
        const run = () => withStageRetry(() => runUnderstand({
          imageUrls,
          product: payload,
          storeRules,
          examples,
          learnRules,
          vertex: options.vertex,
          geminiPool: options.geminiPool,
        }), { label: 'Stage 1 (understand)', delaysMs: options.retryDelaysMs });
        if (shareKey && understandInflight.has(shareKey)) {
          const fromSibling = await understandInflight.get(shareKey).catch(() => null);
          stage1 = fromSibling ? { ...fromSibling, tokens_used: 0, shared_from_group: true } : await run();
        } else if (shareKey) {
          const pending = run();
          understandInflight.set(shareKey, pending);
          pending.finally(() => understandInflight.delete(shareKey)).catch(() => {});
          stage1 = await pending;
        } else {
          stage1 = await run();
        }
      }
      if (stage1 && shareKey) stage1 = { ...stage1, share_key: shareKey };
    } catch (err) {
      // Stage 1 failure — mark failed and bail out
      const safeMsg = err.message.replace(/key[^\s]*/gi, '[key]').slice(0, 200);
      const stamp = now();
      db.prepare("UPDATE intake_jobs SET lane = 'failed', stage = 'failed', flags_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify([{ type: 'hard', code: 'understand_failed', message: safeMsg }]), stamp, jobId);
      return { job_id: jobId, group_id: job.group_id, store_slug: storeSlug, lane: 'failed', confidence: 0, flags: [{ type: 'hard', code: 'understand_failed', message: safeMsg }] };
    }
  } else if (!hasRealKeys) {
    // Mock Stage 1
    stage1 = stage1 || {
      gender: payload.gender || 'women',
      department: 'clothing',
      category: payload.category || 'unisex-other',
      features: [],
      keyword_phrase: payload.title_en || payload.title || '',
      variants: payload.variants || [],
      size_chart: payload.size_chart || null,
      size_chart_missing: !payload.size_chart,
      confidence: 0.85,
      doubts: [],
    };
  }

  // §14.1 — Size chart from image (one call per source, shared across stores).
  // Clothing → size table; bags → a "Dimensions" bullet. Claude's copy may already have filled it.
  const clothingTags = payload.tags || stage1?.tags || [];
  const sizeChartImageUrl = payload.size_chart_image_url || payload.sizeChartImageUrl || null;
  const isClothing = isClothingProduct(clothingTags) && !detectShoeListing(clothingTags);
  const isBag = !isClothing && isBagProduct(clothingTags, [payload.category, payload.category_path, stage1?.category].filter(Boolean).join(' '));
  if (isClothing && sizeChartImageUrl && !payload.ai_size_chart_html) {
    // Check shared chart first (may have been extracted by sibling store).
    const shared = loadSharedSizeChart(db, job);
    if (shared?.chart_html) {
      payload.ai_size_chart_html = shared.chart_html;
      if (shared.shift_applied != null) payload.ai_size_chart_shift_applied = shared.shift_applied;
      if (!payload.size_chart_image_url && shared.image_url) {
        payload.size_chart_image_url = shared.image_url;
      }
    } else if (hasRealKeys) {
      // One AI call per source — use in-flight lock so two siblings don't both call.
      const srcKey = listingSourceKey(job);
      if (!sizeChartInflight.has(srcKey)) {
        const inflightPromise = (async () => {
          const read = await extractSizeChartFromImage(sizeChartImageUrl, { vertex: options.vertex, geminiPool: options.geminiPool, kind: 'clothing' });
          if (!read.html) return null;
          saveSharedSizeChart(db, job, { html: read.html, imageUrl: sizeChartImageUrl, shiftApplied: 0 });
          return read.html;
        })();
        inflightPromise.finally(() => sizeChartInflight.delete(srcKey));
        sizeChartInflight.set(srcKey, inflightPromise);
      }
      const extractedHtml = await sizeChartInflight.get(srcKey);
      if (extractedHtml) {
        payload.ai_size_chart_html = extractedHtml;
        payload.ai_size_chart_shift_applied = 0;
      }
    }
  } else if (isBag && sizeChartImageUrl && !payload.ai_dimensions && hasRealKeys) {
    const dimsKey = `${listingSourceKey(job)}|${sizeChartImageUrl}`;
    if (!bagDimensionsCache.has(dimsKey)) {
      const pending = extractSizeChartFromImage(sizeChartImageUrl, { vertex: options.vertex, geminiPool: options.geminiPool, kind: 'bag' })
        .then((read) => read.dimensions || '');
      bagDimensionsCache.set(dimsKey, pending);
      if (bagDimensionsCache.size > 500) bagDimensionsCache.delete(bagDimensionsCache.keys().next().value);
    }
    const dims = await bagDimensionsCache.get(dimsKey);
    if (dims) payload.ai_dimensions = dims;
  }

  // Derive product type and suggested taxonomy GID
  const productType = deriveProductType(payload.tags, stage1?.category);
  const taxonomyGid = resolveTaxonomyGid(stage1?.category, {
    title: payload.title_en || payload.title || '',
    keyword: stage1?.keyword_phrase || '',
  });

  // WOMEN>* and MEN>* on the tags or category, including shoes and bags.
  const brandGender = listingAudience({
    tags: payload.tags,
    category: [payload.category, payload.category_path, stage1?.category].filter(Boolean).join(' '),
    productType,
  });
  const brandDept = productType.split('>')[1]?.toLowerCase() || '';
  const recentBrands = loadRecentBrands(db, storeSlug);
  const brandName = payload.brand_name || generateBrandName({
    gender: brandGender,
    avoid: recentBrands,
    category: stage1?.category,
    tags: payload.tags,
    productType,
  });

  // Load copy prompt overrides from DB (global table, no store_slug filter)
  const copyPrompts = loadCopyPromptsForV2(db);

  // Stage 2 — Write
  let copyResult;
  if (reusableCopy && !options.copyResult) {
    copyResult = reusableCopy;
  } else if (hasRealKeys) {
    const learnRules = listActiveLearnRulesForPrompt(db, storeSlug);
    const examples = db.prepare('SELECT title, seo_title, keyword_phrase FROM example_listings WHERE store_slug = ? ORDER BY created_at DESC LIMIT 3').all(storeSlug);
    const toneRows = db.prepare('SELECT tone, SUM(count) as total FROM tone_stats WHERE store_slug = ? AND category = ? GROUP BY tone').all(storeSlug, stage1.category);
    const toneStats = Object.fromEntries(toneRows.map((r) => [r.tone, r.total]));
    const houseRules = storeRules?.return_note || '';

    try {
      copyResult = await withStageRetry(() => runWrite({
        stage1,
        payload,
        productType,
        store: store || { name: storeSlug, market: 'US' },
        storeRules,
        brandName,
        learnRules,
        examples,
        toneStats,
        houseRules,
        copyPrompts,
        vertex: options.vertex,
        geminiPool: options.geminiPool,
      }), { label: 'Stage 2 (copy)', delaysMs: options.retryDelaysMs });
    } catch (err) {
      // Write failure — mark failed and bail out
      const safeMsg = err.message.replace(/key[^\s]*/gi, '[key]').slice(0, 200);
      const stamp = now();
      db.prepare("UPDATE intake_jobs SET lane = 'failed', stage = 'failed', flags_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify([{ type: 'hard', code: 'write_failed', message: safeMsg }]), stamp, jobId);
      return { job_id: jobId, group_id: job.group_id, store_slug: storeSlug, lane: 'failed', confidence: 0, flags: [{ type: 'hard', code: 'write_failed', message: safeMsg }] };
    }
  } else if (options.copyResult) {
    copyResult = options.copyResult;
  } else {
    copyResult = stubV2Copy({
      product: {
        keyword_phrase: stage1.keyword_phrase,
        keyword_title: stage1.keyword_phrase,
        category: stage1.category,
        gender: stage1.gender,
        variants: payload.variants || [],
      },
      store: store || { name: storeSlug, market: 'US' },
      brandName,
    });
  }

  if ((job.source === 'spy' || payload.source === 'spy') && copyResult && !hasCost && spyRetail) {
    const retail = Number(payload.competitor_price_converted || payload.price);
    if (retail > 0) {
      const snapped = charmPrice(retail, effectiveEnding(store));
      copyResult.price = snapped;
      copyResult.sale_price = snapped;
      copyResult.provisional = true;
      copyResult.needs_cost = true;
    }
  }

  // §6 — SEO title (separate call + validation)
  if (hasRealKeys && copyResult && !copyResult.mock && !(copyResult.claude_written && copyResult.seo_title)) {
    try {
      const seoResult = await runSeoTitle({
        stage1, payload, productType,
        store: store || { name: storeSlug, market: 'US' },
        storeRules, brandName,
        listingResult: copyResult,
        vertex: options.vertex,
        geminiPool: options.geminiPool,
        copyPrompts: copyPrompts || {},
      });

      const variants = stage1?.variants || [];
      const variantColours = [...new Set(variants.map((v) => v.color).filter(Boolean))];
      const variantSizes = [...new Set(variants.map((v) => v.size).filter(Boolean))];
      const gender = brandGender === 'women' ? 'women' : brandGender === 'men' ? 'men' : null;
      const evidence = [
        ...(stage1?.features || []).map((f) => f.name),
        stage1?.keyword_phrase,
        payload.title,
        payload.title_en,
        ...(payload.titleKeywords || []),
        ...(payload.materialAttrs || []),
      ].filter(Boolean).map((s) => String(s));

      const lintOpts = { gender, brandName, variantColours, variantSizes, evidence, storeName: store?.name };

      // Lint all candidates — take recommended if it passes, else best passing one
      const candidates = seoResult.candidates || [];
      const recommended = candidates.find((c) => c?.id === seoResult._recommended_id) || candidates[0];
      let chosenSeo = null;
      let chosenLint = null;

      // Check recommended first
      if (recommended?.seo_title) {
        const lint = lintSeoTitle(recommended.seo_title, lintOpts);
        if (lint.valid) {
          chosenSeo = recommended.seo_title;
          chosenLint = lint;
        }
      }

      // If recommended didn't pass, find best passing candidate
      if (!chosenSeo) {
        for (const c of candidates) {
          if (!c?.seo_title) continue;
          const lint = lintSeoTitle(c.seo_title, lintOpts);
          if (lint.valid) {
            chosenSeo = c.seo_title;
            chosenLint = lint;
            break;
          }
        }
      }

      // If none pass, retry once with failed rules as a note
      if (!chosenSeo) {
        const failedRules = lintSeoTitle(seoResult.seo_title || '', lintOpts).rules.filter((r) => !r.pass);
        const failedNote = failedRules.map((r) => `${r.rule}: ${r.detail}`).join('; ');
        try {
          const retry = await runSeoTitle({
            stage1, payload, productType,
            store: store || { name: storeSlug, market: 'US' },
            storeRules, brandName,
            listingResult: copyResult,
            vertex: options.vertex,
            geminiPool: options.geminiPool,
            copyPrompts: copyPrompts || {},
            failedNote,
          });
          seoResult.tokens_used += retry.tokens_used;
          const retryCandidates = retry.candidates || [];
          for (const c of retryCandidates) {
            if (!c?.seo_title) continue;
            const lint = lintSeoTitle(c.seo_title, lintOpts);
            if (lint.valid) { chosenSeo = c.seo_title; chosenLint = lint; break; }
          }
        } catch { /* keep best from first attempt */ }
      }

      if (chosenSeo) {
        copyResult.seo_title = chosenSeo;
      } else {
        // Fall back to listing SEO title, raise hard Doubt
        copyResult.seo_title = copyResult.seo_titles?.[copyResult.seo_best_index] || copyResult.seo_title;
        copyResult.seo_lint_failed = true;
      }

      copyResult.tokens_used = (copyResult.tokens_used || 0) + (seoResult.tokens_used || 0);
    } catch {
      // SEO call failed entirely — keep listing SEO title
    }
  }

  // S15: deterministic post-processing (material wording, season in SEO titles)
  if (copyResult) {
    postProcessCopy(copyResult, {
      gender: brandGender,
      category: stage1?.category || productType,
    });
    // Strip any <table> the AI placed in the description when no size chart exists.
    if (copyResult.description_html && !hasSizeChart && !payload.ai_size_chart_html) {
      copyResult.description_html = copyResult.description_html.replace(/<table[\s\S]*?<\/table>/gi, '').trim();
    }
    // Bags: "Dimensions: 20x12x15cm (Width x Depth x Height)" as the last bullet (from the size chart).
    if (copyResult.description_html && payload.ai_dimensions && !isClothing) {
      copyResult.description_html = addDimensionsBullet(copyResult.description_html, payload.ai_dimensions, { lang: targetLang });
    }
  }

  // §3: Smart variant cleanup — clean colours, check size sanity, apply learned renames
  let variantCleanupDoubts = [];
  let colourOptionsForImages = [];
  let learnedHero = null;
  let rawColours = [];
  let learnedRows = [];
  try {
    const { cleanColourOptions, checkSizeSanity } = await import('./variantCleanup.js');
    const { deriveColourOptions } = await import('./imagePipeline2.js');
    const { loadLearnedDefaults, applyLearnedRenames, learnedCategory, learnedHeroPreference } = await import('./learnedDefaults.js');
    learnedRows = loadLearnedDefaults(db, storeSlug, learnedCategory(stage1));
    learnedHero = learnedHeroPreference(learnedRows);
    rawColours = deriveColourOptions(payload);
    if (rawColours.length) {
      const { cleaned, renames, doubts: colourDoubts } = cleanColourOptions(rawColours, { lang: targetLang });
      variantCleanupDoubts.push(...colourDoubts);
      const applied = applyLearnedRenames(cleaned, learnedRows);
      colourOptionsForImages = applied.colours;
      payload._cleanedColours = applied.colours;
      payload._colourRenames = { ...Object.fromEntries(renames), ...applied.renames };
      payload.learned_chips = applied.chips;
    }
    // Size sanity
    const sizeOpt = (payload.shopifyOptions || []).find((o) => isSizeOptionName(o.name || ''));
    if (sizeOpt) {
      const isShoe = detectShoeListing(payload.tags || payload.stage1?.tags || []);
      const sizes = (sizeOpt.values || []).map((v) => v.name || v.value || '');
      const { doubts: sizeDoubts, toRemove: sizesToRemoveAll } = checkSizeSanity(sizes, {
        sizeChartSizes: stage1?.size_chart?.sizes || [],
        gender: stage1?.gender,
        isShoe,
      });
      variantCleanupDoubts.push(...sizeDoubts);

      // Flush doubts from the early custom-size injection (which ran before applyMarketShoeSizes)
      variantCleanupDoubts.push(...(payload._customSizeDoubts || []));

      // Don't remove sizes that came from custom EU injections (they carry _custom:true through applyMarketShoeSizes spread)
      const sizeOptIdx = (payload.shopifyOptions || []).indexOf(sizeOpt);
      const customSizeLabelSet = new Set();
      for (const c of payload.variantCombinations || []) {
        if (c._custom) {
          const sz = String((c.optionValues || [])[sizeOptIdx] || '');
          if (sz) customSizeLabelSet.add(sz);
        }
      }
      const sizesToRemove = sizesToRemoveAll.filter((sz) => !customSizeLabelSet.has(sz));

      if (sizesToRemove.length && sizeOpt) {
        const removeSet = new Set(sizesToRemove);
        sizeOpt.values = (sizeOpt.values || []).filter((v) => !removeSet.has(String(v.name || v.value || '')));
        if (sizeOptIdx >= 0 && Array.isArray(payload.variantCombinations)) {
          payload.variantCombinations = payload.variantCombinations.filter((combo) => {
            const sz = String((combo.optionValues || [])[sizeOptIdx] || '').trim();
            return !removeSet.has(sz);
          });
        }
      }

      // After all processing: if zero size values remain, add a no_sizes doubt but never drop the job.
      if (sizeOpt.values.length === 0) {
        variantCleanupDoubts.push({ code: 'no_sizes', message: 'No size variants remain after cleanup — check the supplier listing' });
      }
    }
  } catch (err) {
    console.warn(`[pipeline] variant cleanup failed: ${err.message}`);
  }

  // R24: Check for a source gallery snapshot (same 1688 offer or Spy product, possibly
  // from a different store that was already edited). If found, skip the image pipeline
  // and Kie — the snapshot contains the already-cropped gallery and generated images.
  let gallerySnapshot = null;
  try { gallerySnapshot = loadSourceGallerySnapshot(db, job); } catch { /* non-critical */ }

  // Image pipeline (§1-11): collect, filter, vision, crop, colour-map, order
  // S15: reuse shared images from group if another job already processed them
  const sharedMedia = await oncePerGroup(options.imageResult ? '' : job.group_id, async () => {
  let imageResult = options.imageResult || null;
  if (!imageResult && group) {
    try {
      // R53: read gallery and generated_images separately from the group row.
      // Legacy rows have a mixed array in images_json; new rows keep them separate.
      let groupGenerated = [];
      try { groupGenerated = JSON.parse(group.generated_images_json || '[]'); } catch {}
      const rawGroupImages = JSON.parse(group.images_json || '[]');
      if (rawGroupImages.length || groupGenerated.length) {
        // Legacy path: images_json may contain a mixed array where generated items have type='generated'.
        // Split it so gallery items don't include generated images.
        let gallery = rawGroupImages;
        if (!groupGenerated.length && rawGroupImages.some((img) => img.type === 'generated')) {
          gallery = rawGroupImages.filter((img) => img.type !== 'generated');
          groupGenerated = rawGroupImages.filter((img) => img.type === 'generated');
        }
        imageResult = { gallery, generated: groupGenerated, flags: [], reused: true };
        payload.image_pipeline = imageResult;
      }
    } catch { /* ignore parse errors */ }
  }
  // R24: source gallery snapshot — reuse already-edited gallery, skip Kie
  if (gallerySnapshot && !imageResult) {
    imageResult = { gallery: gallerySnapshot.gallery || [], flags: [], reused: true };
    payload.image_pipeline = imageResult;
  }
  // R87: retry after a non-image failure keeps the already processed gallery.
  if (!imageResult && reuseWork.gallery && Array.isArray(payload.image_pipeline?.gallery) && payload.image_pipeline.gallery.length) {
    imageResult = { ...payload.image_pipeline, reused: true };
    payload.image_pipeline = imageResult;
  }
  if (!imageResult && !useMock) {
    try {
      const sharp = (await import('sharp')).default;
      const { dataDirectory } = await import('../media.js');
      const imgOutputDir = (await import('node:path')).join(dataDirectory(), 'pipeline-images', String(jobId));
      const department = stage1?.department || '';
      const gender = stage1?.gender || 'unisex';
      // §1.5: derive from shopifyOptions (not payload.variants)
      const { deriveColourOptions } = await import('./imagePipeline2.js');
      const colourOptions = colourOptionsForImages.length ? colourOptionsForImages : deriveColourOptions(payload);
      const offerId = payload.offer_id || payload.offerId || jobId;
      const cropAspect = importCropAspect(payload.settings);
      const shape = cropAspect === 'none' ? '' : cropAspect;
      const shapeReason = cropAspect === 'none' ? 'uncropped' : `locked:${shape}`;

      setJobStage('cropping');
      imageResult = await runImagePipeline2({
        payload,
        jobId: String(jobId),
        title: copyResult?.title || stage1?.keyword_phrase || 'Product',
        gender,
        department,
        colourOptions,
        offerId: String(offerId),
        outputDir: imgOutputDir,
        aspect: shape || 'none',
        shapeReason,
        heroPreference: learnedHero,
        colourRenames: payload._colourRenames || null,
        isShoeOrBag: /shoe|boot|heel|sandal|sneaker|loafer|flat|bag/i.test(department),
        sharpFn: sharp,
        vertex: options.vertex,
        geminiPool: options.geminiPool,
      });
      payload.image_pipeline = imageResult;
      syncSizeChartCandidates(payload);

      if (imageResult?.colourDetections && rawColours?.length) {
        const { cleanColourOptions: cleanAgain, galleryColourMapForVariants } = await import('./variantCleanup.js');
        const galleryColourMap = galleryColourMapForVariants(imageResult, rawColours, payload._colourRenames);
        const { cleaned, renames, doubts: colourDoubts2 } = cleanAgain(rawColours, {
          geminiColourMap: imageResult.colourDetections,
          galleryColourMap,
          lang: targetLang,
        });
        variantCleanupDoubts.push(...colourDoubts2);
        const { applyLearnedRenames } = await import('./learnedDefaults.js');
        const applied2 = applyLearnedRenames(cleaned, learnedRows);
        colourOptionsForImages = applied2.colours;
        payload._cleanedColours = applied2.colours;
        payload._colourRenames = { ...Object.fromEntries(renames), ...applied2.renames, ...payload._colourRenames };
      }
    } catch (err) {
      console.warn(`[pipeline] image pipeline failed: ${err.message}`);
      imageResult = { flags: [{ type: 'soft', code: 'image_pipeline_failed', message: err.message }], gallery: [] };
      payload.image_pipeline = imageResult;
    }
  }

  // Kie image generation: enabled when explicitly set in settings, Kie is configured, and
  // the group/snapshot either has no AI images yet, or generation is requested fresh.
  // Even if imageResult.reused (group snapshot), still run Kie when generate=true and no
  // AI images exist yet — the first store's import may have run without Kie configured.
  // R87: never call Kie for colours that already have an AI image (group row, snapshot or this job's
  // own payload.generated_images, including the user's crops and edits). Only missing colours are made,
  // and they are appended to the existing images.
  const inheritedHasGenerated = Array.isArray(imageResult?.generated) && imageResult.generated.length > 0;
  const existingGenerated = inheritedHasGenerated
    ? imageResult.generated
    : (Array.isArray(gallerySnapshot?.generated) && gallerySnapshot.generated.length
      ? gallerySnapshot.generated
      : (Array.isArray(payload.generated_images) ? payload.generated_images.filter((g) => g?.url) : []));
  let kieImages = null;
  const wantsGenerate = !useMock && options.kiePool && (payload.settings?.generate || payload.generate);
  if (wantsGenerate) {
    try {
      let onlyColours = null;
      if (existingGenerated.length) {
        const have = new Set(existingGenerated.map((g) => normColour(g.colour)).filter(Boolean));
        let missing = (supplierColourOptions(payload) || []).filter((c) => !have.has(normColour(c)));
        const maxColours = parseInt(process.env.AI_COLOUR_IMAGE_MAX || '0', 10);
        if (maxColours > 0) missing = missing.slice(0, Math.max(0, maxColours - have.size));
        // Home / single-image listings carry no colour: nothing is missing.
        if (!have.size || !missing.length) missing = [];
        onlyColours = missing;
      }
      if (onlyColours && !onlyColours.length) {
        kieImages = null; // everything already generated: keep the existing images untouched
      } else {
        const fresh = await generateV2Images({
          db,
          stage1,
          payload,
          kiePool: options.kiePool,
          storeRules,
          storeSlug,
          ...(onlyColours ? { onlyColours } : {}),
        });
        if (onlyColours) {
          const made = new Set((fresh.images || []).map((g) => normColour(g.colour)));
          const stillMissing = onlyColours.filter((c) => !made.has(normColour(c)));
          kieImages = fresh.images?.length
            ? {
              ...fresh,
              images: [...existingGenerated, ...fresh.images],
              urls: [...existingGenerated.map((g) => g.url), ...(fresh.urls || [])],
              skipped: stillMissing,
            }
            : { ...fresh, images: [], urls: [], skipped: stillMissing };
        } else {
          kieImages = fresh;
        }
      }
    } catch (err) {
      kieImages = { urls: [], errors: [err.message] };
    }
  }
  return { imageResult, kieImages };
  });
  const imageResult = sharedMedia.imageResult;
  const kieImages = sharedMedia.kieImages;
  // The image result is shared by every store in the group. Each job keeps its own copy of
  // the files so pushing one store never takes the pictures away from another.
  if (imageResult) payload.image_pipeline = adoptPipelineFiles(payload, imageResult, jobId, dataDirectory());
  // R24: apply source gallery snapshot (overwrites pipeline result with edited gallery/order/drops/thumbs/generated)
  if (gallerySnapshot) {
    applySnapshotToPayload(payload, gallerySnapshot, jobId, dataDirectory());
  }
  // R53: for reused-group jobs (second store, same process or restart), apply the inherited
  // generated images + colour thumbs when Kie did not run for this job.
  const inheritedGenerated = (!kieImages?.images?.length && !kieImages?.urls?.length)
    ? (Array.isArray(imageResult?.generated) ? imageResult.generated : [])
    : [];
  const pipelineImageFlags = imageResult?.flags || [];

  const spyRetailOnly = (job.source === 'spy' || payload.source === 'spy') && copyResult?.needs_cost && copyResult?.provisional;
  applyPipelineEconomics(db, store, payload, copyResult, {
    spyRetailOnly,
    perceived: copyResult?.perceived_value ?? stage1?.perceived_value,
  });

  const variantPricing = buildVariantPricing(payload, store, copyResult);
  if (variantPricing) payload.variant_pricing = variantPricing;
  const shoeDisplay = shoeSizeRangeSummary(payload, store, stage1);
  if (shoeDisplay) {
    payload.shoe_size_display = shoeDisplay.display;
    payload.shoe_size_summary = shoeDisplay;
  }

  // Use stage1 size_chart info or AI-extracted HTML chart
  const effectiveSizeChart = payload.ai_size_chart_html || stage1?.size_chart || payload.size_chart || payload.size_chart_paste;
  const effectiveHasSizeChart = Boolean(effectiveSizeChart) || Boolean(sizeChartImageUrl);

  // Compute confidence (blend model confidence from Stage 1 + copy)
  const stage1Confidence = stage1?.confidence || 0.7;
  const modelConfidence = (stage1Confidence + (copyResult.confidence || 0.7)) / 2;
  const variantImageMismatch = pipelineImageFlags.some((f) => f.code === 'variant_no_image');
  const { confidence, penalties } = computeConfidence(modelConfidence, {
    hasCost,
    hasSizeChart: effectiveHasSizeChart,
    isApparel: needsSizeChart,
    keywordOverlapWeak: false,
    variantImageMismatch,
    priceOutsideBand: false,
  });

  // Merge flags
  // no_size_chart_apparel: soft if variants have sizes (chart can be generated from variant table), hard otherwise
  const sizeOptForFlag = (payload.shopifyOptions || []).find((o) => isSizeOptionName(o.name || ''));
  const variantSizesExist = sizeOptForFlag
    ? (sizeOptForFlag.values || []).some((v) => String(v.name || v.value || '').trim())
    : (stage1?.variants || []).some((v) => v.size);
  const sizeChartFlagType = 'soft'; // size chart is a warning only, not an import blocker
  // seo_title_lint: soft if at least one candidate has a title (partial pass), hard if no candidates at all
  const seoHasAnyCandidates = (copyResult?.seo_titles || []).some((t) => t);
  const seoLintFlagType = seoHasAnyCandidates ? 'soft' : 'hard';
  // generatedImages is declared further down; count the images that exist now (R87: fixes a TDZ error here).
  const madeCount = kieImages?.images?.length
    || (inheritedGenerated.length ? inheritedGenerated.length : (payload.generated_images || []).length);
  const allFlags = [
    ...pipelineImageFlags,
    ...(hasCost ? [] : spyRetail
      ? [{ type: 'soft', code: 'needs_cost', message: 'Competitor price only — enter supplier COGS to charm-price' }]
      : [{ type: 'hard', code: 'missing_cost', message: 'No supplier cost' }]),
    ...(needsSizeChart && !effectiveHasSizeChart ? [{ type: sizeChartFlagType, code: 'no_size_chart_apparel', message: 'No size chart for apparel' }] : []),
    ...(shoeGenderUnknown(payload, stage1) ? [{ type: 'hard', code: 'shoe_gender_unknown', message: 'Shoe listing has no WOMEN/MEN tag. Which gender is it for?' }] : []),
    ...(stage1?._error ? [{ type: 'soft', code: 'understand_failed', message: `Stage 1 failed: ${stage1._error}` }] : []),
    ...variantCleanupDoubts.map(d => ({ type: 'soft', code: d.code, message: d.message })),
    ...(untranslatedOptions.length ? [{ type: 'soft', code: 'untranslated_options', message: `Variant names not translated: ${untranslatedOptions.slice(0, 6).join(', ')}` }] : []),
    ...(copyResult?.seo_lint_failed ? [{ type: seoLintFlagType, code: 'seo_title_lint', message: 'All SEO title candidates failed lint rules' }] : []),
    ...(payload._needs_supplier_images ? [{ type: 'soft', code: 'needs_supplier_images', message: 'Using competitor reference images — replace with supplier or generated images before push' }] : []),
    ...(payload.cogs_estimated ? [{ type: 'soft', code: 'estimated_cogs', message: 'COGS is estimated — confirm real supplier cost' }] : []),
    ...(kieImages?.skipped?.length ? [{ type: 'soft', code: 'ai_images_partial', message: `AI images made for ${madeCount} of ${madeCount + kieImages.skipped.length} colours — missing: ${kieImages.skipped.join(', ')}` }] : []),
    ...(() => {
      if (!copyResult?.description_html) return [];
      const descChars = copyResult.description_chars || descriptionPlainText(copyResult.description_html).length;
      if (descChars < 600 || descChars > 1000) return [{ type: 'soft', code: 'description_length', message: `Description is ${descChars} characters (target 650-950).` }];
      return [];
    })(),
  ];

  // Assign lane
  const lane = assignLane(confidence, allFlags, readyThreshold);

  // Collect doubts: from Stage 1 AI doubts + hard code flags
  const codedDoubts = generateDoubts(allFlags, {
    costCny: payload.cost_cny || payload.price_cny,
    variants,
  });

  // Store Stage 1 doubts (plain text questions) + coded doubts
  const stamp = now();
  const stage1Doubts = (stage1?.doubts || []).slice(0, 2).map((q) => ({
    kind: 'ai_question',
    question: q,
    options: ['Yes', 'No', 'Not sure'],
  }));
  const allDoubtsToStore = [...codedDoubts, ...stage1Doubts].slice(0, 2);

  for (const doubt of allDoubtsToStore) {
    db.prepare(`
      INSERT INTO import_doubts (id, intake_job_id, store_slug, kind, question, options_json, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'open', ?)
    `).run(`id_${randomId()}`, jobId, storeSlug, doubt.kind, doubt.question, JSON.stringify(doubt.options), stamp);
  }

  // R53 / R74: for reused-group jobs, fall back to inherited generated images when Kie did not run.
  // Never overwrite with []: prefer fresh > inherited > existing payload.
  const freshGeneratedImages = kieImages?.images?.length
    ? kieImages.images
    : (kieImages?.urls?.map((url) => ({ url, type: 'generated' })) || []);
  let generatedImages = freshGeneratedImages.length
    ? freshGeneratedImages
    : (inheritedGenerated.length ? inheritedGenerated : (payload.generated_images || []));

  // R74: when using inherited or existing generated images (not freshly generated this run),
  // ensure each job owns its own media token files so a sibling delete can't remove them.
  if (!freshGeneratedImages.length && generatedImages.length) {
    payload.generated_images = generatedImages;
    adoptGeneratedImages(payload, jobId, dataDirectory());
    generatedImages = payload.generated_images;
  }
  applyGeneratedVariantThumbs(payload, generatedImages);

  // Update the intake job
  db.prepare(`
    UPDATE intake_jobs
    SET lane = ?, confidence = ?, flags_json = ?, stage = 'processed',
        payload_json = ?, suggested_taxonomy_gid = ?, updated_at = ?
    WHERE id = ?
  `).run(
    lane,
    confidence,
    JSON.stringify(allFlags),
    JSON.stringify({
      ...payload,
      stage1,
      plugin_keywords: payload.titleKeywords || [],
      copy: { ...copyResult, product_type: productType },
      generated_images: generatedImages,
      tokens_used: (stage1?.tokens_used || 0) + (copyResult?.tokens_used || 0),
      suggested_taxonomy_gid: taxonomyGid,
    }),
    taxonomyGid || '',
    stamp,
    jobId,
  );

  // Record brand usage for future avoidance
  const finalBrand = copyResult?.brand_name || brandName;
  if (finalBrand) recordBrandUsage(db, storeSlug, finalBrand);

  // R53: Store gallery and generated images separately in the group row so the second store's
  // job can inherit both without re-running Kie or mixing them into a bad gallery array.
  const groupGallery = imageResult?.gallery || [];
  const groupGeneratedToStore = generatedImages.length ? generatedImages : (imageResult?.generated || []);
  if (group && (groupGallery.length || groupGeneratedToStore.length)) {
    db.prepare('UPDATE import_groups SET images_json = ?, generated_images_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(groupGallery), JSON.stringify(groupGeneratedToStore), stamp, group.id);
  }

  // Auto-finish step (R44) — deterministic tidy-up after processing.
  // Skipped when AUTO_FINISH=0, in mock mode, or when finishJob itself errors.
  if (process.env.AUTO_FINISH !== '0' && !options.mock) {
    try {
      finishJob(db, jobId, { dataDir: dataDirectory() });
    } catch (finishErr) {
      console.error('[finish] auto-finish error (non-fatal):', finishErr?.message || 'unknown');
    }
  }

  // R53: Always write a source_galleries snapshot after processing so a later import of the
  // same offer (new group) can inherit the gallery + colour thumbs without a manual edit.
  if (!options.mock) {
    try {
      syncGalleryFromJob(db, jobId, dataDirectory());
    } catch { /* non-critical */ }
  }

  return {
    job_id: jobId,
    group_id: job.group_id,
    store_slug: storeSlug,
    lane,
    confidence,
    flags: allFlags,
    penalties,
    doubts: allDoubtsToStore,
    copy: copyResult,
    stage1,
    generated_images: generatedImages,
  };
}

/**
 * Check if a category is footwear or bags (EU sizes are enough — no size chart needed).
 */
function isFootwearOrBags(categoryOrTags) {
  if (!categoryOrTags) return false;
  if (Array.isArray(categoryOrTags)) {
    const tags = categoryOrTags.map((t) => String(t).toLowerCase());
    return tags.some((t) => ['shoes', 'boots', 'heels', 'sandals', 'sneakers', 'loafers', 'flats', 'bags'].includes(t));
  }
  const cat = String(categoryOrTags).toLowerCase();
  return /shoe|boot|heel|sandal|sneaker|loafer|flat|bags?-/i.test(cat);
}

/**
 * Check if a category indicates apparel/shoes.
 */
function isApparelCategory(categoryOrTags) {
  if (!categoryOrTags) return false;
  if (Array.isArray(categoryOrTags)) {
    const tags = categoryOrTags.map((t) => String(t).toLowerCase());
    return tags.some((t) => ['clothing', 'shoes', 'apparel', 'dress', 'jacket', 'pants', 'tops', 'bottoms', 'outerwear', 'skirts', 'swimwear'].includes(t));
  }
  const cat = String(categoryOrTags).toLowerCase();
  return /cloth|shoe|apparel|dress|jacket|pant|top|bottom|outerwear|skirt|swim|boot|heel|sandal|sneaker|loafer|flat/i.test(cat);
}

/**
 * §2: Resolve the photo shape for a product.
 * Resolution order: plugin manual pick (locked) → learned default → category default → store fallback.
 */
export function majorityShapeFromDimensions(dimensions) {
  const buckets = { '1:1': 0, '4:5': 0, '2:3': 0, '3:4': 0 };
  for (const d of dimensions || []) {
    const w = Number(d.width || d.w);
    const h = Number(d.height || d.h);
    if (!(w > 0 && h > 0)) continue;
    const ratio = w / h;
    if (ratio >= 0.88 && ratio <= 1.14) buckets['1:1'] += 1;
    else if (ratio >= 0.76 && ratio < 0.88) buckets['4:5'] += 1;
    else if (ratio < 0.72) buckets['2:3'] += 1;
    else buckets['3:4'] += 1;
  }
  const max = Math.max(buckets['1:1'], buckets['4:5'], buckets['2:3'], buckets['3:4']);
  if (max === 0) return '1:1';
  const winners = Object.entries(buckets).filter(([, n]) => n === max).map(([k]) => k);
  if (winners.length !== 1) return '1:1';
  return winners[0];
}

async function probeSupplierDimensions(payload, sharpFn) {
  const urls = [];
  if (Array.isArray(payload.images)) {
    for (const img of payload.images.slice(0, 16)) {
      const u = typeof img === 'string' ? img : img?.url;
      if (u) urls.push(u);
    }
  } else if (Array.isArray(payload.images?.gallery)) {
    for (const img of payload.images.gallery.slice(0, 16)) {
      if (img?.url) urls.push(img.url);
    }
  }
  const limited = urls.slice(0, 8);
  const dims = (await Promise.all(limited.map(async (url) => {
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(3_000), headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!resp.ok) return null;
      const buf = Buffer.from(await resp.arrayBuffer());
      const meta = await sharpFn(buf).metadata();
      if (meta.width && meta.height) return { width: meta.width, height: meta.height };
    } catch { /* skip */ }
    return null;
  }))).filter(Boolean);
  return dims;
}

const SHARP_FAILURE = /sharp is not defined/i;

export function listSharpFailures(db) {
  const rows = db.prepare('SELECT id, flags_json, shopify_push_error FROM intake_jobs').all();
  return rows.filter((row) => SHARP_FAILURE.test(`${row.flags_json || ''} ${row.shopify_push_error || ''}`)).map((row) => row.id);
}

export function requeueSharpFailures(db) {
  const ids = listSharpFailures(db);
  const stamp = new Date().toISOString();
  for (const id of ids) {
    db.prepare("UPDATE intake_jobs SET stage = 'queued', lane = '', flags_json = '[]', shopify_push_error = '', updated_at = ? WHERE id = ?").run(stamp, id);
  }
  return ids;
}

/** Imports stay uncropped. Aspect ratio is only a setting for AI generation and tray preview. */
export function importCropAspect(settings = {}) {
  return 'none';
}

function resolveShape(payload, stage1, storeRules, db, supplierDims = []) {
  // 1. Plugin manual pick (locked) — shape or imageAspectRatio (merged control)
  if (payload.settings?.shape && payload.settings?.shape_locked) {
    return payload.settings.shape;
  }
  // Treat imageAspectRatio as alias of shape if shape is not set
  const aspectAlias = payload.settings?.imageAspectRatio;
  if (!payload.settings?.shape && aspectAlias && /^[0-9]+:[0-9]+$/.test(aspectAlias)) {
    return aspectAlias;
  }

  const category = (stage1?.category || stage1?.department || '').toLowerCase();

  // 2. Learned default (count ≥ 2)
  if (db) {
    try {
      const storeSlug = storeRules?.store_slug || '';
      const learned = db.prepare(
        `SELECT value FROM learned_defaults WHERE store_slug=? AND category=? AND kind='shape' AND count >= 2 ORDER BY count DESC LIMIT 1`,
      ).get(storeSlug, category);
      if (learned?.value) return learned.value;
    } catch { /* table may not exist */ }
  }

  // 3. Auto majority aspect from supplier photos (when not locked / no learned default)
  if (!payload.settings?.shape_locked) {
    if (supplierDims?.length) {
      const majority = majorityShapeFromDimensions(supplierDims);
      payload._auto_shape_reason = `auto:majority-${majority}`;
      return majority;
    }
    payload._auto_shape_reason = 'auto:default-1:1';
    return '1:1';
  }

  // 4. Category default from table (manual/legacy paths only)
  if (db) {
    try {
      // Try exact match, then partial match on category tokens
      for (const token of [category, ...category.split(/[\s/>-]+/).filter(Boolean)]) {
        const row = db.prepare('SELECT shape FROM category_shape_defaults WHERE category=?').get(token);
        if (row?.shape) return row.shape;
      }
    } catch { /* table may not exist */ }
  }

  // 5. Store fallback
  return storeRules?.default_aspect || '1:1';
}

/**
 * Extract colour names from variants.
 */
function extractVariantColours(variants) {
  if (!Array.isArray(variants)) return [];
  const colours = new Set();
  for (const v of variants) {
    const name = v.name || v.color || '';
    const parts = String(name).split(/\s*\/\s*/);
    if (parts.length > 1) {
      colours.add(parts[0].trim());
    } else if (v.color) {
      colours.add(v.color);
    }
  }
  return [...colours];
}

/**
 * List import jobs with optional filters.
 */
export function listV2Jobs(db, { store, lane, limit = 50, offset = 0 } = {}) {
  const where = ['1=1'];
  const params = [];

  if (store) {
    where.push('store_slug = ?');
    params.push(store);
  }
  if (lane && lane !== 'all') {
    if (lane === 'in_progress') {
      // Two-bucket: queued/processing + failed + pushing
      where.push("(IFNULL(lane,'') = '' OR lane IN ('failed','pushing'))");
    } else if (lane === 'review') {
      // Two-bucket: ready + check + doubt
      where.push("lane IN ('ready','check','doubt')");
    } else if (lane === 'ready') {
      where.push("lane IN ('ready','pushing')");
    } else {
      where.push('lane = ?');
      params.push(lane);
    }
  }

  params.push(limit, offset);
  const sql = `SELECT * FROM intake_jobs WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ? OFFSET ?`;
  return db.prepare(sql).all(...params).map((r) => ({ ...r }));
}

/**
 * Count jobs by lane, optionally filtered by store.
 *
 * Two-bucket model:
 *   in_progress = queued/processing (empty lane) + failed + pushing
 *   review      = ready + check + doubt
 *   done        = pushed and cleared
 */
export function laneCountsV2(db, store) {
  const where = ['1=1'];
  const params = [];
  if (store) {
    where.push('store_slug = ?');
    params.push(store);
  }
  const sql = `SELECT lane, stage, flags_json FROM intake_jobs WHERE ${where.join(' AND ')}`;
  const rows = db.prepare(sql).all(...params);
  const counts = {
    ready: 0, check: 0, doubt: 0, failed: 0, done: 0, pushing: 0, processing: 0,
    in_progress: 0, review: 0,
  };
  for (const row of rows) {
    const lane = row.lane || '';
    if (lane) counts[lane] = (counts[lane] || 0) + 1;
    else counts.processing += 1;
    const tab = jobTab(row);
    if (tab === 'review') counts.review += 1;
    else if (tab === 'progress') counts.in_progress += 1;
  }
  counts.all = counts.in_progress + counts.review + counts.done;
  return counts;
}

// Test-only exports
function collectMediaTokensFromPayload(payload) {
  const tokens = new Set();
  for (const g of payload?.generated_images || []) {
    const m = String(g.url || '').match(/\/m\/([^/?#]+)/);
    if (m) tokens.add(m[1]);
  }
  for (const g of payload?.image_pipeline?.gallery || []) {
    const m = String(g.pipeline_url || g.url || '').match(/\/m\/([^/?#]+)/);
    if (m) tokens.add(m[1]);
  }
  return [...tokens];
}

function deleteLocalMediaTokens(dataDir, tokens) {
  const root = path.resolve(dataDir || dataDirectory(), 'media');
  for (const token of tokens || []) {
    if (!token) continue;
    try { fs.unlinkSync(path.join(root, `${token}.jpg`)); } catch { /* ignore */ }
  }
}

export function deleteImportJob(db, jobId, { dataDir } = {}) {
  const job = db.prepare('SELECT payload_json FROM intake_jobs WHERE id=?').get(jobId);
  let payload = {};
  try { payload = JSON.parse(job?.payload_json || '{}'); } catch { /* ok */ }
  const mediaTokens = collectMediaTokensFromPayload(payload);

  db.prepare('DELETE FROM import_doubts WHERE intake_job_id = ?').run(jobId);
  db.prepare('DELETE FROM copy_versions WHERE job_id = ?').run(jobId);
  db.prepare('DELETE FROM edit_events WHERE intake_job_id = ?').run(jobId);
  const info = db.prepare('DELETE FROM intake_jobs WHERE id = ?').run(jobId);
  const baseDir = dataDir || dataDirectory();
  // Files another store's job still shows stay on disk; only unused ones are removed.
  if (baseDir && jobId) {
    removePipelineFolder(db, jobId, baseDir);
    sweepBorrowedFolders(db, jobId, job?.payload_json, baseDir);
  }
  if (baseDir) deleteLocalMediaTokens(baseDir, unreferencedTokens(db, jobId, mediaTokens));
  return info.changes > 0;
}

/** Registry row stays; job row and local files go away (S15). */
export function finalizePushedImportJob(db, jobId, shopifyProductId, { dataDir } = {}) {
  const job = db.prepare('SELECT * FROM intake_jobs WHERE id=?').get(jobId);
  if (!job) return false;
  let payload = {};
  try { payload = JSON.parse(job.payload_json || '{}'); } catch { /* ok */ }
  const offerId = payload.offer_id || payload.spuCode || '';
  upsertImportRegistry(db, {
    store_slug: job.store_slug,
    url_key: job.url_key,
    source_url: job.url || payload.url || '',
    offer_id: String(offerId),
    shopify_product_id: shopifyProductId || job.shopify_product_id || '',
  });
  return deleteImportJob(db, jobId, { dataDir: dataDir || dataDirectory() });
}

export const _test = { isFootwearOrBags, isApparelCategory, resolveShape, majorityShapeFromDimensions, _injectCustomShoeSizes };

function shoeGenderUnknown(payload, stage1) {
  const tags = (payload?.tags || stage1?.tags || []).map((t) => String(t).toUpperCase());
  if (!detectShoeListing(tags)) return false;
  return !tags.includes('WOMEN') && !tags.includes('MEN');
}
