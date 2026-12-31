// The one send pipeline. sendTicket is reached from explicit human clicks (Approve & Send,
// QA approve & send, Send approved) and, since R91, from two guarded callers that act only
// on human-approved or explicitly opted-in tickets: the send-later tick (scheduledSend.js)
// and the off-by-default per-store low-risk auto-send (autoSend.js).
// No poll, run, macro or webhook calls this.
import { settleCovered } from './person.js';
import { gmailAccount, realGmailAdapter } from './gmail.js';
import { isOwnAddress } from './inbox.js';
import { recordOfferFromSend } from './refunds.js';
import { supportMockEnabled } from './mock.js';
import { getCsStore, listCsStores, mailboxSlugFor, storeDisplayName } from './schema.js';

export const SENDABLE = new Set(['approved', 'qa_approved']);

const sending = new Set(); // ticket ids with a send in flight (double-click guard)

function nowIso() {
  return new Date().toISOString();
}

function event(db, { ticketId = null, storeSlug = null, kind, detail = '' }) {
  db.prepare('INSERT INTO cs_events (ticket_id, store_slug, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(ticketId, storeSlug, kind, String(detail).slice(0, 500), nowIso());
}

function getTicket(db, id) {
  const row = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(Number(id));
  return row ? { ...row } : null;
}

function latestDraft(db, ticketId) {
  const row = db.prepare('SELECT * FROM cs_drafts WHERE ticket_id = ? ORDER BY version DESC LIMIT 1').get(ticketId);
  return row ? { ...row } : null;
}

// The body to send: the latest approved review's edit wins over the raw draft.
export function sendBody(db, ticketId) {
  const draft = latestDraft(db, ticketId);
  // An edit only counts for the draft it was made on: a redraft or move voids older edits.
  const review = db.prepare(`SELECT edited_body FROM cs_reviews WHERE ticket_id = ? AND decision = 'approve' AND edited_body IS NOT NULL
    AND (draft_id IS NULL OR draft_id = ?) ORDER BY id DESC LIMIT 1`).get(ticketId, draft?.id ?? -1);
  if (review?.edited_body) return review.edited_body;
  return draft?.body || '';
}

// covers: the other emails of this person the sender had on screen (null = all this reply answers).
export function recordSend(db, ticket, body, kind, gmailMessageId, fromEmail = null, { covers = null } = {}) {
  const now = nowIso();
  db.prepare(`INSERT INTO cs_messages (ticket_id, direction, gmail_message_id, from_email, snippet, body_text, sent_at, created_at)
    VALUES (?, 'out', ?, ?, ?, ?, ?, ?)`)
    .run(ticket.id, gmailMessageId, fromEmail, body.slice(0, 160), body, now, now);
  db.prepare(`UPDATE cs_tickets SET status = 'sent', manager_escalated = 0, updated_at = ? WHERE id = ?`).run(now, ticket.id);
  event(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind });
  try { settleCovered(db, ticket, { only: covers, now: Date.parse(now) }); } catch { /* the reply is out; the other rows stay open */ }
  try { recordOfferFromSend(db, ticket, body); } catch { /* offer tracking never blocks a send */ }
}

function startThread(db, ticket, threadId) {
  db.prepare('UPDATE cs_tickets SET gmail_thread_id = ? WHERE id = ?').run(String(threadId), ticket.id);
  ticket.gmail_thread_id = String(threadId);
}

// The address and display name a reply to this ticket goes out from.
export function senderFor(db, ticket) {
  const store = getCsStore(db, ticket.store_slug);
  const mailbox = store ? mailboxSlugFor(store) : ticket.store_slug;
  const account = gmailAccount(db, mailbox);
  return {
    store,
    mailbox,
    account,
    fromEmail: (store?.support_email || account?.email || '').trim(),
    fromName: store ? `${store.agent_name} | ${storeDisplayName(store)}` : '',
  };
}

// Last inbound Message-ID (and its References chain) so the reply threads.
async function threadHeaders(adapter, db, ticket, account) {
  try {
    const thread = await adapter.getThread(ticket.gmail_thread_id);
    const stores = listCsStores(db);
    const mine = account?.email ? [account.email] : [];
    const inbound = [...(thread?.messages || [])].reverse().find((message) => {
      if ((message.labelIds || []).includes('SENT')) return false;
      const from = String(message.from || '').match(/<([^>]+)>/)?.[1] || message.from;
      return !isOwnAddress(from, stores, mine);
    });
    const id = inbound?.headers?.['Message-ID'];
    if (!id) return {};
    const refs = inbound.headers?.References ? `${inbound.headers.References} ${id}` : id;
    return { inReplyTo: id, references: refs };
  } catch {
    return {}; // threading is best effort; the send itself must not depend on it
  }
}

// sendTicket(db, ticketId, { adapterFor, mock }) -> { id, sent: 'mock'|true, warning? } | { id, error }
export async function sendTicket(db, ticketId, { adapterFor = realGmailAdapter, mock = supportMockEnabled(), covers = null } = {}) {
  const id = Number(ticketId);
  const ticket = getTicket(db, id);
  if (!ticket) return { id, error: 'missing' };
  if (!SENDABLE.has(ticket.status)) return { id, error: `not sendable from '${ticket.status}'` };
  if (sending.has(id)) return { id, error: 'already sending' };
  sending.add(id);
  try {
    const body = sendBody(db, ticket.id);
    if (!body) return { id, error: 'no draft body' };
    const { mailbox, account, fromEmail, fromName } = senderFor(db, ticket);
    try {
      const fresh = String(ticket.gmail_thread_id || '').startsWith('new:'); // R122: a case we opened, no Gmail thread yet
      if (mock) {
        if (fresh) startThread(db, ticket, `mock-${ticket.gmail_thread_id}`);
        recordSend(db, ticket, body, 'sent_mock', null, fromEmail || null, { covers });
        return { id, sent: 'mock' };
      }
      if (!account?.refresh_token_enc) throw new Error('Gmail is not connected.');
      if (!fromEmail) throw new Error('No From address: set the store support email.');
      if (!ticket.customer_email) throw new Error('Ticket has no customer email.');
      const adapter = adapterFor(db, mailbox);
      const headers = fresh ? { newThread: true } : await threadHeaders(adapter, db, ticket, account);
      const sent = await adapter.send({
        ...(fresh ? {} : { threadId: ticket.gmail_thread_id }),
        to: ticket.customer_email,
        subject: ticket.subject || '',
        body,
        fromEmail,
        fromName,
        ...headers,
      });
      // Before anything else can fail: their answer comes back on this thread id.
      if (fresh && (sent?.threadId || sent?.id)) startThread(db, ticket, sent.threadId || sent.id);
      let warning;
      if (sent?.id && typeof adapter.verifySentFrom === 'function') {
        const check = await adapter.verifySentFrom(sent.id, fromEmail);
        if (check && check.ok === false) {
          warning = `Sent, but Gmail used ${check.actual} instead of ${fromEmail}. Verify the alias in Gmail > Settings > Accounts.`;
          event(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'send_from_mismatch', detail: `expected ${fromEmail}; actual ${check.actual}` });
        }
      }
      recordSend(db, ticket, body, 'sent', sent?.id || null, fromEmail, { covers });
      return warning ? { id, sent: true, warning } : { id, sent: true };
    } catch (error) {
      // Failures stay approved and record the error; never silently dropped.
      event(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'send_error', detail: error.message });
      return { id, error: error.message };
    }
  } finally {
    sending.delete(id);
  }
}
