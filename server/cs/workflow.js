// R91 team workflow: agents, assignment, manager queue, snooze, send-later cancel,
// not-spam and the QA metrics. Nothing here sends mail. The send-later tick lives in
// scheduledSend.js and always goes through sendTicket.
import { snoozeCovered } from './person.js';
import { listCsStores, storeDisplayName } from './schema.js';
import { SENDABLE } from './send.js';

export const MONEY_ACTIONS = new Set(['offer_partial_refund_30', 'offer_partial_refund_50', 'issue_refund', 'cancel_order']);
const ROLES = new Set(['va', 'manager']);
const OPEN_EXCLUDED = ['sent', 'closed', 'spam'];
const DAY = 86400000;
export const MANAGER_ERROR = 'Manager approval required.';

const iso = (ms) => new Date(ms).toISOString();

export function logEvent(db, { ticketId = null, storeSlug = null, kind, detail = '', now = Date.now() }) {
  db.prepare('INSERT INTO cs_events (ticket_id, store_slug, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(ticketId, storeSlug, kind, String(detail).slice(0, 500), iso(now));
}

function getTicket(db, id) {
  const row = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(Number(id));
  return row ? { ...row } : null;
}

// ---- Working-as actor -------------------------------------------------------
// X-CS-Agent: <id> picks a workflow role. Missing, unknown or inactive ids act as admin.
// This is not a security boundary: everyone shares the admin password.
export function resolveActor(db, req) {
  const raw = String(req.headers?.['x-cs-agent'] ?? '').trim();
  const id = Number(raw);
  if (raw && Number.isInteger(id) && id > 0) {
    const agent = db.prepare('SELECT * FROM cs_agents WHERE id = ? AND active = 1').get(id);
    if (agent) return { role: agent.role, agent: { ...agent }, id: agent.id };
  }
  return { role: 'admin', agent: null, id: null };
}

export const isManagerActor = (actor) => actor?.role !== 'va';

// Sends a 403 and returns true when the actor is a VA.
export function denyVa(req, res) {
  if (isManagerActor(req.csActor)) return false;
  res.status(403).json({ error: MANAGER_ERROR });
  return true;
}

export function needsManagerSql(alias = 't') {
  return `(${alias}.status NOT IN ('sent', 'closed', 'spam') AND ${alias}.manager_resolved_at IS NULL AND (
    ${alias}.needs_manager = 1 OR ${alias}.manager_escalated = 1 OR ${alias}.status = 'escalated'
    OR ${alias}.action_type IN ('escalate_dispute', 'escalate_abuse', 'escalate_other') OR ${alias}.intent = 'DISPUTE'))`;
}

export function clearSchedule(db, ticketId) {
  db.prepare('UPDATE cs_tickets SET scheduled_send_at = NULL, scheduled_by = NULL, scheduled_draft_id = NULL WHERE id = ?').run(ticketId);
}

// Called when a new customer message lands on an existing ticket (run.js).
export function onCustomerReply(db, ticket, { now = Date.now() } = {}) {
  if (!ticket) return;
  const row = getTicket(db, ticket.id);
  if (!row) return;
  if (row.snoozed_until) {
    db.prepare('UPDATE cs_tickets SET snoozed_until = NULL, snoozed_by = NULL WHERE id = ?').run(row.id);
    logEvent(db, { ticketId: row.id, storeSlug: row.store_slug, kind: 'unsnoozed_reply', now });
  }
  if (row.scheduled_send_at) {
    clearSchedule(db, row.id);
    logEvent(db, { ticketId: row.id, storeSlug: row.store_slug, kind: 'schedule_dropped', detail: 'customer replied', now });
  }
  if (row.manager_resolved_at) {
    db.prepare('UPDATE cs_tickets SET manager_resolved_at = NULL WHERE id = ?').run(row.id);
  }
}

function agentRow(row) {
  return { id: row.id, name: row.name, handle: row.handle || null, role: row.role, active: row.active ? 1 : 0, created_at: row.created_at, updated_at: row.updated_at };
}

export function mountWorkflow(api, db, { now = () => Date.now() } = {}) {
  const store = (slug) => db.prepare('SELECT * FROM cs_stores WHERE store_slug = ?').get(slug);

  // ---- Agents ---------------------------------------------------------------
  api.get('/cs/agents', (_req, res) => {
    const rows = db.prepare('SELECT * FROM cs_agents ORDER BY active DESC, name COLLATE NOCASE, id').all();
    res.json({ agents: rows.map(agentRow) });
  });

  api.post('/cs/agents', (req, res) => {
    if (denyVa(req, res)) return;
    const body = req.body || {};
    const name = String(body.name || '').trim().slice(0, 80);
    if (!name) return res.status(400).json({ error: 'Name is required.' });
    if (!ROLES.has(body.role)) return res.status(400).json({ error: "role must be 'va' or 'manager'." });
    const stamp = iso(now());
    const id = db.prepare('INSERT INTO cs_agents (name, handle, role, active, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
      .run(name, body.handle ? String(body.handle).trim().slice(0, 80) : null, body.role, stamp, stamp).lastInsertRowid;
    res.json({ agent: agentRow(db.prepare('SELECT * FROM cs_agents WHERE id = ?').get(id)) });
  });

  api.put('/cs/agents/:id', (req, res) => {
    if (denyVa(req, res)) return;
    const row = db.prepare('SELECT * FROM cs_agents WHERE id = ?').get(Number(req.params.id));
    if (!row) return res.status(404).json({ error: 'Agent not found.' });
    const body = req.body || {};
    const next = { ...row };
    if (body.name !== undefined) {
      next.name = String(body.name).trim().slice(0, 80);
      if (!next.name) return res.status(400).json({ error: 'Name is required.' });
    }
    if (body.handle !== undefined) next.handle = body.handle ? String(body.handle).trim().slice(0, 80) : null;
    if (body.role !== undefined) {
      if (!ROLES.has(body.role)) return res.status(400).json({ error: "role must be 'va' or 'manager'." });
      next.role = body.role;
    }
    if (body.active !== undefined) next.active = body.active ? 1 : 0;
    db.prepare('UPDATE cs_agents SET name = ?, handle = ?, role = ?, active = ?, updated_at = ? WHERE id = ?')
      .run(next.name, next.handle, next.role, next.active, iso(now()), row.id);
    res.json({ agent: agentRow(db.prepare('SELECT * FROM cs_agents WHERE id = ?').get(row.id)) });
  });

  // ---- Assignment -----------------------------------------------------------
  api.post('/cs/tickets/:id/assign', (req, res) => {
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    const raw = req.body?.agent_id;
    let agentId = null;
    if (raw !== null && raw !== undefined && raw !== '') {
      agentId = Number(raw);
      if (!db.prepare('SELECT 1 FROM cs_agents WHERE id = ? AND active = 1').get(agentId)) return res.status(400).json({ error: 'Unknown or inactive agent.' });
    }
    db.prepare('UPDATE cs_tickets SET assigned_to = ?, assigned_at = ?, updated_at = ? WHERE id = ?')
      .run(agentId, agentId ? iso(now()) : null, iso(now()), ticket.id);
    logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'assigned', detail: agentId ? `agent ${agentId}` : 'unassigned', now: now() });
    res.json({ ticket: getTicket(db, ticket.id) });
  });

  // ---- Manager queue --------------------------------------------------------
  api.post('/cs/tickets/:id/escalate-manager', (req, res) => {
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'A reason is required.' });
    if (reason.length > 300) return res.status(400).json({ error: 'Reason is 300 characters at most.' });
    if (['sent', 'spam'].includes(ticket.status)) return res.status(400).json({ error: `Cannot escalate a ticket in '${ticket.status}'.` });
    db.prepare(`UPDATE cs_tickets SET manager_escalated = 1, manager_escalated_by = ?, manager_reason = ?, manager_resolved_at = NULL,
        status = 'escalated', updated_at = ? WHERE id = ?`).run(req.csActor?.id ?? null, reason, iso(now()), ticket.id);
    clearSchedule(db, ticket.id);
    logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'escalated_manager', detail: reason, now: now() });
    res.json({ ticket: getTicket(db, ticket.id) });
  });

  api.post('/cs/tickets/:id/resolve-manager', (req, res) => {
    if (denyVa(req, res)) return;
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    db.prepare(`UPDATE cs_tickets SET needs_manager = 0, manager_escalated = 0, manager_resolved_at = ?,
        status = CASE WHEN status = 'escalated' THEN 'drafted' ELSE status END, updated_at = ? WHERE id = ?`)
      .run(iso(now()), iso(now()), ticket.id);
    logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'manager_resolved', now: now() });
    res.json({ ticket: getTicket(db, ticket.id) });
  });

  // ---- Snooze ---------------------------------------------------------------
  api.post('/cs/tickets/:id/snooze', (req, res) => {
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    const until = Date.parse(String(req.body?.until || ''));
    if (!Number.isFinite(until)) return res.status(400).json({ error: 'until must be an ISO date-time.' });
    if (until <= now()) return res.status(400).json({ error: 'until must be in the future.' });
    if (until > now() + 30 * DAY) return res.status(400).json({ error: 'Snooze is 30 days at most.' });
    db.prepare('UPDATE cs_tickets SET snoozed_until = ?, snoozed_by = ?, updated_at = ? WHERE id = ?')
      .run(iso(until), req.csActor?.id ?? null, iso(now()), ticket.id);
    logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'snoozed', detail: iso(until), now: now() });
    snoozeCovered(db, ticket, iso(until), { by: req.csActor?.id ?? null, now: now() });
    res.json({ ticket: getTicket(db, ticket.id) });
  });

  api.post('/cs/tickets/:id/unsnooze', (req, res) => {
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    db.prepare('UPDATE cs_tickets SET snoozed_until = NULL, snoozed_by = NULL, updated_at = ? WHERE id = ?').run(iso(now()), ticket.id);
    logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'unsnoozed', now: now() });
    snoozeCovered(db, ticket, null, { now: now() });
    res.json({ ticket: getTicket(db, ticket.id) });
  });

  // ---- Send-later cancel (scheduling itself is in routes.js, next to approve-send) ----
  api.post('/cs/tickets/:id/cancel-schedule', (req, res) => {
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    clearSchedule(db, ticket.id);
    logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'schedule_cancelled', now: now() });
    res.json({ ticket: getTicket(db, ticket.id) });
  });

  // ---- Likely spam ----------------------------------------------------------
  api.post('/cs/tickets/:id/not-spam', (req, res) => {
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    db.prepare('UPDATE cs_tickets SET claude_is_spam = 0, updated_at = ? WHERE id = ?').run(iso(now()), ticket.id);
    logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'not_spam', now: now() });
    res.json({ ticket: getTicket(db, ticket.id) });
  });

  // ---- QA metrics (read-only) -----------------------------------------------
  api.get('/cs/qa-metrics', (req, res) => {
    const days = Math.min(90, Math.max(1, Math.floor(Number(req.query.days)) || 7));
    const until = now();
    const since = until - days * DAY;
    const slug = req.query.store ? String(req.query.store) : '';
    if (slug && !store(slug)) return res.status(404).json({ error: 'Unknown store.' });
    const stores = listCsStores(db).filter((s) => !slug || s.store_slug === slug);
    res.json({
      days,
      since: iso(since),
      stores: stores.map((s) => ({ store_slug: s.store_slug, display_name: storeDisplayName(s), ...computeQaMetrics(db, { since: iso(since), until: iso(until), store: s.store_slug }) })),
      total: computeQaMetrics(db, { since: iso(since), until: iso(until), store: slug || null }),
    });
  });
}

const median = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const rate = (n, d) => (d ? Math.round((n / d) * 1000) / 1000 : null);
const norm = (text) => String(text || '').replace(/\s+/g, ' ').trim();

export function computeQaMetrics(db, { since, until, store = null }) {
  const sc = store ? 'AND t.store_slug = ?' : '';
  const sa = store ? [store] : [];
  const sends = db.prepare(`SELECT e.ticket_id, e.created_at, t.sla_due_at FROM cs_events e JOIN cs_tickets t ON t.id = e.ticket_id
    WHERE e.kind IN ('sent', 'sent_mock') AND e.created_at >= ? AND e.created_at <= ? ${sc} ORDER BY e.id`).all(since, until, ...sa);
  const handled = new Set(sends.map((row) => row.ticket_id));

  const firstIn = db.prepare(`SELECT MIN(COALESCE(sent_at, created_at)) AS at FROM cs_messages WHERE ticket_id = ? AND direction = 'in'`);
  const firstOut = db.prepare(`SELECT MIN(COALESCE(sent_at, created_at)) AS at FROM cs_messages WHERE ticket_id = ? AND direction = 'out'`);
  const minutes = [];
  let slaTotal = 0;
  let slaHit = 0;
  for (const id of handled) {
    const inAt = Date.parse(firstIn.get(id)?.at);
    const outAt = Date.parse(firstOut.get(id)?.at);
    if (!Number.isFinite(inAt) || !Number.isFinite(outAt) || outAt < inAt) continue;
    minutes.push(Math.round(((outAt - inAt) / 60000) * 10) / 10);
    const due = Date.parse(sends.find((row) => row.ticket_id === id)?.sla_due_at);
    if (Number.isFinite(due)) {
      slaTotal += 1;
      if (outAt <= due) slaHit += 1;
    }
  }

  // Edit rate: the outbound body recorded at each send against the draft it was sent from.
  const lastOut = db.prepare(`SELECT body_text FROM cs_messages WHERE ticket_id = ? AND direction = 'out' AND created_at <= ? ORDER BY id DESC LIMIT 1`);
  const draftAt = db.prepare(`SELECT body, draft_source FROM cs_drafts WHERE ticket_id = ? AND created_at <= ? ORDER BY version DESC LIMIT 1`);
  const draftAny = db.prepare('SELECT body, draft_source FROM cs_drafts WHERE ticket_id = ? ORDER BY version DESC LIMIT 1');
  const bySource = {};
  let edited = 0;
  let compared = 0;
  for (const send of sends) {
    const out = lastOut.get(send.ticket_id, send.created_at);
    const draft = draftAt.get(send.ticket_id, send.created_at) || draftAny.get(send.ticket_id);
    if (!out || !draft) continue;
    const source = draft.draft_source || 'gemini';
    const bucket = bySource[source] || (bySource[source] = { sent: 0, edited: 0, rate: null });
    const changed = norm(out.body_text) !== norm(draft.body);
    bucket.sent += 1;
    compared += 1;
    if (changed) { bucket.edited += 1; edited += 1; }
  }
  for (const bucket of Object.values(bySource)) bucket.rate = rate(bucket.edited, bucket.sent);

  const received = db.prepare(`SELECT t.id FROM cs_tickets t WHERE t.created_at >= ? AND t.created_at <= ? ${sc}`).all(since, until, ...sa).map((r) => r.id);
  const escalatedEvents = new Set(db.prepare(`SELECT DISTINCT e.ticket_id FROM cs_events e WHERE e.kind = 'escalated_manager' AND e.created_at >= ? AND e.created_at <= ?`).all(since, until).map((r) => r.ticket_id));
  let escalated = 0;
  if (received.length) {
    const status = db.prepare(`SELECT status, manager_escalated FROM cs_tickets WHERE id = ?`);
    for (const id of received) {
      const row = status.get(id);
      if (row.status === 'escalated' || row.manager_escalated === 1 || escalatedEvents.has(id)) escalated += 1;
    }
  }

  const warned = db.prepare(`SELECT d.qa_reasons FROM cs_drafts d JOIN cs_tickets t ON t.id = d.ticket_id
    WHERE d.qa_ok = 0 AND d.created_at >= ? AND d.created_at <= ? ${sc}`).all(since, until, ...sa);
  const reasons = {};
  for (const row of warned) {
    for (const reason of String(row.qa_reasons || 'unspecified').split(';').map((r) => r.trim()).filter(Boolean)) reasons[reason] = (reasons[reason] || 0) + 1;
  }

  const kindCount = (kind) => db.prepare(`SELECT COUNT(*) AS n FROM cs_events e JOIN cs_tickets t ON t.id = e.ticket_id
    WHERE e.kind = ? AND e.created_at >= ? AND e.created_at <= ? ${sc}`).get(kind, since, until, ...sa).n;

  return {
    tickets_handled: handled.size,
    median_first_response_minutes: median(minutes),
    sla_hit_rate: rate(slaHit, slaTotal),
    draft_edit_rate: { overall: rate(edited, compared), by_source: bySource },
    escalation_rate: rate(escalated, received.length),
    tickets_received: received.length,
    tickets_escalated: escalated,
    qa_warnings: { count: warned.length, by_reason: reasons },
    auto_sent: kindCount('auto_sent'),
    scheduled_sent: kindCount('scheduled_sent'),
  };
}

export { SENDABLE, OPEN_EXCLUDED };
