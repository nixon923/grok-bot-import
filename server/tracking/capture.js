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

// Extract the best click ID from an order's journey, note_attributes, and landing_site.
// Returns { click_id_type, click_id, click_source, utm_source, utm_medium, utm_campaign }.
// Priority: customerJourneySummary > noteAttributes > landingSite.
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

  // 2. noteAttributes written by the cart snippet (Phase 2 theme snippet)
  const attrs = order?.noteAttributes || [];
  for (const type of CLICK_ID_PARAMS) {
    const attr = attrs.find((a) => a.name === `_${type}`);
    if (attr?.value?.trim()) {
      result.click_id_type = type;
      result.click_id = attr.value.trim();
      result.click_source = 'cart_attr';
      result.utm_source = attrs.find((a) => a.name === '_utm_source')?.value || '';
      result.utm_medium = attrs.find((a) => a.name === '_utm_medium')?.value || '';
      result.utm_campaign = attrs.find((a) => a.name === '_utm_campaign')?.value || '';
      return result;
    }
  }

  // 3. landingSite URL in the order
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
// We try to detect and normalize common formats.
export function hashPhone(phone) {
  if (!phone) return '';
  let normalized = String(phone).replace(/\s|-|\(|\)/g, '').trim();
  // Add + if missing but starts with country code digits
  if (!normalized.startsWith('+')) normalized = `+${normalized}`;
  return sha256(normalized);
}

// Normalize + hash a name part (first or last): lowercase, trim.
export function hashName(name) {
  if (!name) return '';
  return sha256(String(name).toLowerCase().trim());
}

// Build user_data_hash_json from order. Returns JSON string (no raw PII stored).
// consent: { ad_user_data: 'GRANTED'|'DENIED'|'UNSPECIFIED' }
export function buildUserDataHashes(order, consent) {
  if (!order) return '{}';
  if (consent?.ad_user_data === 'DENIED') return '{}';

  const customer = order.customer || {};
  const addr = customer.defaultAddress || order.billingAddress || {};

  const hashes = {};
  if (customer.email) hashes.email = hashEmail(customer.email);
  if (customer.phone) hashes.phone = hashPhone(customer.phone);
  if (customer.firstName) hashes.firstName = hashName(customer.firstName);
  if (customer.lastName) hashes.lastName = hashName(customer.lastName);
  if (addr.country) hashes.country = String(addr.country).toUpperCase().trim();
  if (addr.zip) hashes.postalCode = String(addr.zip).trim();

  return JSON.stringify(hashes);
}

// Determine consent signals for a given order + store market.
// Adler Bay (UK) defaults to DENIED; Adler House (US) defaults to UNSPECIFIED.
export function resolveConsent(order, market, pixelConsent = null) {
  // Pixel consent (Phase 2) overrides everything — it has explicit browser-side CMP state.
  if (pixelConsent) {
    return {
      ad_user_data: pixelConsent.ad_user_data || 'DENIED',
      ad_personalization: pixelConsent.ad_personalization || 'DENIED',
    };
  }

  // EEA/UK: default deny unless we have positive marketing consent.
  const isEea = market === 'UK' || market === 'DE' || market === 'EU';
  if (isEea) {
    const emailState = String(order?.customer?.emailMarketingConsent?.marketingState || '').toUpperCase();
    const smsState = String(order?.customer?.smsMarketingConsent?.marketingState || '').toUpperCase();
    const hasConsent = emailState === 'SUBSCRIBED' || smsState === 'SUBSCRIBED';
    return {
      ad_user_data: hasConsent ? 'GRANTED' : 'DENIED',
      ad_personalization: hasConsent ? 'GRANTED' : 'DENIED',
    };
  }

  // US: unspecified (Google treats as granted for non-EEA).
  const buyerAccepts = Boolean(order?.buyerAcceptsMarketing);
  return {
    ad_user_data: 'UNSPECIFIED',
    ad_personalization: buyerAccepts ? 'UNSPECIFIED' : 'UNSPECIFIED',
  };
}

// Net merchandise value for a Shopify order: subtotal after discounts, excl. tax + shipping.
// Returns { value, currency }.
export function orderNetValue(order) {
  const amount = order?.currentSubtotalPriceSet?.shopMoney?.amount
    ?? order?.subtotalPriceSet?.shopMoney?.amount
    ?? '0';
  const currency = order?.currentSubtotalPriceSet?.shopMoney?.currencyCode
    ?? order?.currencyCode
    ?? '';
  return { value: parseFloat(amount) || 0, currency };
}

// Net value after a refund for RESTATEMENT: original net minus refund subtotal.
export function orderRestatementValue(original, refund) {
  const refundAmount = refund?.refundLineItems?.nodes?.reduce((sum, line) => {
    return sum + parseFloat(line?.subtotalSet?.shopMoney?.amount || 0);
  }, 0) ?? 0;
  return Math.max(0, original - refundAmount);
}

// Is this order from the Online Store channel?
export function isOnlineStoreOrder(order) {
  if (!order) return false;
  if (order.test) return false;
  if (order.cancelledAt && order.financialStatus !== 'paid') return false;

  const channelName = String(
    order?.channelInformation?.channelDefinition?.channelName || '',
  ).toLowerCase();
  const sourceName = String(order?.sourceName || '').toLowerCase();

  // Online Store orders have channelName 'Online Store' or sourceName 'web' / ''
  if (channelName === 'online store') return true;
  if (channelName && channelName !== 'online store') return false; // POS, Shop app, etc.
  // Fall back to source_name when channelInformation isn't present
  return sourceName === 'web' || sourceName === '';
}
