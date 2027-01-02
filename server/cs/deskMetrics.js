// R99 desk metrics: a few numbers, read-only. Revenue and Shopify refunds come
// from metrics_daily_snapshot (the Command Center table); refunds issued from the
// desk are already inside Shopify's refund total, so they are never added on top.
import { dayOf, dayRange, getReportingTz, reportingToday } from '../lib/reportingDay.js';
import { listCsStores, storeDisplayName } from './schema.js';
import { viewWhere, waiting } from './desk.js';
import { computeQaMetrics } from './workflow.js';

const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString();
const r1 = (n) => (n === null || n === undefined ? null : Math.round(n * 10) / 10);
const r2 = (n) => Math.round(Number(n) * 100) / 100;
const rate = (n, d) => (d ? Math.round((n / d) * 1000) / 1000 : null);

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function hasTable(db, name) {
  return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name));
}

// First response time per ticket created in range: first inbound -> first outbound.
function responseTimes(db, { since, until, store }) {
  const sc = store ? 'AND t.store_slug = ?' : '';
  const rows = db.prepare(`SELECT t.id,
      (SELECT MIN(COALESCE(sent_at, created_at)) FROM cs_messages m WHERE m.ticket_id = t.id AND m.direction = 'in') AS first_in,
      (SELECT MIN(COALESCE(sent_at, created_at)) FROM cs_messages m WHERE m.ticket_id = t.id AND m.direction = 'out') AS first_out
    FROM cs_tickets t WHERE t.created_at >= ? AND t.created_at <= ? AND t.status != 'spam' ${sc}`).all(since, until, ...(store ? [store] : []));
  const minutes = [];
  for (const row of rows) {
    const a = Date.parse(row.first_in);
    const b = Date.parse(row.first_out);
    if (Number.isFinite(a) && Number.isFinite(b) && b >= a) minutes.push((b - a) / 60000);
  }
  return minutes;
}

function snapshotTotals(db, slug, fromDate, toDate) {
  if (!hasTable(db, 'metrics_daily_snapshot')) return null;
  const row = db.prepare(`SELECT COUNT(*) AS days, COALESCE(SUM(gross_sales), 0) AS gross, COALESCE(SUM(refunds), 0) AS refunds,
      COALESCE(SUM(chargebacks), 0) AS chargebacks, MAX(currency) AS currency, AVG(usd_fx_rate) AS fx
    FROM metrics_daily_snapshot WHERE store_slug = ? AND date >= ? AND date <= ?`).get(slug, fromDate, toDate);
  return row && row.days > 0 ? row : null;
}

export function computeDeskMetrics(db, { days = 7, store = null, now = Date.now() } = {}) {
  const span = [1, 7, 30].includes(Number(days)) ? Number(days) : Math.min(90, Math.max(1, Math.floor(Number(days)) || 7));
  const until = iso(now);
  // Days are reporting days (server/lib/reportingDay.js), like every other report.
  const toDate = reportingToday(db, now);
  const since = iso(span === 1 ? dayRange(toDate, getReportingTz(db)).startMs : now - span * DAY);
  const fromDate = dayOf(since, getReportingTz(db));
  const stores = listCsStores(db).filter((s) => !store || s.store_slug === store);
  const sc = store ? 'AND store_slug = ?' : '';
  const sa = store ? [store] : [];

  // Open now + oldest wait.
  const open = viewWhere('open', until);
  const openRows = db.prepare(`SELECT t.id, t.status, t.store_slug, t.last_inbound_at, t.created_at FROM cs_tickets t WHERE ${open.sql} ${store ? 'AND t.store_slug = ?' : ''}`).all(...open.args, ...sa);
  const sla = new Map(stores.map((s) => [s.store_slug, s.sla_hours]));
  const waits = openRows.map((row) => waiting(row, sla.get(row.store_slug), now));
  const oldest = waits.reduce((max, w) => (w.minutes !== null && w.minutes > max ? w.minutes : max), 0);

  const minutes = responseTimes(db, { since, until, store });
  const avg = minutes.length ? minutes.reduce((a, b) => a + b, 0) / minutes.length : null;

  // Refunds per store: Shopify (snapshot) when we have it, else the desk's own record.
  const perStore = stores.map((s) => {
    const desk = db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS amount FROM cs_refunds WHERE status = 'done' AND store_slug = ? AND created_at >= ? AND created_at <= ?`).get(s.store_slug, since, until);
    const snap = snapshotTotals(db, s.store_slug, fromDate, toDate);
    const amount = snap ? Math.max(Number(snap.refunds) || 0, desk.amount) : desk.amount;
    const revenue = snap ? Number(snap.gross) || 0 : null;
    return {
      store_slug: s.store_slug,
      name: storeDisplayName(s),
      currency: snap?.currency || s.currency,
      refunds_count: desk.n,
      refunds_amount: r2(amount),
      refunds_source: snap ? 'shopify' : 'desk',
      revenue: revenue === null ? null : r2(revenue),
      refund_pct_of_revenue: revenue ? r1((amount / revenue) * 100) : null,
      chargebacks_amount: snap ? r2(snap.chargebacks) : null,
      usd_fx_rate: snap?.fx || null,
    };
  });
  const toUsd = (row, value) => (row.currency === 'USD' ? value : row.usd_fx_rate ? value * row.usd_fx_rate : null);
  const usdRefunds = perStore.map((row) => toUsd(row, row.refunds_amount));
  const usdRevenue = perStore.map((row) => (row.revenue === null ? null : toUsd(row, row.revenue)));
  const canSum = usdRefunds.every((v) => v !== null);
  const revenueKnown = usdRevenue.every((v) => v !== null) && usdRevenue.some((v) => v > 0);

  // Partial-refund offers made in range and their outcomes.
  const offers = db.prepare(`SELECT status, COUNT(*) AS n FROM cs_offers WHERE offered_at >= ? AND offered_at <= ? ${sc} GROUP BY status`).all(since, until, ...sa);
  const count = (status) => offers.find((o) => o.status === status)?.n || 0;
  const offered = offers.reduce((sum, o) => sum + o.n, 0);

  // Money kept by the partial-refund ladder: order total minus the partial we paid,
  // on offers the customer accepted (in order currency; summed only when one currency).
  const kept = db.prepare(`SELECT o.amount, o.currency, t.order_facts_json FROM cs_offers o JOIN cs_tickets t ON t.id = o.ticket_id
    WHERE o.status = 'accepted' AND o.offered_at >= ? AND o.offered_at <= ? ${store ? 'AND o.store_slug = ?' : ''}`).all(since, until, ...sa);
  const keptByCurrency = {};
  for (const row of kept) {
    let total = 0;
    try { total = Number(JSON.parse(row.order_facts_json || '{}').paid_total) || 0; } catch { total = 0; }
    const cur = row.currency || 'USD';
    keptByCurrency[cur] = r2((keptByCurrency[cur] || 0) + Math.max(0, total - (Number(row.amount) || 0)));
  }
  // Chargeback threats we answered without a dispute being filed.
  const threats = db.prepare(`SELECT status, order_facts_json FROM cs_tickets WHERE created_at >= ? AND created_at <= ? ${sc} AND (intent = 'DISPUTE' OR risk = 'dispute')`).all(since, until, ...sa);
  const prevented = threats.filter((t) => ['sent', 'closed'].includes(t.status) && !/"has_open_dispute":true/.test(t.order_facts_json || '')).length;

  const ticketsIn = (where, ...args) => db.prepare(`SELECT COUNT(*) AS n FROM cs_tickets WHERE created_at >= ? AND created_at <= ? ${sc} AND ${where}`).get(since, until, ...sa, ...args).n;
  const qa = computeQaMetrics(db, { since, until, store });
  const editRate = qa.draft_edit_rate?.overall;

  // Per VA: replies approved by each named reviewer.
  const perAgent = db.prepare(`SELECT r.reviewer AS name, COUNT(DISTINCT r.ticket_id) AS replies FROM cs_reviews r JOIN cs_tickets t ON t.id = r.ticket_id
    WHERE r.decision = 'approve' AND r.reviewer IS NOT NULL AND r.reviewer != '' AND r.created_at >= ? AND r.created_at <= ? ${store ? 'AND t.store_slug = ?' : ''}
    GROUP BY r.reviewer ORDER BY replies DESC LIMIT 20`).all(since, until, ...sa).map((row) => ({ ...row }));

  return {
    days: span,
    since,
    open_now: openRows.length,
    late_now: waits.filter((w) => w.late).length,
    oldest_wait_minutes: openRows.length ? oldest : null,
    first_response_minutes: { avg: r1(avg), median: r1(median(minutes)), count: minutes.length },
    refunds: {
      count: perStore.reduce((sum, row) => sum + row.refunds_count, 0),
      amount_usd: canSum ? r2(usdRefunds.reduce((a, b) => a + b, 0)) : null,
      pct_of_revenue: canSum && revenueKnown ? r1((usdRefunds.reduce((a, b) => a + b, 0) / usdRevenue.reduce((a, b) => a + b, 0)) * 100) : null,
      by_store: perStore,
    },
    partial_offers: { offered, accepted: count('accepted'), declined: count('declined'), open: count('offered'), acceptance_rate: rate(count('accepted'), offered) },
    returns_started: ticketsIn(`intent IN ('RETURN_COM', 'SIZE')`),
    disputes_opened: ticketsIn(`(intent = 'DISPUTE' OR order_facts_json LIKE '%"has_open_dispute":true%')`),
    escalations: qa.tickets_escalated,
    money_kept: keptByCurrency,
    chargeback_threats: threats.length,
    chargebacks_prevented: prevented,
    sent_without_edits: editRate === null || editRate === undefined ? null : Math.round((1 - editRate) * 1000) / 1000,
    tickets_received: qa.tickets_received,
    per_agent: perAgent,
  };
}
