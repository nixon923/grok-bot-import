// Support queue API. Everything mounts on the admin-gated router except the
// Gmail OAuth callback (Google redirects a plain browser there), which app.js
// registers via csGmailCallback. No route here ever sends mail except
// bulk-send, and bulk-send only touches approved / qa_approved tickets.
import { exchangeCode, gmailAccount, gmailAuthUrl, gmailClientConfigured, openOauthState, realGmailAdapter, saveGmailTokens } from './gmail.js';
import { pickAgentName } from './names.js';
import { supportMockEnabled } from './mock.js';
import { runAllStores, runStore, runningRun } from './run.js';
import { getCsStore, listCsStores } from './schema.js';

const MONEY_ACTIONS = new Set(['offer_partial_refund_30', 'offer_partial_refund_50', 'issue_refund', 'cancel_order']);
const SENDABLE = new Set(['approved', 'qa_approved']);

const EDITABLE_STORE_FIELDS = [
  'enabled', 'agent_name', 'signature', 'support_email', 'return_address', 'refund_policy_url',
  'ships_from_statement', 'currency', 'jurisdiction', 'timezone', 'delay_code', 'delay_code_pct',
  'ladder_first_pct', 'ladder_label_pct', 'cancel_window_hours', 'processing_days_max',
  'return_window_days', 'delay_comp_threshold_days', 'vip_order_value', 'duty_mode',
  'ai_disclosure_mode', 'qa_sample_rate', 'tone_profile',
];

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
  const draft = latestDraft(db, ticket.id);
  if (!draft) return { error: 'No draft to approve.' };
  db.prepare(`INSERT INTO cs_reviews (ticket_id, draft_id, role, decision, edited_body, note, reviewer, created_at)
    VALUES (?, ?, 'va', 'approve', ?, NULL, ?, ?)`)
    .run(ticket.id, draft.id, editedBody || null, reviewer || null, nowIso());
  const store = getCsStore(db, ticket.store_slug);
  const status = needsQa(ticket, store, random) ? 'qa_hold' : 'approved';
  setStatus(db, ticket.id, status);
  event(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'approved', detail: status });
  return { status };
}

// The body to send: the latest approved review's edit wins over the raw draft.
function sendBody(db, ticketId) {
  const review = db.prepare(`SELECT edited_body FROM cs_reviews WHERE ticket_id = ? AND decision = 'approve' AND edited_body IS NOT NULL ORDER BY id DESC LIMIT 1`).get(ticketId);
  if (review?.edited_body) return review.edited_body;
  return latestDraft(db, ticketId)?.body || '';
}

export function mountCs(api, db, { random = Math.random } = {}) {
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
    res.json({ mock: supportMockEnabled(), counts, last_run: lastRun ? { ...lastRun } : null, ready_to_send: ready, needs_review: needsReview });
  });

  api.get('/cs/tickets', (req, res) => {
    const { store, status, intent, action, q, from, to } = req.query;
    const where = [];
    const args = [];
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
      SELECT t.*, (SELECT body FROM cs_drafts d WHERE d.ticket_id = t.id ORDER BY d.version DESC LIMIT 1) AS draft_body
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
        return { ...ticket, draft_preview: preview };
      }),
    });
  });

  api.get('/cs/tickets/:id', (req, res) => {
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    const messages = db.prepare('SELECT * FROM cs_messages WHERE ticket_id = ? ORDER BY id').all(ticket.id).map((row) => ({ ...row }));
    const drafts = db.prepare('SELECT * FROM cs_drafts WHERE ticket_id = ? ORDER BY version DESC').all(ticket.id).map((row) => ({ ...row }));
    const reviews = db.prepare('SELECT * FROM cs_reviews WHERE ticket_id = ? ORDER BY id DESC').all(ticket.id).map((row) => ({ ...row }));
    res.json({
      ticket: { ...ticket, action: safeJson(ticket.action_json), facts: safeJson(ticket.order_facts_json) },
      messages,
      draft: drafts[0] || null,
      drafts,
      reviews,
    });
  });

  api.post('/cs/tickets/:id/approve', (req, res) => {
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    if (!['drafted', 'needs_info', 'escalated', 'qa_hold'].includes(ticket.status)) {
      return res.status(400).json({ error: `Cannot approve a ticket in '${ticket.status}'.` });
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
      const result = approveTicket(db, ticket, { reviewer: req.body?.reviewer, random });
      results.push({ id, status: result.status || null, error: result.error });
    }
    res.json({ results });
  });

  api.post('/cs/tickets/bulk-send', async (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isFinite) : [];
    const mock = supportMockEnabled();
    const results = [];
    for (const id of ids) {
      const ticket = getTicket(db, id);
      if (!ticket) { results.push({ id, error: 'missing' }); continue; }
      if (!SENDABLE.has(ticket.status)) {
        results.push({ id, error: `not sendable from '${ticket.status}'` });
        continue;
      }
      const body = sendBody(db, ticket.id);
      if (!body) { results.push({ id, error: 'no draft body' }); continue; }
      try {
        if (mock) {
          recordSend(db, ticket, body, 'sent_mock', null);
          results.push({ id, sent: 'mock' });
          continue;
        }
        const store = getCsStore(db, ticket.store_slug);
        const account = gmailAccount(db, ticket.store_slug);
        if (!account?.refresh_token_enc) throw new Error('Gmail is not connected.');
        const adapter = realGmailAdapter(db, ticket.store_slug);
        const sent = await adapter.send({
          threadId: ticket.gmail_thread_id,
          to: ticket.customer_email,
          subject: ticket.subject || '',
          body,
          fromEmail: account.email || store?.support_email || '',
        });
        recordSend(db, ticket, body, 'sent', sent?.id || null);
        results.push({ id, sent: true });
      } catch (error) {
        // Failures stay approved and record the error; never silently dropped.
        event(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'send_error', detail: error.message });
        results.push({ id, error: error.message });
      }
    }
    res.json({ results });
  });

  api.post('/cs/tickets/:id/qa', (req, res) => {
    const ticket = getTicket(db, req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    if (ticket.status !== 'qa_hold') return res.status(400).json({ error: `Ticket is not in QA hold ('${ticket.status}').` });
    const decision = req.body?.decision;
    if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: "decision must be 'approve' or 'reject'." });
    db.prepare(`INSERT INTO cs_reviews (ticket_id, draft_id, role, decision, note, reviewer, created_at)
      VALUES (?, ?, 'qa', ?, ?, ?, ?)`)
      .run(ticket.id, latestDraft(db, ticket.id)?.id || null, decision, req.body?.note || null, req.body?.reviewer || null, nowIso());
    setStatus(db, ticket.id, decision === 'approve' ? 'qa_approved' : 'drafted');
    event(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: `qa_${decision}`, detail: req.body?.note || '' });
    res.json({ ticket: getTicket(db, ticket.id) });
  });

  api.post('/cs/run', async (req, res) => {
    const slug = (req.body?.store_slug || '').trim();
    try {
      const result = slug ? await runStore(db, slug) : await runAllStores(db);
      res.json({ result });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  api.get('/cs/runs', (_req, res) => {
    const rows = db.prepare('SELECT * FROM cs_runs ORDER BY id DESC LIMIT 30').all().map((row) => ({ ...row }));
    res.json({ runs: rows, running: listCsStores(db).map((s) => runningRun(db, s.store_slug)).filter(Boolean) });
  });

  api.get('/cs/stores', (_req, res) => {
    res.json({
      gmail_client_set: gmailClientConfigured(),
      mock: supportMockEnabled(),
      stores: listCsStores(db).map((store) => ({ ...store, gmail: publicGmail(gmailAccount(db, store.store_slug)) })),
    });
  });

  api.put('/cs/stores/:slug', (req, res) => {
    const store = getCsStore(db, req.params.slug);
    if (!store) return res.status(404).json({ error: 'Unknown store.' });
    const body = req.body || {};
    const sets = [];
    const args = [];
    for (const field of EDITABLE_STORE_FIELDS) {
      if (body[field] === undefined) continue; // unknown / missing keys are ignored
      sets.push(`${field} = ?`);
      args.push(field === 'enabled' ? (body[field] ? 1 : 0) : body[field]);
    }
    if (sets.length) {
      db.prepare(`UPDATE cs_stores SET ${sets.join(', ')}, updated_at = ? WHERE store_slug = ?`)
        .run(...args, nowIso(), store.store_slug);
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
    res.json({ url: gmailAuthUrl(store.store_slug, callbackUri(req)) });
  });
}

function recordSend(db, ticket, body, kind, gmailMessageId) {
  const now = nowIso();
  db.prepare(`INSERT INTO cs_messages (ticket_id, direction, gmail_message_id, from_email, snippet, body_text, sent_at, created_at)
    VALUES (?, 'out', ?, NULL, ?, ?, ?, ?)`)
    .run(ticket.id, gmailMessageId, body.slice(0, 160), body, now, now);
  db.prepare(`UPDATE cs_tickets SET status = 'sent', updated_at = ? WHERE id = ?`).run(now, ticket.id);
  event(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind });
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
