// Pull mail, triage, route to a store, look up the order, decide, draft. One run
// per MAILBOX at a time (a shared Google Workspace inbox can serve several
// stores). Idempotent by Gmail thread + message id. Never sends anything.
import { caseInputs, onNewEmail } from './person.js';
import { autopilotSettings, maybeAutoSend } from './autoSend.js';
import { enqueueForClaude, shouldQueueForClaude } from './claudeQueue.js';
import { draftReply } from './draft.js';
import { realGmailAdapter } from './gmail.js';
import { identify, parseSender } from './identify.js';
import { isOwnAddress, latestCustomerIndex, routeStore } from './inbox.js';
import { mockGmailAdapter, mockOrderLookup, supportMockEnabled } from './mock.js';
import { decide } from './policy.js';
import { stripQuoted, threadFromRows } from './prompts.js';
import { getCsStore, listCsStores, mailboxSlugFor } from './schema.js';
import { realOrderLookup } from './shopify.js';
import { classifyNoise } from './spam.js';
import { onCustomerReply } from './workflow.js';
import { noteOfferReply } from './refunds.js';
import { activeOrderCheck, recordOrderCheckReply } from './orderCheck.js';
import { customerTrust, trustInstruction } from './trust.js';

const locks = new Map(); // mailbox slug -> owner run id
const ignoredMessages = new Set(); // own-only threads we already looked at (in-memory, bounded)
const threadHistory = new Map(); // gmail thread id -> historyId last processed (skip unchanged threads)

// Plain words for every reason an email does not become a ticket (Settings → Inbox coverage).
export const SKIP_REASONS = {
  answered_in_gmail: 'Answered in Gmail before the desk saw it (Grok, a person or another tool)',
  own_thread: 'Only our own messages',
  spam_no_order: 'In Gmail Spam and no Shopify order matched',
  spam_noise: 'In Gmail Spam and looks like junk',
  own_address: 'Sent from one of our own addresses',
  error: 'Could not be read',
};

export function logSkip(db, { mailboxSlug, threadId, message, reason, now = Date.now() }) {
  try {
    const from = message ? (parseSender(message.from).email || String(message.from || '')) : '';
    db.prepare(`INSERT INTO cs_intake_skips (gmail_thread_id, mailbox_slug, gmail_message_id, from_email, subject, snippet, reason, seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(gmail_thread_id) DO UPDATE SET gmail_message_id = excluded.gmail_message_id, from_email = excluded.from_email,
        subject = excluded.subject, snippet = excluded.snippet, reason = excluded.reason, seen_at = excluded.seen_at`)
      .run(String(threadId), mailboxSlug || null, message?.id || null, String(from).slice(0, 200), String(message?.subject || '').slice(0, 300),
        String(message?.bodyText || '').replace(/\s+/g, ' ').trim().slice(0, 200), reason, new Date(now).toISOString());
  } catch { /* the log is best effort */ }
}

export function runningRun(db, storeSlug) {
  const store = getCsStore(db, storeSlug);
  const id = locks.get(store ? mailboxSlugFor(store) : storeSlug);
  if (!id) return null;
  const row = db.prepare('SELECT * FROM cs_runs WHERE id = ?').get(id);
  return row ? { ...row } : null;
}

export function mailboxRunning(mailboxSlug) {
  return locks.has(mailboxSlug);
}

function event(db, { ticketId = null, storeSlug = null, kind, detail = '' }) {
  db.prepare('INSERT INTO cs_events (ticket_id, store_slug, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(ticketId, storeSlug, kind, String(detail).slice(0, 500), new Date().toISOString());
}

function seenMessage(db, gmailMessageId) {
  return Boolean(db.prepare('SELECT id FROM cs_messages WHERE gmail_message_id = ?').get(gmailMessageId));
}

function ticketByThread(db, storeSlug, threadId) {
  const row = db.prepare('SELECT * FROM cs_tickets WHERE store_slug = ? AND gmail_thread_id = ?').get(storeSlug, threadId);
  return row ? { ...row } : null;
}

function ticketById(db, id) {
  const row = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(Number(id));
  return row ? { ...row } : null;
}

function ticketInMailbox(db, slugs, threadId) {
  for (const slug of slugs) {
    const ticket = ticketByThread(db, slug, threadId);
    if (ticket) return ticket;
  }
  return null;
}

const REOPEN_DAYS = 14;

function slaDue(lastInboundAt, store) {
  const base = Date.parse(lastInboundAt);
  if (!Number.isFinite(base)) return null;
  return new Date(base + (Number(store?.sla_hours) || 24) * 3600000).toISOString();
}

// Gmail Date headers are RFC 2822; store ISO so ordering and SLA maths work.
function isoDate(value, fallback) {
  const text = String(value || '');
  if (/^\d{4}-\d\d-\d\dT/.test(text)) return text;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
}

function emptyStats() {
  return { pulled: 0, drafted: 0, spam: 0, errors: 0, vertex_calls: 0 };
}

// Stores that share this mailbox (the owner plus its aliases), enabled only.
function mailboxStores(db, mailboxSlug) {
  return listCsStores(db).filter((store) => store.enabled && mailboxSlugFor(store) === mailboxSlug);
}

function mailboxEmails(db, mailboxSlug) {
  const row = db.prepare('SELECT email FROM cs_gmail_accounts WHERE store_slug = ?').get(mailboxSlug);
  return row?.email ? [row.email] : [];
}

// runStore keeps its signature: it resolves the store's mailbox and runs that.
export async function runStore(db, storeSlug, options = {}) {
  const store = getCsStore(db, storeSlug);
  if (!store) throw new Error(`Unknown CS store ${storeSlug}.`);
  if (!store.enabled) return { skipped: 'disabled' };
  return runMailbox(db, mailboxSlugFor(store), options);
}

// runMailbox(db, mailboxSlug, { now, gmail, lookup, lookupFor, newerThanDays, poll })
//   lookup: one order-lookup function for every store (tests); lookupFor(slug): per store.
export async function runMailbox(db, mailboxSlug, { now = Date.now(), gmail, lookup, lookupFor, newerThanDays, poll = false, claudeQueue = false } = {}) {
  const owner = getCsStore(db, mailboxSlug);
  if (!owner) throw new Error(`Unknown CS store ${mailboxSlug}.`);
  if (!owner.enabled) return { skipped: 'disabled' };
  const running = locks.get(mailboxSlug);
  if (running) {
    const row = db.prepare('SELECT * FROM cs_runs WHERE id = ?').get(running);
    return { ...(row || {}), already_running: true };
  }

  const stores = mailboxStores(db, mailboxSlug);
  const mock = supportMockEnabled();
  const adapter = gmail || (mock ? mockGmailAdapter(stores.map((s) => s.store_slug)) : realGmailAdapter(db, mailboxSlug));
  const findOrderFor = (slug) => lookup || (lookupFor ? lookupFor(slug) : (mock ? mockOrderLookup(slug) : realOrderLookup(db, slug)));

  const startedAt = new Date(now).toISOString();
  const insertRun = db.prepare(`INSERT INTO cs_runs (store_slug, started_at, status) VALUES (?, ?, 'running')`);
  // Alias stores first, the owner last: the owner row (highest id) is the mailbox total shown in the HUD.
  const aliasRuns = new Map();
  for (const store of stores) {
    if (store.store_slug !== mailboxSlug) aliasRuns.set(store.store_slug, Number(insertRun.run(store.store_slug, startedAt).lastInsertRowid));
  }
  const runId = Number(insertRun.run(mailboxSlug, startedAt).lastInsertRowid);
  locks.set(mailboxSlug, runId);

  const total = emptyStats();
  const perStore = new Map(stores.map((s) => [s.store_slug, emptyStats()]));
  const ctx = {
    db, stores, adapter, findOrderFor, now, mock, claudeQueue,
    ownEmails: mailboxEmails(db, mailboxSlug),
    mailboxSlug,
  };

  try {
    resweepOpenNoise(db, stores.map((s) => s.store_slug), now);
    const listOptions = {};
    if (newerThanDays) listOptions.newerThanDays = newerThanDays;
    if (poll) listOptions.maxThreads = 200;
    const threads = await adapter.listThreads(listOptions);
    for (const ref of threads) {
      const stats = emptyStats();
      let slug = mailboxSlug;
      // Unchanged since the last look (same Gmail historyId): nothing new to read.
      if (ref.historyId && threadHistory.get(ref.id) === ref.historyId) continue;
      try {
        slug = (await ingestThread(db, { ...ctx, threadId: ref.id, fromSpam: Boolean(ref.spam), stats })) || mailboxSlug;
        if (ref.historyId) {
          if (threadHistory.size > 20000) threadHistory.clear();
          threadHistory.set(ref.id, ref.historyId);
        }
      } catch (error) {
        stats.errors += 1;
        event(db, { storeSlug: mailboxSlug, kind: 'ingest_error', detail: `${ref.id}: ${error.message}` });
        logSkip(db, { mailboxSlug, threadId: ref.id, message: { subject: error.message }, reason: 'error', now });
      }
      const bucket = perStore.get(slug) || perStore.get(mailboxSlug);
      for (const key of Object.keys(stats)) {
        total[key] += stats[key];
        bucket[key] += stats[key];
      }
    }
    return finishRun(db, { runId, aliasRuns, perStore, total, status: 'ok' });
  } catch (error) {
    total.errors += 1;
    return finishRun(db, { runId, aliasRuns, perStore, total, status: 'error', error });
  } finally {
    locks.delete(mailboxSlug);
  }
}

function finishRun(db, { runId, aliasRuns, perStore, total, status, error }) {
  const finishedAt = new Date().toISOString();
  const update = db.prepare(`UPDATE cs_runs SET finished_at = ?, status = ?, pulled = ?, drafted = ?, spam = ?, errors = ?, vertex_calls = ?, error_text = ? WHERE id = ?`);
  const errorText = error ? String(error.message).slice(0, 400) : null;
  const stores = {};
  for (const [slug, id] of aliasRuns) {
    const stats = perStore.get(slug);
    if (stats.pulled === 0 && stats.errors === 0) {
      db.prepare('DELETE FROM cs_runs WHERE id = ?').run(id); // an alias with nothing new leaves no row
    } else {
      update.run(finishedAt, status, stats.pulled, stats.drafted, stats.spam, stats.errors, stats.vertex_calls, errorText, id);
    }
    stores[slug] = { id, status, ...stats };
  }
  update.run(finishedAt, status, total.pulled, total.drafted, total.spam, total.errors, total.vertex_calls, errorText, runId);
  const result = { id: runId, status, ...total, stores };
  if (error) result.error = error.message;
  return result;
}

// Open tickets created before a noise rule existed (DMARC, digests, cold outreach):
// re-check them with today's rules. Code only, open tickets only, cheap.
export function resweepOpenNoise(db, slugs, now = Date.now()) {
  if (!slugs.length) return 0;
  const marks = slugs.map(() => '?').join(',');
  const rows = db.prepare(`SELECT t.id, t.store_slug, t.subject, t.order_number,
      (SELECT m.from_email FROM cs_messages m WHERE m.ticket_id = t.id AND m.direction = 'in' ORDER BY m.id DESC LIMIT 1) AS from_email,
      (SELECT m.body_text FROM cs_messages m WHERE m.ticket_id = t.id AND m.direction = 'in' ORDER BY m.id DESC LIMIT 1) AS body_text
    FROM cs_tickets t WHERE t.store_slug IN (${marks}) AND t.status NOT IN ('sent', 'closed', 'spam')`).all(...slugs);
  const nowIso = new Date(now).toISOString();
  let moved = 0;
  for (const row of rows) {
    if (row.from_email === null && row.body_text === null) continue; // a case we opened: nobody wrote yet
    const verdict = classifyNoise({ from: row.from_email || '', subject: row.subject || '', bodyText: row.body_text || '', headers: {}, isKnownCustomer: Boolean(row.order_number) });
    if (!verdict.noise || verdict.reason === 'thank-you only') continue;
    db.prepare(`UPDATE cs_tickets SET status = 'spam', intent = 'NOISE', intent_source = 'rules', spam_reason = ?, needs_manager = 0, manager_escalated = 0, updated_at = ? WHERE id = ?`).run(verdict.reason, nowIso, row.id);
    event(db, { ticketId: row.id, storeSlug: row.store_slug, kind: 'noise', detail: `resweep: ${verdict.reason}` });
    moved += 1;
  }
  return moved;
}

function markIgnored(messageId) {
  if (ignoredMessages.size > 5000) ignoredMessages.clear();
  if (messageId) ignoredMessages.add(messageId);
  return null;
}

// Drafts recorded as outbound messages by older builds: drop them from the thread.
function forgetDrafts(db, ticketId, draftIds) {
  const marks = draftIds.map(() => '?').join(',');
  db.prepare(`DELETE FROM cs_messages WHERE ticket_id = ? AND direction = 'out' AND gmail_message_id IN (${marks})`).run(ticketId, ...draftIds);
}

function closedByOutsideReply(db, ticketId) {
  const last = db.prepare(`SELECT kind FROM cs_events WHERE ticket_id = ? AND kind IN ('replied_outside_app', 'sent', 'sent_mock', 'auto_sent', 'scheduled_sent', 'closed_by_desk', 'reopened') ORDER BY id DESC LIMIT 1`).get(ticketId);
  return last?.kind === 'replied_outside_app';
}

function senderEmail(message) {
  return parseSender(message.from).email || String(message.headers?.['Reply-To'] || '').toLowerCase();
}

// Returns the store slug the thread was filed under (for per-store stats).
async function ingestThread(db, { stores, adapter, findOrderFor, threadId, fromSpam = false, now, stats, mock, ownEmails, mailboxSlug, claudeQueue, force = false, report = {} }) {
  const thread = await adapter.getThread(threadId);
  if (!thread?.messages?.length) { report.outcome = 'not_found'; return null; }
  const skip = (message, reason) => {
    report.outcome = reason;
    logSkip(db, { mailboxSlug, threadId, message, reason, now });
    return markIgnored(message?.id);
  };
  // Gmail drafts (ours, Grok's, anyone's) are not replies: a draft sitting last in a
  // thread used to make the desk think the customer was already answered.
  const isDraft = (m) => (m.labelIds || []).includes('DRAFT');
  const draftIds = thread.messages.filter(isDraft).map((m) => m.id);
  const messages = thread.messages.filter((m) => !isDraft(m));
  if (!messages.length) return null;
  const latestOverall = messages[messages.length - 1];

  const slugs = stores.map((s) => s.store_slug);
  const isOwn = (message) => (message.labelIds || []).includes('SENT') || isOwnAddress(senderEmail(message), stores, ownEmails);
  const nowIso = new Date(now).toISOString();
  let existing = ticketInMailbox(db, slugs, threadId);
  if (existing && draftIds.length) forgetDrafts(db, existing.id, draftIds);
  // Repair: a ticket closed as "replied outside the app" whose only reply was a draft.
  const repair = existing && existing.status === 'closed' && !isOwn(latestOverall) && closedByOutsideReply(db, existing.id);
  if (!repair && seenMessage(db, latestOverall.id)) { report.outcome = 'already_in_desk'; report.ticket_id = existing?.id || null; return null; } // idempotent
  if (!repair && !force && ignoredMessages.has(latestOverall.id)) { report.outcome = 'ignored'; return null; }
  if (fromSpam && !existing && !force) {
    // Spam folder: only real customers come through (order number or a Shopify match).
    const probe = identify(latestOverall);
    if (classifyNoise({ ...latestOverall, isKnownCustomer: false }).noise || !probe.email || isOwn(latestOverall)) return skip(latestOverall, 'spam_noise');
    const routeSlug = routeStore(latestOverall, stores, { defaultSlug: mailboxSlug }).store_slug || mailboxSlug;
    const hit = probe.order_number ? { found: true } : await findOrderFor(routeSlug)({ email: probe.email, orderNumber: '', trackingNumber: probe.tracking_number, threadId }).catch(() => null);
    if (!hit?.found) return skip(latestOverall, 'spam_no_order');
  }

  // Own-reply guard: the customer is the latest message that is NOT ours.
  const custIndex = latestCustomerIndex(messages, isOwn);
  const answeredOutside = custIndex >= 0 && custIndex < messages.length - 1;
  if (custIndex < 0 || answeredOutside) {
    // The latest message is ours (replied from Gmail, or an own-only thread): no draft.
    if (!existing && custIndex < 0) return skip(latestOverall, 'own_thread');
    if (!existing && !force) return skip(messages[custIndex], 'answered_in_gmail');
  }
  if (existing && (custIndex < 0 || answeredOutside)) {
    recordMessages(db, existing, messages, isOwn, nowIso);
    if (!['sent', 'closed', 'spam'].includes(existing.status)) {
      db.prepare(`UPDATE cs_tickets SET status = 'closed', updated_at = ? WHERE id = ?`).run(nowIso, existing.id);
      event(db, { ticketId: existing.id, storeSlug: existing.store_slug, kind: 'replied_outside_app' });
    }
    report.outcome = 'answered_in_gmail';
    report.ticket_id = existing.id;
    return existing.store_slug;
  }

  const latest = messages[custIndex];
  const parsed = identify(latest);
  if (!parsed.email || isOwnAddress(parsed.email, stores, ownEmails)) return skip(latest, 'own_address'); // never a ticket for ourselves
  stats.pulled += 1;

  const route = routeStore(latest, stores, { threadTicket: existing, defaultSlug: mailboxSlug });
  let store = stores.find((s) => s.store_slug === route.store_slug) || stores[0];
  let routedBy = route.routed_by;

  let ticket = existing;
  if (ticket && ['closed', 'sent', 'spam'].includes(ticket.status)) {
    const ageDays = (now - Date.parse(ticket.updated_at)) / 86400000;
    if (ageDays <= REOPEN_DAYS) {
      db.prepare(`UPDATE cs_tickets SET status = 'new', updated_at = ? WHERE id = ?`).run(nowIso, ticket.id);
      event(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'reopened' });
      ticket = ticketById(db, ticket.id);
    }
  }
  if (!ticket) {
    const id = db.prepare(`
      INSERT INTO cs_tickets (store_slug, gmail_thread_id, customer_email, customer_name, subject, status, last_inbound_at, routed_by, sla_due_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'new', ?, ?, ?, ?, ?)
    `).run(store.store_slug, threadId, parsed.email, parsed.name, latest.subject || '', isoDate(latest.date, nowIso), routedBy, slaDue(isoDate(latest.date, nowIso), store), nowIso, nowIso).lastInsertRowid;
    ticket = ticketById(db, id);
    event(db, { ticketId: Number(id), storeSlug: store.store_slug, kind: 'created', detail: routedBy });
  } else {
    store = stores.find((s) => s.store_slug === ticket.store_slug) || store;
  }

  recordMessages(db, ticket, messages, isOwn, nowIso);
  report.ticket_id = ticket.id;
  db.prepare('DELETE FROM cs_intake_skips WHERE gmail_thread_id = ?').run(String(threadId));
  if (answeredOutside) {
    db.prepare(`UPDATE cs_tickets SET status = 'closed', updated_at = ? WHERE id = ?`).run(nowIso, ticket.id);
    event(db, { ticketId: ticket.id, storeSlug: store.store_slug, kind: 'replied_outside_app', detail: 'imported' });
    report.outcome = 'imported_done';
    return store.store_slug;
  }
  report.outcome = 'imported';
  if (existing) {
    onCustomerReply(db, existing, { now }); // wakes a snooze, drops a send-later, reopens manager review
    try { noteOfferReply(db, existing.id, latest.bodyText, { now }); } catch { /* offer tracking is best effort */ }
  }

  // Header/bounce triage needs no order; pitch and thank-you rules want to know
  // whether the sender is a customer, so look the order up in between.
  const headerNoise = classifyNoise({ ...latest, isKnownCustomer: false });
  let facts = null;
  let noise = headerNoise;
  if (!headerNoise.noise) {
    const ask = { orderNumber: parsed.order_number, trackingNumber: parsed.tracking_number, email: parsed.email, name: parsed.name, threadId };
    // A Shopify hiccup never loses the email: the ticket is drafted without the order and the desk says why.
    facts = await findOrderFor(store.store_slug)(ask).catch((error) => ({ found: false, lookup_error: String(error.message || error).slice(0, 200) }));
    // Default-routed (no explicit address match) and no order here: if exactly one other store in the mailbox has it, re-file there.
    if (!facts?.found && routedBy === 'default' && stores.length > 1 && !existing) {
      const hits = [];
      for (const other of stores) {
        if (other.store_slug === store.store_slug) continue;
        const found = await findOrderFor(other.store_slug)(ask).catch(() => null);
        if (found?.found) hits.push({ other, found });
      }
      if (hits.length === 1) {
        const moved = refile(db, ticket, hits[0].other, 'order_match', nowIso);
        if (moved) {
          store = hits[0].other;
          facts = hits[0].found;
          routedBy = 'order_match';
          ticket = ticketById(db, ticket.id);
        }
      }
    }
    noise = classifyNoise({ ...latest, isKnownCustomer: Boolean(facts?.found) });
  }
  // v5: a short "yes, it was me" to our order check is the answer we asked for, not noise.
  const orderCheck = activeOrderCheck(db, ticket.id);
  if (orderCheck && !headerNoise.noise) noise = { noise: false };
  if (noise.noise) {
    const status = noise.reason === 'thank-you only' ? 'closed' : 'spam';
    db.prepare(`UPDATE cs_tickets SET status = ?, intent = 'NOISE', intent_source = 'rules', spam_reason = ?, updated_at = ? WHERE id = ?`)
      .run(status, noise.reason, nowIso, ticket.id);
    stats.spam += 1;
    event(db, { ticketId: ticket.id, storeSlug: store.store_slug, kind: 'noise', detail: noise.reason });
    return store.store_slug;
  }

  // One person, one reply: what they asked in their other open emails is part of this one (person.js).
  // updated here so the case is worked out with this email as their newest.
  db.prepare('UPDATE cs_tickets SET last_inbound_at = ?, order_number = COALESCE(?, order_number) WHERE id = ?').run(isoDate(latest.date, nowIso), facts?.order_number || parsed.order_number || null, ticket.id);
  ticket = ticketById(db, ticket.id);
  const joined = caseInputs(db, { ...ticket, order_facts_json: facts ? JSON.stringify(facts) : ticket.order_facts_json }, { now });
  if (!facts?.found && joined.facts?.found) facts = joined.facts;
  if (joined.group.primary_id === ticket.id) onNewEmail(db, ticket, { now });
  const elsewhere = joined.group.covered.length > 0;
  // Their own words only: our quoted email must not decide what they want.
  const text = elsewhere ? joined.text : `${latest.subject || ''}\n${stripQuoted(latest.bodyText)}`;
  const threadRows = joined.messages;
  const threadText = threadFromRows(threadRows, ticket, store);
  if (orderCheck && !orderCheck.answered_at) recordOrderCheckReply(db, orderCheck, latest.bodyText || text, { now });
  const decision = decide({ text, facts, store, now, orderCheck, messages: threadRows });
  const draft = await writeDraft(db, { ticket, store, decision, facts, threadText, parsed, latest, nowIso, queue: shouldQueueForClaude(store, { mock, claudeQueue, db, now }) });
  if (!mock && !draft.queued && draft.model !== 'template-fallback') stats.vertex_calls += 1;
  stats.drafted += 1;
  // Autopilot (off by default per store): with no hold window it sends now; otherwise the tick does, later.
  if (!draft.queued && autopilotSettings(db).hold_minutes === 0) await maybeAutoSend(db, ticket.id, { now, adapterFor: () => adapter }).catch(() => {});
  return store.store_slug;
}

function refile(db, ticket, store, routedBy, nowIso) {
  try {
    db.prepare('UPDATE cs_tickets SET store_slug = ?, routed_by = ?, updated_at = ? WHERE id = ?').run(store.store_slug, routedBy, nowIso, ticket.id);
    event(db, { ticketId: ticket.id, storeSlug: store.store_slug, kind: 'refiled', detail: `${routedBy} (was ${ticket.store_slug})` });
    return true;
  } catch {
    return false; // UNIQUE(store_slug, gmail_thread_id): keep where it is
  }
}

function recordMessages(db, ticket, messages, isOwn, nowIso) {
  for (const message of messages) {
    if (seenMessage(db, message.id)) continue;
    const own = isOwn(message);
    const from = identify(message).email || senderEmail(message);
    const attachments = Array.isArray(message.attachments) && message.attachments.length ? JSON.stringify(message.attachments.slice(0, 20)) : null;
    const html = message.bodyHtml && String(message.bodyHtml).length <= 400000 ? String(message.bodyHtml) : null;
    db.prepare(`INSERT INTO cs_messages (ticket_id, direction, gmail_message_id, from_email, snippet, body_text, sent_at, created_at, attachments_json, body_html)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(ticket.id, own ? 'out' : 'in', message.id, from, String(message.bodyText || '').slice(0, 160), message.bodyText || '', isoDate(message.date, nowIso), nowIso, attachments, html);
  }
}

// Draft + persist decision for a ticket. Shared by ingest, redraft and move.
// queue=true: save the decision and facts only; a Claude session writes the words
// (Gemini takes over after the fallback window). Redraft and move always call Gemini.
async function writeDraft(db, { ticket, store, decision, facts, threadText, parsed, latest, nowIso, instruction = '', queue = false }) {
  let draft = { queued: true };
  if (!queue) {
    // v7: repeat refunders and stories that do not match the carrier get a firmer reply.
    let trustNote = '';
    try { trustNote = trustInstruction(customerTrust(db, ticket, { facts })); } catch { trustNote = ''; }
    draft = await draftReply(db, { store, decision, facts, thread: threadText, instruction: [instruction, trustNote].filter(Boolean).join('\n') });
    const version = (db.prepare('SELECT MAX(version) AS v FROM cs_drafts WHERE ticket_id = ?').get(ticket.id)?.v || 0) + 1;
    db.prepare(`INSERT INTO cs_drafts (ticket_id, version, body, model, prompt_version, qa_ok, qa_reasons, is_mock, draft_source, draft_translation_en, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(ticket.id, version, draft.body, draft.model, draft.prompt_version, draft.qa_ok, draft.qa_reasons || null, draft.is_mock, draft.draft_source || (draft.is_mock ? 'mock' : 'gemini'), draft.draft_translation_en || null, nowIso);
    if (draft.customer_translation_en) {
      db.prepare('UPDATE cs_tickets SET customer_translation_en = ? WHERE id = ?').run(String(draft.customer_translation_en).slice(0, 8000), ticket.id);
      db.prepare(`UPDATE cs_messages SET translation_en = ? WHERE id = (SELECT MAX(id) FROM cs_messages WHERE ticket_id = ? AND direction = 'in')`)
        .run(String(draft.customer_translation_en).slice(0, 8000), ticket.id);
    }
    // A manual Gemini redraft settles a ticket that was waiting for Claude.
    if (ticket.draft_status === 'pending_claude') db.prepare(`UPDATE cs_tickets SET draft_status = 'drafted' WHERE id = ?`).run(ticket.id);
  }

  const status = decision.escalate ? 'escalated' : decision.action_type === 'ask_order_number' ? 'needs_info' : 'drafted';
  db.prepare('UPDATE cs_tickets SET template_key = ? WHERE id = ?').run(decision.template_key || null, ticket.id);
  const inboundAt = isoDate(latest?.date, ticket.last_inbound_at || nowIso);
  db.prepare(`UPDATE cs_tickets SET intent = ?, intent_source = ?, confidence = ?, status = ?, risk = ?, action_type = ?, action_json = ?,
      order_id = ?, order_number = ?, order_facts_json = ?, last_inbound_at = ?, sla_due_at = ?, updated_at = ? WHERE id = ?`)
    .run(
      decision.intent,
      decision.needs_model ? 'model' : 'rules',
      decision.needs_model ? 0.3 : 0.85,
      status,
      decision.risk || 'none',
      decision.action_type,
      JSON.stringify({
        ...(decision.action || { type: 'none' }),
        ...(decision.include_full_return === undefined ? {} : { include_full_return: decision.include_full_return }),
      }),
      facts?.order_id || null,
      facts?.order_number || parsed?.order_number || null,
      facts ? JSON.stringify(facts) : null,
      inboundAt,
      slaDue(inboundAt, store),
      nowIso,
      ticket.id,
    );
  event(db, { ticketId: ticket.id, storeSlug: store.store_slug, kind: 'drafted', detail: `${decision.intent} ${decision.template_key}` });
  if (ticket.scheduled_send_at) {
    db.prepare('UPDATE cs_tickets SET scheduled_send_at = NULL, scheduled_by = NULL, scheduled_draft_id = NULL WHERE id = ?').run(ticket.id);
    event(db, { ticketId: ticket.id, storeSlug: store.store_slug, kind: 'schedule_dropped', detail: 'redrafted' });
  }
  if (queue) enqueueForClaude(db, ticket.id, { request: db.prepare('SELECT 1 FROM cs_drafts WHERE ticket_id = ?').get(ticket.id) ? 'redraft' : 'new', now: Date.parse(nowIso) });
  return draft;
}

// Regenerate a draft for an existing ticket (optionally for another store).
// Reads its own messages from cs_messages; never sends anything.
//   { store, lookup, now, instruction, refetch }  refetch=true re-runs the Shopify lookup.
export async function redraftTicket(db, ticketId, { store, lookup, now = Date.now(), instruction = '', refetch = false } = {}) {
  const ticket = ticketById(db, ticketId);
  if (!ticket) throw new Error('Ticket not found.');
  const targetStore = store || getCsStore(db, ticket.store_slug);
  if (!targetStore) throw new Error('Unknown store.');
  const joined = caseInputs(db, ticket, { now });
  const { messages, lastIn } = joined;
  const body = lastIn?.body_text || '';
  const nowIso = new Date(now).toISOString();

  let { facts } = joined;
  if (refetch || !facts?.found) {
    const mock = supportMockEnabled();
    const find = lookup || (mock ? mockOrderLookup(targetStore.store_slug) : realOrderLookup(db, targetStore.store_slug));
    const parsed = identify({ from: lastIn?.from_email || ticket.customer_email, subject: ticket.subject, bodyText: body });
    facts = await find({ orderNumber: ticket.order_number || parsed.order_number, trackingNumber: parsed.tracking_number, email: ticket.customer_email, name: ticket.customer_name, threadId: ticket.gmail_thread_id }).catch(() => null);
  }
  const { text } = joined;
  const decision = decide({ text, facts, store: targetStore, now, orderCheck: activeOrderCheck(db, ticket.id), messages });
  // We wrote first and they have not answered: there is nothing to write a reply to.
  if (decision.intent === 'OUTREACH') throw new Error('This one is our own email: change the text instead.');
  const threadText = threadFromRows(messages, ticket, targetStore);
  const draft = await writeDraft(db, {
    ticket, store: targetStore, decision, facts, threadText,
    parsed: { order_number: ticket.order_number }, latest: { date: ticket.last_inbound_at }, nowIso, instruction,
  });
  return { ticket: ticketById(db, ticket.id), draft };
}

// "Find a missing email": force one or more Gmail threads into the desk, by thread id or
// a Gmail search (from:jane@x.com, a subject). Bypasses the Spam-folder filter and the
// "answered in Gmail" skip (those land in Done with the full thread). Never sends.
export async function importThreads(db, mailboxSlug, { threadIds = [], query = '', gmail, lookup, lookupFor, now = Date.now(), max = 10 } = {}) {
  const owner = getCsStore(db, mailboxSlug);
  if (!owner) throw new Error(`Unknown CS store ${mailboxSlug}.`);
  const stores = mailboxStores(db, mailboxSlug);
  const mock = supportMockEnabled();
  const adapter = gmail || (mock ? mockGmailAdapter(stores.map((s) => s.store_slug)) : realGmailAdapter(db, mailboxSlug));
  const findOrderFor = (slug) => lookup || (lookupFor ? lookupFor(slug) : (mock ? mockOrderLookup(slug) : realOrderLookup(db, slug)));
  let ids = threadIds.map(String).filter(Boolean);
  if (!ids.length && String(query || '').trim()) {
    if (!adapter.searchThreads) throw new Error('This mailbox cannot be searched.');
    ids = (await adapter.searchThreads(String(query).trim(), { max })).map((t) => t.id);
  }
  const results = [];
  for (const threadId of ids.slice(0, max)) {
    const report = {};
    const stats = emptyStats();
    try {
      await ingestThread(db, {
        db, stores, adapter, findOrderFor, now, mock, claudeQueue: false, ownEmails: mailboxEmails(db, mailboxSlug), mailboxSlug,
        threadId, stats, force: true, report,
      });
      threadHistory.delete(threadId);
    } catch (error) {
      report.outcome = 'error';
      report.error = error.message;
    }
    const ticket = report.ticket_id ? ticketById(db, report.ticket_id) : null;
    results.push({ thread_id: threadId, outcome: report.outcome || 'ignored', ticket_id: report.ticket_id || null, subject: ticket?.subject || null, status: ticket?.status || null, ...(report.error ? { error: report.error } : {}) });
  }
  return { searched: ids.length, results };
}

export function listSkips(db, { days = 7, limit = 100, now = Date.now() } = {}) {
  const since = new Date(now - Math.min(60, Math.max(1, Number(days) || 7)) * 86400000).toISOString();
  const rows = db.prepare(`SELECT * FROM cs_intake_skips WHERE seen_at >= ? AND imported_ticket_id IS NULL ORDER BY seen_at DESC LIMIT ?`)
    .all(since, Math.min(500, Math.max(1, Number(limit) || 100))).map((r) => ({ ...r, reason_text: SKIP_REASONS[r.reason] || r.reason }));
  const counts = {};
  for (const r of db.prepare('SELECT reason, COUNT(*) AS n FROM cs_intake_skips WHERE seen_at >= ? AND imported_ticket_id IS NULL GROUP BY reason').all(since)) counts[r.reason] = r.n;
  return { skips: rows, counts, reasons: SKIP_REASONS };
}

export async function runAllStores(db, options = {}) {
  const results = {};
  const done = new Set();
  for (const store of listCsStores(db)) {
    if (!store.enabled) continue;
    const mailbox = mailboxSlugFor(store);
    if (done.has(mailbox)) continue;
    done.add(mailbox);
    let result;
    try {
      result = await runMailbox(db, mailbox, options);
    } catch (error) {
      result = { status: 'error', error: error.message }; // one mailbox failing never stops the others
    }
    if (result.skipped) {
      results[mailbox] = result;
      continue;
    }
    for (const member of listCsStores(db).filter((s) => s.enabled && mailboxSlugFor(s) === mailbox)) {
      results[member.store_slug] = member.store_slug === mailbox ? result : (result.stores?.[member.store_slug] || { status: result.status });
    }
  }
  return results;
}
