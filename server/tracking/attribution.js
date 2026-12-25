// R68: Attribution engine — channel classification, identity resolution,
// touchpoint path loading, and order attribution.
// Pure where possible; DB calls are isolated to named functions.

import { onlineStoreSkipReason, orderNetValue, hashEmail, hashPhone } from './capture.js';
import { orderTouches, mergeOrderTouches } from './orderTouches.js';

// ── Channel classification ───────────────────────────────────────────────────
// Rules run in order; first match wins.

const GOOGLE_CLICK_TYPES = new Set(['gclid', 'gbraid', 'wbraid']);
const META_CLICK_TYPES = new Set(['fbclid']);

// R97: other ad platforms. Click ID param (lowercased) → channel.
// Kept apart from the Google/Meta click so they never replace a stored gclid.
export const AUX_CLICK_CHANNELS = {
  ttclid: 'tiktok',
  msclkid: 'microsoft',
  epik: 'pinterest',
  sccid: 'snapchat',
  rdt_cid: 'reddit',
  twclid: 'x',
  li_fat_id: 'linkedin',
};
export const AUX_CLICK_TYPES = Object.keys(AUX_CLICK_CHANNELS);
// Every channel that counts as a paid click for last-paid-click attribution.
export const PAID_CHANNELS = new Set(['google', 'meta', ...Object.values(AUX_CLICK_CHANNELS)]);

const GOOGLE_UTM_SOURCES = new Set(['google', 'adwords', 'youtube']);
const GOOGLE_PAID_MEDIUMS = new Set(['cpc', 'ppc', 'paid', 'pmax', 'paidsearch', 'display', 'video']);
const META_UTM_SOURCES = new Set(['facebook', 'fb', 'instagram', 'ig', 'meta', 'an', 'messenger']);
const META_PAID_MEDIUMS = new Set(['paid', 'cpc', 'paid_social', 'paidsocial', 'ads']);
const EMAIL_SOURCES = new Set(['klaviyo', 'shopify_email', 'omnisend', 'mailchimp', 'postscript', 'attentive', 'sms']);
const AUX_UTM_SOURCES = {
  tiktok: ['tiktok', 'tt', 'tiktok_ads', 'tiktokads'],
  microsoft: ['bing', 'microsoft', 'msads', 'microsoftads', 'bingads'],
  pinterest: ['pinterest', 'pin'],
  snapchat: ['snapchat', 'snap'],
  reddit: ['reddit'],
  x: ['twitter', 'x'],
  linkedin: ['linkedin'],
};
const AUX_SOURCE_TO_CHANNEL = new Map();
for (const [ch, sources] of Object.entries(AUX_UTM_SOURCES)) for (const s of sources) AUX_SOURCE_TO_CHANNEL.set(s, ch);
const ALL_PAID_MEDIUMS = new Set([...GOOGLE_PAID_MEDIUMS, ...META_PAID_MEDIUMS, 'cpm', 'social_paid', 'paid-social']);

const SEARCH_ENGINE_HOSTS = ['google.', 'bing.', 'duckduckgo.', 'yahoo.', 'ecosia.'];

export function classifyTouch(t) {
  const clickType = String(t?.click_type || '').toLowerCase();
  const clickId = String(t?.click_id || '');
  const utmSource = String(t?.utm_source || '').toLowerCase();
  const utmMedium = String(t?.utm_medium || '').toLowerCase();
  const referrer = String(t?.referrer_host || '').toLowerCase();

  // 1. Click ID
  if (clickId) {
    if (GOOGLE_CLICK_TYPES.has(clickType)) return 'google';
    if (META_CLICK_TYPES.has(clickType)) return 'meta';
    if (AUX_CLICK_CHANNELS[clickType]) return AUX_CLICK_CHANNELS[clickType];
  }

  // 2. UTM rules
  if (utmSource || utmMedium) {
    if (GOOGLE_UTM_SOURCES.has(utmSource) && GOOGLE_PAID_MEDIUMS.has(utmMedium)) return 'google';
    if (META_UTM_SOURCES.has(utmSource) && META_PAID_MEDIUMS.has(utmMedium)) return 'meta';
    if (AUX_SOURCE_TO_CHANNEL.has(utmSource) && ALL_PAID_MEDIUMS.has(utmMedium)) return AUX_SOURCE_TO_CHANNEL.get(utmSource);
    if (utmMedium === 'email' || utmMedium === 'sms' || EMAIL_SOURCES.has(utmSource)) return 'email';
    if (ALL_PAID_MEDIUMS.has(utmMedium)) return 'other';
    // R97: a known platform without a paid medium (bio link, organic post) is organic, not direct.
    if (GOOGLE_UTM_SOURCES.has(utmSource) || META_UTM_SOURCES.has(utmSource) || AUX_SOURCE_TO_CHANNEL.has(utmSource)) return 'organic';
  }

  // 3. Referrer
  if (referrer) {
    for (const engine of SEARCH_ENGINE_HOSTS) {
      if (referrer.includes(engine)) return 'organic';
    }
    return 'organic'; // any external referrer = organic
  }

  // 4. Nothing = direct
  return 'direct';
}

// ── R78: UTM cleaning + campaign / ad set / ad derivation ─────────────────────

// Trim, cap at 200 chars, and drop unreplaced macros such as {{campaign.id}} or {campaignid}.
export function cleanUtmValue(value) {
  const v = String(value ?? '').trim();
  if (!v || /[{}]/.test(v)) return '';
  return v.slice(0, 200);
}

function touchUtm(touch) {
  const t = touch || {};
  const u = (t.utm && typeof t.utm === 'object') ? t.utm : {};
  return {
    source: cleanUtmValue(t.utm_source ?? u.source),
    medium: cleanUtmValue(t.utm_medium ?? u.medium),
    campaign: cleanUtmValue(t.utm_campaign ?? u.campaign),
    content: cleanUtmValue(t.utm_content ?? u.content),
    term: cleanUtmValue(t.utm_term ?? u.term),
    id: cleanUtmValue(t.utm_id ?? u.id),
  };
}

/**
 * Map a winning touch to { attr_campaign, attr_adset, attr_ad }.
 * Accepts touchpoint rows (utm_*) or the pixel JSON shape ({ utm: { … } }).
 */
export function deriveAttrFields(touch, channel) {
  const u = touchUtm(touch);
  // R113: an ID always beats a name (names change and repeat).
  const isId = (v) => /^\d{6,}$/.test(v);
  if (channel === 'google') {
    // gad_campaignid is written by Google itself (auto-tagging), so it works with no URL suffix.
    const own = cleanUtmValue(touch?.gad_campaignid);
    const campaign = [u.campaign, u.id, own].find(isId) || u.campaign || u.id || own;
    const group = cleanUtmValue(touch?.gadid);
    // Live suffix: utm_content={creative} + gadid={adgroupid}. The pixel only keeps utm_content;
    // campaignMap.js turns a creative id into its ad group when the table is built.
    return { attr_campaign: campaign, attr_adset: group || u.content, attr_ad: group && group !== u.content ? u.content : '' };
  }
  if (channel === 'meta') {
    // Meta Launch: utm_campaign=campaign id, utm_term=ad set id, utm_content=ad id
    return { attr_campaign: [u.campaign, u.id].find(isId) || u.campaign || u.id, attr_adset: u.term, attr_ad: u.content };
  }
  return { attr_campaign: u.campaign, attr_adset: u.term, attr_ad: u.content };
}

function parseTouchJson(text) {
  if (!text) return null;
  if (typeof text === 'object') return text;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}

// ── Order channel override ──────────────────────────────────────────────────

export function orderChannelOverride(order) {
  const skipReason = onlineStoreSkipReason(order);
  if (!skipReason) return null; // normal Online Store order

  const reason = String(skipReason).toLowerCase();
  if (reason.includes('shop') && !reason.includes('online store')) return 'shop_app';
  const sourceName = String(order?.sourceName || order?.webhookSourceName || '').toLowerCase();
  if (sourceName === 'shopify_draft_order' || reason.includes('draft')) return 'other';
  if (reason.includes('pos') || reason.includes('point of sale')) return 'other';
  return 'other';
}

// ── Identity resolution ─────────────────────────────────────────────────────
// Two-hop expansion: start with the order's known keys, find all client_ids
// linked through any shared key, then one more hop. Hard cap 50 client_ids.

export function resolveIdentity(db, slug, { clientIds = [], customerId = '', emailHash = '', phoneHash = '' } = {}) {
  const allClientIds = new Set(clientIds);
  const CAP = 50;

  function expandFromKeys(keys) {
    if (!keys.length) return;
    const conditions = [];
    const params = [slug];
    for (const { col, val } of keys) {
      if (val) {
        conditions.push(`${col} = ?`);
        params.push(val);
      }
    }
    if (!conditions.length) return;
    const rows = db.prepare(
      `SELECT DISTINCT client_id FROM tracking_identity
       WHERE store_slug = ? AND (${conditions.join(' OR ')}) AND client_id != ''
       LIMIT ${CAP}`,
    ).all(...params);
    for (const r of rows) {
      if (allClientIds.size >= CAP) break;
      allClientIds.add(r.client_id);
    }
  }

  // Hop 1: from order's known keys
  const keys1 = [
    { col: 'customer_id', val: customerId },
    { col: 'email_hash', val: emailHash },
    { col: 'phone_hash', val: phoneHash },
  ];
  for (const cid of clientIds) {
    keys1.push({ col: 'client_id', val: cid });
  }
  expandFromKeys(keys1);

  // Hop 2: from newly found client_ids, find their other keys, then expand again
  if (allClientIds.size > 0 && allClientIds.size < CAP) {
    const cidList = [...allClientIds].slice(0, CAP);
    const placeholders = cidList.map(() => '?').join(',');
    const hop2Rows = db.prepare(
      `SELECT DISTINCT customer_id, email_hash, phone_hash FROM tracking_identity
       WHERE store_slug = ? AND client_id IN (${placeholders})`,
    ).all(slug, ...cidList);

    const keys2 = [];
    for (const r of hop2Rows) {
      if (r.customer_id) keys2.push({ col: 'customer_id', val: r.customer_id });
      if (r.email_hash) keys2.push({ col: 'email_hash', val: r.email_hash });
      if (r.phone_hash) keys2.push({ col: 'phone_hash', val: r.phone_hash });
    }
    expandFromKeys(keys2);
  }

  return [...allClientIds];
}

// ── Load touchpoint path ────────────────────────────────────────────────────

export function loadPath(db, slug, clientIds, orderTs, lookbackDays = 90) {
  if (!clientIds.length) return [];
  const sinceTs = orderTs - lookbackDays * 86_400_000;
  const placeholders = clientIds.map(() => '?').join(',');
  return db.prepare(
    `SELECT * FROM tracking_touchpoints
     WHERE store_slug = ? AND client_id IN (${placeholders})
       AND ts >= ? AND ts < ?
     ORDER BY ts ASC
     LIMIT 500`,
  ).all(slug, ...clientIds, sinceTs, orderTs);
}

// ── R113: order evidence + campaign lookup ─────────────────────────────────

/** Channel of a touch read from the order (adds Google's own auto-tagging params). */
export function classifyOrderTouch(t) {
  const ch = classifyTouch(t);
  if (!PAID_CHANNELS.has(ch) && !t.click_id && (t.gad_campaignid || t.gad_source)) return 'google';
  return ch;
}

const CLICK_LOOKUP = `SELECT * FROM tracking_touchpoints WHERE store_slug = ? AND click_id = ? AND (utm_campaign != '' OR utm_id != '')
  ORDER BY ts DESC LIMIT 1`;

/** The same click seen elsewhere (another visit, or Google's own click log) names the campaign. */
function fillFromClick(db, slug, t) {
  if (!t.click_id || deriveAttrFields(t, t.channel).attr_campaign) return;
  const seen = db.prepare(CLICK_LOOKUP).get(slug, t.click_id);
  if (seen) {
    for (const k of ['utm_campaign', 'utm_content', 'utm_term', 'utm_id']) if (!t[k]) t[k] = seen[k];
    return;
  }
  try {
    const log = db.prepare("SELECT campaign_id, adset_id FROM tracking_click_campaigns WHERE store_slug = ? AND click_id = ? AND status = 'found'").get(slug, t.click_id);
    if (log) { t.gad_campaignid = log.campaign_id; t.gadid = log.adset_id || ''; t.src = 'click_log'; }
  } catch { /* table missing */ }
}

/** Where the winning campaign came from: url (pixel), order, click_log or ''. */
function matchSource(t, campaign) {
  if (!campaign) return '';
  if (t?.src === 'click_log') return 'click_log';
  return t?.kind === 'order' ? 'order' : 'url';
}

// ── Attribute a single order ─────────────────────────────────────────────────

export function attributeOrder({ order, path, windowDays = 7, pixelRow = null }) {
  // Check for channel override (shop app, POS, draft)
  const override = orderChannelOverride(order);
  if (override) {
    return {
      last_click_channel: override,
      last_paid_channel: override,
      last_paid_click_type: '',
      last_paid_click_id: '',
      last_paid_ts: 0,
      is_returning: isReturning(order),
      path: [],
      rule: 'shop_app',
      attr_campaign: '',
      attr_adset: '',
      attr_ad: '',
      last_click_campaign: '',
      last_click_adset: '',
      last_click_ad: '',
      first_click_channel: override,
      first_click_ts: 0,
      first_click_campaign: '',
      first_click_adset: '',
      first_click_ad: '',
    };
  }

  const orderTs = order?.processedAt ? new Date(order.processedAt).getTime() : Date.now();
  const windowMs = windowDays * 86_400_000;

  // Last click channel from path
  let lastClickChannel = 'direct';
  let lastClickRule = 'direct';
  if (path.length > 0) {
    const lastTouch = path[path.length - 1];
    lastClickChannel = lastTouch.channel || 'direct';
    lastClickRule = lastTouch.click_id ? 'click_id' : (lastTouch.utm_source ? 'utm' : (lastTouch.referrer_host ? 'referrer' : 'direct'));
  } else {
    // Fall back to order's own capture signals
    const fb = fallbackFromOrder(order, pixelRow);
    lastClickChannel = fb.channel;
    lastClickRule = fb.rule;
  }

  // Last paid click within window
  let lastPaidChannel = lastClickChannel;
  let lastPaidClickType = '';
  let lastPaidClickId = '';
  let lastPaidTs = 0;
  let paidRule = lastClickRule;
  let winner = null;

  for (let i = path.length - 1; i >= 0; i--) {
    const t = path[i];
    if (PAID_CHANNELS.has(t.channel) && (orderTs - t.ts) <= windowMs) {
      lastPaidChannel = t.channel;
      lastPaidClickType = t.click_type || '';
      lastPaidClickId = t.click_id || '';
      lastPaidTs = t.ts;
      paidRule = t.click_id ? 'click_id' : 'utm';
      winner = t;
      break;
    }
  }

  // Truncate path for storage: cap at 50, truncate click IDs to last 6 chars
  const truncatedPath = path.slice(-50).map(t => ({
    ts: t.ts,
    channel: t.channel,
    click_type: t.click_type || '',
    click_id: t.click_id ? t.click_id.slice(-6) : '',
  }));

  // R78: winning touch → campaign / ad set / ad
  let attr;
  if (winner) attr = deriveAttrFields(winner, lastPaidChannel);
  else if (path.length > 0) attr = deriveAttrFields(path[path.length - 1], lastClickChannel);
  else attr = deriveAttrFields(parseTouchJson(pixelRow?.last_touch_json) || {}, lastClickChannel);

  // R80: last-click and first-click campaign / ad set / ad
  let lastClickAttr;
  let firstClickChannel; let firstClickTs; let firstClickAttr;
  if (path.length > 0) {
    lastClickAttr = deriveAttrFields(path[path.length - 1], lastClickChannel);
    firstClickChannel = path[0].channel || 'direct';
    firstClickTs = path[0].ts || 0;
    firstClickAttr = deriveAttrFields(path[0], firstClickChannel);
  } else {
    lastClickAttr = deriveAttrFields(parseTouchJson(pixelRow?.last_touch_json) || {}, lastClickChannel);
    firstClickChannel = lastClickChannel;
    firstClickTs = 0;
    firstClickAttr = lastClickAttr;
  }

  return {
    last_click_campaign: lastClickAttr.attr_campaign,
    last_click_adset: lastClickAttr.attr_adset,
    last_click_ad: lastClickAttr.attr_ad,
    first_click_channel: firstClickChannel,
    first_click_ts: firstClickTs,
    first_click_campaign: firstClickAttr.attr_campaign,
    first_click_adset: firstClickAttr.attr_adset,
    first_click_ad: firstClickAttr.attr_ad,
    last_click_channel: lastClickChannel,
    last_paid_channel: lastPaidChannel,
    last_paid_click_type: lastPaidClickType,
    last_paid_click_id: lastPaidClickId,
    last_paid_ts: lastPaidTs,
    is_returning: isReturning(order),
    path: truncatedPath,
    rule: paidRule !== lastClickRule && lastPaidChannel !== lastClickChannel ? 'identity_paid_click' : paidRule,
    attr_campaign: attr.attr_campaign,
    attr_adset: attr.attr_adset,
    attr_ad: attr.attr_ad,
    attr_match: matchSource(winner || path[path.length - 1] || null, attr.attr_campaign),
  };
}

function isReturning(order) {
  const numOrders = order?.customer?.numberOfOrders ?? order?.customer?.orders_count;
  if (numOrders != null) {
    const n = parseInt(numOrders, 10);
    if (Number.isFinite(n)) return n > 1 ? 1 : 0;
  }
  return 0;
}

// R97: parse the theme snippet's `_moar_aux` cart attribute ("type:id:ts"). Pure.
export function orderAuxClick(order) {
  const attrs = [...(order?.customAttributes || []), ...(order?.noteAttributes || [])];
  for (const a of attrs) {
    const key = String(a?.key ?? a?.name ?? '');
    if (key !== '_moar_aux') continue;
    const parts = String(a?.value || '').split(':');
    const type = String(parts[0] || '').toLowerCase();
    const id = parts[1] || '';
    if (AUX_CLICK_CHANNELS[type] && id) return { type, id, ts: Number(parts[2]) || 0 };
  }
  return null;
}

// R97: install / consent signals for one order (feeds the Health tab). Pure.
export function orderSignals(order, pixelRow) {
  const attrs = [...(order?.customAttributes || []), ...(order?.noteAttributes || [])];
  const keys = new Set(attrs.map((a) => String(a?.key ?? a?.name ?? '')));
  const marketing = String(pixelRow?.consent_marketing ?? '');
  const sale = String(pixelRow?.consent_sale_of_data ?? '');
  // R100: the recorded choice wins; old pixels only had marketing yes / no.
  const dec = String(pixelRow?.consent_decision ?? '');
  const consent = dec === 'granted' || (!dec && marketing === '1') ? 'granted'
    : dec === 'declined' ? 'denied'
      : dec === 'unanswered' ? 'unanswered'
        : marketing === '0' ? 'denied' : 'unknown';
  return {
    snippet: keys.has('_moar_vid') ? 1 : 0,
    pixel: pixelRow ? 1 : 0,
    consent,
    sale_of_data: sale === '0' ? 'opted_out' : sale === '1' ? 'allowed' : 'unknown',
  };
}

function fallbackFromOrder(order, pixelRow) {
  // Try pixel row first
  if (pixelRow) {
    if (pixelRow.click_id) {
      const type = String(pixelRow.click_id_type || '').toLowerCase();
      if (['gclid', 'gbraid', 'wbraid'].includes(type)) return { channel: 'google', rule: 'click_id' };
      if (type === 'fbclid') return { channel: 'meta', rule: 'click_id' };
    }
    if (pixelRow.fbclid) return { channel: 'meta', rule: 'click_id' };
    // R97: TikTok / Microsoft / Pinterest / … click captured by the pixel
    const auxType = String(pixelRow.aux_click_type || '').toLowerCase();
    if (pixelRow.aux_click_id && AUX_CLICK_CHANNELS[auxType]) return { channel: AUX_CLICK_CHANNELS[auxType], rule: 'click_id' };
  }

  // R97: `_moar_aux` cart attribute written by the theme snippet ("type:id:ts")
  const auxAttr = orderAuxClick(order);
  if (auxAttr) return { channel: AUX_CLICK_CHANNELS[auxAttr.type], rule: 'click_id' };

  // Try order landing_site UTMs
  const landingSite = order?.landingSite || '';
  if (landingSite) {
    try {
      const url = new URL(landingSite.startsWith('http') ? landingSite : `https://x.com${landingSite}`);
      const params = url.searchParams;
      for (const type of ['gclid', 'gbraid', 'wbraid']) {
        if (params.get(type)) return { channel: 'google', rule: 'click_id' };
      }
      if (params.get('fbclid')) return { channel: 'meta', rule: 'click_id' };
      for (const [k, v] of params) {
        const ch = AUX_CLICK_CHANNELS[String(k).toLowerCase()];
        if (ch && v) return { channel: ch, rule: 'click_id' };
      }
      const src = (params.get('utm_source') || '').toLowerCase();
      const med = (params.get('utm_medium') || '').toLowerCase();
      const touch = { utm_source: src, utm_medium: med, referrer_host: '' };
      const ch = classifyTouch(touch);
      if (ch !== 'direct') return { channel: ch, rule: 'utm' };
    } catch { /* ignore */ }
  }

  // Try referring_site
  const ref = order?.referringSite || '';
  if (ref) {
    try {
      const host = new URL(ref.startsWith('http') ? ref : `https://${ref}`).hostname;
      const ch = classifyTouch({ referrer_host: host });
      if (ch !== 'direct') return { channel: ch, rule: 'referrer' };
    } catch { /* ignore */ }
  }

  return { channel: 'direct', rule: 'direct' };
}

// ── Attribute and store ─────────────────────────────────────────────────────

export function attributeAndStore(db, store, order, { pixelRow = null } = {}) {
  const orderId = String(order?.id || '').replace(/\D/g, '');
  if (!orderId) return null;

  const slug = store.slug;
  const orderTs = order?.processedAt ? new Date(order.processedAt).getTime() : Date.now();

  // Get config for window
  const cfg = db.prepare('SELECT attribution_window_days FROM tracking_config WHERE store_slug = ?').get(slug);
  const windowDays = cfg?.attribution_window_days || 7;

  // Build identity keys
  const clientIds = [];
  if (pixelRow?.client_id) clientIds.push(pixelRow.client_id);
  const customerEmail = order?.customer?.email || order?.webhookEmail || '';
  const customerId = String(order?.customer?.id || '').replace(/\D/g, '') || '';
  let emailHash = '', phoneHash = '';
  if (customerEmail) emailHash = hashEmail(customerEmail);
  if (order?.customer?.phone) phoneHash = hashPhone(order.customer.phone, store.market === 'UK' ? 'GB' : store.market);

  // Resolve identity
  const allClientIds = resolveIdentity(db, slug, { clientIds, customerId, emailHash, phoneHash });

  // Load touchpoint path, then add what the order itself knows (R113).
  // A recompute without the full Shopify order reuses the touches saved the first time.
  let touches = orderTouches(order);
  if (!touches.length) {
    try { touches = JSON.parse(db.prepare('SELECT order_touches_json FROM tracking_order_attribution WHERE store_slug = ? AND order_id = ?').get(slug, orderId)?.order_touches_json || '[]'); } catch { touches = []; }
  }
  const path = mergeOrderTouches(loadPath(db, slug, allClientIds, orderTs), touches, {
    orderTs, windowDays, classify: classifyOrderTouch, isPaid: (ch) => PAID_CHANNELS.has(ch),
  });
  for (const t of path) fillFromClick(db, slug, t);

  // Attribute
  const result = attributeOrder({ order, path, windowDays, pixelRow });

  // Check if returning via prior attributed orders (identity-based)
  if (!result.is_returning && allClientIds.length > 0) {
    const placeholders = allClientIds.map(() => '?').join(',');
    // Find any earlier order from this identity cluster
    const priorOrder = db.prepare(
      `SELECT 1 FROM tracking_order_attribution a
       JOIN tracking_identity i ON a.store_slug = i.store_slug
       WHERE a.store_slug = ? AND a.order_id != ? AND a.order_ts < ?
         AND i.client_id IN (${placeholders})
       LIMIT 1`,
    ).get(slug, orderId, orderTs, ...allClientIds);
    if (priorOrder) result.is_returning = 1;
  }

  // Value
  const { value, currency } = orderNetValue(order);

  // Identity summary (counts only, no hashes)
  const identitySummary = {
    client_ids: allClientIds.length,
    has_customer_id: !!customerId,
    has_email: !!emailHash,
    has_phone: !!phoneHash,
  };

  const now = new Date().toISOString();

  // Upsert
  db.prepare(
    `INSERT INTO tracking_order_attribution
       (store_slug, order_id, order_name, order_ts, source_name, value, currency,
        is_returning, last_click_channel, last_paid_channel,
        last_paid_click_type, last_paid_click_id, last_paid_ts,
        window_days, path_json, identity_json, first_touch_json, last_touch_json,
        rule, computed_at, attr_campaign, attr_adset, attr_ad, attr_v,
        last_click_campaign, last_click_adset, last_click_ad,
        first_click_channel, first_click_ts, first_click_campaign, first_click_adset, first_click_ad, attr_v2)
     VALUES (?,?,?,?,?,?,?, ?,?,?, ?,?,?, ?,?,?,?,?, ?,?, ?,?,?,1, ?,?,?, ?,?,?,?,?,1)
     ON CONFLICT(store_slug, order_id) DO UPDATE SET
       order_name=excluded.order_name, order_ts=excluded.order_ts,
       source_name=excluded.source_name, value=excluded.value, currency=excluded.currency,
       is_returning=excluded.is_returning,
       last_click_channel=excluded.last_click_channel,
       last_paid_channel=excluded.last_paid_channel,
       last_paid_click_type=excluded.last_paid_click_type,
       last_paid_click_id=excluded.last_paid_click_id,
       last_paid_ts=excluded.last_paid_ts,
       window_days=excluded.window_days,
       path_json=excluded.path_json,
       identity_json=excluded.identity_json,
       first_touch_json=excluded.first_touch_json,
       last_touch_json=excluded.last_touch_json,
       rule=excluded.rule,
       computed_at=excluded.computed_at,
       attr_campaign=excluded.attr_campaign,
       attr_adset=excluded.attr_adset,
       attr_ad=excluded.attr_ad,
       attr_v=1,
       last_click_campaign=excluded.last_click_campaign,
       last_click_adset=excluded.last_click_adset,
       last_click_ad=excluded.last_click_ad,
       first_click_channel=excluded.first_click_channel,
       first_click_ts=excluded.first_click_ts,
       first_click_campaign=excluded.first_click_campaign,
       first_click_adset=excluded.first_click_adset,
       first_click_ad=excluded.first_click_ad,
       attr_v2=1`,
  ).run(
    slug, orderId, order?.name || '', orderTs,
    order?.sourceName || '', value, currency,
    result.is_returning,
    result.last_click_channel, result.last_paid_channel,
    result.last_paid_click_type, result.last_paid_click_id, result.last_paid_ts,
    windowDays, JSON.stringify(result.path), JSON.stringify(identitySummary),
    pixelRow?.first_touch_json || '{}', pixelRow?.last_touch_json || '{}',
    result.rule, now,
    result.attr_campaign || '', result.attr_adset || '', result.attr_ad || '',
    result.last_click_campaign || '', result.last_click_adset || '', result.last_click_ad || '',
    result.first_click_channel || '', result.first_click_ts || 0,
    result.first_click_campaign || '', result.first_click_adset || '', result.first_click_ad || '',
  );

  // R97: install / consent signals for the Health tab (separate statement: older DBs
  // without the column must never break attribution).
  try {
    db.prepare('UPDATE tracking_order_attribution SET signals_json = ? WHERE store_slug = ? AND order_id = ?')
      .run(JSON.stringify(orderSignals(order, pixelRow)), slug, orderId);
  } catch { /* column missing */ }
  try {
    db.prepare('UPDATE tracking_order_attribution SET attr_match = ?, order_touches_json = ? WHERE store_slug = ? AND order_id = ?')
      .run(result.attr_match || '', JSON.stringify(touches), slug, orderId);
  } catch { /* column missing */ }

  return result;
}
