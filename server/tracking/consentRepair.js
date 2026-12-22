// R100 → R102: "Fix held orders". Every Google conversion row held as no_consent that has a
// Google click id (gclid / gbraid / wbraid) and a click (or order) in the last 90 days is
// queued for Google with full data, whatever the cookie choice — declines included.
// Identifiers cleared on held rows are recovered from the row, then the pixel event, then
// (optional, confirm only) the Shopify order. No identifiers → still sends click + value.
// Dry run first (nothing written, no Shopify calls), then confirm. Queued rows upload on the
// next queue run; Google dedupes by order id, so a re-send never double counts.
import { getStore } from '../db.js';
import { makeGraphql } from '../ads/shopify.js';
import { orderConsentChoice, normalizeConsentDecision, buildUserDataHashes } from './capture.js';
import { mergePixelHashes } from './pixel.js';
import { hasIdentifierHashes } from './googleEvidence.js';
import { GOOGLE_CLICK_BASIS, GOOGLE_CLICK_CONSENT } from './ingest.js';
import { trackingSlugs } from './schedule.js';

const DAY_MS = 86_400_000;
const CLICK_WINDOW_DAYS = 90;
export const GOOGLE_FULL_SEND_TASK = 'r102_google_full_send';

/**
 * Classify one held row. Old rows cannot tell "declined" from "unanswered": they count as
 * unanswered unless an explicit decline is recorded (row, pixel decision or opt-out of sale).
 * Returns { decision, source }. R102: informational only — every decision is sent.
 */
export function heldRowDecision(row, pixelRow) {
  const stored = normalizeConsentDecision(row?.consent_decision);
  const pix = orderConsentChoice(null, pixelRow);
  if (stored === 'declined') return { decision: 'declined', source: row.consent_source || 'stored' };
  if (pix.decision === 'declined') return { decision: 'declined', source: pix.source };
  if (stored === 'granted') return { decision: 'granted', source: row.consent_source || 'stored' };
  if (pix.decision === 'granted') return { decision: 'granted', source: pix.source };
  return { decision: 'unanswered', source: stored ? (row.consent_source || 'stored') : (pixelRow ? pix.source : 'no_pixel') };
}

function clickTooOld(row, now) {
  const clickTs = Number(row.click_ts) || 0;
  const orderTs = new Date(row.order_created_at || row.created_at || '').getTime();
  const ts = clickTs || (Number.isNaN(orderTs) ? 0 : orderTs);
  return ts > 0 && now - ts > CLICK_WINDOW_DAYS * DAY_MS;
}

function parseHashes(json) {
  try { const h = JSON.parse(json || '{}'); return h && typeof h === 'object' ? h : {}; } catch { return {}; }
}

/**
 * Best identifiers for a held row: the row's own hashes, then the pixel event's hashed
 * email / phone, then the Shopify order (hashed with the normal ingest helpers).
 * Returns { json, source } — source is 'row' | 'pixel' | 'shopify' | ''.
 */
export function recoverRowHashes(row, pixelRow, order, storeCountry) {
  const own = parseHashes(row.user_data_hash_json);
  const hadOwn = hasIdentifierHashes(JSON.stringify(own));
  let json = JSON.stringify(own);
  let source = hadOwn ? 'row' : '';
  if (pixelRow) {
    json = mergePixelHashes(json, pixelRow);
    if (!source && hasIdentifierHashes(json)) source = 'pixel';
  }
  if (order) {
    const fromOrder = parseHashes(buildUserDataHashes(order, GOOGLE_CLICK_CONSENT, storeCountry));
    const merged = { ...fromOrder, ...parseHashes(json) };
    const before = hasIdentifierHashes(json);
    json = JSON.stringify(merged);
    if (!before && hasIdentifierHashes(json)) source = 'shopify';
  }
  return { json, source };
}

function storeCountryOf(store) {
  const m = String(store?.market || '').toUpperCase();
  return m === 'UK' ? 'GB' : m;
}

function heldRows(db, slug, since) {
  return db.prepare(
    `SELECT * FROM tracking_upload_queue
     WHERE store_slug = ? AND event_type = 'conversion' AND status = 'no_consent' AND click_id != ''
       AND click_id_type IN ('gclid', 'gbraid', 'wbraid')
       AND COALESCE(NULLIF(order_created_at, ''), created_at) >= ?
     ORDER BY COALESCE(NULLIF(order_created_at, ''), created_at) DESC`,
  ).all(slug, since);
}

/**
 * Plan (dry run) or apply the repair for one store. DB only.
 * opts.orders: optional Map(order_id → Shopify order) used to recover identifiers.
 */
export function runConsentRepair(db, slug, { days = 90, dryRun = true, now = Date.now(), orders: orderMap = null } = {}) {
  const store = getStore(db, slug);
  if (!store) {
    const err = new Error(`Store "${slug}" not found.`);
    err.code = 'NOT_FOUND';
    throw err;
  }
  const windowDays = Math.min(90, Math.max(1, parseInt(days, 10) || 90));
  const since = new Date(now - windowDays * DAY_MS).toISOString();
  const rows = heldRows(db, slug, since);
  const country = storeCountryOf(store);

  const counts = {
    held: rows.length, declined: 0, unanswered: 0, granted: 0, too_old: 0,
    queue_full: 0, keep_held: 0, with_identifiers: 0, need_shopify: 0,
    from_row: 0, from_pixel: 0, from_shopify: 0,
  };
  const out = [];
  const nowIso = new Date(now).toISOString();
  for (const row of rows) {
    const pixelRow = db.prepare('SELECT * FROM tracking_pixel_events WHERE store_slug = ? AND order_id = ?').get(slug, row.order_id) || null;
    const { decision, source } = heldRowDecision(row, pixelRow);
    counts[decision] += 1;
    let action = 'queue_full';
    let why = '';
    if (clickTooOld(row, now)) { action = 'keep_held'; why = 'too_old'; counts.too_old += 1; }
    counts[action] += 1;
    const order = orderMap?.get?.(String(row.order_id)) || null;
    const rec = recoverRowHashes(row, pixelRow, order, country);
    const hasIds = hasIdentifierHashes(rec.json);
    if (action === 'queue_full') {
      if (hasIds) {
        counts.with_identifiers += 1;
        if (rec.source) counts[`from_${rec.source}`] += 1;
      } else counts.need_shopify += 1;
    }
    out.push({
      order_id: row.order_id, order_name: row.order_name,
      order_date: String(row.order_created_at || row.created_at || '').slice(0, 10),
      value: row.value, currency: row.currency, click_id_type: row.click_id_type,
      decision, source, action, reason: why,
      identifiers: hasIds ? rec.source || 'row' : '',
    });
    if (dryRun || action === 'keep_held') continue;
    db.prepare(
      `UPDATE tracking_upload_queue SET status = 'queued', error = '', retries = 0, next_retry_at = '',
         fallback_done = 0, google_response = '', recheck_until = '',
         consent_ad_user_data = 'GRANTED', consent_ad_personalization = 'GRANTED', consent_basis = ?,
         consent_decision = ?, consent_source = ?, user_data_hash_json = ?, updated_at = ?
       WHERE id = ? AND status = 'no_consent'`,
    ).run(GOOGLE_CLICK_BASIS, decision, source, rec.json, nowIso, row.id);
  }
  const eligible = counts.queue_full;
  return { store: slug, days: windowDays, dry_run: dryRun, mode: 'full', counts, eligible, orders: out };
}

const ORDER_CONTACT_QUERY = `
query TrackingHeldContacts($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Order {
      id
      email
      phone
      shippingAddress { phone }
      billingAddress { phone }
      customer { email phone firstName lastName defaultAddress { country countryCodeV2 zip } }
    }
  }
}`;

/**
 * Read the email / phone of held orders from Shopify (read-only), the same Admin API that
 * normal ingest uses. Failures are swallowed: the row still sends click + value.
 * Returns Map(order_id → order).
 */
export async function fetchHeldOrderContacts(graphql, orderIds) {
  const map = new Map();
  const ids = [...new Set(orderIds.map((x) => String(x).replace(/\D/g, '')).filter(Boolean))];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    try {
      const data = await graphql(ORDER_CONTACT_QUERY, { ids: chunk.map((id) => `gid://shopify/Order/${id}`) });
      for (const node of data?.nodes || []) {
        const id = String(node?.id || '').replace(/\D/g, '');
        if (id) map.set(id, node);
      }
    } catch (err) {
      console.warn(`[tracking] held-order contact lookup failed: ${String(err?.message || err).slice(0, 160)}`);
    }
  }
  return map;
}

/**
 * Repair with Shopify identifier recovery. Dry run stays DB-only. Confirm: rows that still
 * lack identifiers after row + pixel are looked up on Shopify, then everything is queued.
 * opts.graphql: inject a Shopify GraphQL function (tests); default reads the store's Admin API.
 */
export async function runConsentRepairFull(db, slug, { days = 90, dryRun = true, now = Date.now(), graphql = null, shopify = true, fetchImpl = fetch } = {}) {
  const plan = runConsentRepair(db, slug, { days, dryRun: true, now });
  if (dryRun) return plan;
  let orders = null;
  const missing = plan.orders.filter((o) => o.action === 'queue_full' && !o.identifiers).map((o) => o.order_id);
  if (shopify && missing.length) {
    const store = getStore(db, slug);
    let gql = graphql;
    if (!gql && store?.shopify_domain) {
      try { gql = makeGraphql(db, store, { fetchImpl }); } catch { gql = null; }
    }
    if (gql) orders = await fetchHeldOrderContacts(gql, missing);
  }
  return runConsentRepair(db, slug, { days, dryRun: false, now, orders });
}

// ── R102 boot task: queue past missed Google-click orders once ───────────────
export function ensureOnceTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS tracking_once_tasks (
    name TEXT NOT NULL, store_slug TEXT NOT NULL, ran_at TEXT NOT NULL, result_json TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (name, store_slug)
  )`);
}

/**
 * Once per store (marker in tracking_once_tasks): queue every held Google-click row from the
 * last 90 days with full data. Idempotent on its own too — only no_consent rows are touched,
 * so accepted / queued / uploaded rows are never re-queued.
 * opts.graphqlFor(store) → GraphQL fn (tests inject a fake; null skips Shopify).
 */
export async function runGoogleFullSendBoot(db, { now = Date.now(), graphqlFor = null, slugs = null } = {}) {
  ensureOnceTable(db);
  const results = {};
  for (const slug of slugs || trackingSlugs(db)) {
    const done = db.prepare('SELECT ran_at FROM tracking_once_tasks WHERE name = ? AND store_slug = ?').get(GOOGLE_FULL_SEND_TASK, slug);
    if (done) { results[slug] = { skipped: 'already_ran', ran_at: done.ran_at }; continue; }
    try {
      const store = getStore(db, slug);
      if (!store) continue;
      const graphql = graphqlFor ? graphqlFor(store) : null;
      const r = await runConsentRepairFull(db, slug, { days: 90, dryRun: false, now, graphql, shopify: graphqlFor ? Boolean(graphql) : true });
      const summary = { held: r.counts.held, queued: r.eligible, too_old: r.counts.too_old, with_identifiers: r.counts.with_identifiers };
      db.prepare('INSERT OR IGNORE INTO tracking_once_tasks (name, store_slug, ran_at, result_json) VALUES (?, ?, ?, ?)')
        .run(GOOGLE_FULL_SEND_TASK, slug, new Date(now).toISOString(), JSON.stringify(summary));
      if (summary.queued) console.log(`[tracking] R102 ${slug}: queued ${summary.queued} held Google-click order(s) (${summary.with_identifiers} with identifiers).`);
      results[slug] = summary;
    } catch (err) {
      console.error(`[tracking] R102 full send ${slug} failed:`, err?.message || err);
      results[slug] = { error: String(err?.message || err).slice(0, 200) };
    }
  }
  return results;
}
