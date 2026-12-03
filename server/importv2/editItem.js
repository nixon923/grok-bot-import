/**
 * Shared copy/price patch for Import v2 jobs (desk + bot).
 */
import { recordEditEvent } from './learn.js';
import { FX_DEFAULT, landedFromSupplier, detectShippingRoute } from '../charmPricing.js';
import { quoteFromCogsV2 } from '../pricing.js';
import { compareForTier, retierCompare } from '../compareTiers.js';
import { resolveWeightG, resolveCostCny } from './pipelineEconomics.js';
import {
  buildVariantPricing,
  patchVariantGroup,
  refreshVariantPricingMetrics,
  applyToAllVariantGroups,
  preserveManualPrices,
} from './variantPricing.js';
import { findSiblingReviewJobs } from './sharedGallery.js';

function coerceMoney(value) {
  if (value === '' || value == null) return '';
  const n = Number(value);
  return Number.isFinite(n) ? n : value;
}

/**
 * Re-quote price + compare-at from supplier cost in THIS listing's store currency
 * (charm pricing / landedFromSupplier incl. R43B FX). Mutates `copy`; returns true when a price was set.
 * Never touches a listing whose price the user typed (payload.price_manual).
 */
export function requoteCopyFromSupplier(payload, copy, store, setField = (f, v, k = f) => { copy[k] = v; }) {
  if (payload?.price_manual) return false;
  const cny = resolveCostCny(payload);
  if (!store || !(cny > 0)) return false;
  const route = detectShippingRoute(payload.tags || []);
  const weightG = resolveWeightG(payload);
  const landed = landedFromSupplier(cny, store, {
    domesticCny: Number(payload.domesticShippingRMB || 0),
    weightG: weightG || undefined,
    route,
  });
  const quote = quoteFromCogsV2(landed, store);
  if (!quote.price) return false;
  setField('price', quote.price);
  copy.sale_price = quote.price;
  const tier = copy.compare_tier || 'none';
  if (tier && tier !== 'none') {
    const compare = compareForTier(quote.price, tier);
    setField('compare_at', compare || '');
  }
  return true;
}

/** Push a weight the user typed to every unpushed synced sibling, re-quoting each in its own store currency. */
function syncWeightToSiblings(db, job, payload) {
  const siblings = findSiblingReviewJobs(db, job.id, job.group_id, job.url_key);
  for (const sib of siblings) {
    const sibRow = db.prepare(
      'SELECT payload_json, store_slug, shopify_product_id, lane FROM intake_jobs WHERE id = ?',
    ).get(sib.id);
    if (!sibRow || sibRow.shopify_product_id) continue;
    if (sibRow.lane === 'done' || sibRow.lane === 'pushing') continue;
    let sibPayload;
    try { sibPayload = JSON.parse(sibRow.payload_json || '{}'); } catch { continue; }
    const sibStore = db.prepare('SELECT * FROM stores WHERE slug = ?').get(sibRow.store_slug || sib.store_slug);
    const sibCopy = { ...(sibPayload.copy || {}) };
    sibPayload.weight_g = payload.weight_g;
    sibPayload.weight_manual = true;
    sibPayload.landed_cost_override = false;
    // Skips automatically when that listing has a manual price.
    requoteCopyFromSupplier(sibPayload, sibCopy, sibStore);
    sibPayload.copy = sibCopy;
    if (sibStore && resolveCostCny(sibPayload) > 0) {
      const prior = sibPayload.variant_pricing;
      sibPayload.variant_pricing = preserveManualPrices(
        prior, buildVariantPricing(sibPayload, sibStore, sibCopy), sibPayload, sibCopy, sibStore,
      );
    }
    db.prepare('UPDATE intake_jobs SET payload_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(sibPayload), new Date().toISOString(), sib.id);
  }
}

export function patchImportItem(db, jobId, fields = {}) {
  const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(jobId);
  if (!job) return { error: 'Job not found', status: 404 };

  let payload;
  try { payload = JSON.parse(job.payload_json || '{}'); } catch { payload = {}; }
  const copy = { ...(payload.copy || {}) };
  const edits = [];

  function setCopy(field, after, copyKey = field) {
    if (after === undefined) return;
    const before = copy[copyKey];
    if (String(before ?? '') === String(after ?? '')) return;
    edits.push({ field, before, after });
    copy[copyKey] = after;
  }

  setCopy('title', fields.title);
  setCopy('seo_title', fields.seo_title);
  if (fields.description !== undefined) setCopy('description', fields.description, 'description_html');
  if (fields.gmc_description !== undefined) setCopy('gmc_description', String(fields.gmc_description || '').trim());
  if (fields.description_angle !== undefined) {
    const angle = String(fields.description_angle || '').trim();
    if (angle) {
      copy.description_angle = angle;
      copy.description_tone = angle;
    }
  }
  if (fields.price !== undefined) {
    const typed = Number(fields.price);
    const current = Number(copy.price || copy.sale_price || 0);
    setCopy('price', coerceMoney(fields.price));
    if (Number.isFinite(typed) && typed > 0) {
      copy.sale_price = typed;
      // Only a price the user actually changed is a manual override.
      // A blur with no edit, a compare-tier click, or a compare-at-only save must not lock it.
      if (Math.abs(typed - current) >= 0.005) {
        payload.price_manual = true;
        for (const g of payload.variant_pricing?.groups || []) {
          g.price = typed;
          g.price_manual = true;
        }
      }
    }
  }
  if (fields.price_manual === false) {
    // Explicit "back to auto": drop manual flags so the next recalc is allowed (and run one now).
    payload.price_manual = false;
    for (const g of payload.variant_pricing?.groups || []) delete g.price_manual;
  }
  if (fields.compare_at !== undefined) setCopy('compare_at', coerceMoney(fields.compare_at));
  if (fields.keywords !== undefined) copy.keyword_phrase = fields.keywords;
  if (fields.tags !== undefined) payload.tags = fields.tags;
  if (fields.variants !== undefined) payload.variants = fields.variants;

  const store = db.prepare('SELECT * FROM stores WHERE slug = ?').get(job.store_slug);

  function requoteFromSupplier() {
    requoteCopyFromSupplier(payload, copy, store, (f, v, k = f) => setCopy(f, v, k));
  }

  if (fields.cost_cny !== undefined || fields.cost_usd !== undefined) {
    let costCny = fields.cost_cny;
    if (costCny === undefined && fields.cost_usd !== undefined) {
      const usd = Number(fields.cost_usd);
      costCny = Number.isFinite(usd) && usd > 0 ? usd * FX_DEFAULT : null;
    }
    const cny = Number(costCny);
    if (Number.isFinite(cny) && cny > 0) {
      payload.cost_cny = cny;
      payload.provisional = false;
      payload.needs_cost = false;
      requoteFromSupplier();
    }
  }

  if (fields.weight_g !== undefined) {
    const wg = Number(fields.weight_g);
    if (Number.isFinite(wg) && wg > 0) {
      payload.weight_g = Math.round(wg);
      // Typed weight applies to every combo/group (beats supplier per-combo weights).
      payload.weight_manual = true;
      // Weight changed → clear manual landed cost override so it recalculates
      payload.landed_cost_override = false;
      requoteFromSupplier();
    }
  }

  if (fields.price_manual === false) requoteFromSupplier();

  if (fields.package_dims !== undefined) {
    const d = fields.package_dims || {};
    const dims = {};
    for (const k of ['lengthCm', 'widthCm', 'heightCm']) {
      const v = Number(d[k]);
      if (Number.isFinite(v) && v > 0) dims[k] = Math.round(v * 10) / 10;
    }
    payload.package_dims = dims;
    // Dimensions changed → clear manual override and re-quote
    payload.landed_cost_override = false;
    requoteFromSupplier();
  }

  if (fields.landed_cost !== undefined) {
    // Manual landed cost only allowed when it can't be computed (no cost or no store)
    const costCny = resolveCostCny(payload);
    if (!(costCny > 0 && store)) {
      const landed = Number(fields.landed_cost);
      if (Number.isFinite(landed) && landed > 0) {
        const before = payload.landed_cost;
        payload.landed_cost = Math.round(landed * 100) / 100;
        payload.landed_cost_override = true;
        if (String(before ?? '') !== String(payload.landed_cost)) {
          edits.push({ field: 'landed_cost', before, after: payload.landed_cost });
        }
      }
    }
  }

  if (fields.variant_group) {
    const vg = patchVariantGroup(payload, store, copy, fields.variant_group);
    if (vg.error) return vg;
    if (vg.group?.price != null) setCopy('price', coerceMoney(vg.group.price));
    if (vg.group?.compare_at !== undefined) setCopy('compare_at', coerceMoney(vg.group.compare_at ?? ''));
  }

  if (fields.variant_group_all) {
    const vga = applyToAllVariantGroups(payload, store, copy, fields.variant_group_all);
    if (vga.error) return vga;
  }

  if (fields.compare_tier !== undefined) {
    const newTier = String(fields.compare_tier || 'none').toLowerCase();
    const oldTier = copy.compare_tier || null;
    copy.compare_tier = newTier;
    const price = Number(copy.price || copy.sale_price);
    if (!newTier || newTier === 'none') {
      setCopy('compare_at', '');
    } else if (price > 0) {
      setCopy('compare_at', compareForTier(price, newTier) || '');
    }
    if (oldTier !== copy.compare_tier) {
      try {
        retierCompare(db, job.store_slug, oldTier, copy.compare_tier);
      } catch { /* schema */ }
    }
  }

  payload.copy = copy;

  const landedOnly = fields.landed_cost !== undefined
    && fields.price === undefined
    && fields.cost_cny === undefined
    && fields.weight_g === undefined
    && fields.cost_usd === undefined
    && !fields.variant_group;
  const priorVp = payload.variant_pricing;
  if (!landedOnly && fields.price !== undefined && fields.cost_cny === undefined && fields.weight_g === undefined) {
    if (payload.variant_pricing?.mode === 'single') {
      const g = payload.variant_pricing.groups.find((gr) => gr.id === 'all') || payload.variant_pricing.groups[0];
      if (g) g.price = Number(copy.price || copy.sale_price);
    }
    if (payload.variant_pricing) {
      payload.variant_pricing = refreshVariantPricingMetrics(payload, store, copy);
    }
  } else if (!landedOnly && !fields.variant_group_all && store && resolveCostCny(payload) > 0) {
    // Do NOT rebuild when variant_group_all was applied — that would wipe the user's values.
    // Rebuild from COGS, then put back every price the user typed (listing- or group-level).
    payload.variant_pricing = preserveManualPrices(
      priorVp, buildVariantPricing(payload, store, copy), payload, copy, store,
    );
  } else if (fields.variant_group_all && payload.variant_pricing) {
    // Refresh metrics only; prices were already set by applyToAllVariantGroups.
    payload.variant_pricing = refreshVariantPricingMetrics(payload, store, copy);
  }

  for (const edit of edits) {
    recordEditEvent(db, { intake_job_id: job.id, store_slug: job.store_slug, ...edit });
  }

  const stamp = new Date().toISOString();
  db.prepare('UPDATE intake_jobs SET payload_json = ?, title = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(payload), copy.title || job.title || '', stamp, job.id);

  // Sync the typed weight to unpushed siblings and re-quote each in its own store currency
  // (a sibling with a manual price keeps it; only its weight is updated).
  if (fields.weight_g !== undefined && payload.weight_g > 0) {
    try { syncWeightToSiblings(db, job, payload); } catch { /* non-critical — weight sync best-effort */ }
  }

  return { ok: true, edits: edits.length, payload };
}
