// R113: what the ORDER itself knows about the ad click. Pure, no DB, no network.
// Shopify keeps the first and last visit (full landing URL + time), the theme snippet
// writes cart attributes, and the webhook carries landing_site. The pixel misses visits
// (ad blockers, consent, Safari), so these touches fill the holes in the pixel's path.
import { isValidClickId } from './capture.js';

const DAY_MS = 86_400_000;
const SAME_VISIT_MS = 30 * 60 * 1000;
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'utm_id'];
// Google auto-tagging adds gad_campaignid by itself; gadid is ours ({adgroupid} in the URL suffix).
const EXTRA_KEYS = ['gad_campaignid', 'gadid', 'gad_source'];
const GOOGLE_TYPES = ['gclid', 'gbraid', 'wbraid'];
const AUX_TYPES = ['ttclid', 'msclkid', 'epik', 'sccid', 'rdt_cid', 'twclid', 'li_fat_id'];

const clean = (v) => {
  const s = String(v ?? '').trim();
  return !s || /[{}]/.test(s) ? '' : s.slice(0, 300);
};
const toMs = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? n * 1000 : n;
};

export function urlParams(url) {
  const out = {};
  const qs = String(url || '').split('#')[0].split('?').slice(1).join('?');
  if (!qs) return out;
  try { for (const [k, v] of new URLSearchParams(qs)) if (!(k.toLowerCase() in out)) out[k.toLowerCase()] = v; } catch { /* ignore */ }
  return out;
}
function hostOf(url) {
  if (!url) return '';
  try { return new URL(/^https?:/i.test(url) ? url : `https://${url}`).hostname.toLowerCase(); } catch { return ''; }
}
function pathOf(url) {
  try { return new URL(/^https?:/i.test(url) ? url : `https://x.com${String(url).startsWith('/') ? '' : '/'}${url}`).pathname.slice(0, 500); } catch { return ''; }
}

/** The click in a set of lowercased params: Google, then Meta, then the other platforms. */
function clickOf(p) {
  for (const type of [...GOOGLE_TYPES, 'fbclid', ...AUX_TYPES]) {
    const id = clean(p[type]);
    if (id) return { type, id };
  }
  return { type: '', id: '' };
}

function touchFromParams(p, { ts = 0, referrer = '', landing = '', src }) {
  const click = clickOf(p);
  const t = {
    ts, kind: 'order', src, click_type: click.type, click_id: click.id,
    referrer_host: referrer, landing_path: landing,
  };
  for (const k of [...UTM_KEYS, ...EXTRA_KEYS]) t[k] = clean(p[k]).slice(0, 200);
  // A malformed Google click still says "Google", but must never be uploaded or looked up.
  if (GOOGLE_TYPES.includes(t.click_type) && !isValidClickId(t.click_id)) t.bad_click = true;
  return t;
}

export function hasSignal(t) {
  return Boolean(t && (t.click_id || t.referrer_host || t.gad_campaignid || t.gad_source || UTM_KEYS.some((k) => t[k])));
}

const attrsOf = (order) => {
  const m = {};
  for (const a of [...(order?.customAttributes || []), ...(order?.noteAttributes || [])]) {
    const k = String(a?.key ?? a?.name ?? '').toLowerCase();
    const v = String(a?.value ?? '').trim();
    if (k && v && !(k in m)) m[k] = v;
  }
  return m;
};

/**
 * Touches the order carries, unclassified (the caller sets `channel`).
 * ts = 0 means the time is unknown (landing_site, old snippets).
 */
export function orderTouches(order) {
  const out = [];
  const own = hostOf(order?.landingSite && /^https?:/i.test(order.landingSite) ? order.landingSite : '');
  const journey = order?.customerJourneySummary;
  for (const visit of [journey?.firstVisit, journey?.lastVisit]) {
    if (!visit) continue;
    const p = urlParams(visit.landingPage);
    const u = visit.utmParameters || {};
    for (const k of ['source', 'medium', 'campaign', 'content', 'term']) if (!p[`utm_${k}`] && u[k]) p[`utm_${k}`] = u[k];
    const ref = hostOf(visit.referrerUrl);
    const shop = hostOf(visit.landingPage) || own;
    const internal = ref && (ref === shop || ref === 'checkout.shopify.com' || ref.endsWith('.myshopify.com'));
    const ts = visit.occurredAt ? new Date(visit.occurredAt).getTime() : 0;
    out.push(touchFromParams(p, {
      ts: Number.isFinite(ts) ? ts : 0, referrer: internal ? '' : ref, landing: pathOf(visit.landingPage || ''), src: 'journey',
    }));
  }

  // Cart attributes: one touch per platform click, each with its own time.
  const a = attrsOf(order);
  const utm = {};
  for (const k of [...UTM_KEYS, ...EXTRA_KEYS]) if (a[`_${k}`]) utm[k] = a[`_${k}`];
  const src = String(utm.utm_source || '').toLowerCase();
  const isMeta = /^(facebook|fb|instagram|ig|meta|an|messenger)$/.test(src);
  const isGoogle = /^(google|adwords|youtube)$/.test(src);
  for (const type of GOOGLE_TYPES) {
    const id = a[`_${type}`] || a[`__${type}`] || a[type];
    if (!id) continue;
    // The snippet's UTMs are from the last tagged visit: only use them when they are Google's too.
    out.push(touchFromParams({ [type]: id, ...(isGoogle || !src ? utm : {}) }, { ts: toMs(a._moar_click_ts), src: 'cart' }));
    break;
  }
  if (a._fbclid) out.push(touchFromParams({ fbclid: a._fbclid, ...(isMeta ? utm : {}) }, { ts: toMs(a._fbclid_ts), src: 'cart' }));
  if (a._moar_aux) {
    const [type, id, ts] = a._moar_aux.split(':');
    if (id && AUX_TYPES.includes(String(type).toLowerCase())) {
      out.push(touchFromParams({ [type.toLowerCase()]: id, ...(!isMeta && !isGoogle ? utm : {}) }, { ts: toMs(ts), src: 'cart' }));
    }
  }
  if (!out.some((t) => t.src === 'cart') && src) out.push(touchFromParams(utm, { ts: 0, src: 'cart' }));

  if (order?.landingSite) {
    const ref = hostOf(order.referringSite);
    out.push(touchFromParams(urlParams(order.landingSite), {
      ts: 0, referrer: ref.endsWith('.myshopify.com') || ref === own ? '' : ref, landing: pathOf(order.landingSite), src: 'landing',
    }));
  }
  return out.filter(hasSignal);
}

/** Fill only the blanks of `into` from `from` (same click / same visit). */
function enrich(into, from) {
  // Campaign fields travel together: never mix one visit's campaign with another's ad.
  const hasCampaign = into.utm_campaign || into.utm_id;
  const keys = hasCampaign ? EXTRA_KEYS : [...UTM_KEYS, ...EXTRA_KEYS];
  for (const k of keys) if (!into[k] && from[k]) into[k] = from[k];
  if (!into.click_id && from.click_id) { into.click_id = from.click_id; into.click_type = from.click_type; into.bad_click = from.bad_click; }
}

/**
 * Merge order touches into the pixel path (both sorted by time). The same click or the
 * same visit is enriched, never counted twice. `classify` sets the channel, `isPaid`
 * tells a paid channel. Returns a new array.
 */
export function mergeOrderTouches(path, touches, { orderTs, windowDays = 7, classify, isPaid }) {
  const merged = path.map((t) => ({ ...t }));
  const known = [];
  const unknown = [];
  for (const raw of touches) {
    const t = { ...raw, channel: classify(raw) };
    if (t.ts > orderTs + 60_000 || (t.ts && orderTs - t.ts > 90 * DAY_MS)) continue;
    (t.ts ? known : unknown).push(t);
  }
  known.sort((x, y) => x.ts - y.ts);
  const sameClick = (t) => t.click_id && merged.find((m) => m.click_id === t.click_id);
  for (const t of known) {
    const hit = sameClick(t)
      || merged.find((m) => m.channel === t.channel && Math.abs(m.ts - t.ts) < SAME_VISIT_MS && (!m.click_id || !t.click_id));
    if (hit) { enrich(hit, t); continue; }
    merged.push({ ...t, ts: Math.min(t.ts, orderTs - 1) });
  }
  merged.sort((x, y) => x.ts - y.ts);
  // No timestamp: it names a source for this order, but never outranks a dated paid click.
  for (const t of unknown) {
    const hit = sameClick(t);
    if (hit) { enrich(hit, t); continue; }
    if (merged.some((m) => isPaid(m.channel) && orderTs - m.ts <= windowDays * DAY_MS)) {
      const same = merged.filter((m) => m.channel === t.channel && !m.click_id).pop();
      if (same) enrich(same, t);
      continue;
    }
    if (!isPaid(t.channel) && merged.some((m) => m.channel !== 'direct')) continue;
    const last = merged[merged.length - 1];
    const fresh = last && orderTs - last.ts <= DAY_MS;
    if (fresh && last.channel !== 'direct') merged.splice(merged.length - 1, 0, { ...t, ts: last.ts - 1 });
    else merged.push({ ...t, ts: orderTs - 1 });
  }
  // Clicks we cannot use as an ID keep their channel only.
  for (const m of merged) if (m.bad_click) { m.click_id = ''; }
  return merged;
}
