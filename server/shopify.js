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

export function buildProductPayload({ candidate, store, brand, copy, pricing }) {
  const expanded = expandVariants(candidate.variant_map, brand.variant_sort);
  const price = Number(pricing.retail).toFixed(2);
  const variants = expanded.variants.map((combo, index) => {
    const variant = {
      price,
      sku: `${store.slug}-${String(candidate.id).slice(-4)}-${index + 1}`.slice(0, 40),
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
  if (expanded.options.length) {
    product.options = expanded.options.map((option) => ({ name: option.name, values: option.values }));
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
    truncated: expanded.truncated,
    droppedOptions: expanded.droppedOptions,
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
    domain = normalizeShopDomain(store.shopify_domain);
  } catch (error) {
    const wrapped = new Error(error.message);
    wrapped.code = 'SHOPIFY_MISSING';
    throw wrapped;
  }
  const token = (store.access_token || '').trim();
  if (!domain || !token) {
    const missing = [];
    if (!domain) missing.push('shop domain');
    if (!token) missing.push('Admin API access token');
    const error = new Error(
      `Shopify credentials missing for ${store.slug} (${store.name}): ${missing.join(' and ')}. Add them in Settings. Copy and pricing were still generated and saved on this job.`,
    );
    error.code = 'SHOPIFY_MISSING';
    throw error;
  }
  return { domain, token };
}

export async function pushDraftProduct(store, payload) {
  const { domain, token } = assertShopifyReady(store);
  const send = (product) =>
    fetch(`https://${domain}/admin/api/2024-10/products.json`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': token,
        'User-Agent': 'MOAR-Import/0.1',
      },
      body: JSON.stringify({ product }),
      signal: AbortSignal.timeout(20000),
    });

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
  return {
    product_id: String(product.id),
    handle: product.handle || '',
    admin_url: `https://${domain}/admin/products/${product.id}`,
    draft: true,
    retried_without_metafields: retriedWithoutMetafields,
  };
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
    return `Shopify rejected the access token for ${domain} (HTTP ${status}). Use an Admin API token with write_products and paste it in Settings.`;
  }
  if (status === 404) {
    return `Shopify shop not found at ${domain} (HTTP 404). Use the shop's myshopify.com domain.`;
  }
  return `Shopify product create failed for ${domain} (HTTP ${status}): ${detail}`;
}
