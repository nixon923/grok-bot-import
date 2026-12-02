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
// MOAR Tracking — paste this entire script into a Shopify Customer events custom pixel.
// Shopify only detects subscriptions that appear in the pasted code (no external loader).
const POST_URL = 'https://moarbrands.com/tracking/pixel';
const STORAGE_KEY = 'moar_click';
const TTL = 90 * 86400 * 1000;
const CLICK_PARAMS = ['gclid', 'gbraid', 'wbraid'];

function hrefOf(event) {
  try { return event.context.document.location.href || ''; } catch (e) { return ''; }
}

function parseParams(url) {
  var qs = String(url || '').split('?').slice(1).join('?');
  var out = {};
  try { new URLSearchParams(qs).forEach(function (v, k) { out[k] = v; }); } catch (e) {}
  return out;
}

async function readClick() {
  try {
    var raw = await browser.localStorage.getItem(STORAGE_KEY);
    if (raw) return JSON.parse(raw);
  } catch (e) {}
  return null;
}

async function writeClick(data) {
  try { await browser.localStorage.setItem(STORAGE_KEY, JSON.stringify(data)); } catch (e) {}
}

async function sha256hex(str) {
  var buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
}

function normalizePhone(phone) {
  if (!phone) return '';
  var n = String(phone).replace(/[\\s\\-().]/g, '');
  if (!n.startsWith('+')) {
    if (n.startsWith('07') || n.startsWith('01') || n.startsWith('02') || n.startsWith('03')) n = '+44' + n.slice(1);
    else if (n.startsWith('00')) n = '+' + n.slice(2);
    else n = '+' + n;
  }
  return n;
}

async function captureFromPage(event) {
  var params = parseParams(hrefOf(event));
  var click_type = '', click_id = '';
  for (var i = 0; i < CLICK_PARAMS.length; i++) {
    if (params[CLICK_PARAMS[i]]) { click_type = CLICK_PARAMS[i]; click_id = params[CLICK_PARAMS[i]]; break; }
  }
  var now = Date.now();
  var existing = await readClick();
  if (existing && existing.ts && (now - existing.ts) < TTL && existing.click_id && !click_id) return existing;
  if (!click_id) return existing;
  var data = {
    click_type: click_type,
    click_id: click_id,
    utm_source: params.utm_source || '',
    utm_medium: params.utm_medium || '',
    utm_campaign: params.utm_campaign || '',
    utm_content: params.utm_content || '',
    utm_term: params.utm_term || '',
    ts: now,
  };
  await writeClick(data);
  return data;
}

async function postEvent(eventName, event, stored) {
  var shop = '';
  try { shop = init.data.shop.myshopifyDomain; } catch (e) {}
  var data = event && event.data;
  var checkout = data && data.checkout;
  var order = data && data.order;
  var checkout_token = (checkout && checkout.token) || (order && order.token) || '';
  var order_id = (order && order.id) ? String(order.id).replace(/\\D/g, '') : '';
  var email = (checkout && checkout.email) || (order && order.email) || '';
  var phone = (checkout && checkout.phone)
    || (checkout && checkout.shippingAddress && checkout.shippingAddress.phone)
    || (order && order.shippingAddress && order.shippingAddress.phone)
    || '';
  var consent_ad_user_data = 'UNSPECIFIED';
  var consent_ad_personalization = 'UNSPECIFIED';
  try {
    if (typeof customerPrivacy !== 'undefined' && customerPrivacy && typeof customerPrivacy.getTrackingConsent === 'function') {
      var granted = customerPrivacy.getTrackingConsent() === true;
      consent_ad_user_data = granted ? 'GRANTED' : 'DENIED';
      consent_ad_personalization = consent_ad_user_data;
    }
  } catch (e) {}
  var hashed_email = email ? await sha256hex(email.toLowerCase().trim()) : '';
  var hashed_phone = phone ? await sha256hex(normalizePhone(phone)) : '';
  fetch(POST_URL, {
    method: 'POST',
    keepalive: true,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      shop: shop,
      event: eventName,
      checkout_token: checkout_token,
      order_id: order_id,
      click_id_type: stored ? (stored.click_type || '') : '',
      click_id: stored ? (stored.click_id || '') : '',
      utm_json: JSON.stringify(stored ? {
        source: stored.utm_source || '',
        medium: stored.utm_medium || '',
        campaign: stored.utm_campaign || '',
        content: stored.utm_content || '',
        term: stored.utm_term || '',
      } : {}),
      hashed_email: hashed_email,
      hashed_phone: hashed_phone,
      consent_ad_user_data: consent_ad_user_data,
      consent_ad_personalization: consent_ad_personalization,
    }),
  }).catch(function () {});
}

analytics.subscribe('page_viewed', async function (event) {
  var stored = await captureFromPage(event);
  await postEvent('page_viewed', event, stored);
});

analytics.subscribe('checkout_started', async function (event) {
  var stored = await captureFromPage(event);
  await postEvent('checkout_started', event, stored);
});

analytics.subscribe('checkout_completed', async function (event) {
  var stored = await captureFromPage(event);
  await postEvent('checkout_completed', event, stored);
});
`.trim();

// The paste script is the pixel itself — no external loader.
// Shopify statically requires analytics.subscribe(...) in the pasted source.
export function buildPixelJs(_storeSlug) {
  return PIXEL_JS_TEMPLATE;
}

export const PIXEL_LOADER_ONELINER = PIXEL_JS_TEMPLATE;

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
  // Sandboxed iframes often send the literal Origin "null".
  if (!origin || origin === 'null' || allowed.has(origin)) {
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

  const eventName = String(body.event || '').trim();
  let checkoutToken = String(body.checkout_token || '').trim();
  const orderId = String(body.order_id || '').replace(/\D/g, '');
  // page_viewed is a heartbeat so "Pixel seen" updates after a storefront visit.
  if (!checkoutToken && !orderId && eventName === 'page_viewed') {
    checkoutToken = '__page_viewed__';
  }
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
  const incoming = {
    orderId, checkoutToken, clickId, clickIdType,
    hashedEmail, hashedPhone, utmJson, userAgent,
    consentAdUserData, consentAdPersonalization, now,
  };

  // Try to find existing row (by checkout_token first, then order_id)
  let existingRow = findPixelEvent(db, store.slug, checkoutToken, orderId);

  try {
    if (existingRow) {
      updatePixelEvent(db, existingRow, incoming);
    } else {
      try {
        insertPixelEvent(db, store.slug, incoming);
      } catch (err) {
        // Concurrent checkout_started + checkout_completed can both miss the
        // SELECT and hit UNIQUE(store_slug, checkout_token) or order_id.
        if (!isUniqueConstraint(err)) throw err;
        existingRow = findPixelEvent(db, store.slug, checkoutToken, orderId);
        if (!existingRow) throw err;
        updatePixelEvent(db, existingRow, incoming);
      }
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: String(err?.message || err) });
  }
}

function isUniqueConstraint(err) {
  const code = String(err?.code || '');
  const msg = String(err?.message || err || '');
  return code.includes('SQLITE_CONSTRAINT') || /UNIQUE constraint failed/i.test(msg);
}

function findPixelEvent(db, slug, checkoutToken, orderId) {
  let existingRow = null;
  if (checkoutToken) {
    existingRow = db.prepare(
      `SELECT * FROM tracking_pixel_events WHERE store_slug = ? AND checkout_token = ?`,
    ).get(slug, checkoutToken);
  }
  if (!existingRow && orderId) {
    existingRow = db.prepare(
      `SELECT * FROM tracking_pixel_events WHERE store_slug = ? AND order_id = ?`,
    ).get(slug, orderId);
  }
  return existingRow;
}

function updatePixelEvent(db, existingRow, incoming) {
  // Never wipe a stored click_id; fill in missing fields.
  const newClickId = existingRow.click_id || incoming.clickId;
  const newClickIdType = existingRow.click_id || incoming.clickId
    ? (existingRow.click_id ? existingRow.click_id_type : incoming.clickIdType)
    : '';
  const newOrderId = existingRow.order_id || incoming.orderId;
  const newCheckoutToken = existingRow.checkout_token || incoming.checkoutToken;
  const newEmail = existingRow.hashed_email || incoming.hashedEmail;
  const newPhone = existingRow.hashed_phone || incoming.hashedPhone;
  const newUtm = existingRow.utm_json && existingRow.utm_json !== '{}' ? existingRow.utm_json : incoming.utmJson;
  const newConsent = existingRow.consent_ad_user_data || incoming.consentAdUserData;
  const newConsentP = existingRow.consent_ad_personalization || incoming.consentAdPersonalization;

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
    newUtm, incoming.userAgent,
    newConsent, newConsentP,
    incoming.now, existingRow.id,
  );
}

function insertPixelEvent(db, slug, incoming) {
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
    slug, incoming.orderId, incoming.checkoutToken,
    incoming.clickIdType, incoming.clickId,
    incoming.hashedEmail, incoming.hashedPhone,
    incoming.utmJson, incoming.userAgent,
    incoming.consentAdUserData, incoming.consentAdPersonalization,
    incoming.now, '',
  );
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
