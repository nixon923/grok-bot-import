// Support queue API. Everything mounts on the admin-gated router except the
// Gmail OAuth callback (Google redirects a plain browser there), which app.js
// registers via csGmailCallback. The only routes that ever send mail are
// bulk-send and approve-send, both human clicks, both through send.js, and both
// only for approved / qa_approved tickets (approve-send holds money/risk for QA).
import { settleCovered } from './person.js';
import { getStore } from '../db.js';
import { maybeAutoSend } from './autoSend.js';
import { hasManagerFlag } from './desk.js';
import { ClaudeQueueError, claudeQueueStatus, listPendingForAgent, queueForClaudeManually, submitClaudeDraft } from './claudeQueue.js';
import { exchangeCode, checkSendAs, gmailAccount, gmailAuthUrl, gmailClientConfigured, openOauthState, realGmailAdapter, saveGmailTokens } from './gmail.js';
import { mountBoard } from './boardRoutes.js';
import { mountContext } from './context.js';
import { DRAFTING_SOURCES, logStoreDiff } from './deskSettings.js';
import { mountDesk } from './deskRoutes.js';
import { mountDeskV4 } from './deskV4Routes.js';
import { mountDeskV5 } from './deskV5Routes.js';
import { computeSla } from './inbox.js';
import { mountMacros } from './macros.js';
import { pickAgentName, defaultSignature } from './names.js';
import { supportMockEnabled } from './mock.js';
import { redraftTicket, runAllStores, runStore, runningRun } from './run.js';
import { insertDraft } from './revise.js';
import { getCsStore, listCsStores, mailboxSlugFor, shipsFrom, storeDisplayName } from './schema.js';
import { SENDABLE, sendBody, sendTicket } from './send.js';
import { reviewFor } from './review.js';
import { clearSchedule, denyVa, isManagerActor, logEvent, MANAGER_ERROR, MONEY_ACTIONS, mountWorkflow, needsManagerSql, resolveActor } from './workflow.js';

const EDITABLE_STORE_FIELDS = [
  'enabled', 'agent_name', 'signature', 'support_email', 'return_address', 'refund_policy_url',
  'ships_from_statement', 'currency', 'jurisdiction', 'timezone', 'delay_code', 'delay_code_pct',
  'ladder_first_pct', 'ladder_label_pct', 'cancel_window_hours', 'processing_days_max',
  'return_window_days', 'delay_comp_threshold_days', 'vip_order_value', 'duty_mode',
  'ai_disclosure_mode', 'qa_sample_rate', 'tone_profile',
  'display_name', 'locale', 'mailbox_slug', 'sla_hours', 'aliases', 'claude_drafting', 'auto_send_low_risk',
  'drafting_source', 'va_refund_max_pct', 'supplier_whatsapp', 'supplier_contact',
  'order_check_enabled', 'order_check_high', 'pushback_first',
];

const LOCALES = new Set(['en-US', 'en-GB', 'de-DE', 'fr-FR', 'es-ES', 'nl-NL', 'it-IT']);
const SEND_AS_TTL = 5 * 60 * 1000;
const sendAsCache = new Map(); // mailbox slug -> { at, result }

function hostOf(value) {
  try {
    return new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

// Yellow hint in Settings when the refund policy URL points at a host that is neither
// the store's Shopify domain nor the domain of its support address. Never changes data.
export function refundUrlHint(db, store) {
  const host = hostOf(store.refund_policy_url || '');
  if (!host) return null;
  const known = new Set([hostOf(getStore(db, store.store_slug)?.shopify_domain || ''), hostOf(String(store.support_email || '').split('@')[1] || '')].filter(Boolean));
  if (!known.size || known.has(host)) return null;
  return `Check this URL: ${host} is not ${[...known].join(' or ')}.`;
}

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

function setStatus(db, ticketId, status) {
  db.prepare('UPDATE cs_tickets SET status = ?, updated_at = ? WHERE id = ?').run(status, nowIso(), ticketId);
}

// Money or non-trivial risk always goes through QA; a sample of the rest too.
function needsQa(ticket, store, random) {
  if (MONEY_ACTIONS.has(ticket.action_type)) return true;
  if (ticket.risk && ticket.risk !== 'none') return true;
  return random() < Number(store?.qa_sample_rate ?? 0.1);
}

function approveTicket(db, ticket, { editedBody, reviewer, random }) {
  let draft = latestDraft(db, ticket.id);
  // v4: a person can write the reply themselves (no draft yet, or the agent is still writing).
  if (!draft && String(editedBody || '').trim()) {
    insertDraft(db, ticket.id, { body: String(editedBody).trim().slice(0, 8000), model: 'human', source: 'human' });
    draft = latestDraft(db, ticket.id);
  }
  if (!draft) return { error: 'No draft to approve.' };
  if (ticket.draft_status === 'pending_claude') db.prepare(`UPDATE cs_tickets SET draft_status = 'drafted' WHERE id = ?`).run(ticket.id);
  db.prepare(`INSERT INTO cs_reviews (ticket_id, draft_id, role, decision, edited_body, note, reviewer, created_at)
    VALUES (?, ?, 'va', 'approve', ?, NULL, ?, ?)`)
    .run(ticket.id, draft.id, editedBody || null, reviewer || null, nowIso());
  const store = getCsStore(db, ticket.store_slug);
  const status = needsQa(ticket, store, random) ? 'qa_hold' : 'approved';
  setStatus(db, ticket.id, status);
  event(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'approved', detail: status });
  return { status };
}

function qaDecide(db, ticket, decision, { note, reviewer, editedBody } = {}) {
  db.prepare(`INSERT INTO cs_reviews (ticket_id, draft_id, role, decision, edited_body, note, reviewer, created_at)
    VALUES (?, ?, 'qa', ?, ?, ?, ?, ?)`)
    .run(ticket.id, latestDraft(db, ticket.id)?.id || null, decision, editedBody || null, note || null, reviewer || null, nowIso());
  setStatus(db, ticket.id, decision === 'approve' ? 'qa_approved' : 'drafted');
  event(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: `qa_${decision}`, detail: note || '' });
}

function holdReason(ticket) {
  if (MONEY_ACTIONS.has(ticket.action_type)) return `Money action (${ticket.action_type}) needs QA`;
  if (ticket.risk && ticket.risk !== 'none') return `Risk: ${ticket.risk}`;
  return 'Random QA sample';
}

export function mountCs(api, db, { random = Math.random, gmailFactory = realGmailAdapter, now = () => Date.now(), checkSendAsImpl, lookupFor, ordersFor, riskOrdersFor, refundClient, reviseModel } = {}) {
  // Working-as role for every CS route (X-CS-Agent). A workflow role, not a security boundary.
  api.use('/cs', (req, _res, next) => {
    req.csActor = resolveActor(db, req);
    next();
  });
  mountMacros(api, db);
  mountContext(api, db, { now, lookupFor, ordersFor });
  mountWorkflow(api, db, { now });
  mountDesk(api, db, { now, lookupFor, refundClient, reviseModel });
  mountDeskV4(api, db, { now, gmailFactory, lookupFor });
  mountDeskV5(api, db, { now, gmailFactory, ordersFor: riskOrdersFor });
  mountBoard(api, db, { now, gmailFactory, random });

  const storeOf = (slug) => getCsStore(db, slug);
  const publicStore = (store) => (store ? {
    store_slug: store.store_slug,
    display_name: storeDisplayName(store),
    locale: store.locale,
    support_email: store.support_email,
    agent_name: store.agent_name,
    currency: store.currency,
    sla_hours: store.sla_hours,
    mailbox_slug: store.mailbox_slug || null,
    claude_drafting: store.claude_drafting ?? 1,
    auto_send_low_risk: store.auto_send_low_risk ?? 0,
    order_check_enabled: store.order_check_enabled ?? 1,
    order_check_high: store.order_check_high ?? 0,
    timezone: store.timezone,
  } : null);
  const withSla = (ticket) => computeSla(ticket, storeOf(ticket.store_slug)?.sla_hours, now());

  api.get('/cs/summary', (_req, res) => {
    const counts = {};
    for (const row of db.prepare('SELECT store_slug, status, COUNT(*) AS n FROM cs_tickets GROUP BY store_slug, status').all()) {
      counts[row.store_slug] = counts[row.store_slug] || {};
      counts[row.store_slug][row.status] = row.n;
      counts._all = counts._all || {};
      counts._all[row.status] = (counts._all[row.status] || 0) + row.n;
    }
    const lastRun = db.prepare('SELECT * FROM cs_runs ORDER BY id DESC LIMIT 1').get() || null;
    const ready = db.prepare(`SELECT COUNT(*) AS n FROM cs_tickets WHERE status IN ('approved', 'qa_approved')`).get().n;
    const needsReview = db.prepare(`SELECT COUNT(*) AS n FROM cs_tickets WHERE status IN ('drafted', 'needs_info')`).get().n;
    const open = db.prepare(`SELECT t.status, t.sla_due_at, t.last_inbound_at, s.sla_hours FROM cs_tickets t LEFT JOIN cs_stores s ON s.store_slug = t.store_slug
      WHERE t.status NOT IN ('sent', 'closed', 'spam')`).all();
    const overdue = open.filter((row) => computeSla({ status: row.status, due_at: row.sla_due_at, last_inbound_at: row.last_inbound_at }, row.sla_hours, now()).state === 'overdue').length;
    const stamp = new Date(now()).toISOString();
    const one = (sql, ...args) => db.prepare(sql).get(...args).n;
    const views = {
      needs_manager: one(`SELECT COUNT(*) AS n FROM cs_tickets t WHERE ${needsManagerSql('t')} AND (t.snoozed_until IS NULL OR t.snoozed_until <= ?)`, stamp),
      snoozed: one(`SELECT COUNT(*) AS n FROM cs_tickets WHERE snoozed_until > ? AND status NOT IN ('sent', 'closed', 'spam')`, stamp),
      scheduled: one(`SELECT COUNT(*) AS n FROM cs_tickets WHERE scheduled_send_at IS NOT NULL AND status IN ('approved', 'qa_approved')`),
      likely_spam: one(`SELECT COUNT(*) AS n FROM cs_tickets WHERE claude_is_spam = 1 AND status NOT IN ('sent', 'closed', 'spam')`),
    };
    res.json({ mock: supportMockEnabled(), counts, last_run: lastRun ? { ...lastRun } : null, ready_to_send: ready, needs_review: needsReview, overdue, views });
  });

  api.get('/cs/tickets', (req, res) => {
    const { store, status, intent, action, q, from, to, assigned, view, snoozed } = req.query;
    const where = [];
    const args = [];
    const stamp = new Date(now()).toISOString();
    if (view === 'snoozed') { where.push(`t.snoozed_until > ? AND t.status NOT IN ('sent', 'closed', 'spam')`); args.push(stamp); }
    else if (snoozed !== 'include') { where.push('(t.snoozed_until IS NULL OR t.snoozed_until <= ?)'); args.push(stamp); }
    if (view === 'needs_manager') where.push(needsManagerSql('t'));
    if (view === 'likely_spam') where.push(`t.claude_is_spam = 1 AND t.status NOT IN ('sent', 'closed', 'spam')`);
    if (view === 'scheduled') where.push(`t.scheduled_send_at IS NOT NULL AND t.status IN ('approved', 'qa_approved')`);
    if (assigned === 'unassigned') where.push('t.assigned_to IS NULL');
    else if (assigned === 'me') { where.push('t.assigned_to = ?'); args.push(req.csActor?.id ?? -1); }
    else if (assigned && Number.isInteger(Number(assigned))) { where.push('t.assigned_to = ?'); args.push(Number(assigned)); }
    if (store) { where.push('t.store_slug = ?'); args.push(store); }
    if (status) {
      const list = String(status).split(',').map((s) => s.trim()).filter(Boolean);
      where.push(`t.status IN (${list.map(() => '?').join(',')})`);
      args.push(...list);
    }
    if (intent) { where.push('t.intent = ?'); args.push(intent); }
    if (action) { where.push('t.action_type = ?'); args.push(action); }
    if (q) {
      where.push('(t.customer_email LIKE ? OR t.customer_name LIKE ? OR t.subject LIKE ? OR t.order_number LIKE ?)');
      const like = `%${q}%`;
      args.push(like, like, like, like);
    }
    if (from) { where.push('t.last_inbound_at >= ?'); args.push(String(from)); }
    if (to) { where.push('t.last_inbound_at <= ?'); args.push(`${to}~`); }
    const rows = db.prepare(`
      SELECT t.*, (SELECT body FROM cs_drafts d WHERE d.ticket_id = t.id ORDER BY d.version DESC LIMIT 1) AS draft_body,
        (SELECT draft_source FROM cs_drafts d WHERE d.ticket_id = t.id ORDER BY d.version DESC LIMIT 1) AS draft_source,
        (SELECT name FROM cs_agents a WHERE a.id = t.assigned_to) AS assignee_name,
        (SELECT 1 FROM cs_events e WHERE e.ticket_id = t.id AND e.kind = 'auto_sent' LIMIT 1) AS auto_sent
      FROM cs_tickets t
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY t.last_inbound_at DESC
      LIMIT 500
    `).all(...args);
    res.json({
      tickets: rows.map((row) => {
        const { draft_body: draftBody, order_facts_json: _facts, ...ticket } = row;
        const lines = String(draftBody || '').split('\n').map((line) => line.trim()).filter(Boolean);
        // Skip a bare greeting line so the preview shows the actual answer.
        const preview = lines.find((line) => !(/^(hi|hello|hey)\b/i.test(line) && line.length < 40)) || lines[0] || '';
        return { ...ticket, draft_preview: preview, sla: withSla(ticket) };
      }),
    });
  });

  api.get('/cs/tickets/:id', (req, res) => {
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    const messages = db.prepare('SELECT * FROM cs_messages WHERE ticket_id = ? ORDER BY id').all(ticket.id).map((row) => ({ ...row }));
    const drafts = db.prepare('SELECT * FROM cs_drafts WHERE ticket_id = ? ORDER BY version DESC').all(ticket.id).map((row) => ({ ...row }));
    const reviews = db.prepare('SELECT * FROM cs_reviews WHERE ticket_id = ? ORDER BY id DESC').all(ticket.id).map((row) => ({ ...row }));
    const notes = db.prepare('SELECT * FROM cs_notes WHERE ticket_id = ? ORDER BY id').all(ticket.id).map((row) => ({ ...row }));
    res.json({
      ticket: { ...ticket, action: safeJson(ticket.action_json), facts: safeJson(ticket.order_facts_json) },
      messages,
      agent: req.csActor?.agent ? { id: req.csActor.agent.id, name: req.csActor.agent.name, role: req.csActor.agent.role } : null,
      draft: drafts[0] || null,
      drafts,
      reviews,
      notes,
      store: publicStore(storeOf(ticket.store_slug)),
      sla: withSla(ticket),
    });
  });

  api.get('/cs/tickets/:id/notes', (req, res) => {
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    res.json({ notes: db.prepare('SELECT * FROM cs_notes WHERE ticket_id = ? ORDER BY id').all(ticket.id).map((row) => ({ ...row })) });
  });

  // Internal notes are never sent anywhere.
  api.post('/cs/tickets/:id/notes', (req, res) => {
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    const body = String(req.body?.body || '').trim();
    if (!body) return res.status(400).json({ error: 'Note is empty.' });
    const id = db.prepare('INSERT INTO cs_notes (ticket_id, author, body, created_at) VALUES (?, ?, ?, ?)')
      .run(ticket.id, req.body?.author ? String(req.body.author).slice(0, 80) : null, body.slice(0, 4000), nowIso()).lastInsertRowid;
    res.json({ note: { ...db.prepare('SELECT * FROM cs_notes WHERE id = ?').get(id) } });
  });

  // One click: approve and send. Money / risk / QA-sample tickets stop at qa_hold
  // and need a second explicit click with qa_confirm:true. Nothing else ever sends.
  api.post('/cs/tickets/:id/approve-send', async (req, res) => {
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    const { edited_body: editedBody, qa_confirm: qaConfirm, reviewer } = req.body || {};
    // VAs handle standard replies; money actions and QA-hold confirmations are manager work.
    if (!isManagerActor(req.csActor) && (MONEY_ACTIONS.has(ticket.action_type) || ticket.status === 'qa_hold')) {
      return res.status(403).json({ error: MANAGER_ERROR });
    }
    if (['new', 'drafted', 'needs_info', 'escalated'].includes(ticket.status)) {
      const result = approveTicket(db, ticket, { editedBody, reviewer, random });
      if (result.error) return res.status(400).json({ error: result.error });
      if (result.status === 'qa_hold') {
        // v4: a manager who already saw the risk note on the desk confirms in the same click.
        if (qaConfirm === true && isManagerActor(req.csActor)) {
          qaDecide(db, getTicket(db, ticket.id), 'approve', { reviewer, editedBody, note: `approve & send (${holdReason(ticket)})` });
        } else {
          return res.json({ status: 'qa_hold', sent: false, reason: holdReason(ticket), ticket: getTicket(db, ticket.id) });
        }
      }
    } else if (ticket.status === 'qa_hold') {
      if (qaConfirm !== true) return res.status(400).json({ error: 'QA confirmation required', status: 'qa_hold', sent: false });
      qaDecide(db, ticket, 'approve', { reviewer, editedBody, note: 'approve & send' });
    } else if (SENDABLE.has(ticket.status)) {
      if (editedBody) {
        db.prepare(`INSERT INTO cs_reviews (ticket_id, draft_id, role, decision, edited_body, note, reviewer, created_at)
          VALUES (?, ?, 'va', 'approve', ?, NULL, ?, ?)`).run(ticket.id, latestDraft(db, ticket.id)?.id || null, editedBody, reviewer || null, nowIso());
      }
    } else {
      return res.status(400).json({ error: `Cannot approve & send from '${ticket.status}'.` });
    }
    clearSchedule(db, ticket.id); // sending now supersedes any send-later
    const covers = Array.isArray(req.body?.covers) ? req.body.covers : null;
    const result = await sendTicket(db, ticket.id, { adapterFor: gmailFactory, covers });
    const fresh = getTicket(db, ticket.id);
    if (result.error) return res.status(502).json({ error: result.error, status: fresh.status, sent: false, ticket: fresh });
    res.json({ status: fresh.status, sent: result.sent, ...(result.warning ? { warning: result.warning } : {}), ticket: fresh });
  });

  // Send later: the same approval as approve-send, without sending. The tick in
  // scheduledSend.js sends it through sendTicket once it is due and still unchanged.
  api.post('/cs/tickets/:id/schedule-send', (req, res) => {
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    const at = Date.parse(String(req.body?.at || ''));
    if (!Number.isFinite(at)) return res.status(400).json({ error: 'at must be an ISO date-time.' });
    if (at <= now()) return res.status(400).json({ error: 'at must be in the future.' });
    if (at > now() + 14 * 86400000) return res.status(400).json({ error: 'Send later is 14 days at most.' });
    if (!isManagerActor(req.csActor) && MONEY_ACTIONS.has(ticket.action_type)) return res.status(403).json({ error: MANAGER_ERROR });
    const { edited_body: editedBody, reviewer } = req.body || {};
    if (['drafted', 'needs_info', 'escalated'].includes(ticket.status)) {
      const result = approveTicket(db, ticket, { editedBody, reviewer, random });
      if (result.error) return res.status(400).json({ error: result.error });
      if (result.status === 'qa_hold') {
        return res.json({ status: 'qa_hold', scheduled: false, reason: holdReason(ticket), ticket: getTicket(db, ticket.id) });
      }
    } else if (ticket.status === 'qa_hold') {
      return res.json({ status: 'qa_hold', scheduled: false, reason: `${holdReason(ticket)}; a manager must confirm QA first`, ticket });
    } else if (SENDABLE.has(ticket.status)) {
      if (editedBody) {
        db.prepare(`INSERT INTO cs_reviews (ticket_id, draft_id, role, decision, edited_body, note, reviewer, created_at)
          VALUES (?, ?, 'va', 'approve', ?, NULL, ?, ?)`).run(ticket.id, latestDraft(db, ticket.id)?.id || null, editedBody, reviewer || null, nowIso());
      }
    } else {
      return res.status(400).json({ error: `Cannot schedule from '${ticket.status}'.` });
    }
    db.prepare('UPDATE cs_tickets SET scheduled_send_at = ?, scheduled_by = ?, scheduled_draft_id = ?, updated_at = ? WHERE id = ?')
      .run(new Date(at).toISOString(), req.csActor?.id ?? null, latestDraft(db, ticket.id)?.id ?? null, nowIso(), ticket.id);
    logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'schedule_set', detail: new Date(at).toISOString(), now: now() });
    const fresh = getTicket(db, ticket.id);
    res.json({ status: fresh.status, scheduled: true, ticket: fresh });
  });

  api.post('/cs/tickets/:id/redraft', async (req, res) => {
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    if (ticket.status === 'sent') return res.status(400).json({ error: 'Already sent.' });
    try {
      const result = await redraftTicket(db, ticket.id, { instruction: String(req.body?.instruction || '').slice(0, 300), now: now() });
      event(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'redrafted', detail: req.body?.instruction || '' });
      res.json({ ticket: result.ticket, draft: latestDraft(db, ticket.id) });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  // Ask Claude (not Gemini) to draft this ticket. Queues only; never sends anything.
  api.post('/cs/tickets/:id/queue-claude', (req, res) => {
    try {
      const ticket = queueForClaudeManually(db, req.params.id, { instruction: req.body?.instruction, now: now() });
      res.json({ ticket });
    } catch (error) {
      sendQueueError(res, error);
    }
  });

  // Claude queue over REST (admin-gated). The MCP tools call the same functions.
  api.get('/cs/claude-queue/status', (_req, res) => res.json(claudeQueueStatus(db, { now: now() })));

  api.get('/cs/claude-queue', async (req, res) => {
    res.json(await listPendingForAgent(db, { store: req.query.store ? String(req.query.store) : undefined, limit: req.query.limit, now: now(), lookupFor }));
  });

  api.post('/cs/claude-queue/:ticketId/draft', async (req, res) => {
    try {
      const result = submitClaudeDraft(db, req.params.ticketId, req.body || {}, { now: now() });
      const auto = await maybeAutoSend(db, result.ticket_id, { now: now(), adapterFor: gmailFactory }).catch(() => null); // off by default per store
      res.json(auto?.sent ? { ...result, auto_sent: true, sent: true } : result);
    } catch (error) {
      sendQueueError(res, error);
    }
  });

  // Manual re-route inside the same mailbox when the router guessed wrong.
  api.post('/cs/tickets/:id/move', async (req, res) => {
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    if (ticket.status === 'sent') return res.status(400).json({ error: 'Already sent.' });
    const target = storeOf(String(req.body?.store_slug || ''));
    const current = storeOf(ticket.store_slug);
    if (!target) return res.status(400).json({ error: 'Unknown store.' });
    if (mailboxSlugFor(target) !== mailboxSlugFor(current)) return res.status(400).json({ error: 'That store is on a different mailbox.' });
    if (target.store_slug === ticket.store_slug) return res.json({ ticket });
    if (db.prepare('SELECT 1 FROM cs_tickets WHERE store_slug = ? AND gmail_thread_id = ?').get(target.store_slug, ticket.gmail_thread_id)) {
      return res.status(409).json({ error: `${storeDisplayName(target)} already has this thread.` });
    }
    try {
      db.prepare(`UPDATE cs_tickets SET store_slug = ?, routed_by = 'manual', updated_at = ? WHERE id = ?`).run(target.store_slug, nowIso(), ticket.id);
      event(db, { ticketId: ticket.id, storeSlug: target.store_slug, kind: 'moved', detail: `${ticket.store_slug} -> ${target.store_slug}` });
      const result = await redraftTicket(db, ticket.id, { store: target, refetch: true, lookup: lookupFor ? lookupFor(target.store_slug) : undefined, now: now() });
      res.json({ ticket: result.ticket, draft: latestDraft(db, ticket.id) });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  api.post('/cs/tickets/:id/approve', (req, res) => {
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    if (!['drafted', 'needs_info', 'escalated', 'qa_hold'].includes(ticket.status)) {
      return res.status(400).json({ error: `Cannot approve a ticket in '${ticket.status}'.` });
    }
    if (!isManagerActor(req.csActor) && (MONEY_ACTIONS.has(ticket.action_type) || ticket.status === 'qa_hold')) {
      return res.status(403).json({ error: MANAGER_ERROR });
    }
    const result = approveTicket(db, ticket, { editedBody: req.body?.edited_body, reviewer: req.body?.reviewer, random });
    if (result.error) return res.status(400).json({ error: result.error });
    res.json({ ticket: getTicket(db, ticket.id) });
  });

  api.post('/cs/tickets/:id/reject', (req, res) => {
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    const escalate = Boolean(req.body?.escalate);
    db.prepare(`INSERT INTO cs_reviews (ticket_id, draft_id, role, decision, note, reviewer, created_at)
      VALUES (?, ?, 'va', 'reject', ?, ?, ?)`)
      .run(ticket.id, latestDraft(db, ticket.id)?.id || null, req.body?.note || null, req.body?.reviewer || null, nowIso());
    setStatus(db, ticket.id, escalate ? 'escalated' : 'drafted');
    event(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'rejected', detail: req.body?.note || '' });
    res.json({ ticket: getTicket(db, ticket.id) });
  });

  api.post('/cs/tickets/:id/spam', (req, res) => {
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    db.prepare(`UPDATE cs_tickets SET status = 'spam', spam_reason = ?, updated_at = ? WHERE id = ?`)
      .run(req.body?.reason || 'marked by reviewer', nowIso(), ticket.id);
    event(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'spam' });
    settleCovered(db, ticket, { status: 'spam', now: now() });
    res.json({ ticket: getTicket(db, ticket.id) });
  });

  api.post('/cs/tickets/bulk-approve', (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isFinite) : [];
    const results = [];
    for (const id of ids) {
      const ticket = getTicket(db, id);
      if (!ticket || !['drafted', 'needs_info'].includes(ticket.status)) {
        results.push({ id, skipped: ticket ? ticket.status : 'missing' });
        continue;
      }
      if (!isManagerActor(req.csActor) && MONEY_ACTIONS.has(ticket.action_type)) {
        results.push({ id, skipped: 'manager_required', error: MANAGER_ERROR });
        continue;
      }
      const result = approveTicket(db, ticket, { reviewer: req.body?.reviewer, random });
      results.push({ id, status: result.status || null, error: result.error });
    }
    res.json({ results });
  });

  api.post('/cs/tickets/bulk-send', async (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isFinite) : [];
    const results = [];
    for (const id of ids) {
      const ticket = getTicket(db, id);
      if (ticket && !isManagerActor(req.csActor) && MONEY_ACTIONS.has(ticket.action_type)) {
        results.push({ id, error: MANAGER_ERROR });
        continue;
      }
      if (ticket) clearSchedule(db, ticket.id);
      results.push(await sendTicket(db, id, { adapterFor: gmailFactory }));
    }
    res.json({ results });
  });

  // v5: send many safe drafts in one click (the person picked them). Only drafts with no
  // money, no risk and no manager flag; a QA sample hold is confirmed by a manager's click.
  api.post('/cs/tickets/bulk-approve-send', async (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isFinite).slice(0, 200) : [];
    const manager = isManagerActor(req.csActor);
    const results = [];
    for (const id of ids) {
      const ticket = getTicket(db, id);
      if (!ticket) { results.push({ id, skipped: 'missing' }); continue; }
      if (!['drafted', 'needs_info'].includes(ticket.status)) { results.push({ id, skipped: ticket.status }); continue; }
      const raw = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(id);
      if (MONEY_ACTIONS.has(ticket.action_type) || (ticket.risk && !['none', 'vip'].includes(ticket.risk)) || ticket.needs_manager
        || hasManagerFlag(raw, getCsStore(db, raw.store_slug), now())) {
        results.push({ id, skipped: 'needs a look (money or risk)' });
        continue;
      }
      const qaReview = reviewFor(db, id, latestDraft(db, id)?.id);
      if (qaReview && (qaReview.verdict === 'hold' || (qaReview.verdict === 'ask' && !qaReview.answer))) {
        results.push({ id, skipped: `QA ${qaReview.verdict}: needs a look` });
        continue;
      }
      const result = approveTicket(db, ticket, { reviewer: req.body?.reviewer, random });
      if (result.error) { results.push({ id, error: result.error }); continue; }
      if (result.status === 'qa_hold') {
        if (!manager) { results.push({ id, held: 'QA sample: a manager sends it' }); continue; }
        qaDecide(db, getTicket(db, id), 'approve', { reviewer: req.body?.reviewer, note: 'bulk send (QA sample)' });
      }
      clearSchedule(db, id);
      results.push(await sendTicket(db, id, { adapterFor: gmailFactory }));
    }
    const sent = results.filter((r) => r.sent).length;
    event(db, { kind: 'bulk_send', detail: `${sent}/${ids.length}` });
    res.json({ results, sent });
  });

  api.post('/cs/tickets/:id/qa', (req, res) => {
    if (denyVa(req, res)) return;
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    if (ticket.status !== 'qa_hold') return res.status(400).json({ error: `Ticket is not in QA hold ('${ticket.status}').` });
    const decision = req.body?.decision;
    if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: "decision must be 'approve' or 'reject'." });
    qaDecide(db, ticket, decision, { note: req.body?.note, reviewer: req.body?.reviewer });
    res.json({ ticket: getTicket(db, ticket.id) });
  });

  api.post('/cs/run', async (req, res) => {
    const slug = (req.body?.store_slug || '').trim();
    // days: one-off backfill window (1-30). Default is the normal 7-day check.
    const days = Math.min(30, Math.max(0, Math.floor(Number(req.body?.days) || 0)));
    const options = days ? { newerThanDays: days } : {};
    try {
      const result = slug ? await runStore(db, slug, options) : await runAllStores(db, options);
      res.json({ result });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  api.get('/cs/runs', (_req, res) => {
    const rows = db.prepare('SELECT * FROM cs_runs ORDER BY id DESC LIMIT 30').all().map((row) => ({ ...row }));
    res.json({ runs: rows, running: [...new Map(listCsStores(db).map((s) => runningRun(db, s.store_slug)).filter(Boolean).map((r) => [r.id, r])).values()] });
  });

  async function sendAsFor(mailbox, members) {
    const account = gmailAccount(db, mailbox);
    const unknown = (error) => ({ ok: false, error: error || null, addresses: members.map((m) => ({ store_slug: m.store_slug, email: m.support_email || '', status: 'unknown' })) });
    if (!checkSendAsImpl && (supportMockEnabled() || !account?.refresh_token_enc)) return unknown(null);
    let hit = sendAsCache.get(mailbox);
    if (!hit || Date.now() - hit.at > SEND_AS_TTL) {
      const result = await (checkSendAsImpl || checkSendAs)(db, mailbox);
      hit = { at: Date.now(), result };
      sendAsCache.set(mailbox, hit);
    }
    const { result } = hit;
    if (!result.ok) return unknown(result.error);
    const verified = new Set([...(result.aliases || []).filter((a) => a.verified).map((a) => String(a.email).toLowerCase()), String(account?.email || '').toLowerCase()].filter(Boolean));
    return {
      ok: true,
      error: null,
      addresses: members.map((m) => ({
        store_slug: m.store_slug,
        email: m.support_email || '',
        status: m.support_email && verified.has(String(m.support_email).toLowerCase()) ? 'verified' : 'missing',
      })),
    };
  }

  api.get('/cs/stores', async (_req, res) => {
    const stores = listCsStores(db);
    const mailboxSlugs = [...new Set(stores.map((store) => mailboxSlugFor(store)))];
    const mailboxes = [];
    for (const slug of mailboxSlugs) {
      const members = stores.filter((store) => mailboxSlugFor(store) === slug);
      mailboxes.push({
        mailbox_slug: slug,
        gmail: publicGmail(gmailAccount(db, slug)),
        stores: members.map((m) => m.store_slug),
        send_as: await sendAsFor(slug, members),
      });
    }
    const taken = new Set(stores.map((store) => store.store_slug));
    const availableStores = db.prepare('SELECT slug, name, market, currency FROM stores ORDER BY slug').all()
      .filter((row) => !taken.has(row.slug)).map((row) => ({ slug: row.slug, name: row.name, market: row.market, currency: row.currency }));
    res.json({
      gmail_client_set: gmailClientConfigured(),
      mock: supportMockEnabled(),
      stores: stores.map((store) => ({ ...store, gmail: publicGmail(gmailAccount(db, store.store_slug)), refund_url_hint: refundUrlHint(db, store) })),
      mailboxes,
      available_stores: availableStores,
    });
  });

  // Future stores (urban-parker.com, avagreene.com ...) join as aliases with no code change.
  api.post('/cs/stores', (req, res) => {
    const body = req.body || {};
    const slug = String(body.store_slug || '').trim();
    const main = db.prepare('SELECT slug, name, market, currency FROM stores WHERE slug = ?').get(slug);
    if (!slug || !main) return res.status(400).json({ error: 'Unknown store: add it under Store Settings first.' });
    if (getCsStore(db, slug)) return res.status(409).json({ error: 'Support is already set up for this store.' });
    const check = validateStoreFields(body, slug);
    if (check.error) return res.status(400).json({ error: check.error });
    const displayName = String(body.display_name || main.name || slug).trim();
    const agent = pickAgentName(random);
    const stamp = nowIso();
    db.prepare(`INSERT INTO cs_stores (store_slug, agent_name, signature, support_email, return_address, refund_policy_url, ships_from_statement,
        currency, jurisdiction, display_name, locale, mailbox_slug, va_refund_max_pct, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`)
      .run(
        slug, agent, defaultSignature(agent, displayName), body.support_email ? String(body.support_email).trim() : null,
        body.return_address || null, body.refund_policy_url || null, shipsFrom(displayName),
        String(body.currency || main.currency || 'USD').toUpperCase(), String(body.jurisdiction || 'US').toUpperCase(),
        displayName, body.locale || 'en-US', body.mailbox_slug ? String(body.mailbox_slug) : null, stamp, stamp,
      );
    res.json({ store: getCsStore(db, slug) });
  });

  function validateStoreFields(body, slug) {
    if (body.locale !== undefined && !LOCALES.has(body.locale)) return { error: `locale must be one of ${[...LOCALES].join(', ')}.` };
    if (body.mailbox_slug) {
      const owner = storeOf(String(body.mailbox_slug));
      if (!owner || body.mailbox_slug === slug) return { error: 'mailbox_slug must be another existing support store.' };
      if (owner.mailbox_slug) return { error: 'That store is itself an alias; pick the mailbox owner.' };
      if (slug && db.prepare('SELECT 1 FROM cs_stores WHERE mailbox_slug = ?').get(slug)) return { error: 'This store owns a mailbox that others use; move them first.' };
    }
    if (body.sla_hours !== undefined && !(Number(body.sla_hours) > 0)) return { error: 'sla_hours must be a positive number.' };
    return {};
  }

  api.put('/cs/stores/:slug', (req, res) => {
    const store = getCsStore(db, req.params.slug);
    if (!store) return res.status(404).json({ error: 'Unknown store.' });
    const body = req.body || {};
    const check = validateStoreFields(body, store.store_slug);
    if (check.error) return res.status(400).json({ error: check.error });
    if (body.auto_send_low_risk !== undefined && (body.auto_send_low_risk ? 1 : 0) !== (store.auto_send_low_risk ? 1 : 0) && denyVa(req, res)) return;
    for (const key of ['order_check_enabled', 'order_check_high']) {
      if (body[key] !== undefined && (body[key] ? 1 : 0) !== (store[key] ? 1 : 0) && denyVa(req, res)) return;
    }
    if (body.va_refund_max_pct !== undefined && Number(body.va_refund_max_pct) !== Number(store.va_refund_max_pct) && denyVa(req, res)) return;
    if (body.drafting_source !== undefined && body.drafting_source !== null && body.drafting_source !== '' && !DRAFTING_SOURCES.includes(body.drafting_source)) {
      return res.status(400).json({ error: `drafting_source must be one of ${DRAFTING_SOURCES.join(', ')} or empty.` });
    }
    const sets = [];
    const args = [];
    for (const field of EDITABLE_STORE_FIELDS) {
      if (body[field] === undefined) continue; // unknown / missing keys are ignored
      sets.push(`${field} = ?`);
      let value = body[field];
      if (['enabled', 'claude_drafting', 'auto_send_low_risk', 'order_check_enabled', 'order_check_high', 'pushback_first'].includes(field)) value = value ? 1 : 0;
      else if (field === 'mailbox_slug' || field === 'drafting_source' || field === 'supplier_contact') value = value ? String(value) : null;
      else if (field === 'supplier_whatsapp') value = String(value || '').replace(/[^\d+]/g, '').slice(0, 20) || null;
      else if (field === 'va_refund_max_pct') value = Math.min(100, Math.max(0, Math.round(Number(value) || 0)));
      else if (field === 'sla_hours') value = Math.round(Number(value));
      args.push(value);
    }
    if (sets.length) {
      db.prepare(`UPDATE cs_stores SET ${sets.join(', ')}, updated_at = ? WHERE store_slug = ?`)
        .run(...args, nowIso(), store.store_slug);
      logStoreDiff(db, store, getCsStore(db, store.store_slug), { actor: req.csActor?.agent?.name || 'admin', source: 'desk', now: now() });
    }
    res.json({ store: getCsStore(db, store.store_slug) });
  });

  api.post('/cs/stores/:slug/pick-name', (req, res) => {
    const store = getCsStore(db, req.params.slug);
    if (!store) return res.status(404).json({ error: 'Unknown store.' });
    let name = pickAgentName(random);
    if (name === store.agent_name) name = pickAgentName(random);
    const signature = store.signature?.includes(store.agent_name)
      ? store.signature.replace(store.agent_name, name)
      : store.signature;
    db.prepare('UPDATE cs_stores SET agent_name = ?, signature = ?, updated_at = ? WHERE store_slug = ?')
      .run(name, signature, nowIso(), store.store_slug);
    res.json({ store: getCsStore(db, store.store_slug) });
  });

  api.get('/cs/gmail/start', (req, res) => {
    if (!gmailClientConfigured()) return res.status(400).json({ error: 'Set GMAIL_OAUTH_CLIENT_ID and GMAIL_OAUTH_CLIENT_SECRET first.' });
    const store = getCsStore(db, String(req.query.store || ''));
    if (!store) return res.status(404).json({ error: 'Unknown store.' });
    if (store.mailbox_slug) {
      const owner = storeOf(store.mailbox_slug);
      return res.status(400).json({ error: `Connect Gmail on ${owner ? storeDisplayName(owner) : store.mailbox_slug}; this store is an alias on that mailbox.` });
    }
    res.json({ url: gmailAuthUrl(store.store_slug, callbackUri(req)) });
  });
}

function sendQueueError(res, error) {
  if (error instanceof ClaudeQueueError) return res.status(error.status).json({ error: error.message });
  return res.status(500).json({ error: error.message });
}

function callbackUri(req) {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  return `${proto}://${req.headers.host}/api/cs/gmail/callback`;
}

function publicGmail(account) {
  if (!account) return { connected: false };
  return {
    connected: Boolean(account.refresh_token_enc),
    email: account.email || null,
    connected_at: account.connected_at || null,
    last_error: account.last_error || null,
  };
}

function safeJson(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

// Registered on the plain app (not the admin router): Google redirects the
// user's browser here, which carries no admin header. The signed state is the
// proof the flow started from our Settings page.
export function csGmailCallback(db) {
  return async (req, res) => {
    const state = openOauthState(String(req.query.state || ''));
    if (!state) return res.status(400).send('Invalid or expired OAuth state.');
    const code = String(req.query.code || '');
    if (!code) return res.redirect('/#support-settings');
    try {
      const tokens = await exchangeCode(code, callbackUri(req));
      let email = null;
      try {
        const profile = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
          headers: { Authorization: `Bearer ${tokens.access_token}` },
          signal: AbortSignal.timeout(10000),
        }).then((r) => (r.ok ? r.json() : null));
        email = profile?.emailAddress || null;
      } catch {
        // Profile lookup is cosmetic; the tokens still work without it.
      }
      saveGmailTokens(db, state.store, { email, ...tokens });
      event(db, { storeSlug: state.store, kind: 'gmail_connected', detail: email || '' });
    } catch (error) {
      event(db, { storeSlug: state.store, kind: 'gmail_error', detail: error.message });
    }
    res.redirect('/#support-settings');
  };
}
