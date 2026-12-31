// R99 desk API. Mounted from mountCs on the admin-gated router. Reads, revisions,
// human-confirmed refunds, supplier tracking, settings, playbook and the change log.
// The only send paths stay in routes.js (approve-send, bulk-send, send-later).
import { caseInputs, foldRepeats, settleCovered } from './person.js';
import { mockOrderLookup, supportMockEnabled } from './mock.js';
import {
  attachmentsOf, CATEGORIES, categoryCounts, categoryOf, deskHealth, edgeFlags, listDeskTickets, rowTitle, safety, supplierFor, viewCounts, waiting, whatsappLink,
} from './desk.js';
import { computeDeskMetrics } from './deskMetrics.js';
import {
  getSettings, listChanges, listPlaybookRules, POLL_CHOICES, undoChange, updateSettings, upsertPlaybookRule, DRAFTING_SOURCES, WAIT_CHOICES,
} from './deskSettings.js';
import { claudeQueueStatus, fallbackMinutes } from './claudeQueue.js';
import { resolveClaudeKey, resolveGemini, resolveVertex } from '../settings.js';
import { RefundError, issueRefund, offersFor, refundOptions, refundsFor, settleOffer } from './refunds.js';
import { ReviseError, listRevisions, reviseDraft, undoRevision } from './revise.js';
import { getCsStore, storeDisplayName } from './schema.js';
import { realOrderLookup } from './shopify.js';
import { clearSchedule, denyVa, isManagerActor, logEvent } from './workflow.js';
import { INTENT_PLAIN, stepsFor } from './steps.js';
import { returnWindow, returnWindowText } from './returnWindow.js';
import { ORDER_CHECK_STATUS, orderCheckFor } from './orderCheck.js';
import { cleanEmailText } from './cleanText.js';
import { chargebackRisk, handleGuide, moodOf, story } from './approach.js';
import { draftAsksForOrder } from './facts.js';
import { photoLinksFor } from './photoLinks.js';

function safePhotoLinks(db, ticketId, now) {
  try { return photoLinksFor(db, ticketId, { now }); } catch { return []; }
}

const iso = (ms) => new Date(ms).toISOString();

function safeJson(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

function actorName(req) {
  return req.csActor?.agent?.name || 'admin';
}

// Money is the manager's alone: a VA profile, or anyone on the shared support login, cannot refund.
// (A VA limit above 0% in Support settings opens the smaller amounts to VA profiles again.)
function refundRoleOf(req) {
  if (req.deskRole === 'support') return 'none';
  return isManagerActor(req.csActor) ? 'manager' : 'va';
}

function refundOptionsFor(role, refund) {
  const options = role === 'manager' ? refund.options : role === 'va' ? refund.options.filter((o) => !o.manager_only) : [];
  return { ...refund, options, can_refund: role === 'manager' || options.length > 0, can_custom: role === 'manager' && options.length > 0 };
}

function fail(res, error) {
  const status = error instanceof RefundError || error instanceof ReviseError ? error.status : error.status || 500;
  return res.status(status).json({ error: error.message });
}

// Everything the right column needs for one ticket, in one payload.
// refundRole: 'manager' | 'va' | 'none'. The desk only shows refund amounts this person may issue.
export function deskTicket(db, id, { now = Date.now(), refundRole = 'manager' } = {}) {
  const row = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(Number(id));
  if (!row) return null;
  const ticket = { ...row };
  const store = getCsStore(db, ticket.store_slug);
  const joined = caseInputs(db, ticket, { now });
  const messages = foldRepeats(joined.messages).map((m) => {
    const { body_html: html, ...rest } = m;
    // has_html: true / false, or null when an older message was stored before HTML was kept (fetched on demand).
    const hasHtml = html === null || html === undefined ? (m.gmail_message_id ? null : false) : Boolean(String(html).trim());
    // v6: readable text (no HTML, CSS or long tracking links); the original stays in the database.
    return { ...rest, body_text: cleanEmailText(m.body_text), has_html: hasHtml, attachments: attachmentsOf(m) };
  });
  const drafts = db.prepare('SELECT * FROM cs_drafts WHERE ticket_id = ? ORDER BY version DESC LIMIT 10').all(ticket.id).map((d) => ({ ...d }));
  const draft = drafts[0] || null;
  const { facts } = joined;
  // Their emails about another order: a separate reply.
  const others = joined.group.others.slice(0, 5).map(({ order_facts_json: _facts, ...r }) => ({ ...r, title: rowTitle({ ...r, customer_name: ticket.customer_name }) }));
  const flags = edgeFlags({ ticket, facts, messages, store, now, otherOpen: others.length });
  const supplier = supplierFor({ ticket, facts, store, now, messages, photos: safePhotoLinks(db, ticket.id, now) });
  const lastFallbackError = db.prepare(`SELECT detail, created_at FROM cs_events WHERE ticket_id = ? AND kind IN ('claude_fallback_error', 'revise_failed') ORDER BY id DESC LIMIT 1`).get(ticket.id);
  const draftFailed = draft?.model === 'template-fallback'
    ? 'The writer failed, so this is the plain template. Retry for a proper draft.'
    : (lastFallbackError && (!draft || lastFallbackError.created_at > draft.created_at) ? `Drafting failed: ${lastFallbackError.detail}` : null);
  const refundHistory = refundsFor(db, ticket.id);
  const offers = offersFor(db, ticket.id);
  const win = facts?.found ? returnWindow(facts, store, now) : null;
  const check = orderCheckFor(db, ticket.id);
  const risk = chargebackRisk({ ticket, facts, messages, offers, store, now });
  return {
    // v6: what happened, chargeback risk with reasons, and how to handle this customer.
    story: story({ facts, messages, offers, refunds: refundHistory, locale: store?.locale }),
    risk,
    guide: handleGuide({ ticket, facts, messages, offers, risk, flags }),
    mood: moodOf(messages),
    return_window: win ? { ...win, text: returnWindowText(win) } : null,
    order_check: check ? { status: check.status, status_text: ORDER_CHECK_STATUS[check.status] || check.status, risk_level: check.risk_level, order_number: check.order_number, sent_at: check.sent_at, answered_at: check.answered_at } : null,
    ticket: { ...ticket, title: rowTitle(ticket), action: safeJson(ticket.action_json), facts, category: categoryOf(ticket), intent_plain: INTENT_PLAIN[String(ticket.intent || '').toUpperCase()] || 'Needs a read' },
    steps: stepsFor(db, ticket, { facts, messages, refunds: refundHistory, offers, store, now }),
    store: store ? {
      store_slug: store.store_slug, display_name: storeDisplayName(store), locale: store.locale, currency: store.currency, agent_name: store.agent_name,
      support_email: store.support_email, sla_hours: store.sla_hours, timezone: store.timezone, mailbox_slug: store.mailbox_slug || null,
      ladder_first_pct: store.ladder_first_pct, ladder_label_pct: store.ladder_label_pct, supplier_whatsapp_set: Boolean(whatsappLink(store.supplier_whatsapp, 'x')),
    } : null,
    messages,
    notes: db.prepare('SELECT * FROM cs_notes WHERE ticket_id = ? ORDER BY id').all(ticket.id).map((n) => ({ ...n })),
    draft,
    drafts,
    revisions: listRevisions(db, ticket.id).slice(-20),
    wait: waiting(ticket, store?.sla_hours, now),
    flags,
    safety: safety({ ticket, draft, flags }),
    refund: { ...refundOptionsFor(refundRole, refundOptions(db, ticket, { facts, store })), history: refundHistory },
    offers,
    supplier: supplier ? {
      ...supplier,
      contact: store?.supplier_contact || null,
      ...(supplier.choices ? { choices: Object.fromEntries(Object.entries(supplier.choices).map(([want, text]) => [want, { text, whatsapp_url: whatsappLink(store?.supplier_whatsapp, text) }])) } : {}),
      whatsapp_url: supplier.text ? whatsappLink(store?.supplier_whatsapp, supplier.text) : null,
      sent_at: joined.supplier_sent_at,
      replied_at: ticket.supplier_replied_at || null,
    } : (joined.supplier_sent_at ? { state: 'ready', reason: 'manual', problem: 'Supplier note', text: '', sent_at: joined.supplier_sent_at, replied_at: ticket.supplier_replied_at } : null),
    other_open: others,
    // R120: the other open emails this reply answers. They leave the inbox with it.
    covers: joined.group.covered.map((t) => t.id),
    primary_id: joined.group.primary_id,
    draft_failed: draftFailed,
    gmail_url: ticket.gmail_thread_id && !String(ticket.gmail_thread_id).startsWith('mock') ? `https://mail.google.com/mail/u/0/#all/${ticket.gmail_thread_id}` : null,
  };
}

// Answering the customer does not finish the supplier's part: an order stays on this list for
// three days after our reply went out, or until someone marks it as sent.
const SUPPLIER_AFTER_MS = 3 * 86400000;
export function supplierMessages(db, { store, now = Date.now() } = {}) {
  const rows = db.prepare(`SELECT * FROM cs_tickets WHERE (status NOT IN ('sent', 'closed', 'spam') OR (status = 'sent' AND updated_at >= ?)) AND supplier_sent_at IS NULL ${store ? 'AND store_slug = ?' : ''} ORDER BY last_inbound_at DESC LIMIT 100`).all(iso(now - SUPPLIER_AFTER_MS), ...(store ? [store] : []));
  const out = [];
  for (const row of rows) {
    const ticket = { ...row };
    const storeRow = getCsStore(db, ticket.store_slug);
    const { facts, messages, group, supplier_sent_at: told } = caseInputs(db, ticket, { now });
    if (told || group.primary_id !== ticket.id) continue;
    const msg = supplierFor({ ticket, facts, store: storeRow, now, messages, photos: safePhotoLinks(db, ticket.id, now) });
    if (!msg?.text) continue;
    const { text } = msg;
    out.push({
      ticket_id: ticket.id,
      order: facts?.order_number || ticket.order_number || '',
      store_name: storeRow ? storeDisplayName(storeRow) : ticket.store_slug,
      problem: msg.problem,
      text,
      whatsapp_url: whatsappLink(storeRow?.supplier_whatsapp, text),
    });
  }
  return { messages: out, all_text: out.map((m) => m.text).join('\n\n') };
}

export function mountDesk(api, db, { now = () => Date.now(), lookupFor, refundClient, reviseModel } = {}) {
  const ticketOr404 = (req, res) => {
    const row = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(Number(req.params.id));
    if (!row) res.status(404).json({ error: 'Ticket not found.' });
    return row ? { ...row } : null;
  };

  api.get('/cs/desk/health', (_req, res) => res.json(deskHealth(db, { now: now(), mock: supportMockEnabled() })));

  api.get('/cs/desk/tickets', (req, res) => {
    const { view = 'open', store, q, category, sort, limit, offset } = req.query;
    const storeArg = store ? String(store) : undefined;
    const sortArg = sort === 'newest' || sort === 'oldest' ? sort : undefined;
    const list = listDeskTickets(db, { view: String(view), store: storeArg, q: q ? String(q) : undefined, category: category ? String(category) : undefined, sort: sortArg, limit, offset, now: now() });
    res.json({
      ...list,
      tickets: list.tickets.map((t) => ({ ...t, intent_plain: INTENT_PLAIN[String(t.intent || '').toUpperCase()] || null })),
      counts: viewCounts(db, { store: storeArg, now: now() }),
      categories: CATEGORIES.map(({ key, label }) => ({ key, label })),
      category_counts: categoryCounts(db, { view: String(view), store: storeArg, now: now() }),
    });
  });

  api.get('/cs/desk/tickets/:id', (req, res) => {
    const payload = deskTicket(db, req.params.id, { now: now(), refundRole: refundRoleOf(req) });
    if (!payload) return res.status(404).json({ error: 'Ticket not found.' });
    res.json(payload);
  });

  api.get('/cs/desk/metrics', (req, res) => {
    const store = req.query.store ? String(req.query.store) : null;
    if (store && !getCsStore(db, store)) return res.status(404).json({ error: 'Unknown store.' });
    res.json(computeDeskMetrics(db, { days: req.query.days, store, now: now() }));
  });

  // ---- Revise by chat (never sends) ----
  api.post('/cs/tickets/:id/revise', async (req, res) => {
    try {
      const out = await reviseDraft(db, req.params.id, {
        instruction: req.body?.instruction,
        currentBody: req.body?.current_body,
        source: DRAFTING_SOURCES.includes(req.body?.source) ? req.body.source : undefined,
        actor: actorName(req),
        model: reviseModel,
        now: now(),
      });
      res.json(out);
    } catch (error) {
      fail(res, error);
    }
  });

  api.post('/cs/tickets/:id/undo-revision', (req, res) => {
    try {
      res.json(undoRevision(db, req.params.id, { now: now() }));
    } catch (error) {
      fail(res, error);
    }
  });

  // ---- Refunds and cancellations: a manager's own click, with confirm:true on the exact amount ----
  api.post('/cs/tickets/:id/refund', async (req, res) => {
    const ticket = ticketOr404(req, res);
    if (!ticket) return;
    try {
      const body = req.body || {};
      const out = await issueRefund(db, ticket.id, {
        kind: String(body.kind || ''), pct: body.pct, amount: body.amount, confirm: body.confirm === true, actor: req.csActor, supportLogin: req.deskRole === 'support',
        money: typeof refundClient === 'function' ? refundClient(ticket.store_slug) : undefined, now: now(),
      });
      res.json(out);
    } catch (error) {
      fail(res, error);
    }
  });

  api.post('/cs/tickets/:id/offer-outcome', (req, res) => {
    const ticket = ticketOr404(req, res);
    if (!ticket) return;
    const status = String(req.body?.status || '');
    if (!['accepted', 'declined'].includes(status)) return res.status(400).json({ error: "status must be 'accepted' or 'declined'." });
    const result = settleOffer(db, ticket.id, status, 'manual', { now: now() });
    if (!result) return res.status(404).json({ error: 'No partial-refund offer on this ticket.' });
    logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: `offer_${status}`, detail: actorName(req), now: now() });
    res.json({ offers: offersFor(db, ticket.id) });
  });

  // ---- Supplier: tracked by hand; the desk never messages the supplier itself ----
  // Every open order that needs the supplier, one ready message each (Summary + Review all).
  api.get('/cs/desk/supplier-messages', (req, res) => {
    res.json(supplierMessages(db, { store: req.query.store ? String(req.query.store) : undefined, now: now() }));
  });

  api.post('/cs/tickets/:id/supplier', (req, res) => {
    const ticket = ticketOr404(req, res);
    if (!ticket) return;
    const stamp = iso(now());
    const { sent, replied } = req.body || {};
    if (sent !== undefined) db.prepare('UPDATE cs_tickets SET supplier_sent_at = ?, updated_at = ? WHERE id = ?').run(sent ? stamp : null, stamp, ticket.id);
    if (replied !== undefined) db.prepare('UPDATE cs_tickets SET supplier_replied_at = ?, updated_at = ? WHERE id = ?').run(replied ? stamp : null, stamp, ticket.id);
    logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'supplier', detail: JSON.stringify({ sent, replied }), now: now() });
    res.json({ ticket: { ...db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(ticket.id) } });
  });

  api.post('/cs/tickets/:id/close', (req, res) => {
    const ticket = ticketOr404(req, res);
    if (!ticket) return;
    if (ticket.status === 'sent' || ticket.status === 'closed') return res.json({ ticket });
    db.prepare(`UPDATE cs_tickets SET status = 'closed', updated_at = ? WHERE id = ?`).run(iso(now()), ticket.id);
    clearSchedule(db, ticket.id);
    logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'closed_by_desk', detail: actorName(req), now: now() });
    settleCovered(db, ticket, { now: now() });
    res.json({ ticket: { ...db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(ticket.id) } });
  });

  // No order matched: search by order number, email or name and attach it to the ticket.
  // A name alone never links an order: the desk shows the match and a person confirms it.
  api.post('/cs/tickets/:id/find-order', async (req, res) => {
    const ticket = ticketOr404(req, res);
    if (!ticket) return;
    const orderNumber = String(req.body?.order_number || '').trim().slice(0, 40);
    const email = String(req.body?.email || '').trim().slice(0, 200);
    const name = String(req.body?.name || '').trim().slice(0, 120);
    if (!orderNumber && !email && !name) return res.status(400).json({ error: 'Give an order number, an email or a name.' });
    try {
      const find = lookupFor ? lookupFor(ticket.store_slug) : (supportMockEnabled() ? mockOrderLookup(ticket.store_slug) : realOrderLookup(db, ticket.store_slug));
      const facts = await find({ orderNumber: orderNumber ? `#${orderNumber.replace(/^#/, '')}` : '', email, name });
      if (!facts?.found) return res.json({ found: false, ...(facts?.suggestion ? { suggestion: facts.suggestion } : {}) });
      db.prepare('UPDATE cs_tickets SET order_id = ?, order_number = ?, order_facts_json = ?, updated_at = ? WHERE id = ?')
        .run(facts.order_id || null, facts.order_number || null, JSON.stringify(facts), iso(now()), ticket.id);
      logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'order_linked', detail: facts.order_number || '', now: now() });
      // The waiting draft asked for an order number: write it again now that we have the order.
      let redrafted = false;
      const linked = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(ticket.id);
      if (draftAsksForOrder(db, linked)) {
        try {
          const { redraftTicket } = await import('./run.js');
          await redraftTicket(db, ticket.id, { now: now() });
          redrafted = true;
        } catch { /* the order is linked; the old draft stays */ }
      }
      res.json({ found: true, order: facts, redrafted });
    } catch (error) {
      res.status(502).json({ error: error.message });
    }
  });

  // ---- Settings, playbook and the change log ----
  api.get('/cs/desk/settings', (_req, res) => res.json({
    settings: { ...getSettings(db), agent_wait_minutes: fallbackMinutes(db) },
    poll_choices: POLL_CHOICES,
    wait_choices: WAIT_CHOICES,
    drafting_sources: DRAFTING_SOURCES,
    grok_available: true, // Grok Bot drafts through the same MOAR Desk connector tools as Claude
    writers: {
      claude_api: Boolean(resolveClaudeKey(db).value),
      vertex: Boolean(resolveVertex(db)?.project),
      gemini: Boolean(resolveGemini(db)?.apiKey || resolveGemini(db)?.value),
    },
    agent: claudeQueueStatus(db, { now: now() }),
  }));

  api.put('/cs/desk/settings', (req, res) => {
    if (denyVa(req, res)) return;
    const out = updateSettings(db, req.body || {}, { actor: actorName(req), source: 'desk', now: now() });
    if (out.error) return res.status(400).json({ error: out.error });
    res.json(out);
  });

  api.get('/cs/playbook', (req, res) => {
    const store = req.query.store ? String(req.query.store) : null;
    res.json({ rules: listPlaybookRules(db, { store }) });
  });

  api.post('/cs/playbook', (req, res) => {
    if (denyVa(req, res)) return;
    const out = upsertPlaybookRule(db, req.body || {}, { actor: actorName(req), source: 'desk', now: now() });
    if (out.error) return res.status(400).json({ error: out.error });
    res.json(out);
  });

  api.get('/cs/changes', (req, res) => res.json({ changes: listChanges(db, { limit: req.query.limit, entity: req.query.entity ? String(req.query.entity) : undefined }) }));

  api.post('/cs/changes/:id/undo', (req, res) => {
    if (denyVa(req, res)) return;
    const out = undoChange(db, req.params.id, { actor: actorName(req), source: 'desk', now: now() });
    if (out.error) return res.status(out.status || 400).json({ error: out.error });
    res.json(out);
  });
}
