const HANDLE = /^[a-z0-9][a-z0-9-]{1,120}$/i;

export function normalizeDomain(input) {
  let host = String(input || '').trim().toLowerCase();
  host = host.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
  host = host.replace(/^www\./, '');
  if (!host || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host) || host.includes('..')) {
    throw new Error(`Domain must look like york-fashion.com. Got "${input}".`);
  }
  return host;
}

export function parseBestSellerHandles(html) {
  const text = String(html || '');
  const found = [];
  const seen = new Set();
  const add = (raw) => {
    let handle = String(raw || '').trim();
    try { handle = decodeURIComponent(handle); } catch { /* keep raw */ }
    handle = handle.split('?')[0].split('#')[0].replace(/\/$/, '');
    if (!HANDLE.test(handle)) return;
    const key = handle.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push(handle);
  };
  const re = /data-product-handle="([^"]+)"|href="(?:https?:\/\/[^"/]+)?(?:\/[a-z0-9-]+)*\/products\/([^"?#]+)"/gi;
  let match;
  while ((match = re.exec(text))) add(match[1] || match[2]);
  if (found.length < 4) {
    const escaped = /\\\/products\\\/([a-z0-9][a-z0-9-]{1,120})/gi;
    while ((match = escaped.exec(text))) add(match[1]);
  }
  return found;
}

export function productFromJson(raw, domain) {
  if (!raw?.handle) return null;
  const variant = (raw.variants || [])[0] || {};
  const image = raw.images?.[0]?.src || raw.image?.src || '';
  const tags = Array.isArray(raw.tags)
    ? raw.tags
    : String(raw.tags || '').split(',').map((tag) => tag.trim()).filter(Boolean);
  return {
    handle: String(raw.handle),
    title: String(raw.title || raw.handle),
    product_url: `https://${domain}/products/${raw.handle}`,
    price: variant.price == null ? '' : String(variant.price),
    compare_at_price: variant.compare_at_price == null ? '' : String(variant.compare_at_price),
    currency: '',
    vendor: String(raw.vendor || ''),
    product_type: String(raw.product_type || ''),
    tags,
    created_at_shop: raw.created_at || '',
    published_at: raw.published_at || '',
    image_url: image.startsWith('//') ? `https:${image}` : image,
    available: (raw.variants || []).some((item) => item.available !== false),
  };
}

export function newestFromPages(pages, domain, limit = 200) {
  const byHandle = new Map();
  for (const page of pages || []) {
    for (const raw of page?.products || []) {
      const product = productFromJson(raw, domain);
      if (product && !byHandle.has(product.handle)) byHandle.set(product.handle, product);
    }
  }
  return [...byHandle.values()]
    .sort((a, b) => String(b.created_at_shop).localeCompare(String(a.created_at_shop)))
    .slice(0, limit);
}

// products.json?sort_by=best-selling is usable only when its order is actually different.
export function bestSellerJsonOrderIsReal(defaultHandles, sortedHandles) {
  const a = (defaultHandles || []).slice(0, 20);
  const b = (sortedHandles || []).slice(0, 20);
  const n = Math.min(a.length, b.length);
  if (n < 5) return false;
  let same = 0;
  for (let i = 0; i < n; i += 1) if (a[i] === b[i]) same += 1;
  return same / n < 0.8;
}
