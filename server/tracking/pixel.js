// Tracking pixel: browser-side click-ID capture for Shopify Customer Events.
// - GET  /pixel/moar-pixel.js?shop=<myshopifyDomain>  → serves the sandbox JS
// - POST /tracking/pixel                               → receives pixel events
// - mergePixelClick(db, store, order, capture)         → joins pixel data into order pipeline
import { getStoreByShopifyDomain } from '../db.js';
import { hashEmail, hashPhone } from './capture.js';

const NINETY_DAYS_MS = 90 * 86_400_000;

// ── Browser JS body ──────────────────────────────────────────────────────────
// Runs inside Shopify's Customer Events sandbox.
// Uses browser.localStorage / browser.cookie / analytics.subscribe (sandbox APIs).
// STORE_SLUG_PLACEHOLDER and SHOP_DOMAIN_PLACEHOLDER are replaced at serve time.
const PIXEL_JS_TEMPLATE = `
(function () {
  var CLICK_PARAMS = ['gclid', 'gbraid', 'wbraid'];
  var STORAGE_KEY = 'moar_click';
  var COOKIE_KEY = 'moar_click';
  var TTL = 90 * 86400 * 1000;
  var STORE_SLUG = 'STORE_SLUG_PLACEHOLDER';
  var POST_URL = 'https://moarbrands.com/tracking/pixel';

  var ctx = window.ctx;
  if (!ctx || !ctx.analytics) return;

  var analytics = ctx.analytics;
  var browser = ctx.browser;

  function parseParams(url) {
    if (!url) return {};
    var qs = (url.split('?').slice(1)).join('?');
    var result = {};
    try {
      new URLSearchParams(qs).forEach(function(v, k) { result[k] = v; });
    } catch (e) {}
    return result;
  }

  function readClick() {
    try {
      var raw = browser.localStorage.getItem(STORAGE_KEY);
      if (raw) return JSON.parse(raw);
    } catch (e) {}
    try {
      var val = browser.cookie.get(COOKIE_KEY);
      if (val) return JSON.parse(decodeURIComponent(val));
    } catch (e) {}
    return null;
  }

  function writeClick(data) {
    var str = JSON.stringify(data);
    try { browser.localStorage.setItem(STORAGE_KEY, str); } catch (e) {}
    try {
      var exp = new Date(Date.now() + TTL).toUTCString();
      browser.cookie.set({ name: COOKIE_KEY, value: encodeURIComponent(str), expires: exp, path: '/' });
    } catch (e) {}
  }

  function sha256hex(str) {
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(str))
      .then(function (buf) {
        return Array.from(new Uint8Array(buf))
          .map(function (b) { return b.toString(16).padStart(2, '0'); })
          .join('');
      });
  }

  function normalizePhone(phone) {
    if (!phone) return '';
    var n = phone.replace(/[\\s\\-().]/g, '');
    if (!n.startsWith('+')) {
      if (n.startsWith('07') || n.startsWith('01') || n.startsWith('02') || n.startsWith('03')) {
        n = '+44' + n.slice(1);
      } else if (n.startsWith('00')) {
        n = '+' + n.slice(2);
      } else {
        n = '+' + n;
      }
    }
    return n;
  }

  analytics.subscribe('page_viewed', function (event) {
    var url = event && event.context && event.context.document
      && event.context.document.location && event.context.document.location.href;
    if (!url) return;
    var params = parseParams(url);
    var clickType = '', clickId = '';
    for (var i = 0; i < CLICK_PARAMS.length; i++) {
      if (params[CLICK_PARAMS[i]]) {
        clickType = CLICK_PARAMS[i];
        clickId = params[CLICK_PARAMS[i]];
        break;
      }
    }
    if (!clickId) return;
    var now = Date.now();
    var existing = readClick();
    // Don't overwrite a valid, non-expired click with another click
    if (existing && existing.ts && (now - existing.ts) < TTL && existing.click_id) return;
    writeClick({
      click_type: clickType,
      click_id: clickId,
      utm_source: params.utm_source || '',
      utm_medium: params.utm_medium || '',
      utm_campaign: params.utm_campaign || '',
      utm_content: params.utm_content || '',
      utm_term: params.utm_term || '',
      ts: now,
    });
  });

  function postPixelEvent(eventName, event) {
    var stored = readClick();
    var data = event && event.data;
    var checkout = data && data.checkout;
    var order = data && data.order;

    var checkoutToken = (checkout && checkout.token) || (order && order.token) || '';
    var orderId = (order && order.id) ? String(order.id).replace(/\\D/g, '') : '';
    if (!checkoutToken && !orderId) return;

    var email = (checkout && checkout.email) || (order && order.email) || '';
    var phone = (checkout && checkout.phone)
      || (checkout && checkout.shippingAddress && checkout.shippingAddress.phone)
      || (order && order.shippingAddress && order.shippingAddress.phone)
      || '';

    var ua = '';
    try { ua = navigator.userAgent || ''; } catch (e) {}

    var consentAdUserData = 'UNSPECIFIED';
    var consentAdPersonalization = 'UNSPECIFIED';
    try {
      var cp = ctx.customerPrivacy;
      if (cp && typeof cp.getTrackingConsent === 'function') {
        var granted = cp.getTrackingConsent() === true;
        consentAdUserData = granted ? 'GRANTED' : 'DENIED';
        consentAdPersonalization = consentAdUserData;
      } else if (cp && cp.marketingAllowed !== undefined) {
        var ok = Boolean(cp.marketingAllowed);
        consentAdUserData = ok ? 'GRANTED' : 'DENIED';
        consentAdPersonalization = consentAdUserData;
      }
    } catch (e) {}

    var utms = stored ? {
      source: stored.utm_source || '',
      medium: stored.utm_medium || '',
      campaign: stored.utm_campaign || '',
      content: stored.utm_content || '',
      term: stored.utm_term || '',
    } : {};

    var shopDomain = '';
    try { shopDomain = ctx.init.data.shop.myshopifyDomain; } catch (e) {}

    Promise.all([
      email ? sha256hex(email.toLowerCase().trim()) : Promise.resolve(''),
      phone ? sha256hex(normalizePhone(phone)) : Promise.resolve(''),
    ]).then(function (hashes) {
      var body = {
        shop: shopDomain,
        store_slug: STORE_SLUG,
        event: eventName,
        checkout_token: checkoutToken,
        order_id: orderId,
        click_id_type: stored ? (stored.click_type || '') : '',
        click_id: stored ? (stored.click_id || '') : '',
        utm_json: JSON.stringify(utms),
        user_agent: ua,
        hashed_email: hashes[0],
        hashed_phone: hashes[1],
        consent_ad_user_data: consentAdUserData,
        consent_ad_personalization: consentAdPersonalization,
      };
      fetch(POST_URL, {
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }).catch(function () {});
    }).catch(function () {});
  }

  analytics.subscribe('checkout_completed', function (event) {
    postPixelEvent('checkout_completed', event);
  });

  analytics.subscribe('checkout_started', function (event) {
    postPixelEvent('checkout_started', event);
  });
})();
`.trim();

// Build the JS body for a specific store, with store_slug baked in.
export function buildPixelJs(storeSlug) {
  return PIXEL_JS_TEMPLATE
    .replace('STORE_SLUG_PLACEHOLDER', String(storeSlug || '').replace(/'/g, ''));
}

// ── Loader one-liner (paste this into Shopify Customer Events) ───────────────
export const PIXEL_LOADER_ONELINER =
  '!function(t,i,p){var o=p.createElement("script");o.async=!0;o.src="https://moarbrands.com/pixel/moar-pixel.js?shop="+t.init.data.shop.myshopifyDomain;p.head.append(o);i.ctx=t}(this,window,document);';

// ── CORS helpers ─────────────────────────────────────────────────────────────

function pixelAllowedOrigins(store) {
  const origins = new Set([
    'https://checkout.shopify.com',
    'https://shopify-pixel.shopifyapps.com',
  ]);
  if (store?.shopify_domain) origins.add(`https://${store.shopify_domain}`);
  if (store?.feed_domain) origins.add(`https://${store.feed_domain}`);
  return origins;
}

export function pixelCorsHeaders(store, requestOrigin) {
  const allowed = pixelAllowedOrigins(store);
  const origin = requestOrigin || '';
  if (!origin || allowed.has(origin)) {
    return { 'Access-Control-Allow-Origin': origin || '*' };
  }
  return null; // not allowed
}

// ── Endpoint handler ─────────────────────────────────────────────────────────
// Idempotent upsert: keyed by (store_slug, checkout_token) or (store_slug, order_id).
// Never overwrites a stored click_id with an empty one.

export function handlePixelPost(db, req, res, { pixelRateLimit, getStoreByDomain }) {
  const body = req.body || {};

  // Reject raw PII
  if ('email' in body || 'phone' in body) {
    return res.status(400).json({ error: 'Raw email/phone are not accepted. Send hashed_email and hashed_phone.' });
  }

  const shopDomain = String(body.shop || '').trim().toLowerCase().replace(/^https?:\/\//, '');
  const store = shopDomain ? getStoreByDomain(db, shopDomain) : null;
  if (!store) return res.status(404).json({ error: 'Unknown shop.' });

  const checkoutToken = String(body.checkout_token || '').trim();
  const orderId = String(body.order_id || '').replace(/\D/g, '');
  if (!checkoutToken && !orderId) {
    return res.status(400).json({ error: 'checkout_token or order_id is required.' });
  }

  // Rate limit per (store_slug, ip)
  const clientIp = req.ip || req.socket?.remoteAddress || '';
  if (!pixelRateLimit(`${store.slug}:${clientIp}`)) {
    return res.status(429).json({ error: 'Rate limit exceeded. Max 20 requests per 60 seconds.' });
  }

  // CORS
  const origin = req.headers.origin || '';
  const corsHeaders = pixelCorsHeaders(store, origin);
  if (origin && corsHeaders === null) {
    return res.status(403).json({ error: 'CORS: origin not allowed.' });
  }
  if (corsHeaders) {
    for (const [k, v] of Object.entries(corsHeaders)) res.set(k, v);
  }

  const clickId = String(body.click_id || '').trim();
  const clickIdType = String(body.click_id_type || '').trim();
  const hashedEmail = String(body.hashed_email || '').trim();
  const hashedPhone = String(body.hashed_phone || '').trim();
  const utmJson = String(body.utm_json || '{}').slice(0, 2000);
  const userAgent = String(body.user_agent || '').slice(0, 500);
  const consentAdUserData = String(body.consent_ad_user_data || '').trim();
  const consentAdPersonalization = String(body.consent_ad_personalization || '').trim();

  const now = new Date().toISOString();

  // Try to find existing row (by checkout_token first, then order_id)
  let existingRow = null;
  if (checkoutToken) {
    existingRow = db.prepare(
      `SELECT * FROM tracking_pixel_events WHERE store_slug = ? AND checkout_token = ?`,
    ).get(store.slug, checkoutToken);
  }
  if (!existingRow && orderId) {
    existingRow = db.prepare(
      `SELECT * FROM tracking_pixel_events WHERE store_slug = ? AND order_id = ?`,
    ).get(store.slug, orderId);
  }

  try {
    if (existingRow) {
      // Update: never wipe a stored click_id; fill in missing fields.
      const newClickId = existingRow.click_id || clickId;
      const newClickIdType = existingRow.click_id || clickId ? (existingRow.click_id ? existingRow.click_id_type : clickIdType) : '';
      const newOrderId = existingRow.order_id || orderId;
      const newCheckoutToken = existingRow.checkout_token || checkoutToken;
      const newEmail = existingRow.hashed_email || hashedEmail;
      const newPhone = existingRow.hashed_phone || hashedPhone;
      const newUtm = existingRow.utm_json && existingRow.utm_json !== '{}' ? existingRow.utm_json : utmJson;
      const newConsent = existingRow.consent_ad_user_data || consentAdUserData;
      const newConsentP = existingRow.consent_ad_personalization || consentAdPersonalization;

      db.prepare(
        `UPDATE tracking_pixel_events SET
           order_id = ?, checkout_token = ?,
           click_id_type = ?, click_id = ?,
           hashed_email = ?, hashed_phone = ?,
           utm_json = ?, user_agent = CASE WHEN user_agent = '' THEN ? ELSE user_agent END,
           consent_ad_user_data = ?, consent_ad_personalization = ?,
           received_at = ?
         WHERE id = ?`,
      ).run(
        newOrderId, newCheckoutToken,
        newClickIdType, newClickId,
        newEmail, newPhone,
        newUtm, userAgent,
        newConsent, newConsentP,
        now, existingRow.id,
      );
    } else {
      // Insert new row. If neither checkout_token nor order_id uniqueness applies,
      // just insert; the partial unique indexes handle duplicates.
      db.prepare(
        `INSERT INTO tracking_pixel_events
           (store_slug, order_id, checkout_token,
            click_ids_json, click_id_type, click_id,
            hashed_email, hashed_phone,
            utm_json, user_agent,
            consent_ad_user_data, consent_ad_personalization,
            received_at, joined_at)
         VALUES (?,?,?, '{}',?,?, ?,?, ?,?, ?,?, ?,?)`,
      ).run(
        store.slug, orderId, checkoutToken,
        clickIdType, clickId,
        hashedEmail, hashedPhone,
        utmJson, userAgent,
        consentAdUserData, consentAdPersonalization,
        now, '',
      );
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: String(err?.message || err) });
  }
}

// ── mergePixelClick ──────────────────────────────────────────────────────────
// Called from processOrderPaid / ingestBackfillOrder after captureFromOrder.
// Mutates capture in-place (sets click_id/type/source if pixel has one and journey doesn't).
// Returns { pixelRow, pixelConsent } or null if no pixel row found.
export function mergePixelClick(db, store, order, capture) {
  const orderId = String(order?.id || '').replace(/\D/g, '');
  const checkoutToken = String(order?.checkoutToken || '');

  // Find the pixel event row
  let pixelRow = null;
  if (orderId) {
    pixelRow = db.prepare(
      `SELECT * FROM tracking_pixel_events WHERE store_slug = ? AND order_id = ?`,
    ).get(store.slug, orderId);
  }
  if (!pixelRow && checkoutToken) {
    pixelRow = db.prepare(
      `SELECT * FROM tracking_pixel_events WHERE store_slug = ? AND checkout_token = ?`,
    ).get(store.slug, checkoutToken);
  }
  if (!pixelRow) return null;

  // Record the join
  const now = new Date().toISOString();
  db.prepare(`UPDATE tracking_pixel_events SET joined_at = ? WHERE id = ?`).run(now, pixelRow.id);
  // Also fill in order_id on the pixel row if it was keyed by checkout_token only
  if (orderId && !pixelRow.order_id) {
    try {
      db.prepare(`UPDATE tracking_pixel_events SET order_id = ? WHERE id = ?`).run(orderId, pixelRow.id);
    } catch { /* unique conflict if another row already has this order_id — ok */ }
  }

  const pixelConsent = pixelRow.consent_ad_user_data
    ? { ad_user_data: pixelRow.consent_ad_user_data, ad_personalization: pixelRow.consent_ad_personalization || pixelRow.consent_ad_user_data }
    : null;

  // If capture already has a click ID (from journey/cart_attr/landing_site) keep it.
  // Still return pixelRow so the caller can merge hashes + consent.
  if (capture.click_id) {
    return { pixelRow, pixelConsent };
  }

  // Try to use the pixel click ID.
  const pixelClickId = pixelRow.click_id || '';
  const pixelClickType = pixelRow.click_id_type || '';
  if (pixelClickId && pixelClickType) {
    // Respect 90-day expiry from when the pixel event was received.
    const receivedMs = new Date(pixelRow.received_at).getTime();
    if (!Number.isNaN(receivedMs) && (Date.now() - receivedMs) < NINETY_DAYS_MS) {
      capture.click_id = pixelClickId;
      capture.click_id_type = pixelClickType;
      capture.click_source = 'pixel';
    }
  }

  return { pixelRow, pixelConsent };
}

// Merge pixel hashes into an existing user_data_hash_json string.
// Never overwrites already-set server hashes; only fills missing ones.
export function mergePixelHashes(existingHashJson, pixelRow) {
  if (!pixelRow) return existingHashJson;
  let hashes;
  try { hashes = JSON.parse(existingHashJson || '{}'); } catch { hashes = {}; }
  if (!hashes.email && pixelRow.hashed_email) hashes.email = pixelRow.hashed_email;
  if (!hashes.phone && pixelRow.hashed_phone) hashes.phone = pixelRow.hashed_phone;
  return JSON.stringify(hashes);
}
