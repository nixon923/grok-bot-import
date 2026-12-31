// R99 refunds, cancellations and partial-refund offers. Money only moves after a
// human clicks Confirm on the exact amount in the desk: there is no MCP, poll or
// auto path into issueRefund. Blocks duplicates, open disputes and over-refunds.
import { getStore } from '../db.js';
import { makeGraphql } from '../ads/shopify.js';
import { currencySymbol } from './prompts.js';
import { getCsStore } from './schema.js';
import { supportMockEnabled } from './mock.js';
import { isManagerActor, logEvent } from './workflow.js';

export class RefundError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const iso = (ms) => new Date(ms).toISOString();
const round2 = (n) => Math.round(Number(n) * 100) / 100;

function safeJson(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

function shipped(facts) {
  const s = String(facts?.fulfillment_status || '').toLowerCase();
  return s === 'fulfilled' || s === 'partial' || Boolean(facts?.tracking?.number);
}

export function refundsFor(db, ticketId) {
  return db.prepare('SELECT * FROM cs_refunds WHERE ticket_id = ? ORDER BY id').all(Number(ticketId)).map((row) => ({ ...row }));
}

function refundedSoFar(db, ticket, facts) {
  const shopify = (facts?.refunds || []).reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
  const desk = db.prepare(`SELECT COALESCE(SUM(amount), 0) AS s FROM cs_refunds WHERE ticket_id = ? AND status = 'done'`).get(ticket.id).s;
  return round2(Math.max(shopify, desk)); // desk refunds also show in Shopify: never add the two
}

// The refund buttons for this case, with amounts in the store currency.
export function refundOptions(db, ticket, { facts: factsIn, store: storeIn } = {}) {
  const facts = factsIn || safeJson(ticket.order_facts_json);
  const store = storeIn || getCsStore(db, ticket.store_slug);
  if (!facts?.found) return { options: [], blocked: 'No order matched.' };
  if (facts.has_open_dispute) return { options: [], blocked: 'Open chargeback: refunding now can lose the money twice. Wait for the dispute to close.' };
  const paid = Number(facts.paid_total) || 0;
  const already = refundedSoFar(db, ticket, facts);
  const left = round2(paid - already);
  const currency = facts.currency || store?.currency || 'USD';
  if (left <= 0) return { options: [], blocked: 'Already fully refunded.', refunded: already, currency };
  const done = refundsFor(db, ticket.id).filter((r) => r.status === 'done');
  const has = (kind, pct) => done.some((r) => r.kind === kind && (pct === undefined || r.pct === pct));
  const first = Number(store?.ladder_first_pct ?? 30);
  const second = Number(store?.ladder_label_pct ?? 50);
  const vaMax = Number(store?.va_refund_max_pct ?? 0); // 0 = refunds are manager only (R119 default)
  const options = [];
  const partial = (pct, step) => {
    const amount = round2(Math.min(left, (paid * pct) / 100));
    if (amount <= 0) return;
    options.push({ kind: 'partial', pct, amount, currency, label: `${pct}% back · ${currencySymbol(currency)}${amount.toFixed(2)}`, step, manager_only: pct > vaMax, done: has('partial', pct) });
  };
  partial(first, 1);
  if (second !== first) partial(second, 2);
  options.push({ kind: 'full', pct: 100, amount: left, currency, label: `Full refund · ${currencySymbol(currency)}${left.toFixed(2)}`, step: 3, manager_only: true, done: has('full') });
  if (!shipped(facts) && !String(facts.financial_status || '').includes('refund')) {
    options.push({ kind: 'cancel', pct: 100, amount: left, currency, label: `Cancel order · refund ${currencySymbol(currency)}${left.toFixed(2)}`, step: 0, manager_only: true, done: has('cancel') });
  }
  return { options, blocked: null, refunded: already, currency, paid };
}

// Real Shopify calls. Injectable for tests: { refund({ orderId, amount, currency, note }), cancel({ orderId, note }) }.
export function realShopifyMoney(db, storeSlug, { fetchImpl = fetch } = {}) {
  const shop = getStore(db, storeSlug);
  if (!shop || !String(shop.shopify_domain || shop.shop_domain || '').trim()) return null;
  const graphql = makeGraphql(db, shop, { fetchImpl });
  return {
    async refund({ orderId, amount, currency, note }) {
      const data = await graphql(`query ($id: ID!) { order(id: $id) { id transactions(first: 20) { id kind status gateway amountSet { shopMoney { amount currencyCode } } } } }`, { id: orderId });
      const parent = (data.order?.transactions || []).find((t) => ['SALE', 'CAPTURE'].includes(t.kind) && t.status === 'SUCCESS');
      if (!parent) throw new Error('No paid transaction found on this order.');
      const result = await graphql(`mutation ($input: RefundInput!) { refundCreate(input: $input) { refund { id } userErrors { field message } } }`, {
        input: {
          orderId,
          note: note || 'Customer support refund',
          notify: true,
          transactions: [{ orderId, parentId: parent.id, gateway: parent.gateway, kind: 'REFUND', amount: String(round2(amount)) }],
        },
      });
      const errors = result.refundCreate?.userErrors || [];
      if (errors.length) throw new Error(errors.map((e) => e.message).join('; '));
      if (!result.refundCreate?.refund?.id) throw new Error('Shopify did not confirm the refund.');
      return { id: result.refundCreate.refund.id, currency };
    },
    async cancel({ orderId, note }) {
      const result = await graphql(`mutation ($orderId: ID!, $notify: Boolean!, $note: String) {
        orderCancel(orderId: $orderId, reason: CUSTOMER, refundMethod: { originalPaymentMethodsRefund: true }, restock: true, notifyCustomer: $notify, staffNote: $note) {
          job { id } orderCancelUserErrors { field message }
        } }`, { orderId, notify: true, note: note || 'Cancelled by customer support' });
      const errors = result.orderCancel?.orderCancelUserErrors || [];
      if (errors.length) throw new Error(errors.map((e) => e.message).join('; '));
      return { id: result.orderCancel?.job?.id || null };
    },
  };
}

// Any other amount the manager types: more than zero, never more than what is left.
function customOption(options, amount) {
  const left = options.find((o) => o.kind === 'full');
  const value = round2(amount);
  if (!left || !Number.isFinite(value) || value <= 0) throw new RefundError(400, 'Type an amount to refund.');
  if (value > left.amount) throw new RefundError(400, `Only ${currencySymbol(left.currency)}${left.amount.toFixed(2)} is left to refund on this order.`);
  return { kind: 'custom', pct: null, amount: value, currency: left.currency, manager_only: true, done: false };
}

const inFlight = new Set();

// issueRefund(db, ticketId, { kind, pct, confirm, actor, money, now }) -> { refund }
//   actor: req.csActor. money: injectable Shopify client (see realShopifyMoney).
//   supportLogin: the shared support password. It can say it is anyone, so it never moves money.
export async function issueRefund(db, ticketId, { kind, pct, amount: confirmAmount, confirm = false, actor = null, supportLogin = false, money, now = Date.now() } = {}) {
  const ticket = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(Number(ticketId));
  if (!ticket) throw new RefundError(404, 'Ticket not found.');
  if (confirm !== true) throw new RefundError(400, 'Confirm the exact amount first.');
  const facts = safeJson(ticket.order_facts_json);
  const store = getCsStore(db, ticket.store_slug);
  const { options, blocked } = refundOptions(db, ticket, { facts, store });
  if (blocked) throw new RefundError(409, blocked);
  const option = kind === 'custom' ? customOption(options, confirmAmount) : options.find((o) => o.kind === kind && (kind !== 'partial' || o.pct === Number(pct)));
  if (!option) throw new RefundError(400, 'That refund option is not available for this order.');
  if (confirmAmount !== undefined && round2(confirmAmount) !== option.amount) throw new RefundError(409, `The amount changed to ${option.amount}. Check it and confirm again.`);
  if (option.done || db.prepare(`SELECT 1 FROM cs_refunds WHERE ticket_id = ? AND kind = ? AND COALESCE(pct, 0) = ? AND (kind != 'custom' OR amount = ?) AND status IN ('done', 'pending')`).get(ticket.id, kind, option.pct || 0, option.amount)) {
    throw new RefundError(409, 'This refund was already issued on this ticket.');
  }
  if (supportLogin) throw new RefundError(403, 'Only the manager can refund. Ask them to do it from their own login.');
  if (option.manager_only && !isManagerActor(actor)) throw new RefundError(403, 'Only the manager can refund.');
  if (inFlight.has(ticket.id)) throw new RefundError(409, 'A refund is already in progress.');

  const client = money || (supportMockEnabled() ? null : realShopifyMoney(db, ticket.store_slug));
  if (!client) throw new RefundError(400, supportMockEnabled() ? 'Refunds need a connected Shopify store (sample mode).' : 'Shopify is not connected for this store.');
  const actorName = actor?.agent?.name || (actor?.role === 'admin' ? 'admin' : null);
  inFlight.add(ticket.id);
  const id = Number(db.prepare(`INSERT INTO cs_refunds (ticket_id, store_slug, order_id, order_number, kind, pct, amount, currency, status, actor, actor_role, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
    .run(ticket.id, ticket.store_slug, facts.order_id, facts.order_number, kind, option.pct || null, option.amount, option.currency, actorName, actor?.role || 'admin', iso(now)).lastInsertRowid);
  try {
    const note = `${store?.agent_name || 'Support'} · ticket ${ticket.id}`;
    const result = kind === 'cancel'
      ? await client.cancel({ orderId: facts.order_id, note })
      : await client.refund({ orderId: facts.order_id, amount: option.amount, currency: option.currency, note });
    db.prepare(`UPDATE cs_refunds SET status = 'done', shopify_id = ? WHERE id = ?`).run(result?.id || null, id);
  } catch (error) {
    // Failure changes nothing: the row is kept as failed for the record, never retried silently.
    db.prepare(`UPDATE cs_refunds SET status = 'failed', error = ? WHERE id = ?`).run(String(error.message).slice(0, 300), id);
    logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'refund_failed', detail: `${kind} ${option.amount}: ${error.message}`, now });
    throw new RefundError(502, `Shopify said no: ${error.message}`);
  } finally {
    inFlight.delete(ticket.id);
  }
  const label = kind === 'cancel' ? 'Order cancelled' : kind === 'custom' ? 'Refund' : `${kind === 'full' ? 'Full' : `${option.pct}%`} refund`;
  const noteText = `${label}: ${currencySymbol(option.currency)}${option.amount.toFixed(2)} by ${actorName || 'admin'}.`;
  db.prepare('INSERT INTO cs_notes (ticket_id, author, body, created_at) VALUES (?, ?, ?, ?)').run(ticket.id, actorName || 'desk', noteText, iso(now));
  logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: kind === 'cancel' ? 'order_cancelled' : 'refund_issued', detail: `${kind} ${option.pct || ''} ${option.amount}`, now });
  if (kind === 'partial') settleOffer(db, ticket.id, 'accepted', 'refund_issued', { now, pct: option.pct });
  return { refund: { ...db.prepare('SELECT * FROM cs_refunds WHERE id = ?').get(id) } };
}

// ---- Partial-refund offers ------------------------------------------------------

// Called from the one send pipeline when a reply goes out: an offer of the ladder % is recorded.
export function recordOfferFromSend(db, ticket, body, { now = Date.now() } = {}) {
  const store = getCsStore(db, ticket.store_slug);
  if (!store) return null;
  const action = safeJson(ticket.action_json) || {};
  const ladder = [Number(store.ladder_first_pct ?? 30), Number(store.ladder_label_pct ?? 50)];
  const said = [...String(body || '').matchAll(/(\d{1,2})\s?%/g)].map((m) => Number(m[1]));
  const pct = said.find((n) => ladder.includes(n)) || (String(ticket.action_type || '').startsWith('offer_partial_refund') && said.includes(Number(action.pct)) ? Number(action.pct) : null);
  if (!pct) return null;
  if (!/refund|keep|erstatt|rembours|reembols|terugbetal|rimbors/i.test(String(body))) return null;
  if (db.prepare(`SELECT 1 FROM cs_offers WHERE ticket_id = ? AND pct = ? AND status = 'offered'`).get(ticket.id, pct)) return null;
  const facts = safeJson(ticket.order_facts_json);
  const amount = facts?.paid_total ? round2((Number(facts.paid_total) * pct) / 100) : null;
  return Number(db.prepare(`INSERT INTO cs_offers (ticket_id, store_slug, pct, amount, currency, status, offered_at) VALUES (?, ?, ?, ?, ?, 'offered', ?)`)
    .run(ticket.id, ticket.store_slug, pct, amount, facts?.currency || store.currency, iso(now)).lastInsertRowid);
}

const ACCEPT = /\b(?:yes|yeah|yep|ok(?:ay)?|sure|deal|accept(?:ed)?|sounds good|go ahead|that works|fine|i'?ll keep|keep it|happy with|ja|gerne|einverstanden|d'accord|oui|vale|s[ií])\b/i;
const DECLINE = /^\s*(?:no|nope|nein|non)\b|\b(?:not (?:ok|okay|enough|acceptable)|refuse|decline|full refund|want (?:a |my )?(?:full )?refund|return it|send it back|i want to return|i'?d rather return)\b/i;

// A customer reply on a ticket with an open offer: accepted / declined when it is clear.
export function noteOfferReply(db, ticketId, text, { now = Date.now() } = {}) {
  const offer = db.prepare(`SELECT * FROM cs_offers WHERE ticket_id = ? AND status = 'offered' ORDER BY id DESC LIMIT 1`).get(Number(ticketId));
  if (!offer) return null;
  const body = String(text || '').split(/\n(?:on .+wrote:|>)/i)[0].slice(0, 1500);
  const declined = DECLINE.test(body);
  const accepted = ACCEPT.test(body) && !declined;
  if (!accepted && !declined) return null;
  return settleOffer(db, ticketId, accepted ? 'accepted' : 'declined', 'customer_reply', { now });
}

export function settleOffer(db, ticketId, status, source, { now = Date.now(), pct } = {}) {
  if (!['accepted', 'declined', 'offered'].includes(status)) throw new RefundError(400, "status must be 'accepted' or 'declined'.");
  const offer = pct
    ? db.prepare('SELECT * FROM cs_offers WHERE ticket_id = ? AND pct = ? ORDER BY id DESC LIMIT 1').get(Number(ticketId), pct)
    : db.prepare('SELECT * FROM cs_offers WHERE ticket_id = ? ORDER BY id DESC LIMIT 1').get(Number(ticketId));
  if (!offer) {
    if (source !== 'refund_issued') return null;
    // A partial refund issued without a recorded offer still counts as offered + accepted.
    const ticket = db.prepare('SELECT store_slug FROM cs_tickets WHERE id = ?').get(Number(ticketId));
    db.prepare(`INSERT INTO cs_offers (ticket_id, store_slug, pct, status, outcome_source, offered_at, decided_at) VALUES (?, ?, ?, 'accepted', ?, ?, ?)`)
      .run(Number(ticketId), ticket?.store_slug || '', pct || 0, source, iso(now), iso(now));
    return 'accepted';
  }
  db.prepare('UPDATE cs_offers SET status = ?, outcome_source = ?, decided_at = ? WHERE id = ?').run(status, source, status === 'offered' ? null : iso(now), offer.id);
  return status;
}

export function offersFor(db, ticketId) {
  return db.prepare('SELECT * FROM cs_offers WHERE ticket_id = ? ORDER BY id').all(Number(ticketId)).map((row) => ({ ...row }));
}
