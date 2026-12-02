// Pure functions for extracting Google click IDs from Shopify order data
// and hashing PII for Enhanced Conversions. No I/O.
import { createHash } from 'node:crypto';

const CLICK_ID_PARAMS = ['gclid', 'gbraid', 'wbraid'];

// Parse click ID from a URL query string. Returns { type, id } or null.
export function parseClickIds(url) {
  if (!url) return null;
  let params;
  try {
    // Handle relative URLs like /?gclid=xxx
    const full = url.startsWith('http') ? url : `https://x.com${url.startsWith('/') ? '' : '/'}${url}`;
    params = new URL(full).searchParams;
  } catch {
    // Fall back to manual parse for malformed URLs
    const qs = String(url).split('?').slice(1).join('?');
    params = new URLSearchParams(qs);
  }
  for (const type of CLICK_ID_PARAMS) {
    const id = params.get(type);
    if (id && id.trim()) return { type, id: id.trim() };
  }
  return null;
}

// Extract the best click ID from an order's journey, customAttributes, and sourceName.
// Returns { click_id_type, click_id, click_source, utm_source, utm_medium, utm_campaign }.
// Priority: customerJourneySummary > customAttributes > sourceName.
export function captureFromOrder(order) {
  const result = {
    click_id_type: '',
    click_id: '',
    click_source: '',
    utm_source: '',
    utm_medium: '',
    utm_campaign: '',
  };

  // 1. customerJourneySummary (server-side, most reliable)
  const journey = order?.customerJourneySummary;
  for (const visit of [journey?.firstVisit, journey?.lastVisit]) {
    if (!visit) continue;
    const hit = parseClickIds(visit.landingPage);
    if (hit) {
      result.click_id_type = hit.type;
      result.click_id = hit.id;
      result.click_source = 'journey';
      const utm = visit.utmParameters || {};
      result.utm_source = utm.source || '';
      result.utm_medium = utm.medium || '';
      result.utm_campaign = utm.campaign || '';
      return result;
    }
  }

  // 2. customAttributes written by the cart snippet (Phase 2 theme snippet)
  const attrs = order?.customAttributes || order?.noteAttributes || [];
  for (const type of CLICK_ID_PARAMS) {
    const attr = attrs.find((a) => (a.key || a.name) === `_${type}`);
    if (attr?.value?.trim()) {
      result.click_id_type = type;
      result.click_id = attr.value.trim();
      result.click_source = 'cart_attr';
      result.utm_source = attrs.find((a) => (a.key || a.name) === '_utm_source')?.value || '';
      result.utm_medium = attrs.find((a) => (a.key || a.name) === '_utm_medium')?.value || '';
      result.utm_campaign = attrs.find((a) => (a.key || a.name) === '_utm_campaign')?.value || '';
      return result;
    }
  }

  // 3. landingSite URL in the order (legacy fallback)
  if (order?.landingSite) {
    const hit = parseClickIds(order.landingSite);
    if (hit) {
      result.click_id_type = hit.type;
      result.click_id = hit.id;
      result.click_source = 'landing_site';
      return result;
    }
  }

  return result; // no click ID found
}

// SHA-256 of a normalized string. Returns lowercase hex.
function sha256(value) {
  return createHash('sha256').update(String(value || '')).digest('hex');
}

// Normalize + hash email per Google's spec: lowercase, trim.
export function hashEmail(email) {
  if (!email) return '';
  return sha256(String(email).toLowerCase().trim());
}

// Normalize + hash phone per Google's spec: E.164 format required.
// Handles UK local format (07xxx -> +447xxx) and international 00xx prefix.
export function hashPhone(phone, storeCountry = '') {
  if (!phone) return '';
  let n = String(phone).replace(/[\s\-().]/g, '');
  // UK: 07xxx -> +447xxx, 0xxx -> +44xxx
  if (!n.startsWith('+')) {
    if ((storeCountry === 'GB' || storeCountry === 'UK') && n.startsWith('0')) {
      n = '+44' + n.slice(1);
    } else if (n.startsWith('00')) {
      n = '+' + n.slice(2);
    } else {
      n = '+' + n;
    }
  }
  return sha256(n);
}

// Normalize + hash a name part (first or last): lowercase, trim.
export function hashName(name) {
  if (!name) return '';
  return sha256(String(name).toLowerCase().trim());
}

// Build user_data_hash_json from order. Returns JSON string (no raw PII stored).
// consent: { ad_user_data: 'GRANTED'|'DENIED'|'UNSPECIFIED' }
// storeCountry: 'GB' | 'UK' | 'US' etc. for phone E.164 normalization.
export function buildUserDataHashes(order, consent, storeCountry = '') {
  if (!order) return '{}';
  if (consent?.ad_user_data === 'DENIED') return '{}';

  const customer = order.customer || {};
  const addr = customer.defaultAddress || order.billingAddress || {};

  const hashes = {};
  if (customer.email) hashes.email = hashEmail(customer.email);
  if (customer.phone) hashes.phone = hashPhone(customer.phone, storeCountry);
  if (customer.firstName) hashes.firstName = hashName(customer.firstName);
  if (customer.lastName) hashes.lastName = hashName(customer.lastName);
  if (addr.country) hashes.country = String(addr.country).toUpperCase().trim();
  if (addr.zip) hashes.postalCode = String(addr.zip).trim();

  return JSON.stringify(hashes);
}

// Determine consent signals for a given order + store market.
// Adler Bay (UK) defaults to DENIED; Adler House (US) defaults to UNSPECIFIED.
// For UK/EEA: only grant consent when pixelConsent explicitly sets it.
// Without pixel consent, always return DENIED for UK/EEA.
export function resolveConsent(order, market, pixelConsent = null) {
  // Pixel consent (Phase 2) overrides everything — it has explicit browser-side CMP state.
  if (pixelConsent) {
    return {
      ad_user_data: pixelConsent.ad_user_data || 'DENIED',
      ad_personalization: pixelConsent.ad_personalization || 'DENIED',
    };
  }

  // EEA/UK: default deny. Pixel consent required for GRANTED; email opt-in alone is NOT enough.
  const isEea = market === 'UK' || market === 'DE' || market === 'EU';
  if (isEea) {
    return {
      ad_user_data: 'DENIED',
      ad_personalization: 'DENIED',
    };
  }

  // US: unspecified (Google treats as granted for non-EEA).
  return {
    ad_user_data: 'UNSPECIFIED',
    ad_personalization: 'UNSPECIFIED',
  };
}

// Net merchandise value for a Shopify order: subtotal after discounts, excl. tax.
// When taxesIncluded the subtotal already bakes in tax; we back it out.
// Returns { value, currency }.
export function orderNetValue(order) {
  const subtotal  = parseFloat(order?.currentSubtotalPriceSet?.shopMoney?.amount
    ?? order?.subtotalPriceSet?.shopMoney?.amount
    ?? 0);
  const tax       = parseFloat(order?.currentTotalTaxSet?.shopMoney?.amount ?? 0);
  const taxesIncl = Boolean(order?.taxesIncluded);
  const value     = taxesIncl ? subtotal - tax : subtotal;
  const currency  = order?.currentSubtotalPriceSet?.shopMoney?.currencyCode
                 ?? order?.subtotalPriceSet?.shopMoney?.currencyCode
                 ?? order?.currencyCode ?? '';
  return { value: Math.max(0, value), currency };
}

// Restatement value: original net minus sum of all refunds so far.
// Back out only merchandise tax, not shipping tax.
export function orderRestatementValue(order, originalValue) {
  // Order.refunds is a list (not a connection), so no .nodes wrapper
  const refundList = Array.isArray(order?.refunds) ? order.refunds : (order?.refunds?.nodes ?? []);
  const taxesIncl = Boolean(order?.taxesIncluded);

  const totalRefunded = refundList.reduce((sum, refund) => {
    // Merchandise line items: back out tax when taxesIncluded
    const lines = refund?.refundLineItems?.nodes ?? [];
    const lineSum = lines.reduce((s, line) => {
      const sub = parseFloat(line?.subtotalSet?.shopMoney?.amount || 0);
      const tax = parseFloat(line?.totalTaxSet?.shopMoney?.amount || 0);
      return s + (taxesIncl ? sub - tax : sub);
    }, 0);
    // Do NOT deduct shipping refunds — only merchandise matters for conversion value
    return sum + lineSum;
  }, 0);

  return Math.max(0, originalValue - totalRefunded);
}

// Shopify GraphQL sets app.name to "Online Store" on genuine web checkout orders.
// channelInformation exists on some REST payloads but is not on Admin GraphQL Order (2026-10).
const ONLINE_STORE_NAMES = new Set(['online store', 'online store 2.0']);
const EXCLUDED_CHANNEL_OR_APP_NAMES = new Set([
  'shop',
  'pos',
  'point of sale',
  'draft orders',
  'draft order',
]);

// Why an order is not an Online Store sale, or null if it should be tracked.
// Reasons are log-safe (no PII): test_order, cancelled, excluded_channel:, excluded_app:, excluded_source:.
export function onlineStoreSkipReason(order) {
  if (!order) return 'no_order';
  if (order.test) return 'test_order';
  if (order.cancelledAt && order.displayFinancialStatus !== 'PAID') return 'cancelled';

  // Legacy / REST webhook payload — keep the short-circuit when present.
  const channelName = String(
    order?.channelInformation?.channelDefinition?.channelName || '',
  ).toLowerCase();
  if (channelName && EXCLUDED_CHANNEL_OR_APP_NAMES.has(channelName)) {
    return `excluded_channel:${channelName}`;
  }
  if (channelName && ONLINE_STORE_NAMES.has(channelName)) return null;
  if (channelName) return `excluded_channel:${channelName}`;

  const sourceName = String(order?.sourceName || '').toLowerCase();
  const appName = order?.app?.name ? String(order.app.name).toLowerCase() : '';

  if (appName && EXCLUDED_CHANNEL_OR_APP_NAMES.has(appName)) {
    return `excluded_app:${appName}`;
  }
  if (appName && ONLINE_STORE_NAMES.has(appName)) return null;
  if (sourceName === 'web' || sourceName === '') return null;
  if (appName) return `excluded_app:${appName}`;
  return `excluded_source:${sourceName || 'unknown'}`;
}

export function isOnlineStoreOrder(order) {
  return onlineStoreSkipReason(order) === null;
}
