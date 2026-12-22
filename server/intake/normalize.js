import { isColorOptionName, isSizeOptionName } from '../importv2/locale.js';
import { splitVariantLabel } from '../importv2/variantOptions.js';
const SOURCES = new Set(['brandr-plugin', 'ai-plugin', 'bot', 'ui', 'spy']);

export function normalizeIntakeUrl(raw) {
  let url;
  try { url = new URL(String(raw || '').trim()); } catch { throw new Error('url must be an http(s) URL.'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('url must be an http(s) URL.');
  url.hash = '';
  url.hostname = url.hostname.toLowerCase().replace(/^www\./, '');
  const host = url.hostname;
  const offer = url.pathname.match(/\/offer\/(\d+)/i);
  if (/(^|\.)1688\.com$/i.test(host) && offer) {
    return { key: `1688:${offer[1]}`, url: `https://detail.1688.com/offer/${offer[1]}.html`, kind: '1688' };
  }
  const ali = url.pathname.match(/\/item\/(\d+)/i) || url.pathname.match(/\/(\d+)\.html/i);
  if (/aliexpress\./i.test(host)) {
    const id = ali ? ali[1] : `${host}${url.pathname}`;
    return { key: `ali:${id}`, url: `${url.origin}/item/${id}.html`.replace(/\/item\/[^/]+\/item\//, '/item/'), kind: 'aliexpress' };
  }
  if (/temu\./i.test(host)) {
    const path = url.pathname.replace(/\/+$/, '');
    return { key: `temu:${host}${path}`, url: `${url.origin}${path}`, kind: 'temu' };
  }
  const handle = url.pathname.match(/\/products\/([^/?#.]+)/i);
  if (handle) {
    const origin = `${url.protocol}//${url.host}`;
    return { key: `shop:${host}:${handle[1].toLowerCase()}`, url: `${origin}/products/${handle[1]}`, kind: 'shopify' };
  }
  const path = url.pathname.replace(/\/+$/, '') || '/';
  return { key: `url:${host}${path}`, url: `${url.protocol}//${url.host}${path}`, kind: 'web' };
}

function listOf(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  return [value];
}

function normalizeScraped(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const images = listOf(raw.images || raw.imageList || raw.image_urls || raw.image_url)
    .map((item) => (typeof item === 'string' ? item : item?.src || item?.url || ''))
    .map((item) => String(item || '').trim())
    .filter((item) => /^https?:\/\//i.test(item));
  const variants = listOf(raw.variants || raw.skuList || raw.skus).map((row) => {
    if (!row || typeof row !== 'object') return null;
    const name = String(row.name || row.title || row.skuName || '').trim().slice(0, 120);
    if (!name && !row.sku) return null;
    const stock = row.stock ?? row.qty ?? row.quantity;
    return {
      name: name || String(row.sku),
      sku: row.sku ? String(row.sku).slice(0, 80) : '',
      stock: stock == null || stock === '' ? null : Number(stock),
      price: row.price == null || row.price === '' ? null : Number(row.price),
      ...(row.options && typeof row.options === 'object' ? { options: row.options } : {}),
      ...(absoluteImageUrl(row.image || row.featured_image) ? { image: absoluteImageUrl(row.image || row.featured_image) } : {}),
    };
  }).filter(Boolean);
  const price = raw.price ?? raw.price_cny ?? raw.priceInfo?.price ?? null;
  return {
    title: String(raw.title || raw.productTitle || raw.subject || '').slice(0, 300),
    price: price == null || price === '' ? null : Number(price),
    currency: String(raw.currency || raw.priceCurrency || (raw.price_cny != null ? 'CNY' : '')).toUpperCase().slice(0, 8),
    images,
    variants,
    size_table: raw.size_table || raw.sizeTable || raw.size_chart || null,
    size_chart_image_url: String(raw.size_chart_image_url || raw.sizeChartImage || raw.size_chart_url || '').trim(),
    category_hint: String(raw.category_hint || raw.category || raw.product_type || '').slice(0, 120),
    ...(raw.variant_images && typeof raw.variant_images === 'object' ? { variant_images: raw.variant_images } : {}),
  };
}

function cleanLabel(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

export function adaptBrandrPayload(brandr = {}) {
  const options = Array.isArray(brandr.shopifyOptions) ? brandr.shopifyOptions : [];
  const combos = Array.isArray(brandr.variantCombinations) ? brandr.variantCombinations : [];
  const variants = combos.map((combo) => {
    const parts = Array.isArray(combo.optionValues) ? combo.optionValues.map(cleanLabel).filter(Boolean) : [];
    const name = parts.join(' / ') || cleanLabel(combo.label);
    const stock = combo.inventory ?? combo.stock;
    return {
      name,
      sku: cleanLabel(combo.skuCode || combo.skuId),
      stock: stock == null || stock === '' ? null : Number(stock),
      price: combo.price == null || combo.price === '' ? null : Number(combo.price),
    };
  }).filter((row) => row.name);
  if (!variants.length) {
    const values = options.flatMap((option) => (option.values || []).map((value) => cleanLabel(value.value)).filter(Boolean));
    for (const name of values) variants.push({ name, sku: '', stock: null, price: null });
  }
  const images = [...(brandr.images || []), ...(brandr.descriptionImages || [])]
    .map((item) => String(item || '').trim())
    .filter((item) => /^https?:\/\//i.test(item));
  const warnings = [];
  if (brandr.partial) warnings.push(brandr.partialReason || 'Partial page.');
  if (brandr.isVerifiedSupplier === false) warnings.push('Supplier is not verified.');
  return {
    title: cleanLabel(brandr.title).slice(0, 300),
    price: brandr.unitPriceRMB == null ? null : Number(brandr.unitPriceRMB),
    currency: 'CNY',
    images: [...new Set(images)].slice(0, 24),
    variants,
    size_table: brandr.sizeChartHtmlDetected ? { source: 'html', rows: brandr.sizeChartRows || [] } : null,
    size_chart_image_url: brandr.sizeChartSkipped ? '' : String(brandr.sizeChartImageUrl || '').trim(),
    category_hint: Array.isArray(brandr.tags) ? brandr.tags.join(' > ') : '',
    tags: Array.isArray(brandr.tags) ? brandr.tags.map(cleanLabel).filter(Boolean) : [],
    keywords: Array.isArray(brandr.titleKeywords) ? brandr.titleKeywords.map(cleanLabel).filter(Boolean) : [],
    warnings,
    weight_g: brandr.unitWeight || null,
    domestic_cny: brandr.isFreeShipping ? 0 : brandr.domesticShippingRMB,
  };
}

// Accepts our intake body, or a generic plugin body that already scraped the page.
export function adaptIntakeBody(body) {
  const sourceRaw = String(body?.source || body?.from || 'bot').toLowerCase();
  const source = SOURCES.has(sourceRaw) ? sourceRaw : 'bot';
  const brandr = body?.brandr && typeof body.brandr === 'object' ? body.brandr : null;
  const scrapedRaw = brandr ? adaptBrandrPayload(brandr) : (body?.scraped || body?.product || body?.data || null);
  const url = body?.url || brandr?.url || body?.offer_url || body?.productUrl || body?.supplier_url || body?.offerUrl || scrapedRaw?.url || '';
  if (!url) throw new Error('url is required.');
  const scraped = brandr ? scrapedRaw : (scrapedRaw ? normalizeScraped(scrapedRaw) : (body?.title || body?.productTitle ? normalizeScraped(body) : null));
  return {
    url: String(url),
    store_slug: String(body?.store_slug || body?.store || brandr?.storeId || '').trim(),
    source,
    scraped,
  };
}

// Split "Colour / Model" keeping slashes that belong to the 2nd value (Samsung a17 / A18).
function splitScrapedName(name) {
  return splitVariantLabel(name, { expectedCount: 2 }).filter(Boolean);
}

export function variantMapFromScraped(scraped) {
  const map = {};
  for (const variant of scraped?.variants || []) {
    const parts = splitScrapedName(variant.name);
    if (parts.length >= 2) {
      map.Color = map.Color || [];
      map.Size = map.Size || [];
      if (!map.Color.includes(parts[0])) map.Color.push(parts[0]);
      if (!map.Size.includes(parts[1])) map.Size.push(parts[1]);
    } else if (parts.length === 1) {
      map.Option = map.Option || [];
      if (!map.Option.includes(parts[0])) map.Option.push(parts[0]);
    }
  }
  return map;
}

export function variantStockFromScraped(scraped) {
  return (scraped?.variants || []).map((variant) => {
    const parts = splitScrapedName(variant.name);
    const options = {};
    if (parts.length >= 2) {
      options.Color = parts[0];
      options.Size = parts[1];
    } else if (parts[0]) options.Option = parts[0];
    const qty = Number.isFinite(variant.stock) ? variant.stock : null;
    return { options, qty, oos: qty === 0 };
  }).filter((row) => Object.keys(row.options).length);
}

// Shopify storefront product (/products/<handle>.js or .json) -> scraped.
// Brings the whole gallery (images + media + variant images) and maps each
// colour to its own photo so per-variant generation has the right reference.
export function absoluteImageUrl(value) {
  const raw = typeof value === 'string' ? value : (value?.src || value?.url || '');
  const url = String(raw || '').trim();
  if (!url) return '';
  if (url.startsWith('//')) return `https:${url}`;
  return /^https?:\/\//i.test(url) ? url : '';
}

const COLOR_RE = { test: (name) => isColorOptionName(name) };
const SIZE_RE = { test: (name) => isSizeOptionName(name) || /fit/i.test(String(name || '')) };

export function scrapedFromShopifyProduct(product = {}, priceOf = (value) => value) {
  const gallery = [];
  const byId = new Map();
  const alts = [];
  const byVariant = new Map(); // R107: .json images list the variants they belong to
  const add = (value) => {
    const url = absoluteImageUrl(value);
    if (url && !gallery.includes(url)) gallery.push(url);
    return url;
  };
  for (const image of product.images || []) {
    const url = add(image);
    if (image && typeof image === 'object' && image.id != null && url) byId.set(String(image.id), url);
    if (image && typeof image === 'object' && url && Array.isArray(image.variant_ids)) {
      for (const vid of image.variant_ids) if (!byVariant.has(String(vid))) byVariant.set(String(vid), url);
    }
    if (image && typeof image === 'object' && url && image.alt) alts.push({ url, alt: String(image.alt) });
  }
  for (const media of product.media || []) {
    if (media?.media_type && media.media_type !== 'image') continue;
    const url = add(media?.src || media?.preview_image?.src);
    if (url) alts.push({ url, alt: String(media.alt || '') });
  }
  const optionNames = (product.options || []).map((option) => String(option?.name ?? option ?? ''));
  let colorAt = optionNames.findIndex((name) => COLOR_RE.test(name));
  const sizeAt = optionNames.findIndex((name) => SIZE_RE.test(name));
  if (colorAt < 0 && optionNames.length >= 2) colorAt = sizeAt === 0 ? 1 : 0;
  // Any option that is neither colour nor size (Style, Length, Material...) is kept under its own name.
  const extraAts = optionNames.map((_, i) => i).filter((i) => i !== colorAt && i !== sizeAt && optionNames[i]);
  const variantImages = {};
  const variants = (product.variants || []).map((variant) => {
    const values = [variant.option1, variant.option2, variant.option3].filter((value) => value != null && value !== '');
    const color = colorAt >= 0 ? String(values[colorAt] || '').trim() : '';
    const size = sizeAt >= 0 ? String(values[sizeAt] || '').trim() : '';
    let image = add(variant.featured_image) || (variant.image_id != null ? byId.get(String(variant.image_id)) || '' : '')
      || (variant.id != null ? byVariant.get(String(variant.id)) || '' : '');
    if (!image && color) image = alts.find((item) => item.alt.toLowerCase().includes(color.toLowerCase()))?.url || '';
    if (color && image && !variantImages[color]) variantImages[color] = image;
    const name = color && size ? `${color} / ${size}` : (color || size || variant.title || variant.name || '');
    return {
      name,
      sku: variant.sku || '',
      stock: variant.available === false ? 0 : null,
      price: priceOf(variant.price),
      options: {
        ...(color ? { Color: color } : {}),
        ...(size ? { Size: size } : {}),
        ...Object.fromEntries(extraAts.map((i) => [optionNames[i], String(values[i] || '').trim()]).filter(([, v]) => v)),
      },
      image,
    };
  });
  return {
    title: product.title || '',
    price: priceOf(product.variants?.[0]?.price),
    currency: '',
    images: gallery,
    variants,
    variant_images: variantImages,
    size_table: null,
    size_chart_image_url: '',
    category_hint: product.product_type || '',
  };
}
