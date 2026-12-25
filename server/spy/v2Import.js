/**
 * Build POST /api/v2/import params for a spy competitor product.
 */
import { scrapedFromShopifyProduct, normalizeIntakeUrl } from '../intake/normalize.js';
import { storefrontPrice } from '../intake/run.js';
import { spySku, isColorOptionName, isSizeOptionName } from '../importv2/locale.js';
import { classifyListing } from './signals.js';
import { convertToStoreCurrency } from './fx.js';
import { extractSpySizeChart } from './sizeChartExtract.js';
import { applySpyShoeSizeOption } from './shoeNormalize.js';
import { detectShoeListing } from '../importv2/shoeSizes.js';
import { charmPrice, effectiveEnding } from '../pricing.js';
import { textToSizeTableHtml } from '../importv2/sizeChart.js';

function shopifyOptionsFromScraped(scraped, shopifyProduct) {
  const colors = new Set();
  const sizes = new Set();
  const extras = new Map(); // any other option (Style, Length...) by its own name
  for (const v of scraped.variants || []) {
    for (const [name, value] of Object.entries(v.options || {})) {
      if (!value) continue;
      if (name === 'Color' || isColorOptionName(name)) colors.add(value);
      else if (name === 'Size' || isSizeOptionName(name)) sizes.add(value);
      else {
        if (!extras.has(name)) extras.set(name, new Set());
        extras.get(name).add(value);
      }
    }
  }

  // Map competitor colour → its featured image URL, keyed by colour identity.
  // R98: the scraped variants already carry the colour from the detected option
  // position (not always option1) and the variant's own image.
  const colourImageMap = {};
  for (const v of scraped.variants || []) {
    const colourName = v.options?.Color;
    if (colourName && v.image && !colourImageMap[colourName]) colourImageMap[colourName] = v.image;
  }
  for (const [colourName, url] of Object.entries(scraped.variant_images || {})) {
    if (colourName && url && !colourImageMap[colourName]) colourImageMap[colourName] = url;
  }
  if (!Object.keys(colourImageMap).length) {
    // Legacy fallback: raw Shopify variants (colour detected by option name).
    const names = (shopifyProduct?.options || []).map((o) => String(o?.name ?? o ?? ''));
    let at = names.findIndex((n) => n === 'Color' || isColorOptionName(n));
    if (at < 0) at = 0;
    for (const v of shopifyProduct?.variants || []) {
      const colourName = v.options?.Color || [v.option1, v.option2, v.option3][at];
      if (colourName && v.image_id && !colourImageMap[colourName]) {
        const img = (shopifyProduct.images || []).find((i) => i.id === v.image_id);
        if (img?.src) colourImageMap[colourName] = img.src;
      }
    }
  }

  const opts = [];
  if (colors.size) {
    opts.push({ name: 'Color', values: [...colors].map((n) => ({ name: n, value: n, imageUrl: colourImageMap[n] || undefined })) });
  }
  if (sizes.size) {
    opts.push({ name: 'Size', values: [...sizes].map((n) => ({ name: n, value: n })) });
  }
  for (const [name, values] of extras) {
    if (opts.length >= 3) break;
    opts.push({ name, values: [...values].map((n) => ({ name: n, value: n })) });
  }
  return opts;
}

function tagsFromSpyRow(product, listing) {
  const out = [];
  if (product.class_department === 'men') out.push('MEN');
  else if (product.class_department === 'women') out.push('WOMEN');
  else if (product.class_department === 'home') out.push('HOME');
  const path = String(product.category_path || listing.category_path || '').toUpperCase();
  if (path.includes('SHOE')) out.push('SHOES');
  else if (path.includes('BOTTOM')) out.push('BOTTOMS');
  else if (path.includes('BAG')) out.push('BAGS');
  else if (path.includes('CLOTHING') || path.includes('DRESS') || path.includes('TOP')) out.push('CLOTHING');
  return out.length ? out : ['WOMEN', 'CLOTHING'];
}

/**
 * Fetch a Shopify competitor product with 3× exponential backoff.
 * Tries /products/<handle>.json first (includes body_html), falls back to .js.
 * Returns { product, warnings[] } where warnings list any missing pieces.
 */
export async function fetchSpyShopifyProduct(productUrl, fetchImpl = fetch) {
  const base = String(productUrl || '').replace(/\/?$/, '');
  const UA = 'Mozilla/5.0 (compatible; MOAR-Import/1.0)';
  const TIMEOUT = 15000;

  async function tryFetch(url, retries = 3) {
    let lastErr;
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        const res = await fetchImpl(url, {
          signal: AbortSignal.timeout(TIMEOUT),
          headers: { 'User-Agent': UA, Accept: 'application/json' },
        });
        if (res.status === 429 && attempt < retries - 1) {
          const after = Number(res.headers?.get?.('retry-after'));
          await sleep(Number.isFinite(after) && after > 0 ? after * 1000 : 500 * 2 ** attempt);
          continue;
        }
        return res;
      } catch (err) {
        lastErr = err;
        if (attempt < retries - 1) await sleep(500 * 2 ** attempt);
      }
    }
    throw lastErr || new Error('Fetch failed after retries');
  }

  // Try .json first (has body_html, full product data)
  let product = null;
  let fromJson = false;
  try {
    const res = await tryFetch(base + '.json');
    if (res.ok) {
      const data = await res.json();
      product = data.product || data;
      fromJson = true;
    }
  } catch { /* fall through to .js */ }

  // Fall back to .js
  if (!product) {
    const res = await tryFetch(base + '.js');
    if (!res.ok) throw new Error(`Product fetch ${res.status} from ${base}`);
    const data = await res.json();
    product = data.product || data;
  }

  // Validate essential fields and collect warnings
  const warnings = [];
  if (!product.title) warnings.push('missing title');
  if (!product.variants?.length && !product.options?.length) warnings.push('no variants');
  const imgs = product.images || [];
  if (!imgs.length && !product.media?.length) warnings.push('no gallery images');
  if (!fromJson && !product.body_html) warnings.push('description unavailable (.js only)');

  product._spy_warnings = warnings;
  product._spy_from_json = fromJson;

  return product;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function buildSpyScrapedPayload(productRow, shopifyProduct, targetStore, competitorCurrency) {
  const scraped = scrapedFromShopifyProduct(shopifyProduct, storefrontPrice);
  const fromCur = competitorCurrency || scraped.currency || 'USD';
  const rawPrice = Number(scraped.price);
  const rawConverted = rawPrice > 0 ? convertToStoreCurrency(rawPrice, fromCur, targetStore) : null;
  const converted = rawConverted != null ? charmPrice(rawConverted, effectiveEnding(targetStore)) : null;

  scraped.currency = targetStore?.currency || 'USD';
  scraped.price = converted;
  scraped.competitor_price = rawPrice > 0 ? rawPrice : null;
  scraped.competitor_currency = fromCur;
  scraped.title_en = scraped.title;

  const chart = extractSpySizeChart(shopifyProduct);
  const tags = tagsFromSpyRow(productRow, classifyListing({
    title: scraped.title,
    productType: shopifyProduct.product_type || '',
  }));

  if (detectShoeListing(tags)) {
    scraped.size_chart_image_url = '';
    scraped.size_table = null;
    scraped.spy_use_store_shoe_chart = true;
  } else if (chart.found) {
    if (chart.image_url) scraped.size_chart_image_url = chart.image_url;
    if (chart.html) scraped.size_chart_paste = chart.html;
    scraped.size_table = chart.html ? { html: chart.html, source: chart.source } : null;
  }

  let shopifyOptions = shopifyOptionsFromScraped(scraped, shopifyProduct);
  shopifyOptions = applySpyShoeSizeOption(shopifyOptions, tags, targetStore, {
    competitor_currency: fromCur,
  });

  const { key, url } = normalizeIntakeUrl(productRow.product_url);
  const handle = shopifyProduct.handle || '';
  const domain = String(productRow.domain || '').replace(/^www\./, '');
  const offerId = spySku(domain, handle);

  // Competitor images are inspiration-only references; never pushed to Shopify directly.
  const competitorImages = (scraped.images || []).map((img) => {
    const entry = typeof img === 'string' ? { url: img, type: 'gallery' } : { ...img };
    entry.reference_only = true;
    return entry;
  });

  // Collect warnings for missing data
  const warnings = [...(shopifyProduct._spy_warnings || [])];
  if (!scraped.title && !shopifyProduct.title) warnings.push('missing title');
  if (!competitorImages.length) warnings.push('no gallery images');
  if (!scraped.variants?.length) warnings.push('no variants');
  const description = shopifyProduct.body_html || scraped.description || '';
  if (!description) warnings.push('no description');

  return {
    url,
    offer_id: offerId,
    source: 'spy',
    stores: [targetStore.slug],
    tags,
    scraped: {
      ...scraped,
      description: description,
      images: competitorImages,
      shopifyOptions,
      competitor_price: rawPrice,
      competitor_currency: fromCur,
      converted_price: converted,
      offer_id: offerId,
      url_key: key,
      cost_cny: Number(productRow._cost_cny) > 0 ? Number(productRow._cost_cny) : undefined,
      cost_usd: Number(productRow._cost_usd) > 0 ? Number(productRow._cost_usd) : undefined,
      competitor_title: scraped.title || shopifyProduct.title || '',
      competitor_description: description,
    },
    settings: { image_mode: 'supplier', aspect: '4:5' },
    _spy_warnings: warnings,
  };
}

export async function buildSpyV2Import(db, productId, storeSlug, {
  costCny, fetchImpl, supplierUrl, generateImages, sizeChartText, cogsOverride, tags: extraTags,
  productCache = null,
} = {}) {
  const row = db.prepare(`
    SELECT p.*, s.domain, s.currency AS spy_currency
    FROM spy_products p
    JOIN spy_stores s ON s.id = p.store_id
    WHERE p.id = ?
  `).get(Number(productId));
  if (!row?.product_url) throw new Error('Spy product not found.');
  const targetStore = db.prepare('SELECT * FROM stores WHERE slug = ?').get(storeSlug);
  if (!targetStore) throw new Error('Unknown store.');

  // productCache (a Map, one per request): sending one competitor product to several stores
  // reads its page once. Each store gets its own copy, so one store's payload never edits another's.
  let fetched = productCache?.get(row.product_url);
  if (!fetched) {
    fetched = fetchSpyShopifyProduct(row.product_url, fetchImpl);
    if (productCache) {
      productCache.set(row.product_url, fetched);
      fetched.catch(() => productCache.delete(row.product_url));
    }
  }
  const shopifyProduct = structuredClone(await fetched);

  // Resolve COGS: cogsOverride (with currency) > costCny > row cost
  if (cogsOverride != null) {
    const amt = typeof cogsOverride === 'object' ? Number(cogsOverride.amount) : Number(cogsOverride);
    const cur = typeof cogsOverride === 'object' ? String(cogsOverride.currency || 'CNY').toUpperCase() : 'CNY';
    if (amt > 0) {
      if (cur === 'CNY') {
        row._cost_cny = amt;
      } else {
        // Non-CNY cost (e.g. USD from AliPrice) — store as cost_usd for direct store-currency pricing
        row._cost_usd = amt;
        row._cogs_currency = cur;
      }
      row._cogs_estimated = true;
    }
  } else if (costCny != null && Number(costCny) > 0) {
    row._cost_cny = Number(costCny);
  }

  const params = buildSpyScrapedPayload(row, shopifyProduct, targetStore, row.spy_currency);

  // Persist competitor URL so review can show the original listing link
  params.scraped.competitor_url = row.product_url;

  // Merge extra tags
  if (Array.isArray(extraTags) && extraTags.length) {
    const existing = new Set((params.tags || []).map((t) => t.toUpperCase()));
    for (const t of extraTags) {
      const up = String(t).toUpperCase().trim();
      if (up && !existing.has(up)) {
        params.tags.push(up);
        existing.add(up);
      }
    }
  }

  // Supplier URL: if provided, the pipeline will extract 1688 images from it
  if (supplierUrl) {
    params.scraped.supplier_url = supplierUrl;
    params.url = supplierUrl;
  }

  // Generate images flag
  if (generateImages) {
    params.settings.generate = true;
  }

  // Size chart text
  if (sizeChartText) {
    params.scraped.size_chart_paste = textToSizeTableHtml(sizeChartText);
  }

  // Mark estimated COGS
  if (row._cogs_estimated) {
    params.scraped.cogs_estimated = true;
  }

  // Propagate warnings for the job pipeline
  const warnings = params._spy_warnings || [];
  delete params._spy_warnings;

  return { params, product: row, warnings };
}

export function applySpyJobPayload(payload, store) {
  if (payload.source !== 'spy' && !payload.competitor_price) return payload;
  payload.source = 'spy';
  const converted = Number(payload.converted_price || payload.price);
  if (converted > 0 && !payload.cost_cny && !payload.cost_usd) {
    payload.competitor_price_converted = converted;
    payload.provisional = true;
    payload.needs_cost = true;
  }
  if (Array.isArray(payload.shopifyOptions)) {
    payload.shopifyOptions = applySpyShoeSizeOption(
      payload.shopifyOptions,
      payload.tags,
      store,
      payload,
    );
  }
  if (payload.spy_use_store_shoe_chart) {
    payload.size_chart = null;
    payload.size_chart_image_url = '';
  }
  return payload;
}