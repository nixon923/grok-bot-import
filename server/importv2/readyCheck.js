/**
 * R50 — ready_check: synchronous, read-only audit of an import job before push.
 *
 * readyCheck(db, jobId, { now }) →
 *   { ok, errors: [{code,message}], warnings: [{code,message}], checks: [{code,status,detail}] }
 *
 * ok = no errors. Warnings don't block Active pushes.
 * No writes, no network, no AI.
 */
import { computeReviewEconomics, resolveWeightG, resolveCostCny } from './pipelineEconomics.js';
import { lintSeoTitle } from './seoLint.js';
import { isClothingProduct, sizeChartHtmlForListing } from './sizeChart.js';
import { descriptionPlainText } from './copyV2.js';
import { deriveProductType, resolveTaxonomyGid } from './categories.js';
import { buildPanelImages, isSizeChartEntry } from './panelImages.js';
import { swatchUrlForColour } from './colourMatch.js';
import { getStore } from '../db.js';
import { isColorOptionName, isSizeOptionName } from './locale.js';

/** Minimum kept gallery images required (not counting size chart entries). */
export const READY_MIN_IMAGES = 4;

/** CJK character range. */
const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;

/** Title length cap (matches finish.js DEFAULT_TITLE_MAX). */
const TITLE_MAX = 70;

/** Pants Shopify taxonomy prefix. */
const PANTS_GID_PREFIX = 'gid://shopify/TaxonomyCategory/aa-1-12';

/** Words that justify being in the Pants taxonomy. */
const PANTS_TITLE_WORDS = /\b(pants?|trousers?|jeans?|leggings?|joggers?)\b/i;

/** Check helpers — push to both arrays. */
function makeChecks() {
  const errors = [];
  const warnings = [];
  const checks = [];

  function pass(code, detail = '') {
    checks.push({ code, status: 'pass', detail });
  }
  function fail(code, message, detail) {
    checks.push({ code, status: 'fail', detail: detail || message });
    errors.push({ code, message });
  }
  function warn(code, message, detail) {
    checks.push({ code, status: 'warn', detail: detail || message });
    warnings.push({ code, message });
  }

  return { errors, warnings, checks, pass, fail, warn };
}

/** True if any string contains CJK characters. */
function hasCjk(...strings) {
  return strings.some((s) => s && CJK_RE.test(String(s)));
}

/** Colour option values without an image. */
function missingColourImages(payload) {
  const opts = payload.shopifyOptions || [];
  const colourOpt = opts.find((o) => isColorOptionName(o.name));
  if (!colourOpt) return [];
  const gallery = payload.image_pipeline?.gallery || [];
  if (!gallery.length) return [];
  const values = (colourOpt.values || []).map((v) => String(v.name || v.value || '')).filter(Boolean);
  return values.filter((name) => !swatchUrlForColour(name, payload));
}

/** Returns the size option or null. */
function getSizeOpt(payload) {
  return (payload.shopifyOptions || []).find((o) => isSizeOptionName(o.name || '')) || null;
}

export function readyCheck(db, jobId, { now = new Date() } = {}) {
  const { errors, warnings, checks, pass, fail, warn } = makeChecks();

  // ── 0. job_missing_or_pushed ───────────────────────────────────────────────
  const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(jobId);
  if (!job) {
    fail('job_missing_or_pushed', 'Job not found.');
    return { ok: false, errors, warnings, checks };
  }
  if (job.shopify_product_id) {
    fail('job_missing_or_pushed', 'Job has already been pushed to Shopify.');
    return { ok: false, errors, warnings, checks };
  }
  const BLOCKED_LANES = new Set(['pushing', 'failed', 'processing', 'queued', 'reading', 'running', 'done']);
  if (BLOCKED_LANES.has(job.lane || '')) {
    fail('job_missing_or_pushed', `Job lane is "${job.lane || 'unknown'}".`);
    return { ok: false, errors, warnings, checks };
  }
  pass('job_missing_or_pushed', `Lane: ${job.lane || 'check'}`);

  // Parse payload + store
  let payload = {};
  try { payload = JSON.parse(job.payload_json || '{}'); } catch {}
  const copy = payload.copy || {};
  const tags = Array.isArray(copy.tags) ? copy.tags : (Array.isArray(payload.tags) ? payload.tags : []);
  const store = getStore(db, job.store_slug) || { ready_max_cogs_pct: 45 };
  const readyMaxCogsPct = Number(store.ready_max_cogs_pct ?? 45);

  // ── 1. no_price ────────────────────────────────────────────────────────────
  const price = Number(copy.price || copy.sale_price || 0);
  if (!price || price <= 0) {
    fail('no_price', 'Price is missing or zero.');
  } else {
    // Check variant prices via variantCombinations (each has its own price in some flows)
    // The displayed price is the top-level charm price; variants don't have separate prices in v2.
    pass('no_price', `Price: ${price}`);
  }

  // ── 2. compare_at ──────────────────────────────────────────────────────────
  const compareTier = copy.compare_tier || payload.compare_tier || '';
  const compareAt = Number(copy.compare_at || 0);
  if (compareTier && compareTier !== 'none') {
    if (!compareAt || compareAt <= 0) {
      fail('compare_at', `Compare-at missing (tier: ${compareTier}).`);
    } else if (price > 0 && compareAt <= price) {
      fail('compare_at', `Compare-at (${compareAt}) must be above price (${price}).`);
    } else if (price > 0 && compareAt > price * 2) {
      fail('compare_at', `Compare-at (${compareAt}) exceeds 2× price (${price}) — Google Merchant Center limit.`);
    } else {
      pass('compare_at', `Compare-at: ${compareAt} (tier: ${compareTier})`);
    }
  } else if (!compareTier || compareTier === 'none') {
    // compare_tier is 'none' or unset — compare_at should be absent
    if (compareAt > 0) {
      // Warn if present but tier says none — not a hard block
      pass('compare_at', `Tier none — compare-at ${compareAt} will be ignored.`);
    } else {
      pass('compare_at', 'Tier: none');
    }
  }

  // ── 3. margin ──────────────────────────────────────────────────────────────
  const econ = computeReviewEconomics(payload, copy, price, store);
  if (!econ.landedComputable) {
    // margin_unknown: no cost to compute from
    fail('margin_unknown', 'Landed cost cannot be computed — no supplier cost (Needs cost / competitor-price-only).');
  } else if (econ.margin !== null && econ.margin <= 0) {
    fail('margin_low', `Margin is ${econ.margin} (≤ 0).`);
  } else if (econ.cogsPct !== null && econ.cogsPct > readyMaxCogsPct) {
    fail('margin_low', `COGS ${econ.cogsPct}% exceeds store limit ${readyMaxCogsPct}%.`);
  } else {
    pass('margin_unknown', `COGS: ${econ.cogsPct ?? 'n/a'}%`);
  }

  // ── 4. variant_size_missing ────────────────────────────────────────────────
  const sizeOpt = getSizeOpt(payload);
  if (sizeOpt) {
    const blankSizes = (sizeOpt.values || []).filter((v) => !String(v.name || v.value || '').trim());
    if (blankSizes.length) {
      fail('variant_size_missing', `${blankSizes.length} size variant(s) have blank labels.`);
    } else {
      pass('variant_size_missing');
    }
  } else {
    pass('variant_size_missing', 'No size option.');
  }

  // ── 5. variant_image_missing ───────────────────────────────────────────────
  const colourOpt = (payload.shopifyOptions || []).find((o) => isColorOptionName(o.name));
  if (colourOpt) {
    const gallery = payload.image_pipeline?.gallery || [];
    if (!gallery.length) {
      fail('variant_image_missing', 'Product has colour variants but no gallery images.');
    } else {
      const missing = missingColourImages(payload);
      if (missing.length) {
        fail('variant_image_missing', `${missing.length} colour variant(s) have no image: ${missing.slice(0, 3).join(', ')}${missing.length > 3 ? '…' : ''}.`);
      } else {
        pass('variant_image_missing');
      }
    }
  } else {
    pass('variant_image_missing', 'No colour option.');
  }

  // ── 6. chinese_text ────────────────────────────────────────────────────────
  const textToCheckCjk = [
    copy.title || '',
    copy.seo_title || '',
    copy.description_html || copy.description || '',
    ...(Array.isArray(tags) ? tags : []),
  ];
  // Option names and values
  for (const opt of (payload.shopifyOptions || [])) {
    textToCheckCjk.push(String(opt.name || ''));
    for (const v of (opt.values || [])) {
      textToCheckCjk.push(String(v.name || v.value || ''));
    }
  }
  const foundCjk = textToCheckCjk.find((s) => hasCjk(s));
  if (foundCjk) {
    const snippet = String(foundCjk).slice(0, 60);
    fail('chinese_text', `CJK characters found in listing text: "${snippet}${snippet.length < String(foundCjk).length ? '…' : ''}".`);
  } else {
    pass('chinese_text');
  }

  // ── 7. no_category / pants_category ──────────────────────────────────────
  const stage1Category = payload.stage1?.category || payload.category || '';
  const productType = deriveProductType(tags, stage1Category);
  const isWomenMen = tags.some((t) => /^(WOMEN|MEN)$/.test(String(t).toUpperCase()));

  if ((!productType || productType === 'MISC') && isWomenMen) {
    fail('no_category', `Product type is "${productType}" for a WOMEN/MEN product.`);
  } else {
    pass('no_category', `Type: ${productType}`);
  }

  // pants_category: WOMEN/MEN CLOTHING (not BOTTOMS) + taxonomy is Pants subtree + title has no pants words
  const resolvedGid = resolveTaxonomyGid(stage1Category, { title: copy.title || '', keyword: copy.seo_title || '' });
  const suggestedGid = payload.suggested_taxonomy_gid || payload.stage1?.suggested_taxonomy_gid || '';
  const effectiveGid = resolvedGid || suggestedGid || '';
  const isClothing = tags.some((t) => /^CLOTHING$/.test(String(t).toUpperCase()));
  const isBottoms = tags.some((t) => /^BOTTOMS$/.test(String(t).toUpperCase()));
  if (isWomenMen && isClothing && !isBottoms && effectiveGid.startsWith(PANTS_GID_PREFIX)) {
    if (!PANTS_TITLE_WORDS.test(copy.title || '')) {
      fail('pants_category', `Taxonomy is Pants (${effectiveGid}) but title "${(copy.title || '').slice(0, 60)}" has no pants words, and product is tagged CLOTHING not BOTTOMS.`);
    } else {
      pass('pants_category', 'Pants taxonomy matches title.');
    }
  } else {
    pass('pants_category');
  }

  // ── 8. title_length ───────────────────────────────────────────────────────
  const title = copy.title || '';
  if (title.length > TITLE_MAX) {
    fail('title_length', `Title is ${title.length} chars (max ${TITLE_MAX}).`);
  } else if (!title) {
    fail('title_length', 'Title is empty.');
  } else {
    pass('title_length', `${title.length}/${TITLE_MAX} chars`);
  }

  // ── 9. seo_length (seoLint length rule only) ────────────────────────────
  const seoTitle = copy.seo_title || '';
  if (!seoTitle) {
    warn('seo_length', 'SEO title is empty.');
  } else if (seoTitle.length < 90) {
    fail('seo_length', `SEO title is ${seoTitle.length} chars (min 90).`);
  } else if (seoTitle.length > 120) {
    fail('seo_length', `SEO title is ${seoTitle.length} chars (max 120).`);
  } else {
    pass('seo_length', `${seoTitle.length} chars`);
  }

  // Other lint rules → warnings
  if (seoTitle) {
    const lintResult = lintSeoTitle(seoTitle, { gender: null, brandName: '' });
    const failedNonLength = lintResult.rules.filter((r) => !r.pass && r.rule !== 'length');
    if (failedNonLength.length) {
      warn('seo_lint', `SEO title lint: ${failedNonLength.map((r) => r.detail || r.rule).join('; ')}.`);
    }
    if (!copy.description_html && !copy.description) {
      warn('no_description', 'No product description.');
    }
    // R77: description_length warning
    if (copy.description_html) {
      const descChars = descriptionPlainText(copy.description_html).length;
      if (descChars < 500 || descChars > 1000) {
        warn('description_length', `Description is ${descChars} characters (GMC prefers 500-1000).`);
      }
    }
  }

  // ── 10. weight_missing ────────────────────────────────────────────────────
  const costUsd = Number(payload.cost_usd || 0);
  if (!costUsd) {
    // Weight is needed for CNY-based pricing
    const weightG = resolveWeightG(payload);
    if (!weightG) {
      fail('weight_missing', 'No weight — required to compute shipping for CNY-priced items.');
    } else {
      pass('weight_missing', `${weightG}g`);
    }
  } else {
    pass('weight_missing', `USD cost path — weight not required (${costUsd} USD).`);
  }

  // ── 11. too_few_images ────────────────────────────────────────────────────
  const panelImages = buildPanelImages(payload, jobId);
  const galleryNonChart = panelImages.filter((img) => !isSizeChartEntry(img, payload) && img.view !== 'dropped' && (img.kept !== false));
  const keptCount = galleryNonChart.length;
  if (keptCount < READY_MIN_IMAGES) {
    fail('too_few_images', `Only ${keptCount} gallery photo(s) kept (min ${READY_MIN_IMAGES}).`);
  } else {
    pass('too_few_images', `${keptCount} photos`);
  }

  // ── 12. open_doubts ───────────────────────────────────────────────────────
  let openDoubts = [];
  try {
    openDoubts = db.prepare(
      "SELECT id, question FROM import_doubts WHERE intake_job_id = ? AND status = 'open' ORDER BY created_at ASC"
    ).all(jobId);
  } catch { /* table may not exist */ }
  if (openDoubts.length) {
    fail('open_doubts', `${openDoubts.length} open doubt(s): ${openDoubts.slice(0, 2).map((d) => d.question.slice(0, 60)).join('; ')}.`);
  } else {
    pass('open_doubts');
  }

  // ── 13. hard_flag ─────────────────────────────────────────────────────────
  let flagsJson = [];
  try { flagsJson = JSON.parse(job.flags_json || '[]'); } catch {}
  const hardFlags = flagsJson.filter((f) => f && f.type === 'hard');
  if (hardFlags.length) {
    fail('hard_flag', `${hardFlags.length} hard flag(s): ${hardFlags.slice(0, 2).map((f) => f.message || f.code).join('; ')}.`);
  } else {
    pass('hard_flag');
  }

  // ── Warnings ───────────────────────────────────────────────────────────────

  // no_1688_link
  const supplierUrl = String(job.url || payload.url || payload.supplier_url || '');
  const isPendingSourcing = supplierUrl.includes('pending.sourcing.invalid');
  const hasSupplierLink = supplierUrl && !isPendingSourcing && (
    supplierUrl.includes('1688.com') || supplierUrl.includes('alibaba') || supplierUrl.includes('aliexpress') ||
    !supplierUrl.includes('shopify') // any non-Shopify URL is a supplier URL
  );
  if (!supplierUrl || isPendingSourcing) {
    warn('no_1688_link', 'No supplier/1688 link — cost cannot be verified (Needs 1688).');
  }

  // no_size_chart (clothing, not shoes)
  if (isClothingProduct(tags)) {
    const isShoe = tags.some((t) => /^SHOES$/.test(String(t).toUpperCase()));
    if (!isShoe) {
      const hasChart = Boolean(
        payload.ai_size_chart_html ||
        payload.stage1?.size_chart?.headers?.length ||
        payload.size_chart_paste
      );
      if (!hasChart) {
        warn('no_size_chart', 'No size chart for apparel product.');
      }
    }
  }

  // no_taxonomy
  if (!effectiveGid && productType && productType !== 'MISC') {
    warn('no_taxonomy', `Taxonomy GID not resolved for "${productType}".`);
  }

  // soft_flags
  const softFlags = flagsJson.filter((f) => f && f.type === 'soft');
  for (const sf of softFlags) {
    warn('soft_flags', `Soft flag: ${sf.message || sf.code}`, `${sf.code}: ${sf.message || ''}`);
  }

  // Collection note (can only be assigned after push)
  if (job.shopify_product_id) {
    const colAdded = (() => { try { return JSON.parse(job.collections_added_json || '[]'); } catch { return []; } })();
    pass('collection', `Collections assigned: ${colAdded.length} (${colAdded.map((c) => c.title).join(', ')})`);
  } else {
    pass('collection', 'Collection can only be assigned after push — will be attempted automatically.');
  }

  const ok = errors.length === 0;
  return { ok, errors, warnings, checks };
}
