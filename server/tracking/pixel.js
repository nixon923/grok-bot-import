// Tracking pixel: browser-side click-ID capture for Shopify Customer Events.
// - GET  /pixel/moar-pixel.js?shop=<myshopifyDomain>  → serves the sandbox JS
// - POST /tracking/pixel                               → receives pixel events
// - mergePixelClick(db, store, order, capture)         → joins pixel data into order pipeline
import { getStoreByShopifyDomain } from '../db.js';
import { hashEmail, hashPhone, normalizeConsentDecision } from './capture.js';
import { classifyTouch, cleanUtmValue, AUX_CLICK_TYPES } from './attribution.js';

const AUX_CLICK_TYPES_SET = new Set(AUX_CLICK_TYPES);
import { forwardFunnelToMeta } from './metaCapi.js';

const NINETY_DAYS_MS = 90 * 86_400_000;

// R68/R78: channel classifier. attribution.js does not import pixel.js, so no cycle.
// setClassifyTouch stays as an override hook for tests.
let _classifyTouch = classifyTouch;
export function setClassifyTouch(fn) { _classifyTouch = fn || classifyTouch; }

// ── Browser JS body ──────────────────────────────────────────────────────────
// Runs inside Shopify's Customer Events sandbox.
// Uses browser.localStorage / browser.cookie / analytics.subscribe (sandbox APIs).
// STORE_SLUG_PLACEHOLDER and SHOP_DOMAIN_PLACEHOLDER are replaced at serve time.
const PIXEL_JS_TEMPLATE = `
// R113: keeps Google's own campaign id (gad_campaignid) when the ad URL has no utm_id
// R100: records the real cookie choice (granted / declined / unanswered); marketing alone counts as granted
// R97: TikTok / Microsoft / Pinterest / Snap / Reddit / X / LinkedIn click ids (moar_aux), US opt-out of sale (GPC)
// R84: moar_vid visitor id + 90-day gclid/gbraid/wbraid persistence (cookie + localStorage)
// R78: adds product_added_to_cart + checkout value
// R80: adds fbp/fbc to add-to-cart + checkout events
// MOAR Tracking pixel — paste into Shopify > Settings > Customer events > custom pixel.
// Shopify requires literal analytics.subscribe('…') calls in the pasted source.
try {
var POST_URL = 'https://moarbrands.com/tracking/pixel';
var STORAGE_KEY = 'moar_click';
var COOKIE_KEY = 'moar_click';
var VID_KEY = 'moar_vid';
var TTL = 90 * 86400 * 1000;
var SESSION_MS = 30 * 60 * 1000;
var CLICK_PARAMS = ['gclid', 'gbraid', 'wbraid', 'fbclid'];
var GCL_COOKIES = ['_gcl_aw', '_gcl_dc', '_gcl_gb', '_gcl_ag', '_gcl_wb'];
var AUX_PARAMS = ['ttclid', 'msclkid', 'epik', 'ScCid', 'sccid', 'rdt_cid', 'twclid', 'li_fat_id'];
var AUX_KEY = 'moar_aux';
var _aux = null, _auxFresh = false;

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
  if (n.startsWith('+440')) n = '+44' + n.slice(4);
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

// ── Meta cookies ──
var _fbp = '', _fbc = '', _fbclid = '', _fbclid_at = 0;

function readMetaCookies() {
  try {
    browser.cookie.get('_fbp').then(function (v) { if (v) _fbp = String(v); }).catch(function () {});
  } catch (e) {}
  try {
    browser.cookie.get('_fbc').then(function (v) { if (v) _fbc = String(v); }).catch(function () {});
  } catch (e) {}
}
readMetaCookies();

// ── First/last touch ──
var FIRST_TOUCH_KEY = 'moar_first_touch';
var LAST_TOUCH_KEY = 'moar_last_touch';
var _firstTouch = null, _lastTouch = null;

function loadTouches() {
  try {
    browser.localStorage.getItem(FIRST_TOUCH_KEY).then(function (raw) {
      if (raw) _firstTouch = JSON.parse(raw);
    }).catch(function () {});
    browser.localStorage.getItem(LAST_TOUCH_KEY).then(function (raw) {
      if (raw) _lastTouch = JSON.parse(raw);
    }).catch(function () {});
  } catch (e) {}
}
loadTouches();

function buildTouch(event, capture) {
  var href = hrefOf(event);
  var params = parseParams(href);
  var clickType = '';
  var clickId = '';
  if (capture.last && capture.last.id) { clickType = capture.last.type || ''; clickId = capture.last.id; }
  try { var loc = new URL(href); var lp = loc.pathname; } catch (e) { var lp = ''; }
  return {
    ts: Date.now(),
    utm: { source: params.utm_source || '', medium: params.utm_medium || '', campaign: params.utm_campaign || '', content: params.utm_content || '', term: params.utm_term || '', id: params.utm_id || params.gad_campaignid || '' },
    click_type: clickType,
    click_id: clickId,
    referrer_host: referrerHost(event),
    landing_path: lp,
  };
}

function hasSignal(touch) {
  if (!touch) return false;
  if (touch.click_id) return true;
  if (touch.utm && (touch.utm.source || touch.utm.medium || touch.utm.campaign)) return true;
  if (touch.referrer_host) return true;
  return false;
}

function saveTouches(consentOk) {
  if (!consentOk) return;
  try {
    if (_firstTouch) browser.localStorage.setItem(FIRST_TOUCH_KEY, JSON.stringify(_firstTouch)).catch(function () {});
    if (_lastTouch) browser.localStorage.setItem(LAST_TOUCH_KEY, JSON.stringify(_lastTouch)).catch(function () {});
  } catch (e) {}
}

// ── Visitor id (R84): stable first-party id shared with the theme snippet ──
var _vid = '';
function newVid() {
  try { if (crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (e) {}
  return 'v' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
}
async function loadVid() {
  try { var ck = await browser.cookie.get(VID_KEY); if (ck) _vid = String(ck).slice(0, 100); } catch (e) {}
  if (!_vid) {
    try { var ls = await browser.localStorage.getItem(VID_KEY); if (ls) _vid = String(ls).slice(0, 100); } catch (e) {}
  }
  if (!_vid) _vid = newVid();
  return _vid;
}
async function saveVid(consentOk) {
  if (!consentOk || !_vid) return;
  try { await browser.localStorage.setItem(VID_KEY, _vid); } catch (e) {}
  try { await browser.cookie.set(VID_KEY + '=' + _vid + '; Max-Age=7776000; Path=/; SameSite=Lax; Secure'); } catch (e) {}
}

// ── Storage ──
var _lastClick = null, _firstClick = null, _lastPostedClick = null, _lastPostTime = 0;

async function loadState() {
  try {
    var auxRaw = await browser.localStorage.getItem(AUX_KEY);
    if (auxRaw) {
      var a = JSON.parse(auxRaw);
      if (a && a.id && (Date.now() - (a.ts || 0)) < TTL) _aux = a;
    }
  } catch (e) {}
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
  if (_aux && _aux.id) {
    try { await browser.localStorage.setItem(AUX_KEY, JSON.stringify(_aux)); } catch (e) {}
  }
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
// R100: choice = 'granted' | 'declined' from the shopper's banner answer (visitorConsentCollected);
// cookieChoice = Shopify's _tracking_consent cookie (granted | declined | unanswered).
var _consentState = { marketing: '', analytics: '', sale: '', choice: '', cookieChoice: '' };

function readConsent() {
  try {
    var priv = init.customerPrivacy || {};
    if (priv.marketingAllowed === true) _consentState.marketing = '1';
    else if (priv.marketingAllowed === false) _consentState.marketing = '0';
    if (priv.analyticsProcessingAllowed === true) _consentState.analytics = '1';
    else if (priv.analyticsProcessingAllowed === false) _consentState.analytics = '0';
    if (priv.saleOfDataAllowed === true) _consentState.sale = '1';
    else if (priv.saleOfDataAllowed === false) _consentState.sale = '0';
  } catch (e) {}
}
function yesNo(v) {
  var s = String(v === undefined || v === null ? '' : v).toLowerCase();
  if (s === 'yes' || s === '1' || s === 'true') return 'yes';
  if (s === 'no' || s === '0' || s === 'false') return 'no';
  return '';
}
// Shopify _tracking_consent cookie: {"con":{"CMP":{"m":"1"|"0"|"","a":…,"s":…}}, …}
async function readConsentCookie() {
  try {
    var raw = await browser.cookie.get('_tracking_consent');
    if (!raw) return;
    var o = JSON.parse(decodeURIComponent(String(raw)));
    var cmp = (o && o.con && o.con.CMP) || null;
    if (!cmp) return;
    if (yesNo(cmp.s) === 'no') _consentState.sale = '0';
    var m = yesNo(cmp.m);
    _consentState.cookieChoice = m === 'yes' ? 'granted' : m === 'no' ? 'declined' : 'unanswered';
  } catch (e) {}
}
function consentDecision() {
  if (_consentState.sale === '0') return { decision: 'declined', source: 'sale_of_data' };
  if (_consentState.choice) return { decision: _consentState.choice, source: 'consent_event' };
  if (_consentState.cookieChoice === 'granted' || _consentState.cookieChoice === 'declined') return { decision: _consentState.cookieChoice, source: 'consent_cookie' };
  if (_consentState.marketing === '1') return { decision: 'granted', source: 'init' };
  if (_consentState.cookieChoice === 'unanswered') return { decision: 'unanswered', source: 'consent_cookie' };
  return { decision: '', source: '' };
}
function consentAdValues() {
  // R97: opted out of sale / sharing (US state laws; Shopify sets this for Global Privacy Control)
  if (_consentState.sale === '0') return { ad_user_data: 'DENIED', ad_personalization: 'DENIED' };
  // R100: marketing allowed is enough (analytics not needed)
  var d = consentDecision().decision;
  if (d === 'granted') return { ad_user_data: 'GRANTED', ad_personalization: 'GRANTED' };
  if (d === 'declined' || _consentState.marketing === '0') return { ad_user_data: 'DENIED', ad_personalization: 'DENIED' };
  return { ad_user_data: 'UNSPECIFIED', ad_personalization: 'UNSPECIFIED' };
}
function isConsentGranted() { return consentDecision().decision === 'granted'; }
// Subscribe to consent updates (fires when the shopper answers the banner)
try {
  if (typeof customerPrivacy !== 'undefined' && customerPrivacy && customerPrivacy.subscribe) {
    customerPrivacy.subscribe('visitorConsentCollected', function (ev) {
      try {
        var p = ev.customerPrivacy || ev;
        if (p.marketingAllowed === true) _consentState.marketing = '1';
        else if (p.marketingAllowed === false) _consentState.marketing = '0';
        if (p.analyticsProcessingAllowed === true) _consentState.analytics = '1';
        else if (p.analyticsProcessingAllowed === false) _consentState.analytics = '0';
        if (p.saleOfDataAllowed === true) _consentState.sale = '1';
        else if (p.saleOfDataAllowed === false) _consentState.sale = '0';
        var m = p.marketingAllowed === true ? 'yes' : p.marketingAllowed === false ? 'no' : yesNo(p.marketing);
        if (m) _consentState.choice = m === 'yes' ? 'granted' : 'declined';
        if (yesNo(p.sale_of_data) === 'no') _consentState.sale = '0';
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

  // R97: other ad platforms' click ids — kept apart from the Google / Meta click
  _auxFresh = false;
  for (var ax = 0; ax < AUX_PARAMS.length; ax++) {
    if (params[AUX_PARAMS[ax]]) {
      _aux = { type: AUX_PARAMS[ax].toLowerCase(), id: String(params[AUX_PARAMS[ax]]).slice(0, 300), ts: now };
      _auxFresh = true;
      break;
    }
  }

  // fbclid capture
  var href2 = hrefOf(event);
  var params2 = parseParams(href2);
  if (params2.fbclid && !_fbclid) {
    _fbclid = params2.fbclid;
    _fbclid_at = Date.now();
  }

  await readConsentCookie();
  var consentOk = isConsentGranted();
  await saveState(consentOk);
  if (!_vid) await loadVid();
  await saveVid(consentOk);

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
    // Also check for fbclid from theme snippet
    var fbclidAttr = attrs.find(function(a) { return a.key === '_fbclid'; });
    if (fbclidAttr && fbclidAttr.value) {
      var fbclidTsAttr = attrs.find(function(a) { return a.key === '_fbclid_ts'; });
      var fbTs = fbclidTsAttr ? Number(fbclidTsAttr.value) : 0;
      if (fbTs > 0 && fbTs < 1e12) fbTs = fbTs * 1000;
      return { type: 'fbclid', id: fbclidAttr.value, ts: fbTs || 0, source: 'checkout_attr' };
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
    var chkValue = '', chkCurrency = '';
    try { chkValue = String(checkout.totalPrice.amount); } catch (e) { chkValue = ''; }
    try { chkCurrency = String(checkout.totalPrice.currencyCode || ''); } catch (e) { chkCurrency = ''; }
    if (chkValue === 'undefined' || chkValue === 'null') chkValue = '';
    var order_id = (order && order.id) ? String(order.id).replace(/\\D/g, '') : '';
    var attrVid = '';
    try {
      var cattrs = (checkout && checkout.attributes) || [];
      for (var ai = 0; ai < cattrs.length; ai++) { if (cattrs[ai].key === '_moar_vid') attrVid = String(cattrs[ai].value || ''); }
    } catch (e) {}
    var email = (checkout && checkout.email) || (order && order.email) || '';
    var phone = (checkout && checkout.phone)
      || (checkout && checkout.shippingAddress && checkout.shippingAddress.phone)
      || (order && order.shippingAddress && order.shippingAddress.phone)
      || '';
    await readConsentCookie();
    var consent = consentAdValues();
    var consentOk = isConsentGranted();
    var hashed_email = '', hashed_phone = '';
    // Only hash PII when consent is not explicitly denied
    if (consent.ad_user_data !== 'DENIED' && email) hashed_email = await sha256hex(normalizeEmail(email));
    if (consent.ad_user_data !== 'DENIED' && phone) hashed_phone = await sha256hex(normalizePhone(phone));
    var last = capture.last || {};
    var first = capture.first || {};
    var href = hrefOf(event);
    var hrefParams = parseParams(href);
    var landingPath = '';
    var sourceUrl = '';
    try { var loc = new URL(href); landingPath = loc.pathname; sourceUrl = loc.origin + loc.pathname; } catch (e) {}
    // customer_id from checkout or init
    var customer_id = '';
    try {
      var chk = data && data.checkout;
      if (chk && chk.customerId) customer_id = String(chk.customerId);
      else if (init && init.data && init.data.customer && init.data.customer.id) customer_id = String(init.data.customer.id).replace(/\\D/g, '');
    } catch (e) {}
    var body = {
      shop: shop,
      event: eventName,
      checkout_token: checkout_token,
      order_id: order_id,
      client_id: event.clientId || '',
      visitor_id: attrVid || _vid || '',
      click_id_type: last.type || '',
      click_id: last.id || '',
      click_ts: String(last.ts || ''),
      first_click_id: first.id || '',
      first_click_type: first.type || '',
      first_click_ts: String(first.ts || ''),
      utm_json: JSON.stringify({
        source: hrefParams.utm_source || '',
        medium: hrefParams.utm_medium || '',
        campaign: hrefParams.utm_campaign || '',
        content: hrefParams.utm_content || '',
        term: hrefParams.utm_term || '',
        id: hrefParams.utm_id || hrefParams.gad_campaignid || '',
      }),
      hashed_email: hashed_email,
      hashed_phone: hashed_phone,
      consent_ad_user_data: consent.ad_user_data,
      consent_ad_personalization: consent.ad_personalization,
      consent_marketing: _consentState.marketing,
      consent_analytics: _consentState.analytics,
      consent_sale_of_data: _consentState.sale,
      consent_decision: consentDecision().decision,
      consent_source: consentDecision().source,
      aux_click_type: (_aux && _aux.type) || '',
      aux_click_id: (_aux && _aux.id) || '',
      aux_click_ts: String((_aux && _aux.ts) || ''),
      aux_fresh: _auxFresh ? 1 : 0,
      user_agent: uaOf(event),
      landing_params: paramNames(href),
      referrer_host: referrerHost(event),
      cart_id: cartId,
      cookie_seen: (capture.cookiesSeen || []).join(','),
      page_url_has_click: capture.urlHasClick ? 1 : 0,
      fbp: _fbp,
      fbc: _fbc,
      fbclid: _fbclid,
      fbclid_at: _fbclid_at,
      landing_path: landingPath,
      source_url: sourceUrl,
      customer_id: customer_id,
      first_touch_json: JSON.stringify(_firstTouch || {}),
      last_touch_json: JSON.stringify(_lastTouch || {}),
      value: chkValue,
      currency: chkCurrency,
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

// ── Funnel event (R78): lightweight, no PII, no checkout fields ──
function gidDigits(v) {
  try { return String(v || '').replace(/\\D/g, ''); } catch (e) { return ''; }
}
async function postFunnelEvent(eventName, event, capture, extra) {
  try {
    var shop = '';
    try { shop = init.data.shop.myshopifyDomain; } catch (e) {}
    var last = (capture && capture.last) || {};
    var x = extra || {};
    var href = hrefOf(event);
    var hrefParams = parseParams(href);
    var landingPath = '';
    var sourceUrl = '';
    try { var loc = new URL(href); landingPath = loc.pathname; sourceUrl = loc.origin + loc.pathname; } catch (e) {}
    var body = {
      shop: shop,
      event: eventName,
      event_id: String((event && event.id) || ''),
      client_id: (event && event.clientId) || '',
      visitor_id: _vid || '',
      product_id: x.product_id || '',
      variant_id: x.variant_id || '',
      quantity: x.quantity || 0,
      value: x.value || 0,
      currency: x.currency || '',
      click_id_type: last.type || '',
      click_id: last.id || '',
      click_ts: String(last.ts || ''),
      fbclid: _fbclid,
      fbp: _fbp,
      fbc: _fbc,
      utm_json: JSON.stringify({
        source: hrefParams.utm_source || '',
        medium: hrefParams.utm_medium || '',
        campaign: hrefParams.utm_campaign || '',
        content: hrefParams.utm_content || '',
        term: hrefParams.utm_term || '',
        id: hrefParams.utm_id || hrefParams.gad_campaignid || '',
      }),
      referrer_host: referrerHost(event),
      landing_path: landingPath,
      source_url: sourceUrl,
      last_touch_json: JSON.stringify(_lastTouch || {}),
      user_agent: uaOf(event),
      consent_marketing: _consentState.marketing,
      consent_analytics: _consentState.analytics,
      consent_sale_of_data: _consentState.sale,
    };
    fetch(POST_URL, {
      method: 'POST', keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(function () {
      setTimeout(function () {
        try { fetch(POST_URL, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(function () {}); } catch (e) {}
      }, 2000);
    });
  } catch (e) {}
}

// ── Init ──
loadState();
loadVid();

// ── Event subscriptions (literal calls required by Shopify) ──
analytics.subscribe('page_viewed', async function (event) {
  try {
    var capture = await captureClicks(event);
    // Update first/last touch
    var touch = buildTouch(event, capture);
    if (!_firstTouch) _firstTouch = touch;
    if (hasSignal(touch)) _lastTouch = touch;
    saveTouches(isConsentGranted());
    // Throttle: only post when click differs from last posted or first event of 30-min session
    var now = Date.now();
    var clickChanged = capture.last && capture.last.id && (!_lastPostedClick || _lastPostedClick !== capture.last.id);
    var sessionFirst = (now - _lastPostTime) > SESSION_MS;
    if (clickChanged || sessionFirst || _auxFresh) {
      _lastPostedClick = capture.last ? capture.last.id : null;
      await postEvent('page_viewed', event, capture);
    }
  } catch (e) {}
});

analytics.subscribe('product_added_to_cart', async function (event) {
  try {
    var capture = await captureClicks(event);
    var line = null;
    try { line = event.data.cartLine; } catch (e) { line = null; }
    var variantId = '', productId = '', qty = 0, value = 0, currency = '';
    try { variantId = gidDigits(line.merchandise.id); } catch (e) { variantId = ''; }
    try { productId = gidDigits(line.merchandise.product.id); } catch (e) { productId = ''; }
    try { qty = Number(line.quantity) || 0; } catch (e) { qty = 0; }
    try { value = Number(line.cost.totalAmount.amount) || 0; } catch (e) { value = 0; }
    try { currency = String(line.cost.totalAmount.currencyCode || ''); } catch (e) { currency = ''; }
    if (!value) {
      try { value = (Number(line.merchandise.price.amount) || 0) * (qty || 1); } catch (e) { value = 0; }
    }
    if (!currency) {
      try { currency = String(line.merchandise.price.currencyCode || ''); } catch (e) { currency = ''; }
    }
    await postFunnelEvent('atc', event, capture, {
      product_id: productId, variant_id: variantId, quantity: qty, value: value, currency: currency,
    });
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

// Never 429 checkout_completed or order-carrying posts
const CHECKOUT_EVENTS = new Set(['checkout_completed', 'checkout_started', 'checkout_contact_info_submitted', 'payment_info_submitted']);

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
  const clientId = String(body.client_id || '').trim().slice(0, 200);
  let checkoutToken = String(body.checkout_token || '').trim();
  const orderId = String(body.order_id || '').replace(/\D/g, '');

  // page_viewed keying: use page_viewed:<client_id> when available, else fallback
  if (!checkoutToken && !orderId && eventName === 'page_viewed') {
    checkoutToken = clientId ? `page_viewed:${clientId}` : '__page_viewed__';
  }
  // R78: add-to-cart needs no checkout token; it has its own rate-limit key.
  const isAtc = eventName === 'atc';
  if (!isAtc && !checkoutToken && !orderId) {
    return res.status(400).json({ error: 'checkout_token or order_id is required.' });
  }

  if (isAtc) {
    const clientIp = req.ip || req.socket?.remoteAddress || '';
    const atcKey = `${store.slug}:${clientId || clientIp}:atc`;
    if (!pixelRateLimit(atcKey)) {
      return res.status(429).json({ error: 'Rate limit exceeded.' });
    }
  }

  // Rate limit: key by store:client_id when present, else store:ip
  // Never 429 checkout/order events
  const isCheckoutEvent = CHECKOUT_EVENTS.has(eventName) || orderId;
  if (!isAtc && !isCheckoutEvent) {
    const clientIp = req.ip || req.socket?.remoteAddress || '';
    const rateLimitKey = clientId ? `${store.slug}:${clientId}` : `${store.slug}:${clientIp}`;
    if (!pixelRateLimit(rateLimitKey)) {
      return res.status(429).json({ error: 'Rate limit exceeded.' });
    }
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

  // R78: add-to-cart → tracking_funnel_events only (no pixel row, no identity)
  if (isAtc) {
    try {
      const r = insertFunnelEvent(db, store, { ...body, event: 'atc', client_id: clientId });
      if (r?.inserted) {
        forwardFunnelToMeta(db, store, { kind: 'atc', body: { ...body, client_id: clientId }, clientIp: req.ip || req.socket?.remoteAddress || '' });
      }
    } catch (err) {
      console.error(`[pixel] ${store.slug} atc insert failed:`, String(err?.message || err).slice(0, 200));
    }
    return res.json({ ok: true });
  }

  const clickId = String(body.click_id || '').trim();
  const clickIdType = String(body.click_id_type || '').trim();
  const clickTs = String(body.click_ts || '').trim().slice(0, 30);
  const firstClickId = String(body.first_click_id || '').trim();
  const firstClickType = String(body.first_click_type || '').trim();
  const firstClickTs = String(body.first_click_ts || '').trim().slice(0, 30);
  const hashedEmail = String(body.hashed_email || '').trim();
  const hashedPhone = String(body.hashed_phone || '').trim();
  const utmJson = String(body.utm_json || '{}').slice(0, 2000);
  const userAgent = String(body.user_agent || '').slice(0, 500);
  const consentAdUserData = String(body.consent_ad_user_data || '').trim();
  const consentAdPersonalization = String(body.consent_ad_personalization || '').trim();
  const consentMarketing = String(body.consent_marketing || '').trim().slice(0, 5);
  const consentAnalytics = String(body.consent_analytics || '').trim().slice(0, 5);
  const landingParams = String(body.landing_params || '').slice(0, 500);
  const referrerHost = String(body.referrer_host || '').slice(0, 200);
  const cartId = String(body.cart_id || '').slice(0, 200);
  const cookieSeen = String(body.cookie_seen || '').slice(0, 200);
  const pageUrlHasClick = body.page_url_has_click ? 1 : 0;

  // R68: Meta / UTM / attribution fields
  const fbp = String(body.fbp || '').slice(0, 200);
  const fbc = String(body.fbc || '').slice(0, 200);
  const fbclid = String(body.fbclid || '').slice(0, 200);
  const fbclidAt = Number(body.fbclid_at) || 0;
  const clientIp = String(req.ip || req.socket?.remoteAddress || '').slice(0, 100);
  const clientUserAgent = String(body.user_agent || '').slice(0, 500);
  const sourceUrl = String(body.source_url || '').slice(0, 500);
  const customerId = String(body.customer_id || '').replace(/\D/g, '').slice(0, 50);
  const landingPath = String(body.landing_path || '').slice(0, 500);
  const firstTouchJson = String(body.first_touch_json || '{}').slice(0, 2000);
  const lastTouchJson = String(body.last_touch_json || '{}').slice(0, 2000);
  // R84: stable first-party visitor id (moar_vid). URL-safe chars only.
  const visitorId = String(body.visitor_id || '').trim().replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 100);
  // R97: other ad platforms (TikTok, Microsoft, …) and US opt-out of sale / sharing (GPC)
  const auxRawType = String(body.aux_click_type || '').trim().toLowerCase();
  const auxClickType = AUX_CLICK_TYPES_SET.has(auxRawType) ? auxRawType : '';
  const auxClickId = auxClickType ? String(body.aux_click_id || '').trim().slice(0, 300) : '';
  const auxClickTs = auxClickId ? (Number(body.aux_click_ts) || 0) : 0;
  const auxFresh = auxClickId && body.aux_fresh ? 1 : 0;
  const saleRaw = String(body.consent_sale_of_data ?? '').trim();
  const consentSaleOfData = saleRaw === '0' || saleRaw === '1' ? saleRaw : '';
  // R100: the shopper's cookie choice (old pixels send nothing here)
  const consentDecision = saleRaw === '0' ? 'declined' : normalizeConsentDecision(body.consent_decision);
  const consentSource = consentDecision
    ? (String(body.consent_source || '').toLowerCase().replace(/[^a-z_]/g, '').slice(0, 30) || 'pixel') : '';

  const now = new Date().toISOString();
  const incoming = {
    orderId, checkoutToken, clientId, clickId, clickIdType, clickTs,
    firstClickId, firstClickType, firstClickTs,
    hashedEmail, hashedPhone, utmJson, userAgent,
    consentAdUserData, consentAdPersonalization,
    consentMarketing, consentAnalytics,
    landingParams, referrerHost, cartId, cookieSeen, pageUrlHasClick,
    fbp, fbc, fbclid, fbclidAt, clientIp, clientUserAgent, sourceUrl,
    customerId, landingPath, firstTouchJson, lastTouchJson, visitorId,
    auxClickType, auxClickId, auxClickTs, auxFresh, consentSaleOfData,
    consentDecision, consentSource,
    now, eventName,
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
        if (!isUniqueConstraint(err)) throw err;
        existingRow = findPixelEvent(db, store.slug, checkoutToken, orderId);
        if (!existingRow) throw err;
        updatePixelEvent(db, existingRow, incoming);
      }
    }
    // R97: aux click + sale-of-data consent (separate statement; never blocks the pixel)
    try {
      saveAuxFields(db, store.slug, checkoutToken, orderId, incoming);
    } catch { /* ignore */ }
    try {
      saveConsentChoice(db, store.slug, checkoutToken, orderId, incoming);
    } catch { /* ignore */ }
    // R68: Insert touchpoint + identity (non-blocking, reuse rate limiter)
    try {
      insertTouchpointIfVisit(db, store, incoming);
    } catch (tpErr) {
      // touchpoint insert failure must never block the pixel response
    }
    try {
      upsertIdentity(db, store.slug, incoming);
    } catch (idErr) {
      // identity upsert failure must never block the pixel response
    }
    // R78: initiate-checkout → tracking_funnel_events
    if (eventName === 'checkout_started' && checkoutToken) {
      try {
        const r = insertFunnelEvent(db, store, { ...body, event: 'ic', event_id: checkoutToken, client_id: clientId });
        if (r?.inserted) {
          forwardFunnelToMeta(db, store, { kind: 'ic', body: { ...body, event_id: checkoutToken, client_id: clientId }, clientIp: req.ip || req.socket?.remoteAddress || '' });
        }
      } catch (icErr) {
        // funnel insert failure must never block the pixel response
      }
    }
    res.json({ ok: true });
  } catch (err) {
    console.error(`[pixel] ${store?.slug ?? '?'} event=${eventName} token=${!!checkoutToken} orderId=${!!orderId}:`, err?.message || err);
    res.status(204).end();
  }
}

function isUniqueConstraint(err) {
  const code = String(err?.code || '');
  const msg = String(err?.message || err || '');
  return code.includes('SQLITE_CONSTRAINT') || /UNIQUE constraint failed/i.test(msg);
}

export function findPixelEvent(db, slug, checkoutToken, orderId) {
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
  // Newer click replaces older (compare click_ts); empty click never wipes.
  let newClickId = existingRow.click_id;
  let newClickIdType = existingRow.click_id_type;
  let newClickTs = existingRow.click_ts || '';
  if (incoming.clickId) {
    const incomingTs = Number(incoming.clickTs) || 0;
    const existingTs = Number(existingRow.click_ts) || 0;
    if (!existingRow.click_id || incomingTs >= existingTs) {
      newClickId = incoming.clickId;
      newClickIdType = incoming.clickIdType;
      newClickTs = incoming.clickTs;
    }
  }
  const newOrderId = existingRow.order_id || incoming.orderId;
  const newCheckoutToken = existingRow.checkout_token || incoming.checkoutToken;
  const newEmail = existingRow.hashed_email || incoming.hashedEmail;
  const newPhone = existingRow.hashed_phone || incoming.hashedPhone;
  const newUtm = existingRow.utm_json && existingRow.utm_json !== '{}' ? existingRow.utm_json : incoming.utmJson;
  // R100: a later event never downgrades GRANTED (an old or unanswered post says DENIED /
  // UNSPECIFIED); only an explicit decline (or opt-out of sale) does.
  const explicitDecline = incoming.consentDecision === 'declined' || incoming.consentSaleOfData === '0';
  const keepGranted = existingRow.consent_ad_user_data === 'GRANTED' && !explicitDecline;
  const newConsent = keepGranted ? 'GRANTED' : (incoming.consentAdUserData || existingRow.consent_ad_user_data);
  const newConsentP = keepGranted
    ? (existingRow.consent_ad_personalization || 'GRANTED')
    : (incoming.consentAdPersonalization || existingRow.consent_ad_personalization);
  const newMarketing = existingRow.consent_marketing === '1' && incoming.consentMarketing === '0' && !explicitDecline
    ? '1' : incoming.consentMarketing;
  const newClientId = existingRow.client_id || incoming.clientId;

  db.prepare(
    `UPDATE tracking_pixel_events SET
       order_id = ?, checkout_token = ?, client_id = ?,
       click_id_type = ?, click_id = ?, click_ts = ?,
       first_click_id = CASE WHEN first_click_id = '' THEN ? ELSE first_click_id END,
       first_click_type = CASE WHEN first_click_type = '' THEN ? ELSE first_click_type END,
       first_click_ts = CASE WHEN first_click_ts = '' THEN ? ELSE first_click_ts END,
       hashed_email = ?, hashed_phone = ?,
       utm_json = ?, user_agent = CASE WHEN user_agent = '' THEN ? ELSE user_agent END,
       consent_ad_user_data = ?, consent_ad_personalization = ?,
       consent_marketing = CASE WHEN ? != '' THEN ? ELSE consent_marketing END,
       consent_analytics = CASE WHEN ? != '' THEN ? ELSE consent_analytics END,
       landing_params = CASE WHEN landing_params = '' THEN ? ELSE landing_params END,
       referrer_host = CASE WHEN referrer_host = '' THEN ? ELSE referrer_host END,
       cart_id = CASE WHEN cart_id = '' THEN ? ELSE cart_id END,
       cookie_seen = CASE WHEN ? != '' THEN ? ELSE cookie_seen END,
       page_url_has_click = CASE WHEN ? = 1 THEN 1 ELSE page_url_has_click END,
       fbp = CASE WHEN fbp = '' THEN ? ELSE fbp END,
       fbc = CASE WHEN fbc = '' THEN ? ELSE fbc END,
       fbclid = CASE WHEN fbclid = '' THEN ? ELSE fbclid END,
       fbclid_at = CASE WHEN fbclid_at = 0 AND ? > 0 THEN ? ELSE fbclid_at END,
       client_ip = CASE WHEN client_ip = '' THEN ? ELSE client_ip END,
       client_user_agent = CASE WHEN client_user_agent = '' THEN ? ELSE client_user_agent END,
       source_url = CASE WHEN source_url = '' THEN ? ELSE source_url END,
       customer_id = CASE WHEN customer_id = '' THEN ? ELSE customer_id END,
       first_touch_json = CASE WHEN first_touch_json = '{}' OR first_touch_json = '' THEN ? ELSE first_touch_json END,
       last_touch_json = CASE WHEN ? != '{}' AND ? != '' THEN ? ELSE last_touch_json END,
       visitor_id = CASE WHEN visitor_id = '' THEN ? ELSE visitor_id END,
       received_at = ?
     WHERE id = ?`,
  ).run(
    newOrderId, newCheckoutToken, newClientId,
    newClickIdType, newClickId, newClickTs,
    incoming.firstClickId, incoming.firstClickType, incoming.firstClickTs,
    newEmail, newPhone,
    newUtm, incoming.userAgent,
    newConsent, newConsentP,
    newMarketing, newMarketing,
    incoming.consentAnalytics, incoming.consentAnalytics,
    incoming.landingParams, incoming.referrerHost, incoming.cartId,
    incoming.cookieSeen, incoming.cookieSeen,
    incoming.pageUrlHasClick,
    incoming.fbp, incoming.fbc, incoming.fbclid,
    incoming.fbclidAt, incoming.fbclidAt,
    incoming.clientIp, incoming.clientUserAgent,
    incoming.sourceUrl, incoming.customerId,
    incoming.firstTouchJson,
    incoming.lastTouchJson, incoming.lastTouchJson, incoming.lastTouchJson,
    incoming.visitorId || '',
    incoming.now, existingRow.id,
  );
}

function insertPixelEvent(db, slug, incoming) {
  db.prepare(
    `INSERT INTO tracking_pixel_events
       (store_slug, order_id, checkout_token, client_id,
        click_ids_json, click_id_type, click_id, click_ts,
        first_click_id, first_click_type, first_click_ts,
        hashed_email, hashed_phone,
        utm_json, user_agent,
        consent_ad_user_data, consent_ad_personalization,
        consent_marketing, consent_analytics,
        landing_params, referrer_host, cart_id,
        cookie_seen, page_url_has_click,
        fbp, fbc, fbclid, fbclid_at, client_ip, client_user_agent,
        source_url, customer_id, first_touch_json, last_touch_json,
        received_at, joined_at, visitor_id)
     VALUES (?,?,?,?, '{}',?,?,?, ?,?,?, ?,?, ?,?, ?,?, ?,?, ?,?,?, ?,?, ?,?,?,?,?,?, ?,?,?,?, ?,?,?)`,
  ).run(
    slug, incoming.orderId, incoming.checkoutToken, incoming.clientId,
    incoming.clickIdType, incoming.clickId, incoming.clickTs,
    incoming.firstClickId, incoming.firstClickType, incoming.firstClickTs,
    incoming.hashedEmail, incoming.hashedPhone,
    incoming.utmJson, incoming.userAgent,
    incoming.consentAdUserData, incoming.consentAdPersonalization,
    incoming.consentMarketing, incoming.consentAnalytics,
    incoming.landingParams, incoming.referrerHost, incoming.cartId,
    incoming.cookieSeen, incoming.pageUrlHasClick,
    incoming.fbp, incoming.fbc, incoming.fbclid, incoming.fbclidAt,
    incoming.clientIp, incoming.clientUserAgent,
    incoming.sourceUrl, incoming.customerId,
    incoming.firstTouchJson, incoming.lastTouchJson,
    incoming.now, '', incoming.visitorId || '',
  );
}

// ── Helpers for cross-row lookups ───────────────────────────────────────────
// Find the latest click for a given client_id (within sinceMs).
export function latestClickForClient(db, slug, clientId, sinceMs) {
  if (!clientId) return null;
  const since = new Date(sinceMs).toISOString();
  return db.prepare(
    `SELECT * FROM tracking_pixel_events
     WHERE store_slug = ? AND client_id = ? AND click_id != '' AND received_at >= ?
     ORDER BY click_ts DESC, received_at DESC LIMIT 1`,
  ).get(slug, clientId, since) || null;
}

// Find the latest click for a given hashed email (within sinceMs, last resort).
export function latestClickForEmail(db, slug, hashedEmail, sinceMs) {
  if (!hashedEmail) return null;
  const since = new Date(sinceMs).toISOString();
  return db.prepare(
    `SELECT * FROM tracking_pixel_events
     WHERE store_slug = ? AND hashed_email = ? AND click_id != '' AND received_at >= ?
     ORDER BY click_ts DESC, received_at DESC LIMIT 1`,
  ).get(slug, hashedEmail, since) || null;
}

// ── mergePixelClick ──────────────────────────────────────────────────────────
// Extended join: order_id → checkout_token → client_id → cart_token/cart_id → hashed email.
// Mutates capture in-place. Returns { pixelRow, pixelConsent, candidates } or null.
// R84: readOnly = true never writes (repair dry run).
export function mergePixelClick(db, store, order, capture, { hashedEmail = '', readOnly = false } = {}) {
  const orderId = String(order?.id || '').replace(/\D/g, '');
  const checkoutToken = String(order?.checkoutToken || '');
  const cartToken = String(order?.cartToken || '');
  const thirtyDaysMs = Date.now() - 30 * 86_400_000;

  // Find the pixel event row via multiple join paths
  let pixelRow = null;
  // 1. By order_id
  if (orderId) {
    pixelRow = db.prepare(
      `SELECT * FROM tracking_pixel_events WHERE store_slug = ? AND order_id = ?`,
    ).get(store.slug, orderId);
  }
  // 2. By checkout_token
  if (!pixelRow && checkoutToken) {
    pixelRow = db.prepare(
      `SELECT * FROM tracking_pixel_events WHERE store_slug = ? AND checkout_token = ?`,
    ).get(store.slug, checkoutToken);
  }
  // 3. By client_id (from an already found pixel row, or via cart_token/cart_id match)
  if (!pixelRow && cartToken) {
    pixelRow = db.prepare(
      `SELECT * FROM tracking_pixel_events WHERE store_slug = ? AND cart_id = ? AND cart_id != ''`,
    ).get(store.slug, cartToken);
  }
  // 4. By hashed email (last resort, within 30 days)
  if (!pixelRow && hashedEmail) {
    pixelRow = latestClickForEmail(db, store.slug, hashedEmail, thirtyDaysMs);
  }

  if (!pixelRow) return null;

  // Record the join
  const now = new Date().toISOString();
  if (!readOnly) db.prepare(`UPDATE tracking_pixel_events SET joined_at = ? WHERE id = ?`).run(now, pixelRow.id);
  if (!readOnly && orderId && !pixelRow.order_id) {
    try {
      db.prepare(`UPDATE tracking_pixel_events SET order_id = ? WHERE id = ?`).run(orderId, pixelRow.id);
    } catch { /* unique conflict */ }
  }

  // Build pixel candidates for the caller
  const pixelCandidates = [];
  if (pixelRow.click_id && pixelRow.click_id_type) {
    const clickTs = Number(pixelRow.click_ts) || 0;
    pixelCandidates.push({ type: pixelRow.click_id_type, id: pixelRow.click_id, ts: clickTs, source: 'pixel_order' });
  }
  // Also look up latest click for same client_id
  if (pixelRow.client_id) {
    const clientRow = latestClickForClient(db, store.slug, pixelRow.client_id, thirtyDaysMs);
    if (clientRow && clientRow.id !== pixelRow.id && clientRow.click_id) {
      pixelCandidates.push({
        type: clientRow.click_id_type, id: clientRow.click_id,
        ts: Number(clientRow.click_ts) || 0, source: 'pixel_client',
      });
    }
  }

  const pixelConsent = pixelRow.consent_ad_user_data
    ? { ad_user_data: pixelRow.consent_ad_user_data, ad_personalization: pixelRow.consent_ad_personalization || pixelRow.consent_ad_user_data }
    : null;

  // If capture already has a click ID, still return for consent/hashes
  if (capture.click_id) {
    return { pixelRow, pixelConsent, candidates: pixelCandidates };
  }

  // Try pixel click ID
  const pixelClickId = pixelRow.click_id || '';
  const pixelClickType = pixelRow.click_id_type || '';
  if (pixelClickId && pixelClickType) {
    const receivedMs = new Date(pixelRow.received_at).getTime();
    if (!Number.isNaN(receivedMs) && (Date.now() - receivedMs) < NINETY_DAYS_MS) {
      capture.click_id = pixelClickId;
      capture.click_id_type = pixelClickType;
      capture.click_source = 'pixel_order';
      capture.click_ts = Number(pixelRow.click_ts) || 0;
    }
  }

  return { pixelRow, pixelConsent, candidates: pixelCandidates };
}

// ── R68: Touchpoint + Identity inserts ──────────────────────────────────────

// A visit is a POST that carries a click ID, any UTM, or an external referrer_host,
// OR comes more than 30 minutes after that client's previous touch.
const THIRTY_MIN_MS = 30 * 60 * 1000;
const STORE_DOMAINS = new Set(); // populated lazily

function isExternalReferrer(host, store) {
  if (!host) return false;
  const h = host.toLowerCase();
  if (h === 'checkout.shopify.com') return false;
  if (store?.shopify_domain && h === store.shopify_domain.toLowerCase()) return false;
  if (store?.feed_domain && h === store.feed_domain.toLowerCase()) return false;
  return true;
}

// R97: which click (if any) brought the visitor to THIS visit. Pure.
// The pixel re-sends the stored click (kept 90 days) on every event, so a stored click
// alone is not this visit's source: a later Klaviyo or TikTok visit must not be credited
// to a Google click from weeks ago. A click counts as fresh when the page URL carried it,
// or it is under 30 minutes old. A stale click is returned as `stale` so the caller can
// record it once at its own timestamp.
export function visitClick(incoming, nowMs = Date.now()) {
  const fresh = (ts) => ts > 0 && nowMs - ts >= -THIRTY_MIN_MS && nowMs - ts < THIRTY_MIN_MS;
  const clickTs = normalizeMs(incoming.clickTs);
  const fbTs = normalizeMs(incoming.fbclidAt);
  const auxTs = normalizeMs(incoming.auxClickTs);
  const candidates = [];
  if (incoming.clickId) {
    candidates.push({
      type: incoming.clickIdType || '', id: incoming.clickId, ts: clickTs,
      fresh: !!incoming.pageUrlHasClick || fresh(clickTs),
    });
  }
  if (incoming.fbclid && incoming.fbclid !== incoming.clickId) {
    candidates.push({ type: 'fbclid', id: incoming.fbclid, ts: fbTs, fresh: fresh(fbTs) });
  }
  if (incoming.auxClickId) {
    candidates.push({ type: incoming.auxClickType, id: incoming.auxClickId, ts: auxTs, fresh: !!incoming.auxFresh || fresh(auxTs) });
  }
  // Newest fresh click wins; the URL click has ts ≈ now so it sorts first.
  const freshOnes = candidates.filter((c) => c.fresh).sort((a, b) => b.ts - a.ts);
  const staleOnes = candidates.filter((c) => !c.fresh && c.ts > 0);
  return { click: freshOnes[0] || null, stale: staleOnes };
}

function normalizeMs(v) {
  const n = Number(v) || 0;
  if (n > 0 && n < 1e12) return n * 1000; // seconds → ms
  return n;
}

const NINETY_DAYS = 90 * 86_400_000;

function insertTouchRow(db, slug, row) {
  try {
    db.prepare(
      `INSERT OR IGNORE INTO tracking_touchpoints
        (store_slug, client_id, ts, kind, channel, click_type, click_id,
         utm_source, utm_medium, utm_campaign, utm_content, utm_term, utm_id,
         referrer_host, landing_path, created_at, visitor_id)
       VALUES (?,?,?,?,?,?,?, ?,?,?,?,?,?, ?,?,?,?)`,
    ).run(
      slug, row.client_id, row.ts, row.kind, row.channel, row.click_type, row.click_id,
      row.utm_source, row.utm_medium, row.utm_campaign, row.utm_content, row.utm_term, row.utm_id,
      row.referrer_host, row.landing_path, row.created_at, row.visitor_id,
    );
  } catch (err) {
    // UNIQUE constraint = idempotent, fine
    if (!String(err?.message || '').includes('UNIQUE')) throw err;
  }
}

function classify(t) {
  if (_classifyTouch) return _classifyTouch(t);
  if (t.click_id && ['gclid', 'gbraid', 'wbraid'].includes(t.click_type)) return 'google';
  if (t.click_id && t.click_type === 'fbclid') return 'meta';
  return 'direct';
}

function insertTouchpointIfVisit(db, store, incoming) {
  if (!incoming.clientId) return;
  const nowMs = Date.now();
  let utm = {};
  try { utm = JSON.parse(incoming.utmJson || '{}'); } catch { /* ignore */ }
  const { click, stale } = visitClick(incoming, nowMs);

  // R97: a stored click we have never recorded (pixel installed or consent given after
  // the click) is recorded once, at the click's own time, so last-paid-click still sees it.
  for (const c of stale) {
    if (nowMs - c.ts > NINETY_DAYS) continue;
    const seen = db.prepare(
      `SELECT 1 FROM tracking_touchpoints WHERE store_slug = ? AND client_id = ? AND click_id = ? LIMIT 1`,
    ).get(store.slug, incoming.clientId, c.id);
    if (seen) continue;
    insertTouchRow(db, store.slug, {
      client_id: incoming.clientId, ts: c.ts, kind: 'click_recovered',
      channel: classify({ click_type: c.type, click_id: c.id }),
      click_type: c.type, click_id: c.id,
      utm_source: '', utm_medium: '', utm_campaign: '', utm_content: '', utm_term: '', utm_id: '',
      referrer_host: '', landing_path: '', created_at: incoming.now, visitor_id: incoming.visitorId || '',
    });
  }

  const hasClickId = !!click;
  const hasUtm = !!(utm.source || utm.medium || utm.campaign || utm.content || utm.term || utm.id);
  const hasExternalRef = isExternalReferrer(incoming.referrerHost, store);

  if (!hasClickId && !hasUtm && !hasExternalRef) {
    // Check 30-min gap
    const lastTouch = db.prepare(
      `SELECT ts FROM tracking_touchpoints WHERE store_slug = ? AND client_id = ? AND kind = 'visit' ORDER BY ts DESC LIMIT 1`,
    ).get(store.slug, incoming.clientId);
    if (lastTouch && (nowMs - lastTouch.ts) < THIRTY_MIN_MS) return;
  }

  const clickType = click ? click.type : '';
  const clickId = click ? click.id : '';
  const channel = classify({
    click_type: clickType,
    click_id: clickId,
    utm_source: utm.source || '',
    utm_medium: utm.medium || '',
    referrer_host: hasExternalRef ? (incoming.referrerHost || '') : '',
  });

  insertTouchRow(db, store.slug, {
    client_id: incoming.clientId, ts: nowMs, kind: 'visit', channel,
    click_type: clickType, click_id: clickId,
    utm_source: utm.source || '', utm_medium: utm.medium || '', utm_campaign: utm.campaign || '',
    utm_content: utm.content || '', utm_term: utm.term || '', utm_id: utm.id || '',
    referrer_host: incoming.referrerHost || '', landing_path: incoming.landingPath || '',
    created_at: incoming.now, visitor_id: incoming.visitorId || '',
  });
}

// R97: aux click (newest wins, never wiped by an empty one) + sale-of-data consent.
function saveAuxFields(db, slug, checkoutToken, orderId, incoming) {
  if (!incoming.auxClickId && !incoming.consentSaleOfData) return;
  const row = findPixelEvent(db, slug, checkoutToken, orderId);
  if (!row) return;
  const takeAux = incoming.auxClickId && (!row.aux_click_id || (incoming.auxClickTs || 0) >= (row.aux_click_ts || 0));
  db.prepare(
    `UPDATE tracking_pixel_events SET
       aux_click_type = ?, aux_click_id = ?, aux_click_ts = ?,
       consent_sale_of_data = CASE WHEN ? != '' THEN ? ELSE consent_sale_of_data END
     WHERE id = ?`,
  ).run(
    takeAux ? incoming.auxClickType : row.aux_click_type,
    takeAux ? incoming.auxClickId : row.aux_click_id,
    takeAux ? (incoming.auxClickTs || 0) : row.aux_click_ts,
    incoming.consentSaleOfData, incoming.consentSaleOfData, row.id,
  );
}

// R100: merge the consent choice. An explicit answer (granted / declined) replaces what was
// stored; unanswered or empty never overwrites an earlier answer.
export function mergeConsentDecision(existing, incoming) {
  const inc = normalizeConsentDecision(incoming);
  if (inc === 'granted' || inc === 'declined') return inc;
  return normalizeConsentDecision(existing) || inc;
}
function saveConsentChoice(db, slug, checkoutToken, orderId, incoming) {
  if (!incoming.consentDecision) return;
  const row = findPixelEvent(db, slug, checkoutToken, orderId);
  if (!row) return;
  const next = mergeConsentDecision(row.consent_decision, incoming.consentDecision);
  if (next === row.consent_decision) return;
  db.prepare(`UPDATE tracking_pixel_events SET consent_decision = ?, consent_source = ? WHERE id = ?`)
    .run(next, incoming.consentSource || 'pixel', row.id);
}

// ── R78: Funnel events (add-to-cart / initiate-checkout) ────────────────────

function parseJsonObject(text) {
  if (!text) return {};
  if (typeof text === 'object') return text;
  try {
    const v = JSON.parse(String(text));
    return v && typeof v === 'object' ? v : {};
  } catch { return {}; }
}

/**
 * Resolve the marketing touch for a funnel event. Pure.
 * Precedence: the event's own signals (click id, UTMs, external referrer),
 * then the browser's stored last touch, then nothing (direct).
 */
export function resolveFunnelTouch(body = {}, store = null) {
  const b = body || {};
  const ownUtm = parseJsonObject(b.utm_json);
  const own = {
    click_type: String(b.click_id_type || '').trim().slice(0, 30),
    click_id: String(b.click_id || '').trim().slice(0, 300),
    utm_source: cleanUtmValue(ownUtm.source),
    utm_medium: cleanUtmValue(ownUtm.medium),
    utm_campaign: cleanUtmValue(ownUtm.campaign),
    utm_content: cleanUtmValue(ownUtm.content),
    utm_term: cleanUtmValue(ownUtm.term),
    utm_id: cleanUtmValue(ownUtm.id),
    referrer_host: String(b.referrer_host || '').trim().toLowerCase().slice(0, 200),
    landing_path: String(b.landing_path || '').slice(0, 500),
  };
  const fbclid = String(b.fbclid || '').trim().slice(0, 300);
  if (!own.click_id && fbclid) { own.click_id = fbclid; own.click_type = 'fbclid'; }
  if (!own.click_id) own.click_type = '';

  const lt = parseJsonObject(b.last_touch_json);
  const ltUtm = (lt.utm && typeof lt.utm === 'object') ? lt.utm : {};
  const last = {
    click_type: String(lt.click_type || '').trim().slice(0, 30),
    click_id: String(lt.click_id || '').trim().slice(0, 300),
    utm_source: cleanUtmValue(ltUtm.source),
    utm_medium: cleanUtmValue(ltUtm.medium),
    utm_campaign: cleanUtmValue(ltUtm.campaign),
    utm_content: cleanUtmValue(ltUtm.content),
    utm_term: cleanUtmValue(ltUtm.term),
    utm_id: cleanUtmValue(ltUtm.id),
    referrer_host: String(lt.referrer_host || '').trim().toLowerCase().slice(0, 200),
    landing_path: String(lt.landing_path || '').slice(0, 500),
  };
  if (!last.click_id) last.click_type = '';

  const hasUtm = (t) => !!(t.utm_source || t.utm_medium || t.utm_campaign || t.utm_content || t.utm_term || t.utm_id);
  const ownExternalRef = isExternalReferrer(own.referrer_host, store);
  const ownHasSignal = !!own.click_id || hasUtm(own) || ownExternalRef;
  const lastHasSignal = !!last.click_id || hasUtm(last) || isExternalReferrer(last.referrer_host, store);

  let touch;
  if (ownHasSignal) {
    touch = { ...own, referrer_host: ownExternalRef ? own.referrer_host : '' };
    // The pixel re-sends the stored click on every event. When that click is the
    // one the last touch recorded, keep the last touch's UTMs (checkout has none).
    if (!hasUtm(own) && last.click_id && last.click_id === own.click_id) {
      touch = { ...last };
    }
  } else if (lastHasSignal) {
    touch = { ...last };
  } else {
    touch = {
      click_type: '', click_id: '', utm_source: '', utm_medium: '', utm_campaign: '',
      utm_content: '', utm_term: '', utm_id: '', referrer_host: '', landing_path: own.landing_path,
    };
  }
  const channel = _classifyTouch({
    click_type: touch.click_type,
    click_id: touch.click_id,
    utm_source: touch.utm_source,
    utm_medium: touch.utm_medium,
    referrer_host: touch.referrer_host,
  }) || 'direct';
  return { channel, ...touch };
}

/** Idempotent insert of one add-to-cart / initiate-checkout event. */
export function insertFunnelEvent(db, store, incoming = {}) {
  const event = String(incoming.event || '').trim();
  if (event !== 'atc' && event !== 'ic') return { inserted: false };
  const eventId = String(incoming.event_id || '').trim().slice(0, 200);
  const clientId = String(incoming.client_id || '').trim().slice(0, 200);
  const touch = resolveFunnelTouch(incoming, store);
  const quantity = Math.max(0, Math.floor(Number(incoming.quantity) || 0));
  const valueNum = Number(incoming.value);
  const value = Number.isFinite(valueNum) && valueNum > 0 ? Math.round(valueNum * 100) / 100 : 0;
  const currency = String(incoming.currency || '').trim().toUpperCase().slice(0, 8);
  const productId = String(incoming.product_id || '').replace(/\D/g, '').slice(0, 50);
  const variantId = String(incoming.variant_id || '').replace(/\D/g, '').slice(0, 50);
  const result = db.prepare(
    `INSERT OR IGNORE INTO tracking_funnel_events
       (store_slug, client_id, ts, event, event_id, channel, click_type, click_id,
        utm_source, utm_medium, utm_campaign, utm_content, utm_term, utm_id,
        referrer_host, landing_path, product_id, variant_id, quantity, value, currency, created_at)
     VALUES (?,?,?,?,?,?,?,?, ?,?,?,?,?,?, ?,?,?,?,?,?,?,?)`,
  ).run(
    store.slug, clientId, Date.now(), event, eventId, touch.channel, touch.click_type, touch.click_id,
    touch.utm_source, touch.utm_medium, touch.utm_campaign, touch.utm_content, touch.utm_term, touch.utm_id,
    touch.referrer_host, touch.landing_path, productId, variantId, quantity, value, currency,
    new Date().toISOString(),
  );
  return { inserted: Number(result?.changes || 0) > 0 };
}

function upsertIdentity(db, slug, incoming) {
  if (!incoming.clientId) return;
  const custId = incoming.customerId || '';
  const emailHash = incoming.hashedEmail || '';
  const phoneHash = incoming.hashedPhone || '';
  if (!custId && !emailHash && !phoneHash) return;
  const now = incoming.now;
  try {
    db.prepare(
      `INSERT INTO tracking_identity (store_slug, client_id, customer_id, email_hash, phone_hash, first_seen, last_seen, visitor_id)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(store_slug, client_id, customer_id, email_hash, phone_hash) DO UPDATE SET last_seen = ?,
         visitor_id = CASE WHEN visitor_id = '' THEN excluded.visitor_id ELSE visitor_id END`,
    ).run(slug, incoming.clientId, custId, emailHash, phoneHash, now, now, incoming.visitorId || '', now);
  } catch {
    // constraint violation — ignore
  }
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
