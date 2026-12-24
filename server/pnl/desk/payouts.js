// R110 Shopify Payments payouts: the cash that actually leaves Shopify for the
// bank (Airwallex USD). One row per payout with Shopify's own summary (gross
// charges, fees, refunds, adjustments incl. chargebacks, reserves). These are
// what the books match deposits against. Incremental by issued_at; usually one
// Admin call per refresh. A token without read_shopify_payments_payouts gets
// status 'no_scope' and the desk keeps working.
import { dayInZone, makeGraphql } from '../../ads/shopify.js';
import { getStore } from '../../db.js';
import { getStoreConfig } from '../config.js';

export const PAYOUTS_START = '2025-08-01T00:00:00Z';
const PAGE_SIZE = 50;
const DEFAULT_MAX_PAGES = 10;
const REREAD_DAYS = 10; // scheduled → paid, failed, retried: re-read the last 10 days each run

const num = (v) => { const n = parseFloat(v ?? 0); return Number.isFinite(n) ? n : 0; };
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const m = (x) => num(x?.amount);

export const PAYOUTS_QUERY = `query PnlPayouts($cursor: String, $q: String) {
  shopifyPaymentsAccount {
    payouts(first: ${PAGE_SIZE}, after: $cursor, query: $q, sortKey: ISSUED_AT) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id issuedAt status transactionType
        net { amount currencyCode }
        summary {
          chargesGross { amount } chargesFee { amount }
          refundsFeeGross { amount } refundsFee { amount }
          adjustmentsGross { amount } adjustmentsFee { amount }
          reservedFundsGross { amount } reservedFundsFee { amount }
          retriedPayoutsGross { amount } advanceGross { amount }
        }
      }
    }
  }
}`;

/** Pure: one GraphQL payout → row. Amounts as Shopify signs them (refunds and chargebacks negative). */
export function payoutRow(p, { tz = 'UTC' } = {}) {
  const s = p?.summary || {};
  return {
    payout_id: String(p?.id || ''),
    issued_at: String(p?.issuedAt || ''),
    day: p?.issuedAt ? dayInZone(p.issuedAt, tz) : '',
    status: String(p?.status || ''),
    direction: String(p?.transactionType || 'DEPOSIT'),
    currency: String(p?.net?.currencyCode || ''),
    net: r2(m(p?.net)),
    charges_gross: r2(m(s.chargesGross)),
    charges_fee: r2(m(s.chargesFee)),
    refunds_gross: r2(m(s.refundsFeeGross)),
    refunds_fee: r2(m(s.refundsFee)),
    adjustments_gross: r2(m(s.adjustmentsGross)),
    adjustments_fee: r2(m(s.adjustmentsFee)),
    reserved_gross: r2(m(s.reservedFundsGross)),
    reserved_fee: r2(m(s.reservedFundsFee)),
    retried_gross: r2(m(s.retriedPayoutsGross)),
    advance_gross: r2(m(s.advanceGross)),
  };
}

/** Signed amount the bank sees: deposits +, withdrawals (Shopify pulling money back) −. */
export function payoutCash(row) {
  const n = Number(row?.net) || 0;
  return String(row?.direction || '').toUpperCase() === 'WITHDRAWAL' ? -Math.abs(n) : n;
}

function readState(db, slug) {
  try { const r = db.prepare('SELECT value FROM pnl_desk_state WHERE key = ?').get(`payouts:${slug}`); return r ? JSON.parse(r.value || '{}') : {}; } catch { return {}; }
}
function writeState(db, slug, state) {
  db.prepare('INSERT OR REPLACE INTO pnl_desk_state (key, value, updated_at) VALUES (?, ?, ?)').run(`payouts:${slug}`, JSON.stringify(state), new Date().toISOString());
}
export function payoutsState(db, slug) { return readState(db, slug); }

const denied = (e) => /access|denied|scope|permission|read_shopify_payments/i.test(String(e?.message || e));

/**
 * Incremental payout sync. opts: { graphql, fetchImpl, maxPages, nowIso }.
 * Returns { status: ok | skipped | no_scope | no_account, pages, payouts }.
 */
export async function syncPayouts(db, slug, opts = {}) {
  const cfg = getStoreConfig(slug, db);
  const tz = cfg.timezone || 'UTC';
  let graphql = opts.graphql;
  if (!graphql) {
    const store = getStore(db, slug);
    if (!store?.shopify_domain) return { status: 'skipped', reason: 'no_shopify', pages: 0 };
    graphql = makeGraphql(db, store, { fetchImpl: opts.fetchImpl });
  }
  const state = readState(db, slug);
  const now = opts.nowIso || new Date().toISOString();
  const since = state.since ? new Date(Date.parse(state.since) - REREAD_DAYS * 86_400_000).toISOString() : PAYOUTS_START;
  const q = `issued_at:>='${since}'`;
  const up = db.prepare(`INSERT OR REPLACE INTO pnl_payouts (store_slug, payout_id, issued_at, day, status, direction, currency, net, charges_gross, charges_fee,
    refunds_gross, refunds_fee, adjustments_gross, adjustments_fee, reserved_gross, reserved_fee, retried_gross, advance_gross, synced_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const maxPages = opts.maxPages ?? DEFAULT_MAX_PAGES;
  let cursor = null;
  let pages = 0;
  let count = 0;
  let last = state.since || '';
  let more = false;
  do {
    let data;
    try { data = await graphql(PAYOUTS_QUERY, { cursor, q }); } catch (e) {
      if (denied(e)) {
        writeState(db, slug, { ...state, status: 'no_scope', last_run: now });
        return { status: 'no_scope', reason: 'The Shopify token cannot read payouts (read_shopify_payments_payouts).', pages };
      }
      throw e;
    }
    pages += 1;
    const acct = data?.shopifyPaymentsAccount;
    if (!acct) {
      writeState(db, slug, { ...state, status: 'no_account', last_run: now });
      return { status: 'no_account', reason: 'Shopify Payments is not active on this store.', pages };
    }
    const conn = acct.payouts || { nodes: [], pageInfo: {} };
    db.exec('BEGIN');
    try {
      for (const node of conn.nodes || []) {
        const r = payoutRow(node, { tz });
        if (!r.payout_id) continue;
        up.run(slug, r.payout_id, r.issued_at, r.day, r.status, r.direction, r.currency, r.net, r.charges_gross, r.charges_fee,
          r.refunds_gross, r.refunds_fee, r.adjustments_gross, r.adjustments_fee, r.reserved_gross, r.reserved_fee, r.retried_gross, r.advance_gross, now);
        count += 1;
        if (r.issued_at > last) last = r.issued_at;
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    more = Boolean(conn.pageInfo?.hasNextPage);
    cursor = more ? conn.pageInfo.endCursor : null;
  } while (cursor && pages < maxPages);
  // Sorted by issued_at, so a capped run resumes from the last payout it read.
  writeState(db, slug, { ...state, since: last, backfill_done: Boolean(state.backfill_done || !more), status: 'ok', last_run: now });
  return { status: 'ok', pages, payouts: count, done: !more };
}

/** Payout rows for a store in [from, to] (shop days), oldest first. */
export function listPayouts(db, slug, from, to) {
  try {
    return db.prepare('SELECT * FROM pnl_payouts WHERE store_slug = ? AND day BETWEEN ? AND ? ORDER BY issued_at').all(slug, from, to);
  } catch { return []; }
}
