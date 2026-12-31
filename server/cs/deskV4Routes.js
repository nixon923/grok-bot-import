// Desk v4 API: attachments + formatted (HTML) mail, inbox coverage (what the desk
// skipped and why, "find a missing email"), checklist steps and the Summary page.
// Read-only towards customers: nothing here sends mail or moves money.
import { reopenCovered } from './person.js';
import { attachmentsOf } from './desk.js';
import { realGmailAdapter } from './gmail.js';
import { mockAttachmentBytes, mockGmailAdapter, supportMockEnabled } from './mock.js';
import { importThreads, listSkips } from './run.js';
import { getCsStore, listCsStores, mailboxSlugFor } from './schema.js';
import { setStep } from './steps.js';
import { deskSummary } from './summary.js';
import { logEvent } from './workflow.js';

const SAFE_INLINE = /^(image\/(png|jpe?g|gif|webp|heic|heif|bmp|svg\+xml)|application\/pdf|text\/plain)$/i;
const INLINE_BUDGET = 3 * 1024 * 1024;

// Customer HTML is shown inside a sandboxed iframe with no scripts. This is a second
// layer: drop active content and anything that could navigate or submit.
export function sanitizeEmailHtml(html) {
  let out = String(html || '');
  out = out.replace(/<(script|iframe|object|embed|frame|frameset|applet|form|base|link|meta)\b[\s\S]*?(?:<\/\1\s*>|\/?>)/gi, '');
  out = out.replace(/<\/?(?:script|iframe|object|embed|frame|frameset|applet|form|base|link|meta)\b[^>]*>/gi, '');
  out = out.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  out = out.replace(/(href|src|action|formaction|xlink:href)\s*=\s*(["']?)\s*(?:javascript|vbscript|data:text\/html)[^"'\s>]*\2/gi, '$1="#"');
  out = out.replace(/expression\s*\(/gi, '(');
  return out;
}

export function adapterFor(db, ticket, gmailFactory) {
  const store = getCsStore(db, ticket.store_slug);
  const mailbox = store ? mailboxSlugFor(store) : ticket.store_slug;
  if (supportMockEnabled()) return mockGmailAdapter(listCsStores(db).filter((s) => mailboxSlugFor(s) === mailbox).map((s) => s.store_slug));
  return (gmailFactory || realGmailAdapter)(db, mailbox);
}

function messageRow(db, id) {
  const row = db.prepare('SELECT * FROM cs_messages WHERE id = ?').get(Number(id));
  if (!row) return null;
  const ticket = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(row.ticket_id);
  return ticket ? { message: { ...row }, ticket: { ...ticket } } : null;
}

// Fills attachment ids / HTML for messages stored before v4 (one Gmail read, then cached).
export async function hydrate(db, message, adapter) {
  const list = attachmentsOf(message);
  const needIds = list.some((a) => !a.attachment_id);
  if ((!needIds && message.body_html !== null && message.body_html !== undefined) || !message.gmail_message_id || !adapter.getMessage) return { list, html: message.body_html || '' };
  const fresh = await adapter.getMessage(message.gmail_message_id).catch(() => null);
  if (!fresh) return { list, html: message.body_html || '' };
  const merged = (fresh.attachments || []).length ? fresh.attachments.slice(0, 20) : list;
  const html = fresh.bodyHtml && fresh.bodyHtml.length <= 400000 ? fresh.bodyHtml : '';
  db.prepare('UPDATE cs_messages SET attachments_json = ?, body_html = ? WHERE id = ?').run(merged.length ? JSON.stringify(merged) : null, html, message.id);
  return { list: merged, html };
}

export function mountDeskV4(api, db, { now = () => Date.now(), gmailFactory, lookupFor } = {}) {
  // One attachment's bytes (photos, PDFs) streamed from Gmail. Images and PDFs inline, the rest as a download.
  api.get('/cs/messages/:id/attachments/:index', async (req, res) => {
    const found = messageRow(db, req.params.id);
    if (!found) return res.status(404).json({ error: 'Message not found.' });
    const index = Number(req.params.index);
    try {
      const adapter = adapterFor(db, found.ticket, gmailFactory);
      const { list } = await hydrate(db, found.message, adapter);
      const att = list[index];
      if (!att) return res.status(404).json({ error: 'Attachment not found.' });
      let bytes;
      let mime = att.mime_type || 'application/octet-stream';
      if (supportMockEnabled()) ({ bytes, mime } = mockAttachmentBytes(att.filename));
      else bytes = await adapter.getAttachment(found.message.gmail_message_id, att.attachment_id);
      const name = String(att.filename || 'attachment').replace(/["\r\n]/g, '');
      res.setHeader('Content-Type', SAFE_INLINE.test(mime) ? mime : 'application/octet-stream');
      res.setHeader('Content-Disposition', `${SAFE_INLINE.test(mime) ? 'inline' : 'attachment'}; filename="${name}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'");
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.end(bytes);
    } catch (error) {
      res.status(502).json({ error: `Could not load the attachment: ${error.message}` });
    }
  });

  // The message as the customer formatted it. Inline (cid:) images become data: URIs so
  // the sandboxed frame needs no login.
  api.get('/cs/messages/:id/html', async (req, res) => {
    const found = messageRow(db, req.params.id);
    if (!found) return res.status(404).json({ error: 'Message not found.' });
    try {
      const adapter = adapterFor(db, found.ticket, gmailFactory);
      const { list, html } = await hydrate(db, found.message, adapter);
      if (!html) return res.json({ html: '' });
      let out = sanitizeEmailHtml(html);
      let budget = INLINE_BUDGET;
      for (const att of list.filter((a) => a.content_id)) {
        if (!out.includes(`cid:${att.content_id}`) || att.size > budget) continue;
        try {
          const bytes = supportMockEnabled() ? mockAttachmentBytes(att.filename).bytes : await adapter.getAttachment(found.message.gmail_message_id, att.attachment_id);
          budget -= bytes.length;
          out = out.split(`cid:${att.content_id}`).join(`data:${att.mime_type || 'image/png'};base64,${bytes.toString('base64')}`);
        } catch { /* leave the broken image */ }
      }
      res.json({ html: out });
    } catch (error) {
      res.status(502).json({ error: error.message });
    }
  });

  // ---- Inbox coverage ----
  api.get('/cs/intake/skips', (req, res) => res.json(listSkips(db, { days: req.query.days, limit: req.query.limit, now: now() })));

  // Bring emails in by Gmail search or thread id. Body: { query } or { thread_id }, optional store.
  api.post('/cs/intake/import', async (req, res) => {
    const query = String(req.body?.query || '').trim().slice(0, 200);
    const threadId = String(req.body?.thread_id || '').trim().slice(0, 64);
    if (!query && !threadId) return res.status(400).json({ error: 'Type an email address, a subject or paste a Gmail link.' });
    const linkId = (query.match(/#[a-z]+\/(?:[^/]+\/)?([A-Za-z0-9]{12,})$/) || [])[1];
    const slug = String(req.body?.store || '').trim();
    const mailboxes = [...new Set(listCsStores(db).filter((s) => s.enabled && (!slug || s.store_slug === slug)).map((s) => mailboxSlugFor(s)))];
    const results = [];
    for (const mailbox of mailboxes) {
      try {
        const out = await importThreads(db, mailbox, {
          threadIds: threadId ? [threadId] : (linkId ? [linkId] : []),
          query: threadId || linkId ? '' : (query.includes(':') || !query.includes('@') ? query : `from:${query}`),
          gmail: gmailFactory && !supportMockEnabled() ? gmailFactory(db, mailbox) : undefined,
          lookupFor,
          now: now(),
        });
        results.push(...out.results.map((r) => ({ ...r, mailbox })));
      } catch (error) {
        results.push({ mailbox, outcome: 'error', error: error.message });
      }
    }
    for (const r of results.filter((x) => x.ticket_id)) {
      db.prepare('UPDATE cs_intake_skips SET imported_ticket_id = ? WHERE gmail_thread_id = ?').run(r.ticket_id, r.thread_id);
    }
    logEvent(db, { kind: 'intake_import', detail: `${query || threadId}: ${results.length}`, now: now() });
    res.json({ results });
  });

  // ---- Reopen a closed / sent / spam ticket (back to the inbox with its draft) ----
  api.post('/cs/tickets/:id/reopen', (req, res) => {
    const ticket = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(Number(req.params.id));
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    if (!['sent', 'closed', 'spam'].includes(ticket.status)) return res.json({ ticket: { ...ticket } });
    const hasDraft = db.prepare('SELECT 1 FROM cs_drafts WHERE ticket_id = ? LIMIT 1').get(ticket.id);
    const status = hasDraft ? 'drafted' : 'new';
    db.prepare('UPDATE cs_tickets SET status = ?, updated_at = ? WHERE id = ?').run(status, new Date(now()).toISOString(), ticket.id);
    logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'reopened', detail: ticket.status, now: now() });
    reopenCovered(db, ticket, { now: now() });
    res.json({ ticket: { ...db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(ticket.id) } });
  });

  // ---- Checklist ----
  api.post('/cs/tickets/:id/steps/:key', (req, res) => {
    const ticket = db.prepare('SELECT id, store_slug FROM cs_tickets WHERE id = ?').get(Number(req.params.id));
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    try {
      setStep(db, ticket.id, req.params.key, req.body?.done !== false, { actor: req.csActor?.agent?.name || 'admin', now: now() });
      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // ---- Summary ----
  api.get('/cs/desk/summary', (req, res) => {
    const store = req.query.store ? String(req.query.store) : null;
    if (store && !getCsStore(db, store)) return res.status(404).json({ error: 'Unknown store.' });
    res.json(deskSummary(db, { days: req.query.days, store, now: now() }));
  });
}
