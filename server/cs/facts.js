// Desk v4: keep a ticket's order facts fresh. The sidebar always looked Shopify up live,
// but drafts (and the Claude/Grok queue) used whatever was stored at intake, so a reply
// could ask for an order number while the sidebar showed the order. Now a fresh match is
// saved on the ticket, and an untouched "please send your order number" draft is redone.
import { mockOrderLookup, supportMockEnabled } from './mock.js';
import { identify } from './identify.js';
import { realOrderLookup } from './shopify.js';

const FRESH_MS = 10 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

function safeJson(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

export function lookupFn(db, storeSlug, lookupFor) {
  if (lookupFor) return lookupFor(storeSlug);
  return supportMockEnabled() ? mockOrderLookup(storeSlug) : realOrderLookup(db, storeSlug);
}

// Saves facts when they found an order (or carry a lookup error worth showing).
// Returns { facts, changed, newlyFound }.
export function saveFacts(db, ticket, facts, { now = Date.now() } = {}) {
  const before = safeJson(ticket.order_facts_json);
  if (!facts?.found) {
    // Same name, not confirmed: keep the suggestion so the desk can ask "is this their order?".
    const json = !before?.found && facts?.suggestion ? JSON.stringify(facts) : ticket.order_facts_json;
    db.prepare('UPDATE cs_tickets SET order_facts_json = ?, facts_refreshed_at = ? WHERE id = ?').run(json ?? null, iso(now), ticket.id);
    return { facts: before?.found ? before : facts, changed: false, newlyFound: false };
  }
  const json = JSON.stringify(facts);
  const changed = json !== ticket.order_facts_json;
  db.prepare('UPDATE cs_tickets SET order_id = ?, order_number = ?, order_facts_json = ?, facts_refreshed_at = ? WHERE id = ?')
    .run(facts.order_id || null, facts.order_number || ticket.order_number || null, json, iso(now), ticket.id);
  return { facts, changed, newlyFound: !before?.found };
}

// Re-run the order lookup for a ticket (bounded by a timeout). Never throws.
export async function refreshTicketFacts(db, ticket, { lookupFor, now = Date.now(), force = false, timeoutMs = 8000 } = {}) {
  const stored = safeJson(ticket.order_facts_json);
  const last = Date.parse(ticket.facts_refreshed_at || '');
  if (!force && Number.isFinite(last) && now - last < FRESH_MS) return { facts: stored, changed: false, newlyFound: false };
  try {
    const lastIn = db.prepare(`SELECT body_text, from_email FROM cs_messages WHERE ticket_id = ? AND direction = 'in' ORDER BY id DESC LIMIT 1`).get(ticket.id);
    const parsed = identify({ from: lastIn?.from_email || ticket.customer_email, subject: ticket.subject, bodyText: lastIn?.body_text || '' });
    const find = lookupFn(db, ticket.store_slug, lookupFor);
    const facts = await Promise.race([
      find({ orderNumber: ticket.order_number || parsed.order_number, trackingNumber: parsed.tracking_number, email: ticket.customer_email, name: ticket.customer_name, threadId: ticket.gmail_thread_id }),
      new Promise((resolve) => { setTimeout(() => resolve(null), timeoutMs).unref?.(); }),
    ]);
    if (!facts) return { facts: stored, changed: false, newlyFound: false };
    return saveFacts(db, ticket, facts, { now });
  } catch {
    return { facts: stored, changed: false, newlyFound: false };
  }
}

// A draft that asks for the order number, that no human touched, on an open ticket.
export function draftAsksForOrder(db, ticket) {
  if (['sent', 'closed', 'spam', 'approved', 'qa_approved', 'qa_hold'].includes(ticket.status)) return false;
  if (ticket.draft_status === 'pending_claude') return false;
  if (ticket.action_type !== 'ask_order_number' && ticket.status !== 'needs_info') return false;
  const draft = db.prepare('SELECT * FROM cs_drafts WHERE ticket_id = ? ORDER BY version DESC LIMIT 1').get(ticket.id);
  if (!draft || draft.draft_source === 'human') return false;
  const edited = db.prepare(`SELECT 1 FROM cs_reviews WHERE ticket_id = ? AND draft_id = ? AND edited_body IS NOT NULL AND edited_body != ''`).get(ticket.id, draft.id);
  return !edited;
}
