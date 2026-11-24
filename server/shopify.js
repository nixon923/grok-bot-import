import { getShopifyAccessToken, missingScopes, parseScopes, shopifyAdminFetch, shopifyConfigured } from './shopifyAuth.js';

export { shopifyConfigured };

// Staged product images. PRODUCT_IMAGE is authorized by write_products. IMAGE and FILE need write_files.
export const STAGED_UPLOAD_RESOURCE = 'PRODUCT_IMAGE';

export function normalizeShopDomain(input) {
  if (!input) return '';
  let domain = String(input).trim().toLowerCase();
  domain = domain.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!domain) return '';
  if (!domain.includes('.')) domain = `${domain}.myshopify.com`;
  if (!/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(domain)) {
    throw new Error('Shop domain must look like your-shop.myshopify.com.');
  }
  return domain;
}

export function sortOptionValues(name, values, ruleText) {
  const rules = String(ruleText || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const rule of rules) {
    const idx = rule.indexOf(':');
    if (idx === -1) continue;
    const key = rule.slice(0, idx).trim();
    const order = rule.slice(idx + 1).trim();
    if (key.toLowerCase() !== String(name).toLowerCase()) continue;
    if (/as listed/i.test(order)) return [...values];
    const rank = order
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    return [...values].sort((a, b) => {
      const ia = rank.indexOf(String(a).toLowerCase());
      const ib = rank.indexOf(String(b).toLowerCase());
      const ra = ia === -1 ? rank.length + 1 : ia;
      const rb = ib === -1 ? rank.length + 1 : ib;
      return ra - rb;
    });
  }
  return [...values];
}

export function expandVariants(variantMap, sortRule) {
  const entries = Object.entries(variantMap || {}).filter(([, values]) => Array.isArray(values) && values.length);
  if (!entries.length) {
    return { options: [], variants: [[]], truncated: false, droppedOptions: [] };
  }
  const droppedOptions = entries.slice(3).map(([name]) => name);
  const options = entries.slice(0, 3).map(([name, values]) => ({
    name,
    values: sortOptionValues(name, values.map(String), sortRule),
  }));
  let combos = [[]];
  for (const option of options) {
    const next = [];
    for (const combo of combos) {
      for (const value of option.values) next.push([...combo, value]);
    }
    combos = next;
  }
  const truncated = combos.length > 100;
  return { options, variants: combos.slice(0, 100), truncated, droppedOptions };
}

function absoluteImage(url) {
  if (!url) return null;
  if (/^https?:\/\//i.test(url)) return url;
  return null;
}

export function trackedInventoryQty(store) {
  const n = Number(store?.inventory_qty);
  if (!Number.isFinite(n)) return 300;
  const qty = Math.round(n);
  if (qty < 0) return 0;
  if (qty > 100000) return 100000;
  return qty;
}

export function stockLookupKey(options) {
  return Object.entries(options || {})
    .map(([key, value]) => [String(key).trim().toLowerCase(), String(value).trim().toLowerCase()])
    .filter(([key, value]) => key && value)
    .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]))
    .map(([key, value]) => `${key}=${value}`)
    .join('|');
}

function variantMapFromStock(stock) {
  const map = {};
  for (const row of stock || []) {
    for (const [name, value] of Object.entries(row.options || {})) {
      if (!map[name]) map[name] = [];
      if (!map[name].includes(value)) map[name].push(value);
    }
  }
  return map;
}

function rowOutOfStock(row) {
  if (!row) return true;
  if (row.oos) return true;
  if (row.qty === 0) return true;
  return false;
}

function optionsStillUsed(options, combos) {
  return options
    .map((option, index) => ({
      name: option.name,
      values: option.values.filter((value) => combos.some((combo) => combo[index] === value)),
    }))
    .filter((option) => option.values.length);
}

export function planVariants(candidate, brand, store) {
  const stock = Array.isArray(candidate?.variant_stock) ? candidate.variant_stock : [];
  let variantMap = candidate?.variant_map || {};
  if (!Object.keys(variantMap).length && stock.length) variantMap = variantMapFromStock(stock);
  const expanded = expandVariants(variantMap, brand?.variant_sort);
  const inventoryQty = trackedInventoryQty(store);
  if (!stock.length) {
    return {
      options: expanded.options,
      variants: expanded.variants,
      truncated: expanded.truncated,
      droppedOptions: expanded.droppedOptions,
      skipped: 0,
      allOos: false,
      inventoryQty,
    };
  }
  if (!expanded.options.length) {
    const anyIn = stock.some((row) => !rowOutOfStock(row));
    return {
      options: [],
      variants: anyIn ? [[]] : [],
      truncated: false,
      droppedOptions: expanded.droppedOptions,
      skipped: anyIn ? 0 : stock.length,
      allOos: !anyIn,
      inventoryQty,
    };
  }
  const names = expanded.options.map((option) => option.name);
  const kept = [];
  const variantStockMap = new Map();
  let skipped = 0;
  for (const combo of expanded.variants) {
    const spec = Object.fromEntries(names.map((name, index) => [name, combo[index]]));
    const key = stockLookupKey(spec);
    const row = stock.find((item) => stockLookupKey(item.options) === key);
    if (rowOutOfStock(row)) { skipped += 1; continue; }
    kept.push(combo);
    // Per-variant supplier stock: use supplier qty when known and under store default.
    const supplierQty = row?.qty;
    if (supplierQty != null && Number.isFinite(Number(supplierQty)) && Number(supplierQty) < inventoryQty) {
      variantStockMap.set(combo, Math.round(Number(supplierQty)));
    }
  }
  return {
    options: optionsStillUsed(expanded.options, kept),
    variants: kept,
    truncated: expanded.truncated,
    droppedOptions: expanded.droppedOptions,
    skipped,
    allOos: kept.length === 0,
    inventoryQty,
    variantStockMap,
  };
}

export const ALL_OOS_MESSAGE = 'Every supplier variant is out of stock. No Shopify product was created.';

export function buildProductPayload({ candidate, store, brand, copy, pricing }) {
  const plan = planVariants(candidate, brand, store);
  if (plan.allOos) {
    const error = new Error(ALL_OOS_MESSAGE);
    error.code = 'ALL_OOS';
    throw error;
  }
  const price = Number(pricing.retail).toFixed(2);
  const variants = plan.variants.map((combo, index) => {
    const variant = {
      price,
      ...(pricing.compare_at ? { compare_at_price: Number(pricing.compare_at).toFixed(2) } : {}),
      sku: `${store.slug}-${String(candidate.id).slice(-4)}-${index + 1}`.slice(0, 40),
      inventory_management: 'shopify',
      inventory_policy: 'deny',
      inventory_quantity: plan.variantStockMap?.has(combo)
        ? plan.variantStockMap.get(combo)
        : plan.inventoryQty,
    };
    combo.forEach((value, i) => {
      variant[`option${i + 1}`] = value;
    });
    return variant;
  });
  const product = {
    title: copy.chosen_title,
    body_html: copy.description_html,
    vendor: copy.brand_name || brand.names?.[0] || store.name,
    product_type: copy.category || brand.category || 'Apparel',
    status: 'draft',
    tags: (copy.tags || []).join(', '),
    handle: handleFor(copy.chosen_title, candidate.id),
    variants,
  };
  if (plan.options.length) {
    product.options = plan.options.map((option) => ({ name: option.name, values: option.values }));
  }
  const image = absoluteImage(candidate.supplier_image_url);
  if (image) product.images = [{ src: image }];
  const metafields = [];
  if (copy.seo_title) {
    metafields.push({
      namespace: 'global',
      key: 'title_tag',
      value: copy.seo_title,
      type: 'single_line_text_field',
    });
  }
  if (copy.seo_description) {
    metafields.push({
      namespace: 'global',
      key: 'description_tag',
      value: copy.seo_description,
      type: 'single_line_text_field',
    });
  }
  if (candidate.supplier_url) {
    metafields.push({
      namespace: 'moar',
      key: 'supplier_url',
      value: candidate.supplier_url,
      type: 'url',
    });
  }
  metafields.push({
    namespace: 'moar',
    key: 'candidate_id',
    value: String(candidate.id),
    type: 'single_line_text_field',
  });
  if (/^https?:\/\//i.test(candidate.size_chart_url || '')) {
    metafields.push({
      namespace: 'moar',
      key: 'size_chart_url',
      value: candidate.size_chart_url,
      type: 'url',
    });
  }
  product.metafields = metafields;
  return {
    product,
    imageIncluded: Boolean(image),
    imageSkipped: Boolean(candidate.supplier_image_url) && !image,
    truncated: plan.truncated,
    droppedOptions: plan.droppedOptions,
    skippedOos: plan.skipped,
    inventoryQty: plan.inventoryQty,
  };
}

function handleFor(title, id) {
  const base = String(title || 'product')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  return `${base || 'product'}-${String(id).slice(-6)}`;
}

export function assertShopifyReady(store) {
  let domain = '';
  try {
    domain = normalizeShopDomain(store.shopify_domain || store.shop_domain);
  } catch (error) {
    const wrapped = new Error(error.message);
    wrapped.code = 'SHOPIFY_MISSING';
    throw wrapped;
  }
  const client = Boolean(String(store.shopify_client_id || '').trim() && String(store.shopify_client_secret || '').trim());
  const token = String(store.access_token || '').trim();
  if (!domain || (!client && !token)) {
    const missing = [];
    if (!domain) missing.push('shop domain');
    if (!client && !token) missing.push('Dev Dashboard client id and secret, or an Admin API access token');
    const error = new Error(
      `Shopify credentials missing for ${store.slug} (${store.name}): ${missing.join(' and ')}. Add them in Settings. Copy and pricing were still generated and saved on this job.`,
    );
    error.code = 'SHOPIFY_MISSING';
    throw error;
  }
  return { domain, mode: client ? 'client' : 'static' };
}

export async function pushDraftProduct(store, payload, options = {}) {
  const { domain } = assertShopifyReady(store);
  const db = options.db || null;
  const fetchImpl = options.fetchImpl || fetch;
  const send = (product) => shopifyAdminFetch(db, store, `https://${domain}/admin/api/2024-10/products.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ product }),
    signal: AbortSignal.timeout(20000),
  }, { fetchImpl });

  let response = await send(payload.product);
  let text = await response.text();
  let retriedWithoutMetafields = false;
  if (!response.ok && response.status === 422 && payload.product.metafields) {
    const { metafields, ...rest } = payload.product;
    response = await send(rest);
    text = await response.text();
    retriedWithoutMetafields = true;
  }
  if (!response.ok) {
    throw new Error(shopifyError(response.status, text, domain));
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`Shopify returned a non-JSON body for ${domain}.`);
  }
  const product = body.product;
  if (!product?.id) {
    throw new Error(`Shopify did not return a product id for ${domain}.`);
  }
  let inventoryWarning = '';
  try {
    await applyInventoryQuantities(db, store, domain, product, payload.inventoryQty, fetchImpl);
  } catch (error) {
    inventoryWarning = String(error?.message || error).slice(0, 300);
  }
  let imageWarning = '';
  let imagesAttached = 0;
  if (Array.isArray(payload.uploadFiles) && payload.uploadFiles.length) {
    try {
      imagesAttached = await attachStagedImages(db, store, domain, product.id, payload.uploadFiles, fetchImpl);
    } catch (error) {
      imageWarning = String(error?.message || error).slice(0, 300);
    }
  }
  return {
    product_id: String(product.id),
    handle: product.handle || '',
    admin_url: `https://${domain}/admin/products/${product.id}`,
    draft: true,
    retried_without_metafields: retriedWithoutMetafields,
    inventory_warning: inventoryWarning,
    image_warning: imageWarning,
    images_attached: imagesAttached,
  };
}

export async function attachStagedImages(db, store, domain, productId, files, fetchImpl = fetch) {
  const staged = await graphql(db, store, domain, `mutation($input:[StagedUploadInput!]!){
    stagedUploadsCreate(input:$input){
      stagedTargets{ url resourceUrl parameters{ name value } }
      userErrors{ message }
    }
  }`, {
    input: files.map((file) => ({
      filename: file.filename || 'image.jpg',
      mimeType: file.mime || 'image/jpeg',
      resource: STAGED_UPLOAD_RESOURCE,
      httpMethod: 'POST',
      fileSize: String(file.bytes?.length || 0),
    })),
  }, fetchImpl);
  const targets = staged?.stagedUploadsCreate?.stagedTargets || [];
  const errors = staged?.stagedUploadsCreate?.userErrors || [];
  if (errors.length || targets.length !== files.length) {
    throw new Error(errors[0]?.message || 'Shopify did not return staged upload targets. The draft still exists.');
  }
  const sources = [];
  for (let i = 0; i < files.length; i += 1) {
    const target = targets[i];
    const form = new FormData();
    for (const param of target.parameters || []) form.append(param.name, param.value);
    form.append('file', new Blob([files[i].bytes], { type: files[i].mime || 'image/jpeg' }), files[i].filename || 'image.jpg');
    const uploaded = await fetchImpl(target.url, { method: 'POST', body: form, signal: AbortSignal.timeout(30000) });
    if (!uploaded.ok) throw new Error(`Staged image upload failed (HTTP ${uploaded.status}). The draft still exists.`);
    sources.push(target.resourceUrl);
  }
  const created = await graphql(db, store, domain, `mutation($productId:ID!,$media:[CreateMediaInput!]!){
    productCreateMedia(productId:$productId, media:$media){
      media{ alt status }
      mediaUserErrors{ message }
    }
  }`, {
    productId: `gid://shopify/Product/${productId}`,
    media: sources.map((originalSource, index) => ({
      originalSource,
      mediaContentType: 'IMAGE',
      alt: files[index].alt || files[index].role || 'Product',
    })),
  }, fetchImpl);
  const mediaErrors = created?.productCreateMedia?.mediaUserErrors || [];
  if (mediaErrors.length) throw new Error(`${mediaErrors[0].message} The draft still exists.`);
  return sources.length;
}

async function graphql(db, store, domain, query, variables, fetchImpl) {
  const response = await shopifyAdminFetch(db, store, `https://${domain}/admin/api/2024-10/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(30000),
  }, { fetchImpl });
  const text = await response.text();
  if (!response.ok) throw new Error(`Shopify GraphQL failed (HTTP ${response.status}). The draft still exists.`);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error('Shopify GraphQL was not JSON. The draft still exists.');
  }
  if (body.errors?.length) throw new Error(`${body.errors[0].message || 'Shopify GraphQL error.'} The draft still exists.`);
  return body.data || {};
}

async function applyInventoryQuantities(db, store, domain, product, qty, fetchImpl) {
  const amount = Number.isFinite(Number(qty)) ? Number(qty) : 300;
  const locations = await shopifyAdminFetch(db, store, `https://${domain}/admin/api/2024-10/locations.json`, {
    signal: AbortSignal.timeout(15000),
  }, { fetchImpl });
  const locationText = await locations.text();
  if (!locations.ok) {
    throw new Error(`Could not set inventory of ${amount}. Locations request failed (HTTP ${locations.status}). The draft still exists. The token needs write_inventory.`);
  }
  let locationBody;
  try {
    locationBody = JSON.parse(locationText);
  } catch {
    throw new Error('Could not set inventory. Shopify locations response was not JSON. The draft still exists.');
  }
  const location = (locationBody.locations || []).find((item) => item.active) || locationBody.locations?.[0];
  if (!location?.id) throw new Error('Could not set inventory. Shopify returned no location. The draft still exists.');
  for (const variant of product.variants || []) {
    if (!variant.inventory_item_id) continue;
    const set = await shopifyAdminFetch(db, store, `https://${domain}/admin/api/2024-10/inventory_levels/set.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        location_id: location.id,
        inventory_item_id: variant.inventory_item_id,
        available: amount,
      }),
      signal: AbortSignal.timeout(15000),
    }, { fetchImpl });
    if (!set.ok) {
      throw new Error(`Could not set inventory of ${amount} (HTTP ${set.status}). The draft still exists. The token needs write_inventory.`);
    }
  }
}

export async function testShopConnection(store, fetchImplOrOptions = fetch) {
  const options = typeof fetchImplOrOptions === 'function' ? { fetchImpl: fetchImplOrOptions } : (fetchImplOrOptions || {});
  const fetchImpl = options.fetchImpl || fetch;
  const db = options.db || null;
  let domain = '';
  let auth;
  try {
    auth = await getShopifyAccessToken(db, store, { fetchImpl });
    domain = auth.domain;
  } catch (error) {
    return { ok: false, connected: false, domain: store.shopify_domain || '', error: error.message };
  }
  let response;
  try {
    response = await shopifyAdminFetch(db, store, `https://${domain}/admin/api/2024-10/shop.json`, {
      signal: AbortSignal.timeout(12000),
    }, { fetchImpl });
  } catch {
    return { ok: false, connected: false, domain, error: 'Could not reach Shopify.' };
  }
  const text = await response.text();
  if (!response.ok) {
    return { ok: false, connected: false, domain, error: shopifyError(response.status, text, domain) };
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, connected: false, domain, error: 'Shopify shop.json was not JSON.' };
  }
  let scopes = parseScopes(auth.scopes);
  if (!scopes.length && auth.mode === 'static') {
    scopes = await staticScopes(db, store, domain, fetchImpl);
  }
  let productCount = null;
  try {
    const countResponse = await shopifyAdminFetch(db, store, `https://${domain}/admin/api/2024-10/products/count.json`, {
      signal: AbortSignal.timeout(12000),
    }, { fetchImpl });
    const countText = await countResponse.text();
    if (countResponse.ok) productCount = Number(JSON.parse(countText).count);
  } catch {
    productCount = null;
  }
  return {
    ok: true,
    connected: true,
    domain,
    shop_name: body.shop?.name || domain,
    currency: body.shop?.currency || '',
    plan: body.shop?.plan_name || '',
    product_count: Number.isFinite(productCount) ? productCount : null,
    scopes,
    missing_scopes: missingScopes(scopes),
    auth: auth.mode,
    draft: true,
  };
}

async function staticScopes(db, store, domain, fetchImpl) {
  try {
    const response = await shopifyAdminFetch(db, store, `https://${domain}/admin/oauth/access_scopes.json`, {
      signal: AbortSignal.timeout(12000),
    }, { fetchImpl });
    if (!response.ok) return [];
    const body = JSON.parse(await response.text());
    return (body.access_scopes || []).map((scope) => scope.handle).filter(Boolean);
  } catch {
    return [];
  }
}

function shopifyError(status, text, domain) {
  let detail = text.slice(0, 400);
  try {
    const json = JSON.parse(text);
    detail = JSON.stringify(json.errors || json).slice(0, 400);
  } catch {
    // keep the raw slice
  }
  if (status === 401 || status === 403) {
    return `Shopify rejected the access token for ${domain} (HTTP ${status}). Check the Dev Dashboard credentials in Settings. The app needs write_products.`;
  }
  if (status === 404) {
    return `Shopify shop not found at ${domain} (HTTP 404). Use the shop's myshopify.com domain.`;
  }
  return `Shopify product create failed for ${domain} (HTTP ${status}): ${detail}`;
}
