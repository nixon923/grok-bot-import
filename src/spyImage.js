/**
 * Returns a large (≥900px) https image src for Spy product cards and the quick modal.
 * Shared by Bulk, View, and the quick modal so all three use the same URL.
 *
 * Rules:
 *  - Prefer remote_image_url (original Shopify CDN URL, no width resize applied by displayImageUrl)
 *  - Fall back to image_url
 *  - Shopify CDN (cdn.shopify.com or /cdn/shop/): set width=900 and bump _NNNx / _NNNxMMM path suffixes
 *  - Non-Shopify: bump an existing width= param to 900 if present; otherwise leave intact
 *  - Never return /img?u= or /spy-img/ proxy paths — those bypass here because we always read the
 *    stored https original from remote_image_url / image_url in the product record
 */

function isShopifyCdn(parsed) {
  return (
    /(^|\.)cdn\.shopify\.com$/i.test(parsed.hostname) ||
    parsed.pathname.includes('/cdn/shop/')
  );
}

/**
 * Bump a Shopify CDN filename suffix like _100x.jpg or _480x480.jpg to _900x.jpg.
 * Leaves paths that don't contain a size suffix unchanged.
 */
function bumpShopifyPathSuffix(pathname) {
  return pathname.replace(/(_\d+x\d*)(\.[^./?]+)$/, '_900x$2');
}

/**
 * Returns the best large-image src for a Spy product object.
 * Safe to call with null / undefined (returns '').
 *
 * @param {{ remote_image_url?: string, image_url?: string } | null | undefined} product
 * @returns {string}
 */
export function spyCardImageSrc(product) {
  const raw = String((product && (product.remote_image_url || product.image_url)) || '').trim();
  if (!raw || !/^https?:\/\//i.test(raw)) return raw;
  try {
    const parsed = new URL(raw);
    if (isShopifyCdn(parsed)) {
      parsed.pathname = bumpShopifyPathSuffix(parsed.pathname);
      parsed.searchParams.set('width', '900');
      return parsed.toString();
    }
    // Non-Shopify: bump an existing width= param if present, otherwise return as-is
    if (parsed.searchParams.has('width')) {
      parsed.searchParams.set('width', '900');
      return parsed.toString();
    }
    return raw;
  } catch {
    return raw;
  }
}
