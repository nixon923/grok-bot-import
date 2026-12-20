import { getStore, updateStore, listStores } from './db.js';
import { CURRENCIES, MARKET_CODES } from './markets.js';
import { normalizeShopDomain } from './shopify.js';
import { buildVariantPricing, preserveManualPrices } from './importv2/variantPricing.js';
import { resolveCostCny, resolveWeightG } from './importv2/pipelineEconomics.js';
import { activeCogsPct, quoteFromCogsV2 } from './pricing.js';
import { landedFromSupplier, landedFromCostUsd, detectShippingRoute } from './charmPricing.js';
import { compareForTier } from './compareTiers.js';
import { normalizeCategories, PICK_CATEGORIES } from './picks/categories.js';

const ENDINGS = new Set(['none', '.99', '.95', 'whole']);
const DEPARTMENTS = ['women', 'men', 'home', 'misc'];

export function publicSettings(store) {
  return {
    slug: store.slug,
    name: store.name,
    market: store.market,
    currency: store.currency,
    currency_symbol: store.currency_symbol,
    cny_per_currency: store.cny_per_currency,
    fx_updated_at: store.fx_updated_at || '',
    shipping_local: store.shipping_local,
    duty_pct: store.duty_pct,
    vat_pct: store.vat_pct,
    cogs_target_pct: store.cogs_target_pct,
    launch_cogs_pct: store.launch_cogs_pct,
    launch_until: store.launch_until || '',
    launch_active: Boolean(store.launch_cogs_pct) && String(store.launch_until || '') >= new Date().toISOString().slice(0, 10),
    price_ending: store.price_ending || 'none',
    price_floor: store.price_floor || 0,
    compare_at_multiplier: store.compare_at_multiplier || 0,
    pick_quota: store.pick_quota || 100,
    pick_lead_weeks: store.pick_lead_weeks ?? 12,
    pick_daily_new: store.pick_daily_new ?? 30,
    pick_finds_max: store.pick_finds_max ?? 5,
    pick_departments: store.pick_departments || DEPARTMENTS,
    pick_categories: store.pick_categories || ['general'],
    auto_approve: Boolean(store.auto_approve),
    generate_images: Boolean(store.generate_images),
    background_key: store.background_key || '',
    shop_domain: store.shopify_domain || '',
    shopify_client_id_set: Boolean(store.shopify_client_id),
    shopify_client_secret_set: Boolean(store.shopify_client_secret),
    access_token_set: Boolean(store.access_token),
    intake_copy_n: store.intake_copy_n ?? 1,
    generated_image_count: store.generated_image_count ?? 2,
    photo_qa: Boolean(store.photo_qa),
    daily_import_cap: store.daily_import_cap ?? 30,
    ready_max_cogs_pct: store.ready_max_cogs_pct ?? 45,
    daily_active_cap: store.daily_active_cap ?? 20,
  };
}

function num(value, min, max, label) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${label} must be between ${min} and ${max}.`);
  return n;
}

export function validateStoreSettings(body = {}) {
  const patch = {};
  if (body.market != null) {
    const market = String(body.market).trim().toUpperCase();
    if (!MARKET_CODES.includes(market)) throw new Error('market must be US, CA, UK, or DE.');
    patch.market = market;
  }
  if (body.currency != null) {
    const currency = String(body.currency).trim().toUpperCase();
    if (!CURRENCIES.includes(currency)) throw new Error('currency must be USD, CAD, GBP, or EUR.');
    patch.currency = currency;
  }
  if (body.currency_symbol != null) {
    const symbol = String(body.currency_symbol).trim();
    if (!symbol || symbol.length > 4) throw new Error('Currency symbol is required (max 4).');
    patch.currency_symbol = symbol;
  }
  if (body.cny_per_currency != null) patch.cny_per_currency = num(body.cny_per_currency, 0.01, 1000, 'FX rate');
  if (body.shipping_local != null) patch.shipping_local = num(body.shipping_local, 0, 100000, 'Shipping estimate');
  if (body.duty_pct != null) patch.duty_pct = num(body.duty_pct, 0, 100, 'Duty');
  if (body.vat_pct != null) patch.vat_pct = num(body.vat_pct, 0, 100, 'VAT');
  if (body.cogs_target_pct === '' || body.cogs_target_pct === 0 || body.cogs_target_pct === 'auto') patch.cogs_target_pct = 0;
  else if (body.cogs_target_pct != null) patch.cogs_target_pct = num(body.cogs_target_pct, 5, 80, 'COGS %');
  if (body.launch_cogs_pct === '' || body.launch_cogs_pct === null) patch.launch_cogs_pct = null;
  else if (body.launch_cogs_pct != null) patch.launch_cogs_pct = num(body.launch_cogs_pct, 5, 80, 'Launch COGS %');
  if (body.launch_until != null) {
    const until = String(body.launch_until || '').slice(0, 10);
    if (until && !/^\d{4}-\d{2}-\d{2}$/.test(until)) throw new Error('Launch end must be a YYYY-MM-DD date.');
    patch.launch_until = until;
  }
  if (body.price_ending != null) {
    const ending = String(body.price_ending);
    if (!ENDINGS.has(ending)) throw new Error('Price ending must be none, .99, .95, or whole.');
    patch.price_ending = ending;
  }
  if (body.price_floor != null) patch.price_floor = num(body.price_floor, 0, 100000, 'Price floor');
  if (body.compare_at_multiplier != null) {
    const mult = num(body.compare_at_multiplier, 0, 5, 'Compare-at multiplier');
    if (mult > 0 && mult <= 1) throw new Error('Compare-at multiplier must be 0 (off) or greater than 1.');
    patch.compare_at_multiplier = mult;
  }
  if (body.pick_quota != null) patch.pick_quota = Math.round(num(body.pick_quota, 1, 2000, 'Shelf size limit'));
  if (body.pick_lead_weeks != null) patch.pick_lead_weeks = Math.round(num(body.pick_lead_weeks, 0, 52, 'Lead weeks'));
  if (body.pick_daily_new != null) patch.pick_daily_new = Math.round(num(body.pick_daily_new, 0, 500, 'New picks per day'));
  if (body.pick_finds_max != null) patch.pick_finds_max = Math.round(num(body.pick_finds_max, 0, 2000, 'Max 1688 Finds'));
  if (body.daily_import_cap != null) patch.daily_import_cap = Math.round(num(body.daily_import_cap, 1, 200, 'Daily import cap'));
  if (body.payment_fee_pct != null) patch.payment_fee_pct = num(body.payment_fee_pct, 0, 40, 'Card fee');
  if (body.payment_fee_fixed != null) patch.payment_fee_fixed = num(body.payment_fee_fixed, 0, 100, 'Card fee fixed');
  if (body.platform_fee_pct != null) patch.platform_fee_pct = num(body.platform_fee_pct, 0, 40, 'Platform fee');
  if (body.listing_image_cap != null) patch.listing_image_cap = Math.round(num(body.listing_image_cap, 1, 24, 'Image cap'));
  if (body.copy_candidates != null) patch.copy_candidates = Math.round(num(body.copy_candidates, 1, 5, 'Copy alternatives'));
  if (body.auto_approve != null) patch.auto_approve = Boolean(body.auto_approve);
  if (body.generate_images != null) patch.generate_images = Boolean(body.generate_images);
  if (body.background_key != null || body.background != null) {
    patch.background_key = String(body.background_key ?? body.background ?? '').trim().slice(0, 80);
  }
  if (body.intake_copy_n != null) patch.intake_copy_n = Math.round(num(body.intake_copy_n, 1, 5, 'Intake copy alternatives'));
  if (body.generated_image_count != null) patch.generated_image_count = Math.round(num(body.generated_image_count, 1, 4, 'Generated images'));
  if (body.photo_qa != null) patch.photo_qa = Boolean(body.photo_qa);
  if (body.inventory_qty != null) patch.inventory_qty = Math.round(num(body.inventory_qty, 0, 100000, 'Inventory'));
  if (body.ready_max_cogs_pct != null) patch.ready_max_cogs_pct = num(body.ready_max_cogs_pct, 5, 90, 'Ready max COGS %');
  if (body.daily_active_cap != null) patch.daily_active_cap = Math.round(num(body.daily_active_cap, 0, 200, 'Daily active cap'));
  if (body.shopify_domain != null || body.shop_domain != null) {
    const raw = String(body.shop_domain ?? body.shopify_domain ?? '').trim();
    patch.shopify_domain = raw ? normalizeShopDomain(raw) : '';
  }
  const clientId = body.client_id ?? body.shopify_client_id;
  const clientSecret = body.client_secret ?? body.shopify_client_secret;
  if (clientId != null && String(clientId).trim()) patch.shopify_client_id = String(clientId).trim().slice(0, 200);
  if (clientSecret != null && String(clientSecret).trim()) patch.shopify_client_secret = String(clientSecret).trim().slice(0, 400);
  if (body.clear_client || body.clear_shopify_client) patch.clear_shopify_client = true;
  if (body.access_token != null && String(body.access_token).trim()) patch.access_token = String(body.access_token).trim();
  if (body.clear_access_token) patch.clear_access_token = true;
  if (body.pick_departments != null) {
    const list = Array.isArray(body.pick_departments) ? body.pick_departments : String(body.pick_departments).split(',');
    const clean = [...new Set(list.map((item) => String(item).trim().toLowerCase()).filter(Boolean))];
    if (!clean.length || clean.some((item) => !DEPARTMENTS.includes(item))) {
      throw new Error('Departments must be women, men, home, or misc.');
    }
    patch.pick_departments = clean;
  }
  if (body.pick_categories != null) {
    const raw = Array.isArray(body.pick_categories) ? body.pick_categories : String(body.pick_categories).split(',');
    const clean = normalizeCategories(raw);
    if (!clean.length || clean.length !== raw.filter((x) => String(x).trim()).length) {
      throw new Error(`Categories must be ${PICK_CATEGORIES.join(', ')}.`);
    }
    patch.pick_categories = clean;
  }
  return patch;
}

export function readStoreSettings(db, slug) {
  const store = getStore(db, slug);
  if (!store) return null;
  return publicSettings(store);
}

export function presentShopify(store) {
  return {
    ok: true,
    shop_domain: store.shopify_domain || '',
    client_id_set: Boolean(store.shopify_client_id),
    client_secret_set: Boolean(store.shopify_client_secret),
    access_token_set: Boolean(store.access_token),
  };
}

export function saveShopifyApp(db, slug, body) {
  const patch = validateStoreSettings({
    shop_domain: body.shop_domain ?? body.shopify_domain,
    client_id: body.client_id ?? body.shopify_client_id,
    client_secret: body.client_secret ?? body.shopify_client_secret,
    clear_client: body.clear_client,
  });
  if (body.shop_domain == null && body.shopify_domain == null) delete patch.shopify_domain;
  const updated = updateStore(db, slug, patch);
  if (!updated) return null;
  return presentShopify(updated);
}

/**
 * Compute landed cost in store currency from any cost field on the payload.
 * Handles: CNY supplier cost, USD cost (Spy/Finds/Picks), landed override,
 * and variantCombinations[].price fallback.
 * Returns 0 when no cost can be found.
 */
function resolveAnyLanded(payload, store) {
  const cny = resolveCostCny(payload);
  if (cny > 0) {
    const route = detectShippingRoute(payload.tags || []);
    const weightG = resolveWeightG(payload);
    return landedFromSupplier(cny, store, {
      domesticCny: Number(payload.domesticShippingRMB || 0),
      weightG: weightG || undefined,
      route,
    });
  }
  // USD cost path (Spy import, AI Picks, 1688 Finds) — fee applied once here
  const usd = Number(payload?.cost_usd || 0);
  if (usd > 0) return landedFromCostUsd(usd, store) || usd;
  // Manual landed cost override
  if (payload?.landed_cost_override && Number(payload?.landed_cost) > 0) {
    return Number(payload.landed_cost);
  }
  // variantCombinations[].price fallback (cheapest combo price, treated as CNY)
  const combos = payload?.variantCombinations || [];
  const prices = combos.map((c) => Number(c.price || 0)).filter((p) => p > 0);
  if (prices.length) {
    const cheapestCny = Math.min(...prices);
    const route = detectShippingRoute(payload.tags || []);
    const weightG = resolveWeightG(payload);
    return landedFromSupplier(cheapestCny, store, {
      domesticCny: Number(payload.domesticShippingRMB || 0),
      weightG: weightG || undefined,
      route,
    });
  }
  return 0;
}

/**
 * Re-quote every unpushed Review job for `slug` using the store's current
 * COGS target (or launch COGS %). Handles all cost paths: CNY, USD, landed
 * override, and variantCombinations[].price. Skips jobs with:
 *   - price_manual on the payload or copy (user typed a price)
 *   - no cost field found on the payload
 *   - shopify_product_id set (already pushed)
 *   - lane 'done' or 'pushing'
 * Returns { requoted, skipped: { manual, no_cost, unchanged, error }, active_pct, launch, launch_until }.
 */
export function requoteUnpushedJobs(db, slug) {
  const store = getStore(db, slug);
  const empty = { requoted: 0, skipped: { manual: 0, no_cost: 0, unchanged: 0, error: 0 }, active_pct: 0, launch: false, launch_until: '' };
  if (!store) return empty;

  const { pct: active_pct, launch, until: launch_until } = activeCogsPct(store);

  const rows = db.prepare(
    `SELECT id, payload_json FROM intake_jobs
     WHERE store_slug = ?
       AND (shopify_product_id IS NULL OR shopify_product_id = '')
       AND lane NOT IN ('done', 'pushing')`,
  ).all(slug);

  let requoted = 0;
  const skipped = { manual: 0, no_cost: 0, unchanged: 0, error: 0 };
  const stamp = new Date().toISOString();

  for (const row of rows) {
    let payload;
    try { payload = JSON.parse(row.payload_json || '{}'); } catch { skipped.error++; continue; }

    try {
      // Skip if the user typed a price at any level.
      if (payload.price_manual) { skipped.manual++; continue; }
      const copy = { ...(payload.copy || {}) };
      if (copy.price_manual) { skipped.manual++; continue; }

      // Check for any cost field (CNY, USD, landed override, or combo prices)
      const landed = resolveAnyLanded(payload, store);
      if (!(landed > 0)) { skipped.no_cost++; continue; }

      const quote = quoteFromCogsV2(landed, store);
      if (!quote?.price) { skipped.no_cost++; continue; }

      // Skip if price did not actually change
      const oldPrice = Number(copy.price || 0);
      if (Math.abs(oldPrice - quote.price) < 0.005) { skipped.unchanged++; continue; }

      // Apply new price
      copy.price = quote.price;
      copy.sale_price = quote.price;
      const tier = copy.compare_tier || 'none';
      if (tier && tier !== 'none') {
        const compare = compareForTier(quote.price, tier);
        copy.compare_at = compare || '';
      }
      payload.copy = copy;

      // Rebuild variant pricing for CNY-based jobs (preserves per-group manual prices).
      if (resolveCostCny(payload) > 0) {
        const prior = payload.variant_pricing;
        payload.variant_pricing = preserveManualPrices(
          prior, buildVariantPricing(payload, store, copy), payload, copy, store,
        );
      }

      db.prepare('UPDATE intake_jobs SET payload_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(payload), stamp, row.id);
      requoted++;
    } catch { skipped.error++; }
  }

  return { requoted, skipped, active_pct, launch, launch_until: launch ? launch_until : '' };
}

export function patchStoreSettings(db, slug, body) {
  const patch = validateStoreSettings(body || {});
  const updated = updateStore(db, slug, patch);
  if (!updated) return null;

  // Re-quote unpushed jobs when COGS target or launch COGS settings changed.
  const cogsTouched = patch.cogs_target_pct !== undefined
    || patch.launch_cogs_pct !== undefined
    || patch.launch_until !== undefined;
  let requote = null;
  if (cogsTouched) {
    try { requote = requoteUnpushedJobs(db, slug); } catch { /* non-critical */ }
  }

  const result = publicSettings(updated);
  result.requote = requote;
  result.requoted = requote?.requoted ?? 0; // backward compat
  return result;
}

/**
 * Re-quote every unpushed job across ALL stores.
 * Used by fxRates.js when the live rate shifts by more than 0.5%.
 * Returns the total number of re-priced listings.
 */
export function requoteAllUnpushed(db) {
  const stores = listStores(db);
  let total = 0;
  for (const store of stores) {
    try {
      const r = requoteUnpushedJobs(db, store.slug);
      total += r.requoted || 0;
    } catch { /* non-critical per store */ }
  }
  return total;
}
