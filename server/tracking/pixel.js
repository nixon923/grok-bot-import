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
// MOAR Tracking pixel — paste into Shopify > Settings > Customer events > custom pixel.
// Shopify requires literal analytics.subscribe('…') calls in the pasted source.
try {
var POST_URL = 'https://moarbrands.com/tracking/pixel';
var STORAGE_KEY = 'moar_click';
var COOKIE_KEY = 'moar_click';
var TTL = 90 * 86400 * 1000;
var SESSION_MS = 30 * 60 * 1000;
var CLICK_PARAMS = ['gclid', 'gbraid', 'wbraid'];
var GCL_COOKIES = ['_gcl_aw', '_gcl_dc', '_gcl_gb', '_gcl_ag', '_gcl_wb'];

// ── Helpers ──
function hrefOf(ev) {
  try { return ev.context.document.location.href || ''; } catch (e) { return ''; }
}
function uaOf(ev) {
  try { return ev.context.navigator.userAgent || ''; } catch (e) { return ''; }
}
function parseParams(url) {
  var qs = String(url || '').split('?').slice(1).join('?');
  var out = {};
  try { new URLSearchParams(qs).forEach(function (v, k) { out[k] = v; }); } catch (e) {}
  return out;
}
function paramNames(url) {
  var qs = String(url || '').split('?').slice(1).join('?');
  var names = [];
  try { new URLSearchParams(qs).forEach(function (v, k) { if (names.indexOf(k) < 0) names.push(k); }); } catch (e) {}
  return names.join(',');
}
function referrerHost(ev) {
  try { var r = ev.context.document.referrer || ''; return r ? new URL(r).hostname : ''; } catch (e) { return ''; }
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
function normalizeEmail(email) {
  if (!email) return '';
  var e = String(email).toLowerCase().trim();
  var at = e.indexOf('@');
  if (at > 0) {
    var local = e.slice(0, at), domain = e.slice(at + 1);
    if (domain === 'gmail.com' || domain === 'googlemail.com') {
      var plus = local.indexOf('+');
      if (plus >= 0) local = local.slice(0, plus);
      local = local.replace(/\\./g, '');
      e = local + '@gmail.com';
    }
  }
  return e;
}

// ── GCL cookie parsing (same logic as server parseGclCookie) ──
function parseGclCookie(value) {
  if (!value) return null;
  var entries = String(value).split(';');
  var best = null;
  for (var i = 0; i < entries.length; i++) {
    var parts = entries[i].trim().split('.');
    if (parts.length < 3) continue;
    var ts = Number(parts[1]);
    var id = parts.slice(2).join('.');
    if (!isFinite(ts) || ts <= 0 || !id) continue;
    var tsMs = ts * 1000;
    if (!best || tsMs > best.ts) best = { id: id, ts: tsMs };
  }
  return best;
}
function gclCookieType(name) {
  var n = String(name).toLowerCase();
  if (n === '_gcl_aw' || n === '_gcl_dc' || n.indexOf('_gcl_aw') === 0) return 'gclid';
  if (n === '_gcl_gb') return 'gbraid';
  if (n === '_gcl_ag' || n === '_gcl_wb') return 'wbraid';
  return null;
}

// ── Storage ──
var _lastClick = null, _firstClick = null, _lastPostedClick = null, _lastPostTime = 0;

async function loadState() {
  try {
    var raw = await browser.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      var s = JSON.parse(raw);
      _lastClick = s.last || null;
      _firstClick = s.first || null;
      _lastPostedClick = s.lastPosted || null;
      _lastPostTime = s.lastPostTime || 0;
    }
  } catch (e) {}
  // Also try moar_click cookie
  try {
    var ck = await browser.cookie.get(COOKIE_KEY);
    if (ck) {
      var p = String(ck).split(':');
      if (p.length >= 3 && p[1]) {
        var fromCk = { type: p[0], id: p[1], ts: Number(p[2]) || 0 };
        if (fromCk.id && (!_lastClick || fromCk.ts > (_lastClick.ts || 0))) {
          _lastClick = fromCk;
        }
      }
    }
  } catch (e) {}
}

async function saveState(consentOk) {
  if (!consentOk) return; // don't persist if consent not granted
  try {
    await browser.localStorage.setItem(STORAGE_KEY, JSON.stringify({
      last: _lastClick, first: _firstClick,
      lastPosted: _lastPostedClick, lastPostTime: _lastPostTime,
    }));
  } catch (e) {}
  if (_lastClick && _lastClick.id) {
    try {
      await browser.cookie.set(COOKIE_KEY + '=' + _lastClick.type + ':' + _lastClick.id + ':' + _lastClick.ts + '; Max-Age=7776000; Path=/; SameSite=Lax; Secure');
    } catch (e) {}
  }
}

// ── Consent ──
var _consentState = { marketing: '', analytics: '' };

function readConsent() {
  try {
    var priv = init.customerPrivacy || {};
    if (priv.marketingAllowed === true) _consentState.marketing = '1';
    else if (priv.marketingAllowed === false) _consentState.marketing = '0';
    if (priv.analyticsProcessingAllowed === true) _consentState.analytics = '1';
    else if (priv.analyticsProcessingAllowed === false) _consentState.analytics = '0';
  } catch (e) {}
}
function consentAdValues() {
  if (_consentState.marketing === '1' && _consentState.analytics === '1') return { ad_user_data: 'GRANTED', ad_personalization: 'GRANTED' };
  if (_consentState.marketing === '0') return { ad_user_data: 'DENIED', ad_personalization: 'DENIED' };
  return { ad_user_data: 'UNSPECIFIED', ad_personalization: 'UNSPECIFIED' };
}
function isConsentGranted() { return _consentState.marketing === '1'; }
// Subscribe to consent updates
try {
  if (typeof customerPrivacy !== 'undefined' && customerPrivacy && customerPrivacy.subscribe) {
    customerPrivacy.subscribe('visitorConsentCollected', function (ev) {
      try {
        var p = ev.customerPrivacy || ev;
        if (p.marketingAllowed === true) _consentState.marketing = '1';
        else if (p.marketingAllowed === false) _consentState.marketing = '0';
        if (p.analyticsProcessingAllowed === true) _consentState.analytics = '1';
        else if (p.analyticsProcessingAllowed === false) _consentState.analytics = '0';
      } catch (e2) {}
    });
  }
} catch (e) {}
readConsent();

// ── Click capture ──
async function captureClicks(event) {
  var now = Date.now();
  var candidates = [];

  // 1. URL params
  var href = hrefOf(event);
  var params = parseParams(href);
  for (var i = 0; i < CLICK_PARAMS.length; i++) {
    if (params[CLICK_PARAMS[i]]) {
      candidates.push({ type: CLICK_PARAMS[i], id: params[CLICK_PARAMS[i]], ts: now, source: 'url' });
      break;
    }
  }

  // 2. Cookies (_gcl_*)
  var cookiesSeen = [];
  try {
    var allCookies = await browser.cookie.get();
    if (allCookies) {
      var cookieStr = typeof allCookies === 'string' ? allCookies : '';
      for (var ci = 0; ci < GCL_COOKIES.length; ci++) {
        var cName = GCL_COOKIES[ci];
        var cVal = '';
        // Parse from cookie string
        var regex = new RegExp('(?:^|;)\\\\s*' + cName.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&') + '=([^;]*)');
        var m = cookieStr.match(regex);
        if (m) cVal = decodeURIComponent(m[1]);
        if (cVal) {
          cookiesSeen.push(cName);
          var cType = gclCookieType(cName);
          if (cType) {
            var parsed = parseGclCookie(cVal);
            if (parsed) candidates.push({ type: cType, id: parsed.id, ts: parsed.ts, source: 'cookie' });
          }
        }
      }
    }
  } catch (e) {}

  // 3. Existing stored click
  if (_lastClick && _lastClick.id && (now - (_lastClick.ts || 0)) < TTL) {
    candidates.push({ type: _lastClick.type, id: _lastClick.id, ts: _lastClick.ts || 0, source: 'stored' });
  }

  // Pick newest
  var best = null;
  for (var j = 0; j < candidates.length; j++) {
    var c = candidates[j];
    if (!best || (c.ts > best.ts)) best = c;
  }

  if (best && best.id) {
    if (!_lastClick || best.ts > (_lastClick.ts || 0) || best.id !== _lastClick.id) {
      _lastClick = { type: best.type, id: best.id, ts: best.ts };
    }
    if (!_firstClick || (best.ts > 0 && best.ts < (_firstClick.ts || Infinity))) {
      _firstClick = { type: best.type, id: best.id, ts: best.ts };
    }
  }

  var consentOk = isConsentGranted();
  await saveState(consentOk);

  return { last: _lastClick, first: _firstClick, cookiesSeen: cookiesSeen, urlHasClick: candidates.some(function(c){ return c.source === 'url'; }) };
}

// ── Checkout attributes (from theme snippet cart attrs) ──
function readCheckoutAttrs(event) {
  try {
    var attrs = event.data && event.data.checkout && event.data.checkout.attributes;
    if (!attrs || !Array.isArray(attrs)) return null;
    for (var i = 0; i < CLICK_PARAMS.length; i++) {
      var key = '_' + CLICK_PARAMS[i];
      var found = attrs.find(function(a) { return a.key === key; });
      if (found && found.value) {
        var tsAttr = attrs.find(function(a) { return a.key === '_moar_click_ts'; });
        var ts = tsAttr ? Number(tsAttr.value) : 0;
        if (ts > 0 && ts < 1e12) ts = ts * 1000;
        return { type: CLICK_PARAMS[i], id: found.value, ts: ts || 0, source: 'checkout_attr' };
      }
    }
  } catch (e) {}
  return null;
}

// ── Post event ──
async function postEvent(eventName, event, capture) {
  try {
    var shop = '';
    try { shop = init.data.shop.myshopifyDomain; } catch (e) {}
    var cartId = '';
    try { cartId = init.data.cart.id || ''; } catch (e) {}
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
    var consent = consentAdValues();
    var consentOk = isConsentGranted();
    var hashed_email = '', hashed_phone = '';
    // Only hash PII when consent is not explicitly denied
    if (consent.ad_user_data !== 'DENIED' && email) hashed_email = await sha256hex(normalizeEmail(email));
    if (consent.ad_user_data !== 'DENIED' && phone) hashed_phone = await sha256hex(normalizePhone(phone));
    var last = capture.last || {};
    var first = capture.first || {};
    var href = hrefOf(event);
    var body = {
      shop: shop,
      event: eventName,
      checkout_token: checkout_token,
      order_id: order_id,
      client_id: event.clientId || '',
      click_id_type: last.type || '',
      click_id: last.id || '',
      click_ts: String(last.ts || ''),
      first_click_id: first.id || '',
      first_click_type: first.type || '',
      first_click_ts: String(first.ts || ''),
      utm_json: JSON.stringify({
        source: parseParams(href).utm_source || '',
        medium: parseParams(href).utm_medium || '',
        campaign: parseParams(href).utm_campaign || '',
        content: parseParams(href).utm_content || '',
        term: parseParams(href).utm_term || '',
      }),
      hashed_email: hashed_email,
      hashed_phone: hashed_phone,
      consent_ad_user_data: consent.ad_user_data,
      consent_ad_personalization: consent.ad_personalization,
      consent_marketing: _consentState.marketing,
      consent_analytics: _consentState.analytics,
      user_agent: uaOf(event),
      landing_params: paramNames(href),
      referrer_host: referrerHost(event),
      cart_id: cartId,
      cookie_seen: (capture.cookiesSeen || []).join(','),
      page_url_has_click: capture.urlHasClick ? 1 : 0,
    };
    fetch(POST_URL, {
      method: 'POST', keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(function () {
      // Retry once after 2s
      setTimeout(function () {
        try { fetch(POST_URL, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(function () {}); } catch (e) {}
      }, 2000);
    });
    _lastPostTime = Date.now();
  } catch (e) {}
}

// ── Init ──
loadState();

// ── Event subscriptions (literal calls required by Shopify) ──
analytics.subscribe('page_viewed', async function (event) {
  try {
    var capture = await captureClicks(event);
    // Throttle: only post when click differs from last posted or first event of 30-min session
    var now = Date.now();
    var clickChanged = capture.last && capture.last.id && (!_lastPostedClick || _lastPostedClick !== capture.last.id);
    var sessionFirst = (now - _lastPostTime) > SESSION_MS;
    if (clickChanged || sessionFirst) {
      _lastPostedClick = capture.last ? capture.last.id : null;
      await postEvent('page_viewed', event, capture);
    }
  } catch (e) {}
});

analytics.subscribe('checkout_started', async function (event) {
  try {
    var capture = await captureClicks(event);
    var chkAttr = readCheckoutAttrs(event);
    if (chkAttr && chkAttr.id && (!capture.last || chkAttr.ts > (capture.last.ts || 0))) {
      capture.last = chkAttr;
    }
    await postEvent('checkout_started', event, capture);
  } catch (e) {}
});

analytics.subscribe('checkout_contact_info_submitted', async function (event) {
  try {
    var capture = await captureClicks(event);
    var chkAttr = readCheckoutAttrs(event);
    if (chkAttr && chkAttr.id && (!capture.last || chkAttr.ts > (capture.last.ts || 0))) {
      capture.last = chkAttr;
    }
    await postEvent('checkout_contact_info_submitted', event, capture);
  } catch (e) {}
});

analytics.subscribe('payment_info_submitted', async function (event) {
  try {
    var capture = await captureClicks(event);
    await postEvent('payment_info_submitted', event, capture);
  } catch (e) {}
});

analytics.subscribe('checkout_completed', async function (event) {
  try {
    var capture = await captureClicks(event);
    var chkAttr = readCheckoutAttrs(event);
    if (chkAttr && chkAttr.id && (!capture.last || chkAttr.ts > (capture.last.ts || 0))) {
      capture.last = chkAttr;
    }
    await postEvent('checkout_completed', event, capture);
  } catch (e) {}
});
} catch (_fatalErr) { /* pixel must never throw */ }
`.trim();

// The paste script is the pixel itself — no external loader.
// Shopify statically requires analytics.subscribe(...) in the pasted source.
export function buildPixelJs(_storeSlug) {
  return PIXEL_JS_TEMPLATE;
}

export const PIXEL_LOADER_ONELINER = PIXEL_JS_TEMPLATE;

// Exported for unit tests: the pixel template text (string) so tests can check
// that specific strings appear without needing a browser.
export const PIXEL_TEMPLATE_TEXT = PIXEL_JS_TEMPLATE;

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
