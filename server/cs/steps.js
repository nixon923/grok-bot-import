// Desk v4: a short checklist per ticket ("what to do, in order") so anyone can work a
// ticket by ticking boxes. Steps come from code (intent, order facts, flags); some tick
// themselves from what the desk already knows (photo received, supplier messaged,
// refund issued, reply sent). Manual ticks are stored in cs_ticket_steps.
// Nothing here sends mail or moves money.
import { attachmentsOf } from './desk.js';

import { returnWindow } from './returnWindow.js';
const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString();

// What the customer wants, in five words or fewer (header of the ticket).
export const INTENT_PLAIN = {
  WISMO: 'Where is my order', DELAY: 'Order is late', CUSTOMS: 'Stuck at customs', FAILDEL: 'Delivery failed',
  NOT_RECEIVED: 'Order not received', CANCEL: 'Cancel the order', MODIFY: 'Change address / order',
  RETURN_COM: 'Wants to return', RETURN_LABEL: 'Wants a return label', SIZE: 'Wrong size / fit', SIZE_LABEL: 'Size tag looks wrong',
  NAD: 'Not as described', DEFECT: 'Damaged / faulty', WRONG_ITEM: 'Wrong item sent', MISSING_ITEM: 'Item missing',
  REFUND_STATUS: 'Where is my refund', DISPUTE: 'Chargeback / dispute', BILLING: 'Billing question', ORIGIN: 'Where it ships from',
  PRESALE: 'Question before buying', DISCOUNT: 'Discount question', PRIVACY: 'Delete my data', LEGAL: 'Legal threat',
  ABUSE: 'Abusive message', NOISE: 'Not a customer', OTHER: 'Needs a read', ORDER_CHECK: 'Answered our order email', OUTREACH: 'We write first',
};

function shipped(facts) {
  const s = String(facts?.fulfillment_status || '').toLowerCase();
  return s === 'fulfilled' || s === 'partial' || Boolean(facts?.tracking?.number);
}

// stepsFor({ ticket, facts, messages, refunds, offers, store, now }) -> [{ key, label, auto }]
// auto: true when the desk ticked it from data (it cannot be unticked by hand).
export function buildSteps({ ticket, facts = null, messages = [], refunds = [], offers = [], store = null, now = Date.now() }) {
  const intent = String(ticket.intent || '').toUpperCase();
  const found = Boolean(facts?.found);
  const steps = [];
  const add = (key, label, auto = null) => { if (!steps.some((s) => s.key === key)) steps.push({ key, label, auto }); };
  const doneRefund = refunds.some((r) => r.status === 'done');
  const photo = messages.some((m) => m.direction === 'in' && attachmentsOf(m).length);
  const supplier = Boolean(ticket.supplier_sent_at);

  if (!found && !['NOISE', 'PRESALE', 'ORIGIN', 'DISCOUNT', 'BILLING', 'PRIVACY'].includes(intent)) add('find_order', 'Find the order (search by email or #)', false);

  if (intent === 'DISPUTE' || ticket.risk === 'dispute' || facts?.has_open_dispute) {
    add('manager', 'Manager checks it before any refund', Boolean(ticket.manager_resolved_at));
    add('evidence', 'Save tracking + messages for the dispute', null);
  }
  if (['LEGAL', 'ABUSE', 'PRIVACY'].includes(intent)) add('manager', 'Manager handles this one', Boolean(ticket.manager_resolved_at));

  if (['WISMO', 'DELAY', 'NOT_RECEIVED', 'CUSTOMS', 'FAILDEL'].includes(intent)) {
    if (found && !shipped(facts)) {
      const orderedAt = Date.parse(facts.created_at || '');
      const late = Number.isFinite(orderedAt) && now - orderedAt > (Number(store?.processing_days_max ?? 5) + 4) * DAY;
      if (late) add('supplier_ship', 'Ask the supplier to ship with tracking', supplier);
    } else if (found) {
      add('check_tracking', 'Check the tracking status', null);
      const shippedAt = Date.parse(facts.tracking?.shipped_at || '');
      if (Number.isFinite(shippedAt) && !facts.delivered_at && now - shippedAt > 21 * DAY) add('supplier_stuck', 'Ask the supplier about the stuck parcel', supplier);
      if (facts.delivered_at) add('delivered', 'Marked delivered: ask them to check neighbours / mailbox', null);
    }
  }

  const refundedSum = (facts?.refunds || []).reduce((sum, r) => sum + (Number(r?.amount) || 0), 0);
  const alreadyRefunded = found && (String(facts.financial_status || '') === 'refunded' || (Number(facts.paid_total) > 0 && refundedSum >= Number(facts.paid_total) - 0.5));
  if (found && (alreadyRefunded || facts.cancelled_at) && intent !== 'ORDER_CHECK') {
    add('already', facts.cancelled_at ? 'Order already cancelled: confirm it, no new offer' : 'Already fully refunded: confirm it, no new offer', true);
  } else if (['RETURN_COM', 'RETURN_LABEL', 'SIZE', 'SIZE_LABEL'].includes(intent)) {
    const win = found ? returnWindow(facts, store, now) : null;
    if (win?.status === 'closed') add('window', `Return window closed (${win.window_days} days after delivery): decline kindly`, true);
    else {
      if (win?.status === 'open') add('window', `Inside the return window: ${win.days_left} days left${win.estimated ? ' (estimated)' : ''}`, true);
      add('offer', `Offer ${store?.ladder_first_pct ?? 30}% to keep it first`, offers.length > 0 || doneRefund);
    }
  }
  if (intent === 'ORDER_CHECK') {
    if (ticket.risk === 'fraud') {
      add('cancel_fraud', 'Cancel + fully refund the order in Shopify', Boolean(facts?.cancelled_at) || doneRefund);
      add('supplier_cancel', 'Tell the supplier not to ship it', supplier);
    } else if (String(ticket.template_key || '').startsWith('order_check.confirmed')) {
      add('release', 'They placed it. If the order is on hold in Shopify, release it', null);
    } else add('read_answer', 'Read their answer and decide', null);
  }

  if (['DEFECT', 'WRONG_ITEM', 'MISSING_ITEM', 'NAD'].includes(intent)) {
    add('photo', 'Get a photo of the item + size label', photo || Boolean(facts?.photo_provided));
    add('supplier_claim', 'Send the claim to the supplier', supplier);
    add('resolve', 'Refund or replace once the photo checks out', doneRefund);
  }

  if (intent === 'CANCEL') {
    if (found && !shipped(facts)) {
      add('cancel', 'Cancel + refund in Shopify', refunds.some((r) => r.kind === 'cancel' && r.status === 'done') || Boolean(facts?.cancelled_at));
      add('supplier_cancel', 'Tell the supplier to stop it', supplier);
    } else if (found) add('cancel_shipped', 'Already shipped: offer a return instead', null);
  }
  if (intent === 'MODIFY' && found && !shipped(facts)) {
    add('address', 'Update the address in Shopify', null);
    add('supplier_address', 'Send the new address to the supplier', supplier);
  }
  if (intent === 'REFUND_STATUS') add('check_refund', 'Check the refund in Shopify', found && (facts.refunds || []).length > 0);

  add('reply', 'Send the reply', ['sent'].includes(ticket.status));
  return steps;
}

export function stepsFor(db, ticket, context) {
  const marks = new Map(db.prepare('SELECT step_key, done_at, done_by FROM cs_ticket_steps WHERE ticket_id = ?').all(ticket.id).map((r) => [r.step_key, r]));
  return buildSteps({ ticket, ...context }).map((step) => {
    const mark = marks.get(step.key);
    const done = step.auto === true || Boolean(mark?.done_at);
    return { key: step.key, label: step.label, done, auto: step.auto === true, done_by: step.auto === true ? 'desk' : (mark?.done_by || null) };
  });
}

export function setStep(db, ticketId, key, done, { actor = 'admin', now = Date.now() } = {}) {
  const clean = String(key || '').replace(/[^a-z_]/g, '').slice(0, 40);
  if (!clean) throw new Error('Unknown step.');
  if (done) {
    db.prepare(`INSERT INTO cs_ticket_steps (ticket_id, step_key, done_at, done_by) VALUES (?, ?, ?, ?)
      ON CONFLICT(ticket_id, step_key) DO UPDATE SET done_at = excluded.done_at, done_by = excluded.done_by`).run(Number(ticketId), clean, iso(now), String(actor).slice(0, 80));
  } else {
    db.prepare('DELETE FROM cs_ticket_steps WHERE ticket_id = ? AND step_key = ?').run(Number(ticketId), clean);
  }
}
