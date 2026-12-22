// R68: Meta Conversions API (CAPI) — server-side Purchase events.
//
// References:
// - https://developers.facebook.com/docs/marketing-api/conversions-api/using-the-api
// - https://developers.facebook.com/docs/marketing-api/conversions-api/parameters/server-event
// - https://developers.facebook.com/docs/marketing-api/conversions-api/parameters/customer-information-parameters
// - https://developers.facebook.com/docs/marketing-api/conversions-api/parameters/fbp-and-fbc
// - https://developers.facebook.com/docs/marketing-api/conversions-api/deduplicate-pixel-and-server-events
//
// Every eligible purchase goes to CAPI regardless of our attributed channel.
// Meta does its own attribution. Our Meta ROAS (Part E) counts only orders
// we attribute to Meta.

import { createHash } from 'node:crypto';
import { getToken, metaFetch, metaApiVersion, redactToken } from '../meta/routes.js';
import { nextRetryAt } from './queue.js';
import { orderNetValue, onlineStoreSkipReason, resolveConsent, hashEmail, orderConsentChoice } from './capture.js';

// ── Normalizers (Meta-specific, separate from Google's) ─────────────────────

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

export function normEmail(email) {
  if (!email) return '';
  return String(email).toLowerCase().trim();
}

export function normPhone(phone, cc = '') {
  if (!phone) return '';
  let n = String(phone).replace(/[\s\-().+]/g, '');
  if (!n) return '';
  const country = String(cc || '').toUpperCase();
  // UK local: 07xxx → 447xxx
  if ((country === 'GB' || country === 'UK') && n.startsWith('0')) {
    n = '44' + n.slice(1);
  } else if (n.startsWith('00')) {
    n = n.slice(2);
  } else if (n.length === 10 && (country === 'US' || country === 'CA' || !country)) {
    // US/CA 10-digit → prepend 1
    n = '1' + n;
  }
  return n; // digits only, no +
}

export function normName(name) {
  if (!name) return '';
  return String(name).toLowerCase().trim();
}

export function normCity(city) {
  if (!city) return '';
  return String(city).toLowerCase().replace(/\s/g, '');
}

export function normState(state) {
  if (!state) return '';
  return String(state).toLowerCase().trim();
}

export function normZip(zip, cc = '') {
  if (!zip) return '';
  let z = String(zip).toLowerCase().replace(/[\s-]/g, '');
  if ((cc || '').toUpperCase() === 'US' && z.length > 5) z = z.slice(0, 5);
  return z;
}

export function normCountry(country) {
  if (!country) return '';
  return String(country).toLowerCase().trim().slice(0, 2);
}

// ── user_data builder ───────────────────────────────────────────────────────

export function buildFbc(pixelFbc, fbclid, fbclidAt) {
  // _fbc cookie wins
  if (pixelFbc) return pixelFbc;
  if (fbclid) return `fb.1.${fbclidAt || Date.now()}.${fbclid}`;
  return '';
}

export function buildUserData(order, pixelRow, storeCountry) {
  const customer = order?.customer || {};
  const shipping = order?.shippingAddress || customer?.defaultAddress || {};
  const billing = order?.billingAddress || {};
  const addr = shipping?.city ? shipping : (billing?.city ? billing : customer?.defaultAddress || {});

  const email = customer?.email || order?.webhookEmail || '';
  const phone = customer?.phone || shipping?.phone || billing?.phone || '';
  const firstName = customer?.firstName || shipping?.firstName || billing?.firstName || '';
  const lastName = customer?.lastName || shipping?.lastName || billing?.lastName || '';
  const city = addr?.city || '';
  const state = addr?.province || addr?.provinceCode || '';
  const zip = addr?.zip || '';
  const country = addr?.countryCodeV2 || addr?.country || storeCountry || '';
  const cc = String(country).toUpperCase().slice(0, 2);

  const ud = {};
  if (email) ud.em = [sha256(normEmail(email))];
  if (phone) ud.ph = [sha256(normPhone(phone, cc))];
  if (firstName) ud.fn = [sha256(normName(firstName))];
  if (lastName) ud.ln = [sha256(normName(lastName))];
  if (city) ud.ct = [sha256(normCity(city))];
  if (state) ud.st = [sha256(normState(state))];
  if (zip) ud.zp = [sha256(normZip(zip, cc))];
  if (country) ud.country = [sha256(normCountry(country))];

  // external_id: sha256 of customer ID, or normalized email
  const customerId = String(customer?.id || order?.customer_id || '').replace(/\D/g, '');
  if (customerId) {
    ud.external_id = [sha256(customerId)];
  } else if (email) {
    ud.external_id = [sha256(normEmail(email))];
  }

  // Unhashed fields
  if (pixelRow?.client_ip) ud.client_ip_address = pixelRow.client_ip;
  if (pixelRow?.client_user_agent || pixelRow?.user_agent) {
    ud.client_user_agent = (pixelRow.client_user_agent || pixelRow.user_agent || '').slice(0, 500);
  }
  if (pixelRow?.fbp) ud.fbp = pixelRow.fbp;
  const fbc = buildFbc(pixelRow?.fbc, pixelRow?.fbclid, pixelRow?.fbclid_at);
  if (fbc) ud.fbc = fbc;

  return ud;
}

// Fields-present summary (safe for logs/API)
export function fieldsPresent(ud) {
  return Object.keys(ud).filter(k => {
    const v = ud[k];
    if (Array.isArray(v)) return v.length > 0;
    return !!v;
  });
}

// ── Order normalization ─────────────────────────────────────────────────────

export function normalizeWebhookOrder(webhookOrder) {
  return {
    id: String(webhookOrder?.id || '').replace(/\D/g, ''),
    name: webhookOrder?.name || '',
    processedAt: webhookOrder?.processed_at || webhookOrder?.created_at || '',
    test: webhookOrder?.test || false,
    cancelledAt: webhookOrder?.cancelled_at || '',
    sourceName: webhookOrder?.source_name || '',
    customer: webhookOrder?.customer || {},
    shippingAddress: webhookOrder?.shipping_address || {},
    billingAddress: webhookOrder?.billing_address || {},
    lineItems: webhookOrder?.line_items || [],
    currencyCode: webhookOrder?.currency || '',
    taxesIncluded: webhookOrder?.taxes_included || false,
    currentSubtotalPriceSet: webhookOrder?.current_subtotal_price_set || {
      shopMoney: { amount: webhookOrder?.subtotal_price || '0', currencyCode: webhookOrder?.currency || '' },
    },
    currentTotalTaxSet: webhookOrder?.current_total_tax_set || {
      shopMoney: { amount: webhookOrder?.total_tax || '0' },
    },
  };
}

export function normalizeGraphqlOrder(gqlOrder) {
  // GraphQL order is already in the right shape for orderNetValue
  return gqlOrder;
}

// ── content_ids builder (matches GMC catalog format) ────────────────────────

function getContentIds(order, feedLabel) {
  const label = String(feedLabel || 'GB').toLowerCase();
  const nodes = order?.lineItems?.nodes || order?.lineItems || [];
  const ids = [];
  const contents = [];
  for (const item of nodes) {
    const productId = item?.product?.legacyResourceId || item?.product_id || '';
    const variantId = item?.variant?.legacyResourceId || item?.variant_id || '';
    if (!productId || !variantId) continue;
    const cid = `shopify_${label}_${productId}_${variantId}`;
    ids.push(cid);
    const qty = parseInt(item?.quantity, 10) || 1;
    const price = parseFloat(item?.discountedTotalSet?.shopMoney?.amount || item?.price || 0);
    const unitPrice = qty > 0 ? Math.round((price / qty) * 100) / 100 : 0;
    contents.push({ id: cid, quantity: qty, item_price: unitPrice });
  }
  return { content_ids: ids, contents, num_items: ids.length };
}

// ── Build Meta event ────────────────────────────────────────────────────────

export function buildMetaEvent(order, userData, { feedLabel, pixelRow, storeUrl } = {}) {
  const orderId = String(order?.id || '').replace(/\D/g, '');
  const { value, currency } = orderNetValue(order);
  const eventTime = order?.processedAt
    ? Math.floor(new Date(order.processedAt).getTime() / 1000)
    : Math.floor(Date.now() / 1000);

  // event_source_url: pixel source_url, then order status URL, then store domain
  let eventSourceUrl = pixelRow?.source_url || '';
  if (!eventSourceUrl && storeUrl) eventSourceUrl = storeUrl;

  const { content_ids, contents, num_items } = getContentIds(order, feedLabel);

  return {
    event_name: 'Purchase',
    event_time: eventTime,
    event_id: orderId, // dedupe key = Shopify numeric order ID
    action_source: 'website',
    event_source_url: eventSourceUrl,
    user_data: userData,
    custom_data: {
      value: Math.round(value * 100) / 100,
      currency: String(currency || 'USD').toUpperCase(),
      content_type: 'product',
      content_ids,
      contents,
      num_items,
      order_id: orderId,
    },
  };
}

// ── Feed label helper ───────────────────────────────────────────────────────

function getFeedLabel(db, slug) {
  // Try meta_launch_settings first, then label_settings
  const meta = db.prepare('SELECT pixel_id FROM meta_launch_settings WHERE store_slug = ?').get(slug);
  const label = db.prepare('SELECT feed_label FROM label_settings WHERE store = ?').get(slug);
  return label?.feed_label || 'GB';
}

// ── Resolve Meta settings ───────────────────────────────────────────────────

export function resolveMetaSettings(db, slug) {
  const metaCfg = db.prepare('SELECT * FROM tracking_meta_config WHERE store_slug = ?').get(slug)
    || { store_slug: slug, enabled: 0, live: 0, dataset_id: '', test_event_code: '' };

  let datasetId = metaCfg.dataset_id || '';
  let source = 'tracking_meta_config';
  if (!datasetId) {
    const launchSettings = db.prepare('SELECT pixel_id FROM meta_launch_settings WHERE store_slug = ?').get(slug);
    if (launchSettings?.pixel_id) {
      datasetId = launchSettings.pixel_id;
      source = 'meta_launch_settings.pixel_id';
    }
  }

  return {
    ...metaCfg,
    dataset_id: datasetId,
    dataset_source: source,
    token_configured: !!getToken(slug),
  };
}

// R108: what Meta gets for a UK/EEA order with no cookie answer. 'send' (default) | 'hold'.
export function metaUnansweredMode(db, slug) {
  try {
    const m = String(db.prepare('SELECT unanswered_mode FROM tracking_meta_config WHERE store_slug = ?').get(slug)?.unanswered_mode || '').toLowerCase();
    return m === 'hold' ? 'hold' : 'send';
  } catch { return 'send'; }
}

// ── Ingest a Meta order ─────────────────────────────────────────────────────

export function ingestMetaOrder(db, store, order, { pixelRow = null, source = 'webhook' } = {}) {
  const orderId = String(order?.id || '').replace(/\D/g, '');
  if (!orderId) return 'skipped';

  // Skip test and cancelled orders
  if (order?.test) return 'skipped';
  if (order?.cancelledAt && order?.displayFinancialStatus !== 'PAID') return 'skipped';

  const { value, currency } = orderNetValue(order);
  if (value <= 0) return 'skipped';

  // Non-Online-Store orders are not sent (Shop app orders excluded)
  const skipReason = onlineStoreSkipReason(order);
  if (skipReason) return 'skipped';

  // Idempotency: check if already exists
  const existing = db.prepare(
    `SELECT id, status FROM tracking_meta_events WHERE store_slug = ? AND order_id = ? AND kind = 'order'`,
  ).get(store.slug, orderId);
  if (existing) return existing.status;

  // Consent check.
  // R108: the cookie banner is off, so most UK/EEA orders have no cookie answer. Like Google
  // (R102), those are sent to Meta (store setting 'send', the default). An explicit decline or
  // a US opt-out of sale / sharing (GPC) is never sent. Setting 'hold' keeps the old UK rule.
  const market = String(store?.market || '').toUpperCase();
  const choice = orderConsentChoice(order, pixelRow);
  if (choice.decision === 'declined') {
    insertMetaEvent(db, store.slug, orderId, order, null, 'no_consent');
    return 'no_consent';
  }
  if (metaUnansweredMode(db, store.slug) === 'hold') {
    const pixelConsent = pixelRow?.consent_ad_user_data
      ? { ad_user_data: pixelRow.consent_ad_user_data, ad_personalization: pixelRow.consent_ad_personalization || '' }
      : null;
    const consent = resolveConsent(order, market, pixelConsent, { cookieSeen: pixelRow?.cookie_seen || '', decision: choice.decision, decisionSource: choice.source });
    const isEea = market === 'UK' || market === 'DE' || market === 'EU';
    if (consent.ad_user_data === 'DENIED' || (isEea && consent.consent_basis === 'none')) {
      insertMetaEvent(db, store.slug, orderId, order, null, 'no_consent');
      return 'no_consent';
    }
  }

  // Check user agent
  const ua = pixelRow?.client_user_agent || pixelRow?.user_agent || '';
  if (!ua) {
    insertMetaEvent(db, store.slug, orderId, order, null, 'skipped_no_ua');
    return 'skipped_no_ua';
  }

  // Check if order is too old (>7 days minus 5 min)
  const orderTime = order?.processedAt ? new Date(order.processedAt).getTime() : 0;
  const sevenDaysMs = 7 * 86_400_000 - 5 * 60_000;
  if (orderTime > 0 && (Date.now() - orderTime) > sevenDaysMs) {
    insertMetaEvent(db, store.slug, orderId, order, null, 'expired');
    return 'expired';
  }

  // Build event
  const storeCountry = market === 'UK' ? 'GB' : market;
  const userData = buildUserData(order, pixelRow, storeCountry);
  const feedLabel = getFeedLabel(db, store.slug);
  const storeUrl = store?.feed_domain ? `https://${store.feed_domain}` : '';
  const event = buildMetaEvent(order, userData, { feedLabel, pixelRow, storeUrl });

  const fp = fieldsPresent(userData);

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO tracking_meta_events
       (store_slug, order_id, order_name, kind, event_time, value, currency,
        user_data_json, custom_data_json, event_source_url,
        fields_present, status, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?, ?,?,?, ?,?,?,?)`,
  ).run(
    store.slug, orderId, order?.name || '', 'order',
    event.event_time, event.custom_data.value, event.custom_data.currency,
    JSON.stringify(event.user_data), JSON.stringify(event.custom_data),
    event.event_source_url,
    fp.join(','), 'queued', now, now,
  );

  return 'queued';
}

function insertMetaEvent(db, slug, orderId, order, event, status) {
  const now = new Date().toISOString();
  const orderTime = order?.processedAt ? Math.floor(new Date(order.processedAt).getTime() / 1000) : 0;
  const { value, currency } = orderNetValue(order);
  try {
    db.prepare(
      `INSERT OR IGNORE INTO tracking_meta_events
         (store_slug, order_id, order_name, kind, event_time, value, currency,
          user_data_json, custom_data_json, event_source_url,
          fields_present, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?, '{}','{}','', '',?,?,?)`,
    ).run(slug, orderId, order?.name || '', 'order', orderTime, value, currency, status, now, now);
  } catch { /* duplicate — fine */ }
}

// ── R80: optional ATC / IC forwarding (default OFF per store) ──────────────

const FUNNEL_EVENT_NAMES = { order: 'Purchase', atc: 'AddToCart', ic: 'InitiateCheckout' };

export function buildFunnelCapiEvent({
  kind, eventId, eventTimeSec, value, currency, productId, variantId, quantity, sourceUrl, userData, feedLabel,
}) {
  const val = Math.round((Number(value) || 0) * 100) / 100;
  const custom = { value: val, currency: String(currency || 'USD').toUpperCase() };
  if (kind === 'atc' && productId && variantId) {
    const cid = `shopify_${String(feedLabel || 'GB').toLowerCase()}_${productId}_${variantId}`;
    const qty = parseInt(quantity, 10) || 1;
    custom.content_type = 'product';
    custom.content_ids = [cid];
    custom.contents = [{ id: cid, quantity: qty, item_price: qty > 0 ? Math.round((val / qty) * 100) / 100 : val }];
  }
  return {
    event_name: kind === 'atc' ? 'AddToCart' : 'InitiateCheckout',
    event_time: eventTimeSec,
    event_id: eventId,
    action_source: 'website',
    event_source_url: sourceUrl || '',
    user_data: userData || {},
    custom_data: custom,
  };
}

const flushTimers = new Map();

export function scheduleMetaFlush(db, slug) {
  if (process.env.NODE_ENV === 'test') return;
  if (flushTimers.has(slug)) return;
  const t = setTimeout(() => {
    flushTimers.delete(slug);
    runMetaQueue(db, slug, { limit: 50 }).catch(() => {});
  }, 10_000);
  t.unref?.();
  flushTimers.set(slug, t);
}

export function forwardFunnelToMeta(db, store, { kind, body = {}, clientIp = '' } = {}) {
  try {
    if (kind !== 'atc' && kind !== 'ic') return 'off';
    const slug = store?.slug;
    const flag = kind === 'atc' ? 'forward_atc' : 'forward_ic';
    const cfg = db.prepare(`SELECT ${flag} AS f FROM tracking_meta_config WHERE store_slug = ?`).get(slug);
    if (!cfg || !cfg.f) return 'off';

    const settings = resolveMetaSettings(db, slug);
    if (!settings?.dataset_id || !getToken(slug) || (!settings.live && !settings.test_event_code)) return 'not_ready';

    const market = String(store?.market || '').toUpperCase();
    const cm = String(body.consent_marketing ?? '');
    // R97: US opt-out of sale / sharing (Global Privacy Control) → never forward
    if (String(body.consent_sale_of_data ?? '') === '0') return 'no_consent';
    // R108: an explicit decline is never forwarded; no answer (banner off) is, unless 'hold'.
    if (String(body.consent_decision || '').toLowerCase() === 'declined') return 'no_consent';
    // Outside UK/EEA there is no banner question, so marketing = 0 means the shopper opted out.
    const eea = market === 'UK' || market === 'DE' || market === 'EU';
    if (!eea && cm === '0') return 'no_consent';
    if (metaUnansweredMode(db, slug) === 'hold') {
      const pixelConsent = cm === '1'
        ? { ad_user_data: 'GRANTED', ad_personalization: 'GRANTED' }
        : (cm === '0' ? { ad_user_data: 'DENIED', ad_personalization: 'DENIED' } : null);
      const consent = resolveConsent(null, market, pixelConsent);
      if (consent.ad_user_data === 'DENIED') return 'no_consent';
    }

    const ua = String(body.user_agent || '');
    if (!ua) return 'skipped_no_ua';

    const clientId = String(body.client_id || '');
    const eventId = String(body.event_id || '') || `${kind}-${clientId}-${Date.now()}`;
    const userData = {};
    if (clientIp) userData.client_ip_address = String(clientIp);
    userData.client_user_agent = ua.slice(0, 500);
    if (body.fbp) userData.fbp = String(body.fbp);
    const fbc = buildFbc(body.fbc, body.fbclid, Date.now());
    if (fbc) userData.fbc = fbc;
    if (clientId) userData.external_id = [sha256(clientId)];

    const value = Number(body.value) || 0;
    const event = buildFunnelCapiEvent({
      kind, eventId, eventTimeSec: Math.floor(Date.now() / 1000), value,
      currency: body.currency || store?.currency || '',
      productId: String(body.product_id || ''), variantId: String(body.variant_id || ''),
      quantity: body.quantity, sourceUrl: String(body.source_url || ''), userData,
      feedLabel: (() => { try { return getFeedLabel(db, slug); } catch { return 'GB'; } })(),
    });

    const now = new Date().toISOString();
    const r = db.prepare(
      `INSERT OR IGNORE INTO tracking_meta_events
         (store_slug, order_id, order_name, kind, event_time, value, currency,
          user_data_json, custom_data_json, event_source_url, fields_present, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?, ?,?,?, ?,?,?,?)`,
    ).run(
      slug, eventId, '', kind, event.event_time, event.custom_data.value, event.custom_data.currency,
      JSON.stringify(userData), JSON.stringify(event.custom_data), event.event_source_url,
      fieldsPresent(userData).join(','), 'queued', now, now,
    );
    if (!r.changes) return 'duplicate';
    scheduleMetaFlush(db, slug);
    return 'queued';
  } catch {
    return 'error';
  }
}

// ── Queue runner ────────────────────────────────────────────────────────────

export async function runMetaQueue(db, slug, { fetchImpl = fetch, limit = 20 } = {}) {
  // Kill switch
  if (process.env.META_CAPI_DISABLED === '1') return { sent: 0, reason: 'kill_switch' };

  const token = getToken(slug);
  const settings = resolveMetaSettings(db, slug);
  if (!settings) return { sent: 0, reason: 'no_config' };
  if (!token) return { sent: 0, reason: 'no_token' };
  if (!settings.dataset_id) return { sent: 0, reason: 'no_dataset' };

  if (!settings.live && !settings.test_event_code) {
    return { sent: 0, reason: 'waiting_for_test_code_or_go_live' };
  }

  const rows = db.prepare(
    `SELECT * FROM tracking_meta_events
     WHERE store_slug = ? AND status IN ('queued', 'retrying')
       AND (next_retry_at = '' OR next_retry_at <= ?)
       AND (kind = 'order' OR (kind = 'atc' AND ${settings.forward_atc ? 1 : 0} = 1)
            OR (kind = 'ic' AND ${settings.forward_ic ? 1 : 0} = 1))
     ORDER BY (kind = 'order') DESC, created_at ASC LIMIT ?`,
  ).all(slug, new Date().toISOString(), limit);

  let sent = 0;
  const funnelMaxAgeSec = 7 * 86_400 - 5 * 60;
  for (const row of rows) {
    try {
      if (row.kind !== 'order' && row.event_time > 0 && (Math.floor(Date.now() / 1000) - row.event_time) > funnelMaxAgeSec) {
        db.prepare(`UPDATE tracking_meta_events SET status='expired', updated_at=? WHERE id=?`)
          .run(new Date().toISOString(), row.id);
        continue;
      }
      let ud, cd;
      try { ud = JSON.parse(row.user_data_json || '{}'); } catch { ud = {}; }
      try { cd = JSON.parse(row.custom_data_json || '{}'); } catch { cd = {}; }

      const event = {
        event_name: FUNNEL_EVENT_NAMES[row.kind] || 'Purchase',
        event_time: row.event_time,
        event_id: row.order_id,
        action_source: 'website',
        event_source_url: row.event_source_url || '',
        user_data: ud,
        custom_data: cd,
      };

      const body = { data: [event] };
      if (!settings.live && settings.test_event_code) {
        body.test_event_code = settings.test_event_code;
      }

      // metaFetch returns the parsed JSON body on 2xx and throws on non-2xx.
      const res = await metaFetch(
        `/${settings.dataset_id}/events`,
        { method: 'POST', body },
        token,
        fetchImpl,
      );

      const now = new Date().toISOString();
      if (res?.ok === false) {
        // Defensive: a Response-like object that was not a success.
        const e = new Error(`Meta API HTTP ${res.status}`);
        e.metaStatus = res.status;
        throw e;
      }
      const data = typeof res?.json === 'function' ? await res.json().catch(() => ({})) : (res || {});
      const status = settings.live ? 'sent' : 'test_sent';
      // Blank IP and UA in stored JSON after successful send
      delete ud.client_ip_address;
      delete ud.client_user_agent;
      db.prepare(
        `UPDATE tracking_meta_events SET status=?, events_received=?, fbtrace_id=?, error='',
           sent_at=?, user_data_json=?, updated_at=? WHERE id=?`,
      ).run(
        status, data.events_received ?? 1, data.fbtrace_id || '',
        now, JSON.stringify(ud), now, row.id,
      );
      sent++;
    } catch (err) {
      const now = new Date().toISOString();
      const errorMsg = redactToken(String(err?.message || err)).slice(0, 500);
      const metaStatus = err?.metaStatus;
      const metaCode = err?.metaCode;
      const permanent = [400, 401, 403].includes(metaStatus) || [100, 190].includes(metaCode)
        || (metaCode >= 200 && metaCode < 300);
      if (permanent) {
        db.prepare(
          `UPDATE tracking_meta_events SET status='rejected', error=?, updated_at=? WHERE id=?`,
        ).run(errorMsg, now, row.id);
        continue;
      }
      const retries = (row.retries || 0) + 1;
      if (retries >= 5) {
        db.prepare(
          `UPDATE tracking_meta_events SET status='rejected', error=?, retries=?, updated_at=? WHERE id=?`,
        ).run(errorMsg, retries, now, row.id);
      } else {
        db.prepare(
          `UPDATE tracking_meta_events SET status='retrying', retries=?, next_retry_at=?, error=?, updated_at=? WHERE id=?`,
        ).run(retries, nextRetryAt(retries), errorMsg, now, row.id);
      }
    }
  }

  return { sent, total: rows.length };
}

// ── Test event ──────────────────────────────────────────────────────────────

export async function sendMetaTestEvent(db, slug, { fetchImpl = fetch } = {}) {
  const token = getToken(slug);
  const settings = resolveMetaSettings(db, slug);
  if (!token) throw Object.assign(new Error('No Meta access token configured'), { code: 'NO_TOKEN' });
  if (!settings?.dataset_id) throw Object.assign(new Error('No dataset ID configured'), { code: 'NO_DATASET' });
  if (!settings.test_event_code) throw Object.assign(new Error('Enter a Test Events code first'), { code: 'NO_TEST_CODE' });

  const eventId = `test-${Date.now()}`;
  const event = {
    event_name: 'Purchase',
    event_time: Math.floor(Date.now() / 1000),
    event_id: eventId,
    action_source: 'website',
    user_data: {
      em: [sha256(normEmail('test@example.com'))],
      client_ip_address: '203.0.113.10',
      client_user_agent: 'MOAR-CAPI-Test',
    },
    custom_data: { value: 1.00, currency: 'USD' },
  };

  const body = { data: [event], test_event_code: settings.test_event_code };
  const now = new Date().toISOString();

  // metaFetch returns the parsed JSON body on 2xx and throws on non-2xx.
  let res;
  try {
    res = await metaFetch(`/${settings.dataset_id}/events`, { method: 'POST', body }, token, fetchImpl);
    if (res?.ok === false) {
      const e = new Error(`Meta API HTTP ${res.status}`);
      e.metaStatus = res.status;
      throw e;
    }
  } catch (err) {
    const errorMsg = redactToken(String(err?.message || err)).slice(0, 500);
    try {
      db.prepare(
        `INSERT INTO tracking_meta_events
           (store_slug, order_id, order_name, kind, event_time, value, currency,
            user_data_json, custom_data_json, event_source_url,
            fields_present, status, error, events_received, fbtrace_id, sent_at, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?, '{}','{}','', 'em',?,?,?,?,?,?,?)`,
      ).run(
        slug, eventId, '', 'test', event.event_time, 1.00, 'USD',
        'rejected', errorMsg, 0, '',
        now, now, now,
      );
    } catch { /* dup ok */ }
    return { ok: false, error: errorMsg, events_received: 0, fbtrace_id: '' };
  }

  const data = typeof res?.json === 'function' ? await res.json().catch(() => ({})) : (res || {});

  // Record test row
  try {
    db.prepare(
      `INSERT INTO tracking_meta_events
         (store_slug, order_id, order_name, kind, event_time, value, currency,
          user_data_json, custom_data_json, event_source_url,
          fields_present, status, events_received, fbtrace_id, sent_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?, '{}','{}','', 'em',?,?,?,?,?,?)`,
    ).run(
      slug, eventId, '', 'test', event.event_time, 1.00, 'USD',
      'test_sent',
      data.events_received ?? 1, data.fbtrace_id || '',
      now, now, now,
    );
  } catch { /* dup ok */ }

  db.prepare(`UPDATE tracking_meta_config SET last_test_ok_at = ?, updated_at = ? WHERE store_slug = ?`)
    .run(now, now, slug);

  return { ok: true, events_received: data.events_received ?? 1, fbtrace_id: data.fbtrace_id || '' };
}

// ── Go live ─────────────────────────────────────────────────────────────────

export function goLive(db, slug, on) {
  if (!on) {
    db.prepare(`UPDATE tracking_meta_config SET live = 0, updated_at = ? WHERE store_slug = ?`)
      .run(new Date().toISOString(), slug);
    return { ok: true, live: false };
  }

  const settings = resolveMetaSettings(db, slug);
  if (!settings?.dataset_id) throw Object.assign(new Error('No dataset ID configured'), { code: 'NOT_READY' });
  if (!getToken(slug)) throw Object.assign(new Error('No Meta access token configured'), { code: 'NOT_READY' });
  if (!settings.last_test_ok_at) throw Object.assign(new Error('Send a successful test event first'), { code: 'NOT_READY' });

  const now = new Date().toISOString();
  db.prepare(`UPDATE tracking_meta_config SET live = 1, live_at = ?, updated_at = ? WHERE store_slug = ?`)
    .run(now, now, slug);
  return { ok: true, live: true };
}

// ── Status ──────────────────────────────────────────────────────────────────

export function metaStatus(db, slug) {
  const counts = db.prepare(
    `SELECT status, COUNT(*) as n FROM tracking_meta_events
     WHERE store_slug = ? AND kind = 'order' GROUP BY status`,
  ).all(slug);

  const statusCounts = {};
  for (const r of counts) statusCounts[r.status] = r.n;

  const recent = db.prepare(
    `SELECT id, order_id, order_name, kind, event_time, value, currency,
            fields_present, status, error, events_received, fbtrace_id, sent_at, created_at
     FROM tracking_meta_events WHERE store_slug = ? AND kind IN ('order','test')
     ORDER BY created_at DESC LIMIT 20`,
  ).all(slug);

  // R80: funnel (ATC / IC) counts by status
  const funnel = { atc: {}, ic: {} };
  for (const r of db.prepare(
    `SELECT kind, status, COUNT(*) as n FROM tracking_meta_events
     WHERE store_slug = ? AND kind IN ('atc','ic') GROUP BY kind, status`,
  ).all(slug)) funnel[r.kind][r.status] = r.n;

  // Match quality hints
  const total = db.prepare(
    `SELECT COUNT(*) as n FROM tracking_meta_events WHERE store_slug = ? AND kind = 'order'`,
  ).get(slug)?.n || 0;

  const hints = {};
  if (total > 0) {
    for (const field of ['em', 'ph', 'fbp', 'fbc', 'external_id']) {
      const withField = db.prepare(
        `SELECT COUNT(*) as n FROM tracking_meta_events
         WHERE store_slug = ? AND kind = 'order' AND fields_present LIKE ?`,
      ).get(slug, `%${field}%`)?.n || 0;
      hints[field] = Math.round((withField / total) * 100);
    }
    // client_ip + client_user_agent (both present = ip_ua)
    const withIpUa = db.prepare(
      `SELECT COUNT(*) as n FROM tracking_meta_events
       WHERE store_slug = ? AND kind = 'order'
         AND fields_present LIKE '%client_ip%' AND fields_present LIKE '%client_user%'`,
    ).get(slug)?.n || 0;
    hints.ip_ua = Math.round((withIpUa / total) * 100);
  }

  return { counts: statusCounts, recent, total, hints, funnel };
}
