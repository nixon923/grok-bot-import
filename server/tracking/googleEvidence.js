// R84: Google evidence + 90-day stored-click recovery (Triple Whale-style persistence).
// Never credit a plainly organic/direct visit as a Google ad click:
//   strong evidence = a click ID, utm_source=google + cpc|paid|shopping, gad_source,
//                     or an earlier stored Google click for the same visitor/customer/email/phone;
//   weak evidence   = a bare google.* referrer with nothing else — counts only when the
//                     store's tracking_config.allow_google_referrer_evidence = 1.
// All lookups are local SQLite reads (no network).
import { buildOrderCandidates, orderGoogleParamEvidence, isValidClickId, hashEmail, hashPhone } from './capture.js';
import { resolveIdentity } from './attribution.js';

export const GOOGLE_CLICK_TYPES = ['gclid', 'gbraid', 'wbraid'];
export const CLICK_RECOVERY_DAYS = 90;
const DAY_MS = 86_400_000;
const SKEW_MS = 5 * 60_000;
const TYPE_PRIORITY = { gclid: 3, wbraid: 2, gbraid: 1 };

function attrValue(order, key) {
  const attrs = [...(order?.customAttributes || []), ...(order?.noteAttributes || [])];
  return String(attrs.find((a) => (a.key || a.name) === key)?.value || '').trim();
}

function parseJson(text) {
  if (!text) return {};
  if (typeof text === 'object') return text;
  try { return JSON.parse(text) || {}; } catch { return {}; }
}

function toMs(v) {
  if (v == null || v === '') return 0;
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
  const d = new Date(v).getTime();
  return Number.isNaN(d) ? 0 : d;
}

// Visitor ids known for this order: theme snippet cart attribute + pixel row.
export function orderVisitorIds(order, pixelRow) {
  const ids = new Set();
  const fromAttr = attrValue(order, '_moar_vid');
  if (fromAttr) ids.add(fromAttr.slice(0, 100));
  if (pixelRow?.visitor_id) ids.add(String(pixelRow.visitor_id));
  return [...ids];
}

// Identity keys for an order (hashes only; raw PII never leaves this function).
export function orderIdentityKeys(store, order, pixelRow) {
  const market = String(store?.market || '').toUpperCase();
  const email = order?.customer?.email || order?.webhookEmail || order?.email || '';
  const phone = order?.customer?.phone || order?.webhookPhone || order?.phone || '';
  return {
    customerId: String(order?.customer?.id || '').replace(/\D/g, ''),
    emailHash: email ? hashEmail(email) : (pixelRow?.hashed_email || ''),
    phoneHash: phone ? hashPhone(phone, market === 'UK' ? 'GB' : market) : (pixelRow?.hashed_phone || ''),
    clientIds: pixelRow?.client_id ? [String(pixelRow.client_id)] : [],
    visitorIds: orderVisitorIds(order, pixelRow),
  };
}

/**
 * Latest stored Google click for this visitor / customer / email / phone within `days`
 * before the order (and not after it, +5 min skew). Sources: tracking_touchpoints,
 * tracking_pixel_events (both keyed by client_id and visitor_id; pixel events also by
 * email / phone hash / customer id), linked through tracking_identity.
 * Returns { type, id, ts, source: 'stored_click', via } or null.
 */
export function findStoredGoogleClick(db, slug, { clientIds = [], visitorIds = [], customerId = '', emailHash = '', phoneHash = '', orderTs, days = CLICK_RECOVERY_DAYS } = {}) {
  const orderMs = Number(orderTs) || Date.now();
  const sinceMs = orderMs - days * DAY_MS;
  const untilMs = orderMs + SKEW_MS;

  // Expand visitor ids → client ids, then identity graph (two hops, capped at 50).
  const seedClients = new Set(clientIds.filter(Boolean));
  const vids = visitorIds.filter(Boolean).slice(0, 20);
  if (vids.length) {
    const ph = vids.map(() => '?').join(',');
    try {
      for (const table of ['tracking_touchpoints', 'tracking_pixel_events', 'tracking_identity']) {
        const rows = db.prepare(
          `SELECT DISTINCT client_id FROM ${table} WHERE store_slug = ? AND visitor_id IN (${ph}) AND client_id != '' LIMIT 50`,
        ).all(slug, ...vids);
        for (const r of rows) seedClients.add(r.client_id);
      }
    } catch { /* visitor_id column missing on a very old db — ignore */ }
  }
  let allClients = [];
  try {
    allClients = resolveIdentity(db, slug, { clientIds: [...seedClients], customerId, emailHash, phoneHash });
  } catch { allClients = [...seedClients]; }

  const candidates = [];
  const types = GOOGLE_CLICK_TYPES.map(() => '?').join(',');

  // 1. Touchpoints by client_id / visitor_id.
  const tpWhere = [];
  const tpParams = [];
  if (allClients.length) { tpWhere.push(`client_id IN (${allClients.map(() => '?').join(',')})`); tpParams.push(...allClients); }
  if (vids.length) { tpWhere.push(`visitor_id IN (${vids.map(() => '?').join(',')})`); tpParams.push(...vids); }
  if (tpWhere.length) {
    try {
      const rows = db.prepare(
        `SELECT click_type, click_id, ts FROM tracking_touchpoints
         WHERE store_slug = ? AND click_id != '' AND click_type IN (${types})
           AND ts >= ? AND ts <= ? AND (${tpWhere.join(' OR ')})
         ORDER BY ts DESC LIMIT 50`,
      ).all(slug, ...GOOGLE_CLICK_TYPES, sinceMs, untilMs, ...tpParams);
      for (const r of rows) candidates.push({ type: r.click_type, id: r.click_id, ts: Number(r.ts) || 0, via: 'touchpoint' });
    } catch { /* ignore */ }
  }

  // 2. Pixel events by client_id / visitor_id / email / phone / customer id.
  const peWhere = [];
  const peParams = [];
  if (allClients.length) { peWhere.push(`client_id IN (${allClients.map(() => '?').join(',')})`); peParams.push(...allClients); }
  if (vids.length) { peWhere.push(`visitor_id IN (${vids.map(() => '?').join(',')})`); peParams.push(...vids); }
  if (emailHash) { peWhere.push('hashed_email = ?'); peParams.push(emailHash); }
  if (phoneHash) { peWhere.push('hashed_phone = ?'); peParams.push(phoneHash); }
  if (customerId) { peWhere.push('customer_id = ?'); peParams.push(customerId); }
  if (peWhere.length) {
    try {
      const rows = db.prepare(
        `SELECT click_id_type, click_id, click_ts, received_at FROM tracking_pixel_events
         WHERE store_slug = ? AND click_id != '' AND click_id_type IN (${types}) AND (${peWhere.join(' OR ')})
         ORDER BY received_at DESC LIMIT 100`,
      ).all(slug, ...GOOGLE_CLICK_TYPES, ...peParams);
      for (const r of rows) {
        candidates.push({ type: r.click_id_type, id: r.click_id, ts: toMs(r.click_ts) || toMs(r.received_at), via: 'pixel' });
      }
    } catch { /* ignore */ }
  }

  const valid = candidates.filter((c) => c.ts >= sinceMs && c.ts <= untilMs && isValidClickId(c.id));
  if (!valid.length) return null;
  valid.sort((a, b) => (b.ts - a.ts) || ((TYPE_PRIORITY[b.type] || 0) - (TYPE_PRIORITY[a.type] || 0)));
  const best = valid[0];
  return { type: best.type, id: best.id, ts: best.ts, source: 'stored_click', via: best.via };
}

// A Google host (google.com, google.co.uk, …) — not googleadservices / doubleclick (those are clicks).
function isGoogleHost(host) {
  const h = String(host || '').toLowerCase();
  return /(^|\.)google\.[a-z.]+$/.test(h) || h === 'google';
}

function hostOf(url) {
  if (!url) return '';
  try { return new URL(String(url).startsWith('http') ? String(url) : `https://${url}`).hostname; } catch { return ''; }
}

// Bare Google referrer on the order or pixel (weak).
export function hasGoogleReferrer(order, pixelRow) {
  const journey = order?.customerJourneySummary;
  const refs = [
    order?.referringSite, order?.referring_site,
    journey?.lastVisit?.referrerUrl, journey?.firstVisit?.referrerUrl,
  ].map(hostOf);
  if (pixelRow?.referrer_host) refs.push(pixelRow.referrer_host);
  const lt = parseJson(pixelRow?.last_touch_json);
  if (lt.referrer_host) refs.push(lt.referrer_host);
  return refs.some(isGoogleHost);
}

// Strong Google params seen by the pixel (utm on the landing / last touch, gad_source, click).
function pixelParamEvidence(pixelRow) {
  if (!pixelRow) return null;
  // The pixel's stored click is not used here: its age is checked by the click path / stored lookup.
  const names = String(pixelRow.landing_params || '').toLowerCase().split(',');
  if (names.some((n) => GOOGLE_CLICK_TYPES.includes(n.trim()))) return 'click_id';
  for (const raw of [pixelRow.utm_json, parseJson(pixelRow.last_touch_json).utm, parseJson(pixelRow.first_touch_json).utm]) {
    const u = parseJson(raw);
    const src = String(u.source || '').toLowerCase();
    const med = String(u.medium || '').toLowerCase();
    if (src === 'google' && ['cpc', 'paid', 'shopping'].includes(med)) return 'utm_google_paid';
  }
  if (names.some((n) => n.trim() === 'gad_source')) return 'gad_source';
  return null;
}

/**
 * googleEvidence(db, store, order, pixelRow) → { kind, strong, click? } or null.
 * kind: click_id | utm_google_paid | gad_source | stored_click | google_referrer.
 * `click` is set for stored_click (the recovered Google click to upload).
 */
export function googleEvidence(db, store, order, pixelRow = null, { orderTs, allowReferrer } = {}) {
  const slug = store?.slug;
  // 1. Click ID on the order itself.
  if (buildOrderCandidates(order).some((c) => GOOGLE_CLICK_TYPES.includes(c.type) && c.id)) {
    return { kind: 'click_id', strong: true };
  }
  // 2. Paid Google params on the order / pixel.
  const param = orderGoogleParamEvidence(order) || pixelParamEvidence(pixelRow);
  if (param) return { kind: param, strong: true };
  // 3. Earlier stored Google click (90 days) for the same visitor / customer / email / phone.
  if (db && slug) {
    const ts = Number(orderTs) || toMs(order?.processedAt || order?.createdAt) || Date.now();
    const click = findStoredGoogleClick(db, slug, { ...orderIdentityKeys(store, order, pixelRow), orderTs: ts });
    if (click) return { kind: 'stored_click', strong: true, click };
  }
  // 4. Weak: bare Google referrer — only when allowed for this store.
  if (hasGoogleReferrer(order, pixelRow)) {
    let allowed = allowReferrer;
    if (allowed == null && db && slug) {
      try {
        allowed = Boolean(db.prepare('SELECT allow_google_referrer_evidence AS a FROM tracking_config WHERE store_slug = ?').get(slug)?.a);
      } catch { allowed = false; }
    }
    if (allowed) return { kind: 'google_referrer', strong: false };
    return null;
  }
  return null;
}

// Evidence kind recorded on a queue row (capture_sources holds "evidence:<kind>").
export function rowEvidenceKind(row) {
  let sources = [];
  try { sources = JSON.parse(row?.capture_sources || '[]'); } catch { sources = []; }
  if (!Array.isArray(sources)) return '';
  const e = sources.find((s) => String(s).startsWith('evidence:'));
  return e ? String(e).slice('evidence:'.length) : '';
}

// A queue row has Google evidence when it carries a Google click or recorded evidence.
export function rowHasGoogleEvidence(row) {
  if (row?.click_id && GOOGLE_CLICK_TYPES.includes(row.click_id_type)) return true;
  return Boolean(rowEvidenceKind(row));
}

// Email or phone hash present (the identifiers Google accepts for hashed-only uploads).
export function hasIdentifierHashes(userDataHashJson) {
  const h = parseJson(userDataHashJson);
  return Boolean(h.email || h.phone);
}
