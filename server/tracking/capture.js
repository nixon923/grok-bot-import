// Pure functions for extracting Google click IDs from Shopify order data
// and hashing PII for Enhanced Conversions. No I/O.
import { createHash } from 'node:crypto';

const CLICK_ID_PARAMS = ['gclid', 'gbraid', 'wbraid'];
const ALL_CLICK_PARAMS = ['gclid', 'gbraid', 'wbraid', 'fbclid'];
const NINETY_DAYS_MS = 90 * 86_400_000;
const FIVE_MIN_MS = 5 * 60_000;
const VALID_CLICK_RE = /^[A-Za-z0-9_-]+$/;

// ── GCL cookie parsing ───────────────────────────────────────────────────────
// Google stores click IDs in cookies like _gcl_aw with format:
//   GCL.<unixSeconds>.<clickId>  or  1.<unixSeconds>.<clickId>
// _gcl_aw may hold multiple ;-separated entries — return the newest ts.
// Returns { id, ts } or null on garbage.
export function parseGclCookie(value) {
  if (!value || typeof value !== 'string') return null;
  const entries = value.split(';').map(s => s.trim()).filter(Boolean);
  let best = null;
  for (const entry of entries) {
    const parts = entry.split('.');
    // Expect prefix.timestamp.id  (prefix = 'GCL' or '1' or similar)
    if (parts.length < 3) continue;
    const tsStr = parts[1];
    const id = parts.slice(2).join('.'); // id may contain dots
    const ts = Number(tsStr);
    if (!Number.isFinite(ts) || ts <= 0 || !id) continue;
    // ts is in seconds; convert to ms
    const tsMs = ts * 1000;
    if (!best || tsMs > best.ts) {
      best = { id, ts: tsMs };
    }
  }
  return best;
}

// Map cookie name → click ID type.
// _gcl_aw/_gcl_dc → gclid; _gcl_gb → gbraid; _gcl_ag/_gcl_wb → wbraid (best effort).
export function gclCookieType(cookieName) {
  const n = String(cookieName || '').toLowerCase();
  if (n === '_gcl_aw' || n === '_gcl_dc' || n.startsWith('_gcl_aw')) return 'gclid';
  if (n === '_gcl_gb') return 'gbraid';
  if (n === '_gcl_ag' || n === '_gcl_wb') return 'wbraid';
  return null;
}

// Validate a click ID: length 20–200, URL-safe chars only.
export function isValidClickId(id) {
  if (!id || typeof id !== 'string') return false;
  return id.length >= 20 && id.length <= 200 && VALID_CLICK_RE.test(id);
}

// ── Candidate model ──────────────────────────────────────────────────────────
// Every source yields { type, id, ts (ms, 0 if unknown), source }.
// Source tie-priority (higher = preferred when ts ties):
const SOURCE_PRIORITY = {
  cart_attr: 7,
  pixel_order: 6,
  pixel_cookie: 5,
  pixel_client: 4,
  journey: 3,
  landing_site: 2,
  pixel_email: 1,
};
// Type priority: gclid > wbraid > gbraid
const TYPE_PRIORITY = { gclid: 3, wbraid: 2, gbraid: 1 };

// Pick the best click from candidates.
// Drop candidates older than 90 days vs orderTimeMs, newer than orderTimeMs + 5min, or malformed.
// Choose latest ts (last paid click); unknown-ts candidates rank below any dated one.
// On tie: prefer gclid > wbraid > gbraid, then source priority.
// Returns { click_id_type, click_id, click_ts, click_source, sources_agreeing, first_click_id, first_click_ts } or nulls.
export function pickBestClick(candidates, orderTimeMs, now = Date.now(), { validateLength = true } = {}) {
  if (!candidates?.length) return emptyPickResult();

  const valid = [];
  const diag = { invalid_click_id: 0 };

  for (const c of candidates) {
    if (!c?.id || !c?.type) continue;
    if (validateLength && !isValidClickId(c.id)) { diag.invalid_click_id++; continue; }
    // Drop if older than 90 days relative to order time
    if (c.ts > 0 && orderTimeMs && (orderTimeMs - c.ts) > NINETY_DAYS_MS) continue;
    // Drop if click is after the order + 5min clock skew
    if (c.ts > 0 && orderTimeMs && c.ts > orderTimeMs + FIVE_MIN_MS) continue;
    valid.push(c);
  }

  if (!valid.length) return { ...emptyPickResult(), diag };

  // Sort: latest ts first (unknown=0 ranks last), then type priority, then source priority
  valid.sort((a, b) => {
    // Dated vs undated
    const aHasTs = a.ts > 0 ? 1 : 0;
    const bHasTs = b.ts > 0 ? 1 : 0;
    if (aHasTs !== bHasTs) return bHasTs - aHasTs; // dated first
    // Both dated: latest wins
    if (aHasTs && bHasTs && a.ts !== b.ts) return b.ts - a.ts;
    // Type priority
    const aPri = TYPE_PRIORITY[a.type] || 0;
    const bPri = TYPE_PRIORITY[b.type] || 0;
    if (aPri !== bPri) return bPri - aPri;
    // Source priority
    return (SOURCE_PRIORITY[b.source] || 0) - (SOURCE_PRIORITY[a.source] || 0);
  });

  const best = valid[0];
  // Find first (earliest) click for diagnostics
  const dated = valid.filter(c => c.ts > 0);
  const first = dated.length ? dated[dated.length - 1] : best;
  // Sources that agree with the best click ID
  const agreeing = [...new Set(valid.filter(c => c.id === best.id).map(c => c.source))];

  return {
    click_id_type: best.type,
    click_id: best.id,
    click_ts: best.ts || 0,
    click_source: best.source,
    sources_agreeing: agreeing,
    first_click_id: first.id !== best.id ? first.id : '',
    first_click_ts: first.id !== best.id ? (first.ts || 0) : 0,
    diag,
  };
}

function emptyPickResult() {
  return {
    click_id_type: '', click_id: '', click_ts: 0, click_source: '',
    sources_agreeing: [], first_click_id: '', first_click_ts: 0, diag: {},
  };
}

// ── UTM / paid-likely detection ──────────────────────────────────────────────
// Returns true when signals indicate a paid click (not just organic/free listing).
export function isPaidLikely(order, capture, landingParams = '') {
  const utm = capture || {};
  const medium = String(utm.utm_medium || '').toLowerCase();
  if (['cpc', 'paid', 'ppc'].includes(medium)) return true;
  const source = String(utm.utm_source || '').toLowerCase();
  if (source === 'google' && capture?.click_id_type === 'gclid') return true;
  // Landing params (names only)
  const params = String(landingParams || '').toLowerCase();
  if (/\bgclid\b/.test(params) || /\bgbraid\b/.test(params) || /\bwbraid\b/.test(params) || /\bgad_source\b/.test(params)) return true;
  // Referrer host
  const ref = String(order?.referringSite || order?.referringHost || '').toLowerCase();
  if (ref.includes('googleads.g.doubleclick.net') || ref.includes('googleadservices.com')) return true;
  // srsltid alone = free listing = NOT paid
  if (/\bsrsltid\b/.test(params) && !/\bgclid\b/.test(params)) return false;
  return false;
}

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

// Build candidates from order data (journey, cart attrs, landing site, referring site).
// Returns an array of { type, id, ts (ms), source }.
export function buildOrderCandidates(order) {
  const candidates = [];

  // 1. customerJourneySummary — lastVisit then firstVisit
  const journey = order?.customerJourneySummary;
  for (const visit of [journey?.lastVisit, journey?.firstVisit]) {
    if (!visit) continue;
    const hit = parseClickIds(visit.landingPage);
    if (hit) {
      const ts = visit.occurredAt ? new Date(visit.occurredAt).getTime() : 0;
      candidates.push({ type: hit.type, id: hit.id, ts: Number.isNaN(ts) ? 0 : ts, source: 'journey' });
    }
  }

  // 2. customAttributes / noteAttributes (cart snippet writes _gclid, _gbraid, _wbraid, also __gclid, plain gclid)
  const attrs = [
    ...(order?.customAttributes || []),
    ...(order?.noteAttributes || []),
  ];
  for (const type of CLICK_ID_PARAMS) {
    // Check _gclid, __gclid, and plain gclid (and similar for braids)
    for (const prefix of [`_${type}`, `__${type}`, type]) {
      const attr = attrs.find((a) => (a.key || a.name) === prefix);
      if (attr?.value?.trim()) {
        // Read _moar_click_ts if present (ms or seconds → normalise)
        let ts = 0;
        const tsAttr = attrs.find((a) => (a.key || a.name) === '_moar_click_ts');
        if (tsAttr?.value) {
          let raw = Number(tsAttr.value);
          if (Number.isFinite(raw) && raw > 0) {
            // If < 1e12, it's seconds; otherwise ms
            if (raw < 1e12) raw *= 1000;
            ts = raw;
          }
        }
        candidates.push({ type, id: attr.value.trim(), ts, source: 'cart_attr' });
        break; // first matching prefix wins for this type
      }
    }
  }

  // 3. landingSite URL (webhook REST payload)
  if (order?.landingSite) {
    const hit = parseClickIds(order.landingSite);
    if (hit) {
      candidates.push({ type: hit.type, id: hit.id, ts: 0, source: 'landing_site' });
    }
  }

  // 4. referringSite (sometimes carries a gclid in URL)
  if (order?.referringSite) {
    const hit = parseClickIds(order.referringSite);
    if (hit) {
      candidates.push({ type: hit.type, id: hit.id, ts: 0, source: 'landing_site' });
    }
  }

  // 5. fbclid from cart attributes (R68)
  const fbclidAttr = attrs.find((a) => (a.key || a.name) === '_fbclid');
  if (fbclidAttr?.value?.trim()) {
    let fbTs = 0;
    const fbTsAttr = attrs.find((a) => (a.key || a.name) === '_fbclid_ts');
    if (fbTsAttr?.value) {
      let raw = Number(fbTsAttr.value);
      if (Number.isFinite(raw) && raw > 0) {
        if (raw < 1e12) raw *= 1000;
        fbTs = raw;
      }
    }
    candidates.push({ type: 'fbclid', id: fbclidAttr.value.trim(), ts: fbTs, source: 'cart_attr' });
  }

  return candidates;
}

// Extract UTM params from order data (journey or cart attrs).
function extractUtm(order) {
  const journey = order?.customerJourneySummary;
  for (const visit of [journey?.lastVisit, journey?.firstVisit]) {
    if (!visit) continue;
    const utm = visit.utmParameters || {};
    if (utm.source || utm.medium || utm.campaign) {
      return { utm_source: utm.source || '', utm_medium: utm.medium || '', utm_campaign: utm.campaign || '' };
    }
  }
  const attrs = [...(order?.customAttributes || []), ...(order?.noteAttributes || [])];
  return {
    utm_source: attrs.find((a) => (a.key || a.name) === '_utm_source')?.value || '',
    utm_medium: attrs.find((a) => (a.key || a.name) === '_utm_medium')?.value || '',
    utm_campaign: attrs.find((a) => (a.key || a.name) === '_utm_campaign')?.value || '',
  };
}

// Extract the best click ID from an order's journey, customAttributes, and sourceName.
// Returns { click_id_type, click_id, click_source, utm_source, utm_medium, utm_campaign }.
// Implemented on top of the candidate model: journey → cart_attr → landing_site → none.
export function captureFromOrder(order) {
  const candidates = buildOrderCandidates(order);
  const orderTime = order?.processedAt ? new Date(order.processedAt).getTime() : Date.now();
  const pick = pickBestClick(candidates, orderTime, Date.now(), { validateLength: false });
  const utm = extractUtm(order);

  return {
    click_id_type: pick.click_id_type,
    click_id: pick.click_id,
    click_source: pick.click_source,
    click_ts: pick.click_ts,
    sources_agreeing: pick.sources_agreeing,
    first_click_id: pick.first_click_id,
    first_click_ts: pick.first_click_ts,
    utm_source: utm.utm_source,
    utm_medium: utm.utm_medium,
    utm_campaign: utm.utm_campaign,
  };
}

// SHA-256 of a normalized string. Returns lowercase hex.
function sha256(value) {
  return createHash('sha256').update(String(value || '')).digest('hex');
}

// Normalize + hash email per Google's spec: lowercase, trim.
// Gmail/googlemail: strip dots and +suffix before @.
export function hashEmail(email) {
  if (!email) return '';
  let e = String(email).toLowerCase().trim();
  const atIdx = e.indexOf('@');
  if (atIdx > 0) {
    let local = e.slice(0, atIdx);
    const domain = e.slice(atIdx + 1);
    if (domain === 'gmail.com' || domain === 'googlemail.com') {
      // Strip +suffix
      const plusIdx = local.indexOf('+');
      if (plusIdx >= 0) local = local.slice(0, plusIdx);
      // Strip dots
      local = local.replace(/\./g, '');
      e = local + '@gmail.com'; // normalize googlemail → gmail
    }
  }
  return sha256(e);
}

// Normalize + hash phone per Google's spec: E.164 format required.
// Handles UK local format (07xxx -> +447xxx), "+44 (0)7xxx", international 00xx prefix and
// (R100) US 10-digit numbers without the country code.
export function normalizePhoneE164(phone, storeCountry = '') {
  if (!phone) return '';
  const raw = String(phone).trim();
  const intl = raw.startsWith('+') || raw.startsWith('00');
  let d = raw.replace(/\D/g, '');
  if (!d) return '';
  if (raw.startsWith('00')) d = d.slice(2);
  const cc = String(storeCountry || '').toUpperCase();
  if (!intl) {
    if ((cc === 'GB' || cc === 'UK') && d.startsWith('0')) d = '44' + d.slice(1);
    else if (cc === 'US' && d.length === 10) d = '1' + d;
  }
  if (d.startsWith('440')) d = '44' + d.slice(3); // "+44 (0)7…"
  return '+' + d;
}
export function hashPhone(phone, storeCountry = '') {
  const n = normalizePhoneE164(phone, storeCountry);
  return n ? sha256(n) : '';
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
  // R100: guest checkouts have no customer record — fall back to the order's own email / phone.
  const email = customer.email || order.email || order.webhookEmail || '';
  const phone = customer.phone || order.phone || order.webhookPhone
    || order.shippingAddress?.phone || order.billingAddress?.phone || '';
  if (email) hashes.email = hashEmail(email);
  if (phone) hashes.phone = hashPhone(phone, storeCountry);
  if (customer.firstName) hashes.firstName = hashName(customer.firstName);
  if (customer.lastName) hashes.lastName = hashName(customer.lastName);
  if (addr.country) hashes.country = String(addr.country).toUpperCase().trim();
  // R84: ISO 3166-1 alpha-2 for Google address_info (country name is not accepted).
  const cc = String(addr.countryCodeV2 || addr.countryCode || addr.country_code || '').toUpperCase().trim();
  if (/^[A-Z]{2}$/.test(cc)) hashes.countryCode = cc;
  else if (/^[A-Z]{2}$/.test(hashes.country || '')) hashes.countryCode = hashes.country;
  if (addr.zip) hashes.postalCode = String(addr.zip).trim();

  return JSON.stringify(hashes);
}

// ── R100: the shopper's real cookie choice ─────────────────────────────────
// granted (marketing allowed), declined (shopper chose no, or opted out of sale / GPC),
// unanswered (banner never answered), '' (unknown / not applicable).
export const CONSENT_DECISIONS = ['granted', 'declined', 'unanswered'];
export function normalizeConsentDecision(v) {
  const d = String(v || '').trim().toLowerCase();
  return CONSENT_DECISIONS.includes(d) ? d : '';
}

function yesNo(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (s === 'yes' || s === '1' || s === 'true' || s === 'granted') return 'yes';
  if (s === 'no' || s === '0' || s === 'false' || s === 'denied') return 'no';
  return '';
}

// Theme snippet cart attribute `_moar_consent`: "m=yes,a=no,p=,s=" (Shopify's
// currentVisitorConsent(): yes / no / '' = not answered). Returns { decision, sale } or null.
export function parseConsentAttr(value) {
  if (!value) return null;
  const out = {};
  for (const part of String(value).split(/[,;|]/)) {
    const [k, v] = part.split(/[=:]/);
    if (k) out[k.trim().toLowerCase()] = yesNo(v);
  }
  if (!('m' in out) && !('s' in out)) return null;
  if (out.s === 'no') return { decision: 'declined', sale: 'no' };
  if (out.m === 'yes') return { decision: 'granted', sale: out.s || '' };
  if (out.m === 'no') return { decision: 'declined', sale: out.s || '' };
  return { decision: 'unanswered', sale: out.s || '' };
}

function orderAttr(order, key) {
  const attrs = [...(order?.customAttributes || []), ...(order?.noteAttributes || [])];
  return attrs.find((a) => (a.key || a.name) === key)?.value || '';
}

/**
 * R100: the consent choice for an order from the pixel row and the snippet's cart attribute.
 * An explicit choice (granted / declined) beats unanswered; an opt-out of sale always declines.
 * Old pixel rows (no consent_decision) cannot tell "declined" from "unanswered": marketing
 * allowed → granted, otherwise unanswered (no explicit decline recorded).
 * Returns { decision, source }.
 */
export function orderConsentChoice(order, pixelRow = null) {
  const p = pixelRow || {};
  const attr = parseConsentAttr(orderAttr(order, '_moar_consent'));
  if (String(p.consent_sale_of_data || '') === '0') return { decision: 'declined', source: 'sale_of_data' };
  if (attr?.sale === 'no') return { decision: 'declined', source: 'cart_attr' };
  const pd = normalizeConsentDecision(p.consent_decision);
  if (pd === 'granted' || pd === 'declined') return { decision: pd, source: p.consent_source || 'pixel' };
  if (attr && attr.decision !== 'unanswered') return { decision: attr.decision, source: 'cart_attr' };
  if (p.consent_ad_user_data === 'GRANTED' || p.consent_marketing === '1') return { decision: 'granted', source: 'legacy_pixel' };
  if (pd === 'unanswered') return { decision: 'unanswered', source: p.consent_source || 'pixel' };
  if (attr) return { decision: 'unanswered', source: 'cart_attr' };
  if (pixelRow) return { decision: 'unanswered', source: 'legacy_pixel' };
  return { decision: '', source: '' };
}

// Determine consent signals for a given order + store market.
// Returns { ad_user_data, ad_personalization, consent_basis, decision, decision_source }.
// consent_basis: 'pixel_marketing' | 'cart_consent' | 'gcl_cookie' | 'market_default' | 'none'
// Fix: only treat pixel consent as authoritative when it is explicitly GRANTED or DENIED
// (not the truthy string 'UNSPECIFIED' — that is "unknown", not "granted").
// R100: opts.decision (from orderConsentChoice) — an explicit decline always denies, a
// granted choice (marketing allowed, analytics not needed) always grants.
export function resolveConsent(order, market, pixelConsent = null, { cookieSeen = '', decision = '', decisionSource = '' } = {}) {
  const isEea = market === 'UK' || market === 'DE' || market === 'EU';
  const dec = normalizeConsentDecision(decision);
  const out = (ad_user_data, ad_personalization, consent_basis, d) => ({
    ad_user_data, ad_personalization, consent_basis, decision: d, decision_source: d ? decisionSource : '',
  });

  if (dec === 'declined') return out('DENIED', 'DENIED', 'none', 'declined');
  if (dec === 'granted') return out('GRANTED', 'GRANTED', decisionSource === 'cart_attr' ? 'cart_consent' : 'pixel_marketing', 'granted');

  // 1. Pixel marketingAllowed = true → GRANTED (consent_basis: pixel_marketing)
  if (pixelConsent) {
    const aud = pixelConsent.ad_user_data;
    const ap = pixelConsent.ad_personalization;
    // Only treat as authoritative when explicitly GRANTED or DENIED — not 'UNSPECIFIED'
    if (aud === 'GRANTED') {
      return out('GRANTED', ap === 'GRANTED' ? 'GRANTED' : 'DENIED', 'pixel_marketing', 'granted');
    }
    if (aud === 'DENIED') {
      // Old pixel: DENIED may mean "declined" or "banner not answered" (R100: unanswered).
      return out('DENIED', 'DENIED', 'none', dec || (isEea ? 'unanswered' : ''));
    }
    // 'UNSPECIFIED' from pixel falls through to cookie/market check
  }

  // 2. GCL cookie seen by pixel (_gcl_aw, _gcl_gb, _gcl_dc → Google only writes these when
  //    ad_storage consent is granted) → treat as GRANTED
  if (cookieSeen) {
    const cookies = String(cookieSeen).toLowerCase();
    if (cookies.includes('_gcl_aw') || cookies.includes('_gcl_gb') || cookies.includes('_gcl_dc')) {
      return out('GRANTED', 'GRANTED', 'gcl_cookie', 'granted');
    }
  }

  // 3. Market-based default
  if (isEea) {
    // UK/EU: default DENIED when no evidence
    return out('DENIED', 'DENIED', 'none', dec || 'unanswered');
  }

  // US: unspecified (Google treats as granted for non-EEA).
  return out('UNSPECIFIED', 'UNSPECIFIED', 'market_default', dec);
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

// R84: does the order itself carry a Google ad signal? Pure (no DB).
// Any gclid/gbraid/wbraid (attributes `_gclid`/`_gbraid`/`_wbraid`, plain keys, journey,
// landing site) or Google paid params (utm_source=google + cpc|paid|shopping, gad_source).
export function hasOrderGoogleSignal(order) {
  if (!order) return false;
  if (buildOrderCandidates(order).some((c) => CLICK_ID_PARAMS.includes(c.type) && c.id)) return true;
  return Boolean(orderGoogleParamEvidence(order));
}

const GOOGLE_PAID_EVIDENCE_MEDIUMS = new Set(['cpc', 'paid', 'shopping']);

// Strong Google params on the order (journey / attributes / landing site). Pure.
// Returns 'utm_google_paid' | 'gad_source' | null.
export function orderGoogleParamEvidence(order) {
  if (!order) return null;
  const pairs = [];
  const journey = order.customerJourneySummary;
  for (const visit of [journey?.lastVisit, journey?.firstVisit]) {
    if (!visit) continue;
    const u = visit.utmParameters || {};
    pairs.push({ source: u.source, medium: u.medium });
    pairs.push(urlParamsOf(visit.landingPage));
  }
  const attrs = [...(order.customAttributes || []), ...(order.noteAttributes || [])];
  const attr = (k) => attrs.find((a) => (a.key || a.name) === k)?.value || '';
  pairs.push({ source: attr('_utm_source'), medium: attr('_utm_medium'), gad_source: attr('_gad_source') });
  pairs.push(urlParamsOf(order.landingSite));
  for (const p of pairs) {
    if (!p) continue;
    const src = String(p.source || '').toLowerCase().trim();
    const med = String(p.medium || '').toLowerCase().trim();
    if (src === 'google' && GOOGLE_PAID_EVIDENCE_MEDIUMS.has(med)) return 'utm_google_paid';
  }
  for (const p of pairs) {
    if (p && String(p.gad_source || '').trim()) return 'gad_source';
  }
  return null;
}

function urlParamsOf(url) {
  if (!url) return null;
  let params;
  try {
    const full = String(url).startsWith('http') ? String(url) : `https://x.com${String(url).startsWith('/') ? '' : '/'}${url}`;
    params = new URL(full).searchParams;
  } catch {
    params = new URLSearchParams(String(url).split('?').slice(1).join('?'));
  }
  return { source: params.get('utm_source') || '', medium: params.get('utm_medium') || '', gad_source: params.get('gad_source') || '' };
}

const SHOP_APP_NAMES = new Set(['shop']);

// Why an order is not an Online Store sale, or null if it should be tracked.
// Reasons are log-safe (no PII): test_order, cancelled, excluded_channel:, excluded_app:, excluded_source:.
// R84: opts.allowShopWithGoogle — Shop-app orders are kept when the order carries a Google
// click ID / paid params, or when opts.googleEvidence is true (DB evidence found by the caller).
// POS and draft orders stay excluded. Meta CAPI / attribution call it without opts (unchanged).
export function onlineStoreSkipReason(order, opts = {}) {
  const reason = baseSkipReason(order);
  if (reason && opts.allowShopWithGoogle && isShopAppReason(reason)) {
    if (opts.googleEvidence || hasOrderGoogleSignal(order)) return null;
  }
  return reason;
}

// 'excluded_app:shop' / 'excluded_channel:shop'
export function isShopAppReason(reason) {
  const m = /^excluded_(?:app|channel):(.*)$/.exec(String(reason || ''));
  return Boolean(m && SHOP_APP_NAMES.has(m[1]));
}

function baseSkipReason(order) {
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

// R57: Extract cart items for Google Ads cart_data.
// Returns array of { product_id, variant_id, sku, quantity, unit_price }.
// unit_price = (discountedTotal − taxLines if taxesIncluded) / quantity, rounded 2.
export function extractCartItems(order) {
  const taxesIncl = Boolean(order?.taxesIncluded);
  const nodes = order?.lineItems?.nodes ?? [];
  const items = [];
  for (const line of nodes) {
    const productId = String(line?.product?.legacyResourceId || '');
    const variantId = String(line?.variant?.legacyResourceId || '');
    const sku = String(line?.sku || '');
    const quantity = parseInt(line?.quantity, 10) || 0;
    if (!productId || quantity <= 0) continue;
    const discountedTotal = parseFloat(line?.discountedTotalSet?.shopMoney?.amount || 0);
    let taxAmount = 0;
    if (taxesIncl && Array.isArray(line?.taxLines)) {
      taxAmount = line.taxLines.reduce((s, t) => s + parseFloat(t?.priceSet?.shopMoney?.amount || 0), 0);
    }
    const unitPrice = Math.round(((discountedTotal - taxAmount) / quantity) * 100) / 100;
    items.push({ product_id: productId, variant_id: variantId, sku, quantity, unit_price: unitPrice });
  }
  return items;
}

// R57: Determine new_customer from customer.numberOfOrders.
// Returns 1 (new), 0 (returning), or null (unknown).
export function extractNewCustomer(order) {
  const numOrders = order?.customer?.numberOfOrders;
  if (numOrders == null || numOrders === '' || numOrders === undefined) return null;
  const n = parseInt(numOrders, 10);
  if (!Number.isFinite(n)) return null;
  // This order is already counted in numberOfOrders
  return n <= 1 ? 1 : 0;
}
