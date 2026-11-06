const OFFER = /\/offer\/(\d+)/i;
const FAILURE_TTL_MS = 15 * 60 * 1000;

export function canonicalSupplierUrl(input) {
  let url;
  try {
    url = new URL(String(input || '').trim());
  } catch {
    throw new Error('supplier_url must be an http(s) URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('supplier_url must be an http(s) URL.');
  }
  url.hash = '';
  url.hostname = url.hostname.toLowerCase();
  const offer = url.pathname.match(OFFER);
  if (/(^|\.)1688\.com$/i.test(url.hostname) && offer) {
    return `https://detail.1688.com/offer/${offer[1]}.html`;
  }
  for (const key of [...url.searchParams.keys()]) {
    if (/^utm_/i.test(key) || key === 'spm' || key === 'scm') url.searchParams.delete(key);
  }
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString();
}

function decode(value) {
  return String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function metaContent(html, property) {
  const prop = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${prop}["']`, 'i'),
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match) return decode(match[1]);
  }
  return '';
}

function jsonString(html, key) {
  const match = html.match(new RegExp(`"${key}"\\s*:\\s*"([^"\\\\]{1,300})"`));
  return match ? decode(match[1]) : '';
}

function jsonNumber(html, key) {
  const match = html.match(new RegExp(`"${key}"\\s*:\\s*"?(\\d+(?:\\.\\d+)?)"?`));
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

export function extractSupplier(html) {
  const page = String(html || '');
  const rawTitle = metaContent(page, 'og:title')
    || jsonString(page, 'subject')
    || decode((page.match(/<title[^>]*>([^<]{1,300})<\/title>/i) || [])[1] || '');
  const title = rawTitle.replace(/\s*[-|–—]\s*1688.*$/i, '').slice(0, 300);
  const image = metaContent(page, 'og:image')
    || (page.match(/https?:\/\/[^"'\\\s>]+\.(?:jpg|jpeg|png|webp)/i) || [])[0]
    || '';
  const price = jsonNumber(page, 'price') ?? jsonNumber(page, 'offerPrice');
  return {
    title,
    image_url: /^https?:\/\//i.test(image) ? image.slice(0, 2000) : '',
    price_cny: price != null && price >= 0 && price <= 1_000_000 ? price : null,
  };
}

export async function resolveSupplier(db, supplierUrl, deps = {}) {
  const { getSupplierCache, saveSupplierCache } = deps.cacheApi;
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const canonical = canonicalSupplierUrl(supplierUrl);
  const cached = getSupplierCache(db, canonical);
  if (cached && (cached.ok || Date.now() - Date.parse(cached.fetched_at) < FAILURE_TTL_MS)) {
    return { ...cached, canonical, cache: 'hit' };
  }

  let status = 0;
  let error = '';
  let html = '';
  try {
    const response = await fetchImpl(canonical, {
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'User-Agent': 'MOAR-Import/0.1 (supplier cache)',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
    });
    status = response.status;
    html = (await response.text()).slice(0, 120_000);
    if (!response.ok) error = `Supplier page returned HTTP ${status}.`;
  } catch (err) {
    error = `Supplier fetch failed: ${String(err?.message || err).slice(0, 240)}`;
  }

  const extracted = extractSupplier(html);
  if (!error && !extracted.title) {
    error = 'Supplier page had no product title. Send keyword_title, or POST a structured candidate.';
  }
  const row = {
    url: canonical,
    ok: !error,
    status_code: status,
    error: error || '',
    title: extracted.title,
    image_url: extracted.image_url,
    price_cny: extracted.price_cny,
    excerpt: html.slice(0, 20_000),
  };
  saveSupplierCache(db, row);
  return { ...row, canonical, cache: 'miss' };
}
