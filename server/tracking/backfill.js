// Read-only Shopify backfill: queue past paid orders for tracking.
// Does not upload to Google Ads. runQueue later decides validate-only vs live.
import { getStore } from '../db.js';
import { makeGraphql } from '../ads/shopify.js';
import { parseClickIds } from './capture.js';
import { attributeAndStore } from './attribution.js';
import { evaluateOrder, insertEvaluation, updateEvaluation } from './ingest.js';
import { classifyMissReason } from './health.js';

export const BACKFILL_MAX_DAYS = 90;
export const BACKFILL_DEFAULT_DAYS = 7;

export const BACKFILL_QUERY = `
query TrackingBackfill($cursor: String, $filter: String!) {
  orders(first: 50, after: $cursor, query: $filter) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      name
      processedAt
      createdAt
      test
      cancelledAt
      displayFinancialStatus
      currencyCode
      taxesIncluded
      customerAcceptsMarketing
      sourceName
      app { name }
      currentSubtotalPriceSet { shopMoney { amount currencyCode } }
      currentTotalTaxSet       { shopMoney { amount } }
      customAttributes { key value }
      customerJourneySummary {
        firstVisit { landingPage referrerUrl occurredAt utmParameters { source medium campaign } }
        lastVisit  { landingPage referrerUrl occurredAt utmParameters { source medium campaign } }
      }
      lineItems(first: 50) {
        nodes {
          quantity
          sku
          discountedTotalSet { shopMoney { amount } }
          taxLines { priceSet { shopMoney { amount } } }
          product { legacyResourceId }
          variant { legacyResourceId }
        }
      }
      email
      phone
      shippingAddress { phone }
      customer {
        id
        email phone firstName lastName
        numberOfOrders
        emailMarketingConsent { marketingState }
        smsMarketingConsent   { marketingState }
        defaultAddress { country countryCodeV2 zip }
      }
    }
  }
}`;

export function clampBackfillDays(days) {
  const n = Number(days);
  if (!Number.isFinite(n) || n <= 0) return BACKFILL_DEFAULT_DAYS;
  return Math.min(BACKFILL_MAX_DAYS, Math.max(1, Math.floor(n)));
}

export function backfillSinceDate(days, now = new Date()) {
  const window = clampBackfillDays(days);
  const d = new Date(now);
  d.setUTCDate(d.getUTCDate() - window);
  return d.toISOString().slice(0, 10);
}

export function backfillFilter(days, now = new Date()) {
  const since = backfillSinceDate(days, now);
  return `financial_status:paid created_at:>='${since}'`;
}

export function orderNumericId(order) {
  return String(order?.id || '').replace(/\D/g, '') || '';
}

export function clickTimeFromOrder(order, capture) {
  if (capture?.click_source === 'journey') {
    const journey = order?.customerJourneySummary;
    for (const visit of [journey?.firstVisit, journey?.lastVisit]) {
      if (!visit) continue;
      const hit = parseClickIds(visit.landingPage);
      if (hit && visit.occurredAt) {
        const d = new Date(visit.occurredAt);
        if (!Number.isNaN(d.getTime())) return d;
      }
    }
  }
  const fallback = order?.processedAt || order?.createdAt;
  if (!fallback) return null;
  const d = new Date(fallback);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function isClickTooOld(order, capture, now = Date.now(), maxDays = BACKFILL_MAX_DAYS) {
  const clickTime = clickTimeFromOrder(order, capture);
  if (!clickTime) return false;
  return (now - clickTime.getTime()) > maxDays * 86_400_000;
}

export function existingConversion(db, slug, orderId) {
  return db.prepare(
    `SELECT id, status FROM tracking_upload_queue WHERE store_slug = ? AND order_id = ? AND event_type = 'conversion'`,
  ).get(slug, orderId) || null;
}

export function ingestBackfillOrder(db, store, order, { now = Date.now() } = {}) {
  const orderId = orderNumericId(order);
  if (!orderId) {
    console.warn(`[tracking] skipped ${store?.slug || 'unknown'}/unknown: missing_order_id`);
    return 'skipped';
  }
  if (existingConversion(db, store.slug, orderId)) return 'already_in_queue';

  // R84: shared evaluator (Shop-app rule, 90-day stored click, evidence-gated hashed-only).
  const ev = evaluateOrder(db, store, order, { now, tooOldCheck: isClickTooOld });
  if (ev.result === 'too_old') return 'too_old';
  if (ev.result !== 'ok') {
    console.warn(`[tracking] skipped ${store.slug}/${orderId}: ${ev.reason}`);
    return 'skipped';
  }
  insertEvaluation(db, store, ev, { nowIso: new Date(now).toISOString() });

  // R68: Attribution (try/catch — never blocks backfill). R103: Shop-app orders kept only
  // for the Google upload are not attributed (unchanged).
  if (!ev.shopApp) try {
    attributeAndStore(db, store, order, { pixelRow: ev.pixelRow || null });
  } catch { /* attribution failure must not block backfill */ }

  return ev.status;
}

// ── R84: repair mode ─────────────────────────────────────────────────────────
// Existing rows that are not accepted (retrying / rejected / no_click_id / no_consent /
// expired / other_channel) are re-evaluated with the R84 rules and re-queued with retries
// reset. Accepted rows are never touched. Orders missing from the queue (e.g. Shop-app
// orders that used to be skipped) are added. Dedupe: one row per order (unique index).
export const REPAIRABLE_STATUSES = new Set(['retrying', 'rejected', 'no_click_id', 'no_consent', 'expired', 'other_channel']);

export function planRepairOrder(db, store, order, { now = Date.now(), dryRun = true, protectConsent = false } = {}) {
  const orderId = orderNumericId(order);
  const base = { order_id: orderId, order_name: order?.name || '' };
  if (!orderId) return { ...base, action: 'skip', reason: 'missing_order_id' };
  const existing = db.prepare(
    `SELECT id, status, click_id_type, error, retries FROM tracking_upload_queue
     WHERE store_slug = ? AND order_id = ? AND event_type = 'conversion'`,
  ).get(store.slug, orderId) || null;

  if (existing?.status === 'accepted') return { ...base, current: 'accepted', action: 'untouched', reason: 'accepted' };
  if (protectConsent && existing?.status === 'no_consent') return { ...base, current: 'no_consent', action: 'untouched', reason: 'no_consent' };
  if (existing && !REPAIRABLE_STATUSES.has(existing.status)) {
    return { ...base, current: existing.status, action: 'untouched', reason: `pending:${existing.status}` };
  }

  const ev = evaluateOrder(db, store, order, { now, readOnly: dryRun, tooOldCheck: isClickTooOld });
  if (ev.result !== 'ok') {
    return { ...base, current: existing?.status || 'none', action: 'skip', reason: ev.reason };
  }
  const plan = {
    ...base,
    current: existing?.status || 'none',
    new_status: ev.status,
    click_id_type: ev.fields.click_id_type || '',
    upload: ev.fields.click_id ? ev.fields.click_id_type : (ev.status === 'queued' ? 'hashed_only' : ''),
    evidence: ev.evidence?.kind || '',
    reason: ev.reason || '',
  };
  // Nothing new to send and nothing changed → leave it.
  if (existing && ev.status === existing.status && ev.status !== 'queued') {
    return { ...plan, action: 'unchanged' };
  }
  plan.action = existing ? (ev.status === 'queued' ? 'requeue' : 'update') : (ev.status === 'queued' ? 'queue' : 'add');
  if (!dryRun) {
    const nowIso = new Date(now).toISOString();
    if (existing) updateEvaluation(db, store, ev, { nowIso });
    else insertEvaluation(db, store, ev, { nowIso });
    if (!ev.shopApp) try { attributeAndStore(db, store, order, { pixelRow: ev.pixelRow || null }); } catch { /* never blocks */ }
  }
  return plan;
}

function normName(n) { return String(n || '').trim().replace(/^#/, '').toLowerCase(); }

// R89: attach plain-English category/label/explanation to a plan.
function annotatePlan(db, store, plan) {
  const row = plan.order_id
    ? db.prepare(`SELECT status, click_id_type, error, capture_sources FROM tracking_upload_queue WHERE store_slug = ? AND order_id = ? AND event_type = 'conversion'`).get(store.slug, plan.order_id)
    : null;
  const c = classifyMissReason(row || { status: plan.current === 'none' ? '' : plan.current });
  return { ...plan, category: c.category, label: c.label, explanation: c.explanation };
}

export async function runRepairWithStore(db, store, { days = BACKFILL_MAX_DAYS, dryRun = true, fetchImpl = fetch, now = Date.now(), mock = false, graphql: graphqlFn, orderIds = null, orderNames = null, protectConsent = false } = {}) {
  if (!store?.shopify_domain && !graphqlFn) {
    const err = new Error('This store has no Shopify domain configured.');
    err.code = 'NO_SHOP';
    throw err;
  }
  const windowDays = clampBackfillDays(days);
  const filter = backfillFilter(windowDays, new Date(now));
  const graphql = graphqlFn || makeGraphql(db, store, { fetchImpl, mock });
  const orders = [];
  const counts = { found: 0, queue: 0, requeue: 0, update: 0, add: 0, unchanged: 0, untouched: 0, skip: 0 };
  const wantIds = new Set((orderIds || []).map((x) => String(x).replace(/\D/g, '')).filter(Boolean));
  const wantNames = new Set((orderNames || []).map(normName).filter(Boolean));
  const scoped = wantIds.size > 0 || wantNames.size > 0;
  const seenIds = new Set();
  const seenNames = new Set();
  let cursor = null;
  for (;;) {
    const data = await graphql(BACKFILL_QUERY, { cursor, filter });
    const page = data.orders || { nodes: [], pageInfo: {} };
    for (const order of page.nodes || []) {
      if (scoped) {
        const id = orderNumericId(order);
        const nm = normName(order?.name);
        if (!wantIds.has(id) && !wantNames.has(nm)) continue;
        seenIds.add(id); seenNames.add(nm);
      }
      counts.found += 1;
      const plan = annotatePlan(db, store, planRepairOrder(db, store, order, { now, dryRun, protectConsent }));
      counts[plan.action] = (counts[plan.action] || 0) + 1;
      orders.push(plan);
    }
    if (!page.pageInfo?.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
  }
  if (scoped) {
    for (const id of wantIds) if (!seenIds.has(id)) orders.push({ order_id: id, order_name: '', action: 'not_found', reason: 'not_in_window' });
    for (const n of wantNames) if (!seenNames.has(n)) orders.push({ order_id: '', order_name: `#${n.toUpperCase()}`, action: 'not_found', reason: 'not_in_window' });
    counts.not_found = orders.filter((o) => o.action === 'not_found').length;
  }
  const eligible = orders.filter((o) => (o.action === 'queue' || o.action === 'requeue') && o.new_status === 'queued').length;
  return { store: store.slug, days: windowDays, dry_run: dryRun, since: backfillSinceDate(windowDays, new Date(now)), counts, eligible, orders };
}

export async function runRepair(db, slug, opts = {}) {
  const store = getStore(db, slug);
  if (!store) {
    const err = new Error(`Store "${slug}" not found.`);
    err.code = 'NOT_FOUND';
    throw err;
  }
  return runRepairWithStore(db, store, opts);
}

export function formatBackfillLine(counts) {
  const days = counts.days ?? BACKFILL_DEFAULT_DAYS;
  const parts = [
    `${counts.queued || 0} added`,
    `${counts.already_in_queue || 0} already listed`,
    `${counts.no_click_id || 0} had no ad click`,
    `${counts.too_old || 0} ${counts.too_old === 1 ? 'was' : 'were'} older than 90 days`,
  ];
  if (counts.no_consent) parts.push(`${counts.no_consent} had no consent`);
  if (counts.skipped) parts.push(`${counts.skipped} skipped`);
  return `Found ${counts.found || 0} orders from the last ${days} days: ${parts.join(', ')}. Nothing was sent to Google — click Run queue now to test them.`;
}

export function emptyBackfillCounts(days) {
  return {
    found: 0,
    queued: 0,
    already_in_queue: 0,
    no_click_id: 0,
    no_consent: 0,
    too_old: 0,
    skipped: 0,
    days: clampBackfillDays(days),
    since: backfillSinceDate(days),
  };
}

export async function runBackfillWithStore(db, store, { days, fetchImpl = fetch, now = Date.now(), mock = false } = {}) {
  if (!store?.shopify_domain) {
    const err = new Error('This store has no Shopify domain configured.');
    err.code = 'NO_SHOP';
    throw err;
  }

  const windowDays = clampBackfillDays(days);
  const filter = backfillFilter(windowDays, new Date(now));
  const counts = emptyBackfillCounts(windowDays);
  counts.since = backfillSinceDate(windowDays, new Date(now));
  counts.filter = filter;

  const graphql = makeGraphql(db, store, { fetchImpl, mock });
  let cursor = null;
  for (;;) {
    const data = await graphql(BACKFILL_QUERY, { cursor, filter });
    const page = data.orders || { nodes: [], pageInfo: {} };
    for (const order of page.nodes || []) {
      counts.found += 1;
      const result = ingestBackfillOrder(db, store, order, { now });
      if (result === 'queued') counts.queued += 1;
      else if (result === 'already_in_queue') counts.already_in_queue += 1;
      else if (result === 'no_click_id') counts.no_click_id += 1;
      else if (result === 'no_consent') counts.no_consent += 1;
      else if (result === 'too_old') counts.too_old += 1;
      else counts.skipped += 1;
    }
    if (!page.pageInfo?.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
  }

  counts.message = formatBackfillLine(counts);
  return counts;
}

export async function runBackfill(db, slug, opts = {}) {
  const store = getStore(db, slug);
  if (!store) {
    const err = new Error(`Store "${slug}" not found.`);
    err.code = 'NOT_FOUND';
    throw err;
  }
  return runBackfillWithStore(db, store, opts);
}
