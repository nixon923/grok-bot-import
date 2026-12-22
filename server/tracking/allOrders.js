// R103: send every paid order to Google — the boot backfill for past orders.
// Once per store (tracking_once_tasks marker), for the last 90 days:
//   1. conversion rows with no Google click that are no_click_id (or no_consent) are queued as
//      hashed-only uploads when a hashed email / phone is recovered from the row, the pixel
//      event, or the Shopify order (same hash helpers as ingest);
//   2. Shop-app orders that used to be skipped (no queue row) are read from Shopify and queued
//      hashed-only (or with their click) when they have something to match on.
// Idempotent: only no_click_id / no_consent rows without a click are touched, and only orders
// with no row at all are added, so accepted / queued / uploaded rows are never re-queued.
// Google dedupes by order id, so a resend never double counts. Attribution and Meta untouched.
import { getStore } from '../db.js';
import { makeGraphql } from '../ads/shopify.js';
import { hasIdentifierHashes } from './googleEvidence.js';
import { onlineStoreSkipReason, isShopAppReason } from './capture.js';
import { recoverRowHashes, fetchHeldOrderContacts, ensureOnceTable } from './consentRepair.js';
import { evaluateOrder, insertEvaluation, GOOGLE_ALL_ORDERS_BASIS } from './ingest.js';
import { BACKFILL_QUERY, backfillFilter, existingConversion, isClickTooOld, orderNumericId } from './backfill.js';
import { trackingSlugs } from './schedule.js';

const DAY_MS = 86_400_000;
export const GOOGLE_ALL_ORDERS_TASK = 'r103_google_all_orders';
const MAX_SHOPIFY_PAGES = 60;

function storeCountryOf(store) {
  const m = String(store?.market || '').toUpperCase();
  return m === 'UK' ? 'GB' : m;
}

function noClickRows(db, slug, since) {
  return db.prepare(
    `SELECT * FROM tracking_upload_queue
     WHERE store_slug = ? AND event_type = 'conversion' AND status IN ('no_click_id', 'no_consent')
       AND COALESCE(click_id, '') = ''
       AND COALESCE(NULLIF(order_created_at, ''), created_at) >= ?
     ORDER BY COALESCE(NULLIF(order_created_at, ''), created_at) DESC`,
  ).all(slug, since);
}

function withHashedOnlySource(json) {
  let sources = [];
  try { sources = JSON.parse(json || '[]'); } catch { sources = []; }
  if (!Array.isArray(sources)) sources = [];
  if (!sources.includes('hashed_only')) sources.push('hashed_only');
  return JSON.stringify(sources);
}

/**
 * Step 1 (DB, plus optional Shopify contact lookup): queue past no-click rows hashed-only.
 * opts.orders: Map(order_id → Shopify order) for identifier recovery. dryRun writes nothing.
 */
export function queuePastNoClickRows(db, slug, { now = Date.now(), days = 90, dryRun = false, orders: orderMap = null } = {}) {
  const store = getStore(db, slug);
  if (!store) return { rows: 0, queued: 0, no_identifiers: 0, orders: [] };
  const since = new Date(now - Math.min(90, Math.max(1, days)) * DAY_MS).toISOString();
  const rows = noClickRows(db, slug, since);
  const country = storeCountryOf(store);
  const nowIso = new Date(now).toISOString();
  const out = [];
  let queued = 0;
  let missing = 0;
  const upd = db.prepare(
    `UPDATE tracking_upload_queue SET status = 'queued', error = '', retries = 0, next_retry_at = '',
       fallback_done = 0, google_response = '', recheck_until = '',
       consent_ad_user_data = 'GRANTED', consent_ad_personalization = 'GRANTED', consent_basis = ?,
       user_data_hash_json = ?, capture_sources = ?, updated_at = ?
     WHERE id = ? AND status IN ('no_click_id', 'no_consent') AND COALESCE(click_id, '') = ''`,
  );
  for (const row of rows) {
    const pixelRow = db.prepare('SELECT * FROM tracking_pixel_events WHERE store_slug = ? AND order_id = ?').get(slug, row.order_id) || null;
    const order = orderMap?.get?.(String(row.order_id)) || null;
    const rec = recoverRowHashes(row, pixelRow, order, country);
    const ok = hasIdentifierHashes(rec.json);
    out.push({ order_id: row.order_id, order_name: row.order_name, status: row.status, identifiers: ok ? (rec.source || 'row') : '' });
    if (!ok) { missing += 1; continue; }
    if (!dryRun) queued += upd.run(GOOGLE_ALL_ORDERS_BASIS, rec.json, withHashedOnlySource(row.capture_sources), nowIso, row.id).changes;
    else queued += 1;
  }
  return { rows: rows.length, queued, no_identifiers: missing, orders: out };
}

/**
 * Step 2 (Shopify read-only): Shop-app orders of the last 90 days with no queue row are
 * evaluated with the normal ingest rules and added only when they are queued.
 */
export async function queuePastShopAppOrders(db, store, graphql, { now = Date.now(), days = 90 } = {}) {
  const res = { found: 0, shop_app: 0, queued: 0, nothing_to_match: 0, already_listed: 0 };
  if (!graphql) return res;
  const filter = backfillFilter(Math.min(90, days), new Date(now));
  const nowIso = new Date(now).toISOString();
  let cursor = null;
  for (let page = 0; page < MAX_SHOPIFY_PAGES; page++) {
    const data = await graphql(BACKFILL_QUERY, { cursor, filter });
    const conn = data?.orders || { nodes: [], pageInfo: {} };
    for (const order of conn.nodes || []) {
      res.found += 1;
      if (!isShopAppReason(onlineStoreSkipReason(order))) continue;
      res.shop_app += 1;
      const orderId = orderNumericId(order);
      if (!orderId) continue;
      if (existingConversion(db, store.slug, orderId)) { res.already_listed += 1; continue; }
      const ev = evaluateOrder(db, store, order, { now, tooOldCheck: isClickTooOld });
      if (ev.result !== 'ok' || ev.status !== 'queued') { res.nothing_to_match += 1; continue; }
      insertEvaluation(db, store, ev, { nowIso });
      res.queued += 1;
    }
    if (!conn.pageInfo?.hasNextPage) break;
    cursor = conn.pageInfo.endCursor;
  }
  return res;
}

/**
 * Boot task. Once per store. opts.graphqlFor(store) → GraphQL fn (tests inject a fake;
 * returning null skips Shopify). Default: the store's Admin API when a domain is set.
 */
export async function runGoogleAllOrdersBoot(db, { now = Date.now(), graphqlFor = null, slugs = null, fetchImpl = fetch } = {}) {
  ensureOnceTable(db);
  const results = {};
  for (const slug of slugs || trackingSlugs(db)) {
    const done = db.prepare('SELECT ran_at FROM tracking_once_tasks WHERE name = ? AND store_slug = ?').get(GOOGLE_ALL_ORDERS_TASK, slug);
    if (done) { results[slug] = { skipped: 'already_ran', ran_at: done.ran_at }; continue; }
    try {
      const store = getStore(db, slug);
      if (!store) continue;
      let graphql = null;
      if (graphqlFor) graphql = graphqlFor(store);
      else if (store.shopify_domain && process.env.NODE_ENV !== 'test') {
        try { graphql = makeGraphql(db, store, { fetchImpl }); } catch { graphql = null; }
      }
      const plan = queuePastNoClickRows(db, slug, { now, dryRun: true });
      let orders = null;
      const missingIds = plan.orders.filter((o) => !o.identifiers).map((o) => o.order_id);
      if (graphql && missingIds.length) orders = await fetchHeldOrderContacts(graphql, missingIds);
      const rows = queuePastNoClickRows(db, slug, { now, orders });
      let shop = { queued: 0 };
      if (graphql) {
        try { shop = await queuePastShopAppOrders(db, store, graphql, { now }); } catch (err) {
          shop = { queued: 0, error: String(err?.message || err).slice(0, 200) };
        }
      }
      const summary = {
        no_click_rows: rows.rows, queued_rows: rows.queued, no_identifiers: rows.no_identifiers,
        shop_app_queued: shop.queued || 0, ...(shop.error ? { shop_app_error: shop.error } : {}),
      };
      // A Shopify read failure leaves the marker unset, so the next boot tries again (idempotent).
      if (!shop.error) {
        db.prepare('INSERT OR IGNORE INTO tracking_once_tasks (name, store_slug, ran_at, result_json) VALUES (?, ?, ?, ?)')
          .run(GOOGLE_ALL_ORDERS_TASK, slug, new Date(now).toISOString(), JSON.stringify(summary));
      }
      if (summary.queued_rows || summary.shop_app_queued) {
        console.log(`[tracking] R103 ${slug}: queued ${summary.queued_rows} past no-click order(s) and ${summary.shop_app_queued} Shop-app order(s) hashed-only.`);
      }
      results[slug] = summary;
    } catch (err) {
      console.error(`[tracking] R103 all-orders send ${slug} failed:`, err?.message || err);
      results[slug] = { error: String(err?.message || err).slice(0, 200) };
    }
  }
  return results;
}
