// R122: we write first. "An item is missing from order #1042, tell the customer and the supplier."
// Claude or Grok (over MCP) finds the order or the open email, writes the email to the customer and
// gets the supplier WhatsApp message. Two steps, and neither sends anything:
//   findCase   the live order, who the customer is, and their tickets
//   writeCase  saves the email as a draft (on their open ticket, or on a new case) + supplier text
// The owner reads it in chat or in the desk; cs_send_reviewed or the Send button sends it.
//
// A new case has no Gmail thread yet: gmail_thread_id is a placeholder ("new:…") until the first
// send, which starts a fresh thread and stores its id (send.js), so the answer lands on the ticket.
import { randomUUID } from 'node:crypto';
import { whatsappLink } from './desk.js';
import { lookupFn } from './facts.js';
import { activeOrderCheck, orderCheckForOrder, publicOrderCheck } from './orderCheck.js';
import { caseInputs, caseOf, personKey } from './person.js';
import { photoLinksFor } from './photoLinks.js';
import { decide } from './policy.js';
import { localeRule, orderSummary } from './prompts.js';
import { qaDraft } from './qa.js';
import { insertDraft, keepSignOff } from './revise.js';
import { mcpSendEnabled, otherStoresOf, PLACEHOLDER, ReviewError } from './review.js';
import { getCsStore, listCsStores, storeDisplayName } from './schema.js';
import { senderFor } from './send.js';
import { supplierMessageFor } from './supplierText.js';
import { clearSchedule, logEvent } from './workflow.js';

const iso = (ms) => new Date(ms).toISOString();
const digits = (v) => String(v || '').replace(/\D/g, '');
const EMAIL = /^[^\s"'\\<>,;]+@[^\s"'\\<>,;]+\.[^\s"'\\<>,;]+$/;
const CLOSED = new Set(['sent', 'closed', 'spam']);

export const newThreadId = () => `new:${randomUUID()}`;
export const isNewThread = (threadId) => String(threadId || '').startsWith('new:');

function storesFor(db, slug) {
  const all = listCsStores(db).filter((s) => s.enabled);
  if (!slug) return all;
  const store = all.find((s) => s.store_slug === slug);
  if (!store) throw new ReviewError(404, `${slug} is not set up in Support. Stores: ${all.map((s) => s.store_slug).join(', ')}.`);
  return [store];
}

async function lookup(db, store, ask, lookupFor) {
  try { return (await lookupFn(db, store.store_slug, lookupFor)(ask)) || { found: false }; } catch (error) { return { found: false, lookup_error: String(error.message || error).slice(0, 200) }; }
}

// Tickets of this order or this person in one store, newest first.
function ticketsFor(db, slug, { orderNumber, email }) {
  const key = personKey(email);
  const order = digits(orderNumber);
  const domain = key.split('@')[1] || '';
  return db.prepare(`SELECT * FROM cs_tickets WHERE store_slug = ? AND status != 'spam'
      AND ((? != '' AND order_number IS NOT NULL AND order_number LIKE ?) OR (? != '' AND lower(customer_email) LIKE ?)) ORDER BY COALESCE(last_inbound_at, updated_at) DESC, id DESC`)
    .all(slug, order, `%${order}%`, key, domain === 'gmail.com' ? '%@g%mail.com' : `%@${domain}`)
    .filter((t) => (order && digits(t.order_number) === order) || (key && personKey(t.customer_email) === key));
}

function ticketLine(t) {
  return { ticket_id: t.id, status: t.status, open: !CLOSED.has(t.status), subject: t.subject, order: t.order_number || null, last_customer_mailat: t.last_inbound_at || null, updated_at: t.updated_at };
}

// findCase(db, { store?, order_number?, email?, name? }) -> { found, matches, how }
export async function findCase(db, { store: slug, order_number: orderNumber = '', email = '', name = '', lookupFor, now = Date.now() } = {}) {
  const mail = String(email || '').trim().toLowerCase();
  const number = String(orderNumber || '').trim();
  if (!number && !mail && !String(name || '').trim()) throw new ReviewError(400, 'Give an order number, an email or a full name.');
  if (mail && !EMAIL.test(mail)) throw new ReviewError(400, 'That is not an email address.');
  const matches = [];
  const problems = [];
  for (const store of storesFor(db, slug)) {
    const facts = await lookup(db, store, { orderNumber: number, email: mail, name }, lookupFor);
    // An order number that is not in this store must not quietly turn into another order of theirs.
    const guess = Boolean(number && facts.found && digits(facts.order_number) !== digits(number));
    const order = facts.found && !guess ? facts : null;
    if (facts.lookup_error) problems.push(`${store.store_slug}: ${facts.lookup_error}`);
    const customer = order?.customer_email || mail;
    const tickets = ticketsFor(db, store.store_slug, { orderNumber: order?.order_number || number, email: customer });
    if (!order && !tickets.length && !facts.suggestion) continue;
    const check = order ? orderCheckForOrder(db, store.store_slug, order.order_number) : null;
    const { fromEmail } = senderFor(db, { store_slug: store.store_slug });
    matches.push({
      store: store.store_slug,
      order: orderSummary(order, store),
      customer: { first_name: order?.customer_first_name || tickets[0]?.customer_name || null, email: customer || tickets[0]?.customer_email || null },
      ...(order?.matched_by === 'email' && order.email_orders?.length > 1 ? { other_orders: order.email_orders.map((o) => ({ order: o.name, on: String(o.created_at || '').slice(0, 10), items: o.items })), note: 'Found by email, and there are several orders: this is the newest. Ask the owner which one.' } : {}),
      ...(facts.suggestion && !order ? { maybe: { ...facts.suggestion, note: 'Same name only. Check with the owner before you use it.' } } : {}),
      ...(check ? { order_check: publicOrderCheck(db, check, { now }) } : {}),
      tickets: tickets.slice(0, 8).map(ticketLine),
      write_as: {
        agent_name: store.agent_name, sign_off: `Warm regards,\n${store.signature}`, from: fromEmail || null, language: localeRule(store), tone: store.tone_profile,
        return_address: store.return_address || null, supplier_whatsapp_set: Boolean(whatsappLink(store.supplier_whatsapp, 'x')),
      },
    });
  }
  return {
    found: matches.length > 0,
    matches,
    ...(problems.length ? { problems } : {}),
    how: matches.length
      ? 'Read the order and any open ticket (cs_get_ticket) first. Then cs_write_email with ticket_id (their open email) or store + order_number (a new case). It saves a draft and never sends.'
      : 'Nothing found. Check the number with the owner, or try the customer\'s email.',
  };
}

// Their open ticket about this order: one conversation, not two. Our "we've received your order"
// email is its own thread and is never reused.
function openTicketFor(db, slug, facts, email) {
  const order = digits(facts?.order_number);
  const open = ticketsFor(db, slug, { orderNumber: facts?.order_number, email }).filter((t) => !CLOSED.has(t.status));
  const same = open.filter((t) => digits(t.order_number) === order || !t.order_number);
  const hit = same.find((t) => t.intent !== 'ORDER_CHECK') || null;
  if (!hit) return null;
  const primary = caseOf(db, hit).primary_id;
  return db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(primary);
}

function supplierFields(db, ticket, facts, store, supplier, now) {
  if (!supplier) return null;
  let photos = [];
  try { photos = photoLinksFor(db, ticket.id, { now }); } catch { /* no public address set: no photo links */ }
  const text = supplierMessageFor({ facts, orderNumber: ticket.order_number, storeName: storeDisplayName(store), customerName: ticket.customer_name, customerEmail: ticket.customer_email, photos, ...supplier });
  db.prepare('UPDATE cs_tickets SET claude_supplier_note = ?, supplier_note_pinned = 1, supplier_sent_at = NULL WHERE id = ?').run(text, ticket.id);
  return { text, whatsapp_url: whatsappLink(store.supplier_whatsapp, text), ...(whatsappLink(store.supplier_whatsapp, 'x') ? {} : { note: 'No supplier WhatsApp number is set for this store (Support → Settings): copy the text.' }) };
}

// writeCase(db, { ticket_id | store + order_number | store + email, subject?, body, supplier? })
// supplier: { problem, want?, details? }. Never sends.
export async function writeCase(db, { ticket_id: ticketId, store: slug, order_number: orderNumber = '', email = '', subject = '', body = '', reason = '', supplier = null, agent = 'claude', draft_translation_en: translation = null, lookupFor, now = Date.now() } = {}) {
  const text = String(body || '').replace(/\r\n?/g, '\n').trim();
  if (!text) throw new ReviewError(400, 'body is required: the email to the customer.');
  if (text.length > 8000) throw new ReviewError(400, 'The email is too long (8000 characters at most).');
  if (PLACEHOLDER.test(text) || /\[[A-Z][\w ]{2,30}\]/.test(text)) throw new ReviewError(400, 'The email still has a placeholder like [Name]. Fill it in first.');
  const title = String(subject || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 150);
  let ticket = null;
  let fresh = null; // { store, facts, to }: a new case to open

  if (ticketId) {
    ticket = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(Number(ticketId));
    if (!ticket) throw new ReviewError(404, 'Ticket not found.');
    if (ticket.status === 'spam') throw new ReviewError(409, 'That ticket is in spam. Move it out in the desk first.');
    if (slug && slug !== ticket.store_slug) throw new ReviewError(409, `Ticket ${ticket.id} belongs to ${ticket.store_slug}.`);
    if (orderNumber && ticket.order_number && digits(orderNumber) !== digits(ticket.order_number)) throw new ReviewError(409, `Ticket ${ticket.id} is about ${ticket.order_number}, not ${orderNumber}.`);
    const primary = CLOSED.has(ticket.status) ? ticket.id : caseOf(db, ticket, { now }).primary_id;
    if (primary !== ticket.id) ticket = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(primary);
  } else {
    if (!slug) throw new ReviewError(400, 'Give a ticket_id, or a store with an order number.');
    const [store] = storesFor(db, slug);
    const mail = String(email || '').trim().toLowerCase();
    if (!orderNumber && !mail) throw new ReviewError(400, 'Give the order number (or the customer\'s email).');
    if (mail && !EMAIL.test(mail)) throw new ReviewError(400, 'That is not an email address.');
    const facts = await lookup(db, store, { orderNumber, email: mail }, lookupFor);
    if (orderNumber && (!facts.found || digits(facts.order_number) !== digits(orderNumber))) {
      throw new ReviewError(404, `Order ${orderNumber} was not found in ${store.store_slug}${facts.lookup_error ? ` (${facts.lookup_error})` : ''}. Nothing was saved.`);
    }
    if (!orderNumber && facts.found && facts.email_orders?.length > 1) throw new ReviewError(409, `They have ${facts.email_orders.length} orders (${facts.email_orders.map((o) => o.name).join(', ')}). Say which order_number.`);
    const to = String(facts.customer_email || mail || '').trim().toLowerCase();
    if (!EMAIL.test(to)) throw new ReviewError(409, `Shopify gives no email for ${facts.order_number || 'this order'}. Pass the customer's email.`);
    // An order's email only ever goes to the address on the order.
    if (mail && facts.customer_email && personKey(mail) !== personKey(facts.customer_email)) throw new ReviewError(409, `${facts.order_number} belongs to another email address than the one you gave. Check with the owner.`);
    ticket = openTicketFor(db, store.store_slug, facts.found ? facts : null, to);
    if (!ticket) fresh = { store, facts, to };
    else ticket = { ...ticket, reused: true };
  }
  // All or nothing: a supplier message that is refused leaves no half-made case behind.
  db.exec('SAVEPOINT write_case');
  try {
    const out = save(db, { ticket: ticket ? { ...ticket } : null, fresh, title, text, reason, supplier, agent, translation, now });
    db.exec('RELEASE write_case');
    return out;
  } catch (error) {
    db.exec('ROLLBACK TO write_case');
    db.exec('RELEASE write_case');
    throw error;
  }
}

function openCase(db, { store, facts, to }, { title, reason, agent, now }) {
  const stamp = iso(now);
  const id = Number(db.prepare(`INSERT INTO cs_tickets (store_slug, gmail_thread_id, customer_email, customer_name, subject, intent, intent_source, status, risk, action_type, action_json,
      order_id, order_number, order_facts_json, facts_refreshed_at, routed_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'OUTREACH', 'person', 'drafted', 'none', 'none', '{"type":"none"}', ?, ?, ?, ?, 'outreach', ?, ?)`)
    .run(store.store_slug, newThreadId(), to, facts.customer_first_name || null, title || (facts.found ? `About your order ${facts.order_number}` : `A message from ${storeDisplayName(store)}`),
      facts.order_id || null, facts.order_number || null, facts.found ? JSON.stringify(facts) : null, stamp, stamp, stamp).lastInsertRowid);
  logEvent(db, { ticketId: id, storeSlug: store.store_slug, kind: 'case_opened', detail: `${facts.order_number || to} by ${agent}${reason ? `: ${String(reason).slice(0, 200)}` : ''}`, now });
  return { ...db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(id) };
}

function save(db, { ticket: given, fresh, title, text, reason, supplier, agent, translation, now }) {
  const stamp = iso(now);
  const created = !given;
  const ticket = given || openCase(db, fresh, { title, reason, agent, now });
  const store = getCsStore(db, ticket.store_slug);
  // A case we opened keeps its subject editable until it goes out; a reply keeps the customer's.
  if (!created && title && isNewThread(ticket.gmail_thread_id)) {
    db.prepare('UPDATE cs_tickets SET subject = ? WHERE id = ?').run(title, ticket.id);
    ticket.subject = title;
  }
  const { messages, facts, text: said } = caseInputs(db, ticket, { now });
  const decision = decide({ text: said, facts, store, now, orderCheck: activeOrderCheck(db, ticket.id), messages });
  const mail = keepSignOff(text, `Warm regards,\n${store.signature}`, store);
  const qa = qaDraft(mail, { decision, facts, store, thread: messages, otherStores: otherStoresOf(db, store) });
  insertDraft(db, ticket.id, { body: mail, model: agent === 'grok' ? 'grok' : 'mcp', source: 'claude', qa, translation, now });
  const version = db.prepare('SELECT MAX(version) AS v FROM cs_drafts WHERE ticket_id = ?').get(ticket.id).v;
  // Back in the inbox as a draft to read, whatever it was before (answered, approved, waiting for a writer).
  if (CLOSED.has(ticket.status)) logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'reopened', detail: 'we write again', now });
  db.prepare(`UPDATE cs_tickets SET status = CASE WHEN status = 'escalated' THEN status ELSE 'drafted' END, draft_status = 'drafted', updated_at = ? WHERE id = ?`).run(stamp, ticket.id);
  clearSchedule(db, ticket.id);
  if (reason) db.prepare('INSERT INTO cs_notes (ticket_id, author, body, created_at) VALUES (?, ?, ?, ?)').run(ticket.id, agent, `Why we write: ${String(reason).slice(0, 500)}`, stamp);
  logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'email_written', detail: `v${version} by ${agent}`, now });

  const supplierOut = supplierFields(db, ticket, facts, store, supplier, now);
  const waiting = messages.filter((m) => m.direction === 'in').pop();
  const lastOut = messages.filter((m) => m.direction === 'out').pop();
  const unanswered = waiting && (!lastOut || String(waiting.sent_at || waiting.created_at) > String(lastOut.sent_at || lastOut.created_at));
  return {
    ticket_id: ticket.id,
    draft_version: version,
    sent: false,
    case: created ? 'new case' : ticket.reused ? 'their open ticket (one conversation, not two)' : 'this ticket',
    ...(unanswered ? { warning: 'They have an open question on this ticket. This email replaces the drafted reply, so it has to answer that too: read it with cs_get_ticket.' } : {}),
    preview: { store: ticket.store_slug, from: senderFor(db, ticket).fromEmail || null, to: ticket.customer_email, subject: ticket.subject, new_thread: isNewThread(ticket.gmail_thread_id), order: ticket.order_number || facts?.order_number || null, body: mail },
    checks: qa.ok ? 'facts ok' : `fix this first, it cannot be sent: ${qa.reasons.join('; ')}`,
    ...(supplierOut ? { supplier: supplierOut } : {}),
    next: [
      'Show the owner the whole email (to, subject, body) and the supplier message.',
      mcpSendEnabled()
        ? `Only when the owner says send: cs_send_reviewed with { ticket_id: ${ticket.id}, draft_version: ${version}, override: true }.`
        : 'Sending from chat is off (CS_MCP_SEND=1 turns it on): the owner opens the ticket in the desk and presses Send.',
      'A change: call cs_write_email again with this ticket_id.',
      supplierOut ? 'After the owner sent the WhatsApp: cs_mark_supplier_sent.' : '',
    ].filter(Boolean).join(' '),
  };
}
