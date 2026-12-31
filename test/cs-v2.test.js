// CS-V2: shared mailbox, store routing, per-store From, one-click send, macros.
// No network, no real tokens: fake fetch + fixtures only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { createStore, openDatabase as openDb, updateStore } from '../server/db.js';
// These tests cover the refund ladder itself, so v7 push-back-first is off here (see r115).
const openDatabase = (opts) => { const d = openDb(opts); d.prepare('UPDATE cs_stores SET pushback_first = 0').run(); return d; };
import { checkSendAs, realGmailAdapter, saveGmailTokens, buildMime } from '../server/cs/gmail.js';
import { computeSla, isOwnAddress, parseAddresses, routeStore, unwrapContactForm } from '../server/cs/inbox.js';
import { buildSupplierNote, renderMacro } from '../server/cs/macros.js';
import { localize, PROMPT_VERSION, buildSystemPrompt, renderFallback } from '../server/cs/prompts.js';
import { qaDraft } from '../server/cs/qa.js';
import { runAllStores, runMailbox, runStore } from '../server/cs/run.js';
import { mountCs } from '../server/cs/routes.js';
import { pollInterval, startCsScheduler } from '../server/cs/schedule.js';
import { ensureCsSchema, getCsStore, listCsStores, mailboxSlugFor, storeDisplayName } from '../server/cs/schema.js';
import { sendTicket } from '../server/cs/send.js';

process.env.SUPPORT_MOCK = '1';
const NOW = Date.parse('2026-11-13T12:00:00Z');
const ROOT = path.resolve(import.meta.dirname, '..');

function tempDb() {
  return openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-cs-v2-')) });
}
const count = (db, sql, ...args) => db.prepare(sql).get(...args).n;
const ticket = (db, threadId) => db.prepare('SELECT * FROM cs_tickets WHERE gmail_thread_id = ?').get(threadId);

function appFor(db, options = {}) {
  const app = express();
  app.use(express.json());
  const api = express.Router();
  mountCs(api, db, { random: () => 0.5, ...options });
  app.use('/api', api);
  return app;
}
async function serve(app) {
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, pathname, body) => {
    const response = await fetch(base + pathname, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  };
  return { server, call };
}

// A tiny Gmail adapter for tests: threads = [{ id, messages: [...] }].
function fakeGmail(threads) {
  return {
    mock: true,
    async listThreads() { return threads.map((t) => ({ id: t.id })); },
    async getThread(id) { return threads.find((t) => t.id === id) || null; },
    async send() { throw new Error('tests never send through the ingest adapter'); },
  };
}
function msg(id, from, to, subject, bodyText, extra = {}) {
  return { id, threadId: extra.threadId || 't', from, to, subject, date: '2026-11-13T10:00:00Z', headers: { ...(to ? { To: to } : {}), ...(extra.headers || {}) }, labelIds: extra.labelIds || [], bodyText };
}

// ---------------------------------------------------------------- 1. schema
test('schema: idempotent, new columns, backfill, no overwrite, macros seeded once', () => {
  const db = tempDb();
  ensureCsSchema(db);
  ensureCsSchema(db);
  const cols = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  for (const c of ['display_name', 'locale', 'mailbox_slug', 'sla_hours', 'aliases']) assert.ok(cols('cs_stores').includes(c), c);
  for (const c of ['routed_by', 'sla_due_at']) assert.ok(cols('cs_tickets').includes(c), c);
  assert.ok(cols('cs_macros').includes('title') && cols('cs_notes').includes('ticket_id'));

  const house = getCsStore(db, 'adler-house');
  const bay = getCsStore(db, 'adler-bay');
  assert.equal(house.display_name, 'Adler House');
  assert.equal(house.locale, 'en-US');
  assert.equal(house.support_email, 'support@adlerhouse.co');
  assert.equal(house.mailbox_slug, null);
  assert.equal(bay.display_name, 'Adler Bay');
  assert.equal(bay.locale, 'en-GB');
  assert.equal(bay.support_email, 'support@adlerbay.com');
  assert.equal(bay.mailbox_slug, 'adler-house');
  assert.equal(bay.sla_hours, 24);
  assert.equal(mailboxSlugFor(bay), 'adler-house');
  assert.equal(mailboxSlugFor(house), 'adler-house');

  // Edits survive a re-migrate.
  db.prepare(`UPDATE cs_stores SET support_email = 'help@custom.example.com', mailbox_slug = NULL, display_name = 'Bay Co' WHERE store_slug = 'adler-bay'`).run();
  ensureCsSchema(db);
  const edited = getCsStore(db, 'adler-bay');
  assert.equal(edited.support_email, 'help@custom.example.com');
  assert.equal(edited.mailbox_slug, null);
  assert.equal(edited.display_name, 'Bay Co');

  // Macros seed once: deleting them all does not bring them back.
  const seeded = count(db, 'SELECT COUNT(*) AS n FROM cs_macros');
  assert.equal(seeded, 15);
  db.prepare('DELETE FROM cs_macros').run();
  ensureCsSchema(db);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM cs_macros'), 0);
});

test('schema: an existing Adler Bay Gmail account keeps its own mailbox', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-cs-v2-'));
  const db = openDatabase({ dataDir: dir });
  // Simulate a pre-V2 database: strip the marker + alias, add a Gmail row, re-run.
  db.prepare(`DELETE FROM cs_events WHERE kind = 'v2_backfill'`).run();
  db.prepare(`UPDATE cs_stores SET mailbox_slug = NULL, display_name = NULL, support_email = NULL WHERE store_slug = 'adler-bay'`).run();
  db.prepare(`INSERT INTO cs_gmail_accounts (store_slug, email) VALUES ('adler-bay', 'own@example.com')`).run();
  ensureCsSchema(db);
  const bay = getCsStore(db, 'adler-bay');
  assert.equal(bay.mailbox_slug, null);
  assert.equal(bay.display_name, 'Adler Bay');
  assert.equal(storeDisplayName({ store_slug: 'urban-parker' }), 'Urban Parker');
});

// --------------------------------------------------------------- 2. routing
test('routing: To, aliases, Cc/X-Original-To/Delivered-To, thread wins, default', () => {
  const db = tempDb();
  db.prepare(`UPDATE cs_stores SET aliases = 'info@adlerbay.com, hello@adlerbay.com' WHERE store_slug = 'adler-bay'`).run();
  const stores = listCsStores(db);
  const route = (m, opts) => routeStore(m, stores, { defaultSlug: 'adler-house', ...opts });

  assert.deepEqual(route({ to: 'support@adlerbay.com' }), { store_slug: 'adler-bay', routed_by: 'to_header' });
  assert.deepEqual(route({ to: 'support@adlerhouse.co' }), { store_slug: 'adler-house', routed_by: 'to_header' });
  assert.deepEqual(route({ to: '"Adler Bay" <SUPPORT@AdlerBay.com>' }), { store_slug: 'adler-bay', routed_by: 'to_header' });
  assert.equal(route({ to: 'other@example.com', headers: { Cc: 'support@adlerbay.com' } }).store_slug, 'adler-bay');
  assert.equal(route({ to: 'x@example.com', headers: { 'X-Original-To': 'support@adlerbay.com' } }).store_slug, 'adler-bay');
  assert.equal(route({ to: 'x@example.com', headers: { 'Delivered-To': 'support@adlerbay.com' } }).store_slug, 'adler-bay');
  // Priority: To beats a later Cc.
  assert.equal(route({ to: 'support@adlerhouse.co', headers: { Cc: 'support@adlerbay.com' } }).store_slug, 'adler-house');
  // aliases column
  assert.deepEqual(route({ to: 'Hello@AdlerBay.com' }), { store_slug: 'adler-bay', routed_by: 'alias' });
  // no match -> default
  assert.deepEqual(route({ to: 'nobody@example.com' }), { store_slug: 'adler-house', routed_by: 'default' });
  assert.deepEqual(route({}), { store_slug: 'adler-house', routed_by: 'default' });
  // an existing ticket wins over headers
  assert.deepEqual(route({ to: 'support@adlerbay.com' }, { threadTicket: { store_slug: 'adler-house' } }), { store_slug: 'adler-house', routed_by: 'reply_thread' });

  assert.deepEqual(parseAddresses('A <a@x.com>, "B, Jr" <B@Y.com>; c@z.com'), ['a@x.com', 'b@y.com', 'c@z.com']);
  assert.equal(isOwnAddress('Support@AdlerBay.com', stores), true);
  assert.equal(isOwnAddress('info@adlerbay.com', stores), true);
  assert.equal(isOwnAddress('boss@gmail.example', stores, ['Boss@gmail.example']), true);
  assert.equal(isOwnAddress('customer@example.com', stores), false);
});

// ------------------------------------------------------- 3. shared mailbox run
test('shared mailbox: each thread once, filed by address, idempotent, one mailbox run', async () => {
  const db = tempDb();
  const results = await runAllStores(db, { now: NOW });
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM cs_tickets'), 13);
  assert.equal(count(db, `SELECT COUNT(*) AS n FROM cs_tickets WHERE store_slug = 'adler-bay'`), 1);
  assert.equal(ticket(db, 'thr-ukreturn-1').store_slug, 'adler-bay');
  assert.equal(ticket(db, 'thr-ukreturn-1').routed_by, 'to_header');
  assert.equal(ticket(db, 'thr-wismo-1').store_slug, 'adler-house');
  assert.equal(count(db, 'SELECT COUNT(DISTINCT gmail_message_id) AS n FROM cs_messages'), count(db, 'SELECT COUNT(*) AS n FROM cs_messages'));
  assert.equal(results['adler-house'].pulled, 13);
  assert.equal(results['adler-bay'].pulled, 1);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM cs_runs'), 2); // one total row (owner) + one for Adler Bay
  assert.ok(ticket(db, 'thr-wismo-1').sla_due_at);

  const again = await runAllStores(db, { now: NOW });
  assert.equal(again['adler-house'].pulled, 0);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM cs_tickets'), 13);

  // runStore on the alias store runs the mailbox owner's run.
  const viaAlias = await runStore(db, 'adler-bay', { now: NOW });
  assert.equal(viaAlias.pulled, 0);
});

test('shared mailbox: order-match refile, ambiguity stays default, replies never hop stores', async () => {
  const db = tempDb();
  const t1 = { id: 'om-1', messages: [msg('om-1a', 'Ann <ann@example.com>', 'info@unknown.example', 'Where is #2088?', 'Where is my order #2088? Tracking please.', { threadId: 'om-1' })] };
  const t2 = { id: 'om-2', messages: [msg('om-2a', 'Bob <bob@example.com>', 'info@unknown.example', 'Order #7000', 'Where is my order #7000?', { threadId: 'om-2' })] };
  const t3 = { id: 'om-3', messages: [msg('om-3a', 'Cy <cy@example.com>', 'support@adlerhouse.co', 'Order #2088', 'Where is my order #2088?', { threadId: 'om-3' })] };
  const order = (n) => ({ found: true, order_number: n, order_id: `gid://shopify/Order/${n.replace('#', '')}`, financial_status: 'paid', fulfillment_status: 'fulfilled', paid_total: 50, currency: 'USD', line_items: [], tracking: null, refunds: [], has_open_dispute: false });
  const lookupFor = (slug) => async ({ orderNumber }) => {
    if (orderNumber === '#2088' && slug === 'adler-bay') return order('#2088');
    if (orderNumber === '#7000') return order('#7000'); // exists in both stores
    return { found: false };
  };
  await runMailbox(db, 'adler-house', { now: NOW, gmail: fakeGmail([t1, t2, t3]), lookupFor });
  assert.equal(ticket(db, 'om-1').store_slug, 'adler-bay');
  assert.equal(ticket(db, 'om-1').routed_by, 'order_match');
  assert.equal(ticket(db, 'om-2').store_slug, 'adler-house'); // ambiguous
  assert.equal(ticket(db, 'om-2').routed_by, 'default');
  assert.equal(ticket(db, 'om-3').store_slug, 'adler-house'); // explicit address match is never re-filed
  assert.equal(ticket(db, 'om-3').routed_by, 'to_header');

  // A customer reply addressed to the other store's address stays with the ticket.
  const reply = { id: 'om-3', messages: [...t3.messages, msg('om-3b', 'Cy <cy@example.com>', 'support@adlerbay.com', 'Re: Order #2088', 'Any update on #2088?', { threadId: 'om-3' })] };
  await runMailbox(db, 'adler-house', { now: NOW, gmail: fakeGmail([reply]), lookupFor });
  assert.equal(count(db, `SELECT COUNT(*) AS n FROM cs_tickets WHERE gmail_thread_id = 'om-3'`), 1);
  assert.equal(ticket(db, 'om-3').store_slug, 'adler-house');
});

// ------------------------------------------------ 4. own-reply + contact form
test('own-reply guard: no ticket for ourselves; replied-in-Gmail closes the ticket', async () => {
  const db = tempDb();
  const lookup = async () => ({ found: false });
  const customer = msg('o-1', 'Dee <dee@example.com>', 'support@adlerhouse.co', 'Help', 'Where is my order #1042? Please send tracking.', { threadId: 'o-1' });
  await runMailbox(db, 'adler-house', { now: NOW, gmail: fakeGmail([{ id: 'o-1', messages: [customer] }]), lookup });
  assert.ok(ticket(db, 'o-1'));
  assert.notEqual(ticket(db, 'o-1').status, 'closed');

  // The owner answers from Gmail directly: the latest message is ours.
  const ours = msg('o-2', 'Support <support@adlerhouse.co>', 'dee@example.com', 'Re: Help', 'Hi Dee, it ships today.', { threadId: 'o-1', labelIds: ['SENT'] });
  await runMailbox(db, 'adler-house', { now: NOW, gmail: fakeGmail([{ id: 'o-1', messages: [customer, ours] }]), lookup });
  assert.equal(ticket(db, 'o-1').status, 'closed');
  assert.ok(db.prepare(`SELECT 1 FROM cs_events WHERE kind = 'replied_outside_app' AND ticket_id = ?`).get(ticket(db, 'o-1').id));
  assert.equal(db.prepare(`SELECT direction FROM cs_messages WHERE gmail_message_id = 'o-2'`).get().direction, 'out');
  assert.equal(count(db, `SELECT COUNT(*) AS n FROM cs_drafts WHERE ticket_id = ?`, ticket(db, 'o-1').id), 1);

  // An own-only thread creates nothing, and no ticket ever has our address as customer.
  const lonely = msg('o-3', 'Support <support@adlerbay.com>', 'x@example.com', 'Note to self', 'reminder', { threadId: 'o-3' });
  await runMailbox(db, 'adler-house', { now: NOW, gmail: fakeGmail([{ id: 'o-3', messages: [lonely] }]), lookup });
  assert.equal(ticket(db, 'o-3'), undefined);
  assert.equal(count(db, `SELECT COUNT(*) AS n FROM cs_tickets WHERE customer_email IN ('support@adlerbay.com','support@adlerhouse.co')`), 0);
});

test('Shopify contact form becomes a ticket for the Reply-To customer; other notifications stay noise', async () => {
  const db = tempDb();
  const form = msg('cf-1', 'Adler House <mailer@shopify.com>', 'support@adlerhouse.co', 'New customer message on Adler House', 'Name: Jo Park\nEmail: jo@example.com\nMessage: where is my order #1042?', { threadId: 'cf-1', headers: { 'Reply-To': 'Jo Park <jo@example.com>' } });
  const notification = msg('cf-2', 'Shopify <mailer@shopify.com>', 'support@adlerhouse.co', 'Your payout is on the way', 'Payout details', { threadId: 'cf-2' });
  const fakeReply = msg('cf-3', 'Shopify <mailer@shopify.com>', 'support@adlerhouse.co', 'Order notification', 'New order', { threadId: 'cf-3', headers: { 'Reply-To': 'noreply@shopify.com' } });
  assert.deepEqual(unwrapContactForm(form), { email: 'jo@example.com', name: 'Jo Park' });
  assert.equal(unwrapContactForm(notification), null);
  assert.equal(unwrapContactForm(fakeReply), null);
  await runMailbox(db, 'adler-house', { now: NOW, gmail: fakeGmail([{ id: 'cf-1', messages: [form] }, { id: 'cf-2', messages: [notification] }, { id: 'cf-3', messages: [fakeReply] }]), lookup: async () => ({ found: false }) });
  const t = ticket(db, 'cf-1');
  assert.equal(t.customer_email, 'jo@example.com');
  assert.equal(t.customer_name, 'Jo Park');
  assert.notEqual(t.status, 'spam');
  assert.equal(ticket(db, 'cf-2').status, 'spam');
  assert.equal(ticket(db, 'cf-3').status, 'spam');
});

// --------------------------------------------------- 5. real send, fake fetch
function b64url(text) {
  return Buffer.from(text, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function decodeMime(raw) {
  const text = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  const [head, ...rest] = text.split('\r\n\r\n');
  const headers = {};
  for (const line of head.split('\r\n')) { const i = line.indexOf(':'); headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim(); }
  return { headers, body: Buffer.from(rest.join('\r\n\r\n').replace(/\r\n/g, ''), 'base64').toString('utf8') };
}
function decodeHeader(value) {
  return value.replace(/=\?UTF-8\?B\?([^?]+)\?=/g, (_, b) => Buffer.from(b, 'base64').toString('utf8'));
}
function fakeGoogle({ actualFrom, failSend = false, delay = 0 } = {}) {
  const calls = { sends: [], urls: [] };
  const impl = async (url, init = {}) => {
    const u = String(url);
    calls.urls.push(u);
    const json = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
    if (u.includes('/threads/')) {
      const threadId = u.split('/threads/')[1].split('?')[0];
      return json({ id: threadId, messages: [{
        id: 'g-1', threadId, labelIds: ['INBOX'], internalDate: '1',
        payload: { mimeType: 'text/plain', headers: [
          { name: 'From', value: 'Cust <cust@example.com>' }, { name: 'Message-ID', value: '<abc@mail.example.com>' }, { name: 'References', value: '<root@mail.example.com>' }, { name: 'Subject', value: 'Hi' },
        ], body: { data: b64url('hello') } },
      }] });
    }
    if (u.endsWith('/messages/send')) {
      if (delay) await new Promise((r) => setTimeout(r, delay));
      if (failSend) return json({}, 500);
      const body = JSON.parse(init.body);
      calls.sends.push(body);
      return json({ id: `sent-${calls.sends.length}`, threadId: body.threadId });
    }
    if (u.includes('/messages/sent-')) {
      const sendIndex = Number(u.match(/sent-(\d+)/)[1]) - 1;
      const mime = decodeMime(calls.sends[sendIndex].raw);
      const from = actualFrom || mime.headers.from;
      return json({ payload: { headers: [{ name: 'From', value: from }] } });
    }
    if (u.includes('/settings/sendAs')) return json({ sendAs: [{ sendAsEmail: 'support@adlerhouse.co', isPrimary: true, verificationStatus: 'accepted' }] });
    return json({}, 404);
  };
  return { impl, calls };
}

async function readyTicket(db, threadId, status = 'approved') {
  db.prepare('UPDATE cs_tickets SET status = ? WHERE gmail_thread_id = ?').run(status, threadId);
  return ticket(db, threadId);
}

test('real send path: From per store, threading, RFC 2047, UTF-8, mismatch warning, failure, double click', async () => {
  const db = tempDb();
  await runAllStores(db, { now: NOW });
  saveGmailTokens(db, 'adler-house', { email: 'support@adlerhouse.co', refresh_token: 'rt-fake', access_token: 'at-fake', expires_in: 3600 });
  const house = await readyTicket(db, 'thr-wismo-1');
  const bay = await readyTicket(db, 'thr-ukreturn-1');
  db.prepare(`UPDATE cs_tickets SET subject = 'Café order ☕ #1042' WHERE id = ?`).run(house.id);
  db.prepare(`UPDATE cs_drafts SET body = 'Hi Zoë — your order ✓ is on its way.\nThanks' WHERE ticket_id = ?`).run(house.id);
  const agent = getCsStore(db, 'adler-house').agent_name;
  const bayAgent = getCsStore(db, 'adler-bay').agent_name;

  const google = fakeGoogle();
  const adapterFor = (d, slug) => realGmailAdapter(d, slug, google.impl);
  const r1 = await sendTicket(db, house.id, { adapterFor, mock: false });
  assert.deepEqual(r1, { id: house.id, sent: true });
  const mime = decodeMime(google.calls.sends[0].raw);
  assert.equal(decodeHeader(mime.headers.from), `"${agent} | Adler House" <support@adlerhouse.co>`);
  assert.equal(mime.headers.to, 'maria.lopez@example.com');
  assert.equal(mime.headers['in-reply-to'], '<abc@mail.example.com>');
  assert.equal(mime.headers.references, '<root@mail.example.com> <abc@mail.example.com>');
  assert.equal(google.calls.sends[0].threadId, 'thr-wismo-1');
  assert.match(mime.headers.subject, /^=\?UTF-8\?B\?/);
  assert.equal(decodeHeader(mime.headers.subject), 'Re: Café order ☕ #1042');
  assert.equal(mime.body.replace(/\r/g, ''), 'Hi Zoë — your order ✓ is on its way.\nThanks');
  assert.equal(mime.headers['content-transfer-encoding'], 'base64');
  assert.equal(ticket(db, 'thr-wismo-1').status, 'sent');
  const out = db.prepare(`SELECT * FROM cs_messages WHERE ticket_id = ? AND direction = 'out'`).get(house.id);
  assert.equal(out.from_email, 'support@adlerhouse.co');
  assert.equal(out.gmail_message_id, 'sent-1');

  const r2 = await sendTicket(db, bay.id, { adapterFor, mock: false });
  assert.equal(r2.sent, true);
  assert.equal(r2.warning, undefined);
  const mime2 = decodeMime(google.calls.sends[1].raw);
  assert.equal(decodeHeader(mime2.headers.from), `"${bayAgent} | Adler Bay" <support@adlerbay.com>`);

  // Gmail rewrites an unverified alias to the primary address: still sent, but warned.
  const rewritten = fakeGoogle({ actualFrom: 'Someone <support@adlerhouse.co>' });
  const bay2 = await readyTicket(db, 'thr-return-1');
  db.prepare(`UPDATE cs_tickets SET store_slug = 'adler-bay' WHERE id = ?`).run(bay2.id);
  const r3 = await sendTicket(db, bay2.id, { adapterFor: (d, s) => realGmailAdapter(d, s, rewritten.impl), mock: false });
  assert.equal(r3.sent, true);
  assert.match(r3.warning, /support@adlerhouse\.co/);
  const ev = db.prepare(`SELECT detail FROM cs_events WHERE ticket_id = ? AND kind = 'send_from_mismatch'`).get(bay2.id);
  assert.match(ev.detail, /support@adlerbay\.com/);
  assert.equal(ticket(db, 'thr-return-1').status, 'sent');

  // Failure keeps the ticket approved and records send_error.
  const failing = fakeGoogle({ failSend: true });
  const t4 = await readyTicket(db, 'thr-currency-1');
  const r4 = await sendTicket(db, t4.id, { adapterFor: (d, s) => realGmailAdapter(d, s, failing.impl), mock: false });
  assert.ok(r4.error);
  assert.equal(ticket(db, 'thr-currency-1').status, 'approved');
  assert.ok(db.prepare(`SELECT 1 FROM cs_events WHERE ticket_id = ? AND kind = 'send_error'`).get(t4.id));
  assert.equal(count(db, `SELECT COUNT(*) AS n FROM cs_messages WHERE ticket_id = ? AND direction = 'out'`, t4.id), 0);

  // Two concurrent clicks send once.
  const slow = fakeGoogle({ delay: 40 });
  const adapterSlow = (d, s) => realGmailAdapter(d, s, slow.impl);
  const t5 = await readyTicket(db, 'thr-processing-1');
  const both = await Promise.all([sendTicket(db, t5.id, { adapterFor: adapterSlow, mock: false }), sendTicket(db, t5.id, { adapterFor: adapterSlow, mock: false })]);
  assert.equal(slow.calls.sends.length, 1);
  assert.equal(both.filter((r) => r.sent).length, 1);
  assert.ok(both.find((r) => r.error)?.error.match(/already sending|not sendable/));
});

test('gmail adapter: MIME builder, checkSendAs warning-only, no new scopes', async () => {
  const raw = buildMime({ to: 'a@example.com', subject: 'Hello', body: 'x'.repeat(200), fromEmail: 'support@adlerbay.com', fromName: 'Ella "Q"\r\nBcc: evil@example.com | Adler Bay' });
  const [head, body] = raw.split('\r\n\r\n');
  assert.ok(!/Bcc:/i.test(head.split('\r\n').filter((l) => !l.startsWith('From:')).join('\n')));
  assert.ok(body.split('\r\n').every((line) => line.length <= 76));
  const db = tempDb();
  saveGmailTokens(db, 'adler-house', { email: 'support@adlerhouse.co', refresh_token: 'rt', access_token: 'at', expires_in: 3600 });
  const ok = await checkSendAs(db, 'adler-house', fakeGoogle().impl);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.aliases, [{ email: 'support@adlerhouse.co', verified: true, isDefault: true }]);
  const denied = await checkSendAs(db, 'adler-house', async () => ({ ok: false, status: 403, json: async () => ({}) }));
  assert.deepEqual({ ok: denied.ok, error: denied.error }, { ok: false, error: 'cannot verify aliases' });
  assert.ok(!/gmail\.(settings|modify)/.test(fs.readFileSync(path.join(ROOT, 'server/cs/gmail.js'), 'utf8').match(/const SCOPES = .*/)[0]));
});

// ---------------------------------------------------------------- 6. safety
test('safety: nothing sends except an explicit approve-send / bulk-send click', async () => {
  const db = tempDb();
  const google = fakeGoogle();
  await runAllStores(db, { now: NOW });
  db.prepare('UPDATE cs_stores SET qa_sample_rate = 0').run();
  const { server, call } = await serve(appFor(db, { now: () => NOW, gmailFactory: (d, s) => realGmailAdapter(d, s, google.impl) }));
  try {
    const outCount = () => count(db, `SELECT COUNT(*) AS n FROM cs_messages WHERE direction = 'out'`);
    const id = (thread) => ticket(db, thread).id;

    // A drafted ticket can never be sent.
    const drafted = id('thr-wismo-1');
    assert.equal(ticket(db, 'thr-wismo-1').status, 'drafted');
    assert.deepEqual((await sendTicket(db, drafted)).error, "not sendable from 'drafted'");
    const bulk = await call('POST', '/api/cs/tickets/bulk-send', { ids: [drafted] });
    assert.equal(bulk.body.results[0].error, "not sendable from 'drafted'");

    // run / redraft / move / macros / notes / context never send.
    await call('POST', '/api/cs/run', {});
    await call('POST', `/api/cs/tickets/${drafted}/redraft`, { instruction: 'shorter' });
    await call('POST', `/api/cs/tickets/${drafted}/move`, { store_slug: 'adler-bay' });
    await call('GET', `/api/cs/macros?ticket=${drafted}`);
    await call('POST', `/api/cs/tickets/${drafted}/notes`, { body: 'internal' });
    await call('GET', `/api/cs/tickets/${drafted}/context`);
    assert.equal(outCount(), 0);
    assert.equal(google.calls.sends.length, 0);
    assert.ok(!google.calls.urls.some((u) => u.endsWith('/messages/send')));

    // Non-money ticket: one click sends (mock -> sent_mock).
    const plain = id('thr-currency-1');
    const sent = await call('POST', `/api/cs/tickets/${plain}/approve-send`, {});
    assert.equal(sent.status, 200);
    assert.equal(sent.body.status, 'sent');
    assert.equal(sent.body.sent, 'mock');
    assert.ok(db.prepare(`SELECT 1 FROM cs_events WHERE ticket_id = ? AND kind = 'sent_mock'`).get(plain));
    assert.equal(db.prepare(`SELECT from_email FROM cs_messages WHERE ticket_id = ? AND direction = 'out'`).get(plain).from_email, 'support@adlerhouse.co');
    assert.equal(google.calls.sends.length, 0); // mock never touches Gmail

    // Money ticket: held for QA, nothing written.
    const money = id('thr-return-1');
    const before = outCount();
    const held = await call('POST', `/api/cs/tickets/${money}/approve-send`, {});
    assert.equal(held.body.status, 'qa_hold');
    assert.equal(held.body.sent, false);
    assert.ok(held.body.reason);
    assert.equal(outCount(), before);
    assert.equal(ticket(db, 'thr-return-1').status, 'qa_hold');
    const noConfirm = await call('POST', `/api/cs/tickets/${money}/approve-send`, {});
    assert.equal(noConfirm.status, 400);
    assert.match(noConfirm.body.error, /QA confirmation required/);
    assert.equal(outCount(), before);
    const confirmed = await call('POST', `/api/cs/tickets/${money}/approve-send`, { qa_confirm: true });
    assert.equal(confirmed.body.status, 'sent');
    assert.equal(outCount(), before + 1);
    assert.ok(db.prepare(`SELECT 1 FROM cs_reviews WHERE ticket_id = ? AND role = 'qa' AND decision = 'approve'`).get(money));

    // Sent tickets and spam can't be re-sent / approved.
    assert.equal((await call('POST', `/api/cs/tickets/${money}/approve-send`, { qa_confirm: true })).status, 400);
    const spam = id('thr-bounce-1');
    assert.equal((await call('POST', `/api/cs/tickets/${spam}/approve-send`, {})).status, 400);

    // A stale edit never survives a redraft.
    const edit = id('thr-processing-1');
    await call('POST', `/api/cs/tickets/${edit}/approve`, { edited_body: 'STALE EDIT' });
    await call('POST', `/api/cs/tickets/${edit}/redraft`, {});
    const afterRedraft = await call('POST', `/api/cs/tickets/${edit}/approve-send`, {});
    assert.equal(afterRedraft.body.status, 'sent');
    assert.notEqual(db.prepare(`SELECT body_text FROM cs_messages WHERE ticket_id = ? AND direction = 'out'`).get(edit).body_text, 'STALE EDIT');
  } finally {
    server.close();
  }
});

test('safety: poll cycle with a real adapter pulls and drafts but never sends; scheduler is off under test / SUPPORT_CRON=0', async () => {
  const db = tempDb();
  saveGmailTokens(db, 'adler-house', { email: 'support@adlerhouse.co', refresh_token: 'rt', access_token: 'at', expires_in: 3600 });
  const google = fakeGoogle();
  const base = google.impl;
  google.impl = async (url, init) => {
    google.calls.urls.push(String(url));
    if (String(url).includes('/threads?')) return { ok: true, status: 200, json: async () => ({ threads: [{ id: 'poll-1' }] }) };
    if (String(url).includes('/threads/poll-1')) return { ok: true, status: 200, json: async () => ({ id: 'poll-1', messages: [{ id: 'p-1', threadId: 'poll-1', labelIds: ['INBOX'], payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'Pat <pat@example.com>' }, { name: 'To', value: 'support@adlerbay.com' }, { name: 'Subject', value: 'Where is my order #2088' }, { name: 'Date', value: 'Thu, 12 Nov 2026 10:00:00 +0000' }], body: { data: b64url('Where is my order #2088?') } } }] }) };
    return base(url, init);
  };
  const sendsBefore = google.calls.sends.length;
  const result = await runMailbox(db, 'adler-house', { now: NOW, gmail: realGmailAdapter(db, 'adler-house', google.impl), lookup: async () => ({ found: false }), newerThanDays: 2, poll: true });
  assert.equal(result.status, 'ok');
  assert.equal(ticket(db, 'poll-1').store_slug, 'adler-bay');
  assert.equal(ticket(db, 'poll-1').last_inbound_at, '2026-11-12T10:00:00.000Z'); // RFC 2822 date stored as ISO
  assert.equal(google.calls.sends.length, sendsBefore);
  assert.ok(google.calls.urls.every((u) => !u.endsWith('/messages/send')));
  assert.ok(google.calls.urls.some((u) => u.includes('newer_than%3A2d')));
  assert.equal(count(db, `SELECT COUNT(*) AS n FROM cs_messages WHERE direction = 'out'`), 0);

  assert.equal(pollInterval(undefined), 15);
  assert.equal(pollInterval('0'), 0);
  assert.equal(pollInterval('2'), 5);
  assert.equal(pollInterval('30'), 30);
  const scheduler = startCsScheduler(db); // NODE_ENV=test: no timers at all
  scheduler.stop();
  const savedEnv = { env: process.env.NODE_ENV, cron: process.env.SUPPORT_CRON, poll: process.env.SUPPORT_POLL_MINUTES };
  process.env.NODE_ENV = 'production';
  process.env.SUPPORT_CRON = '0';
  try {
    const off = startCsScheduler(db);
    assert.deepEqual(Object.keys(off), ['stop']); // returns the no-op scheduler
    off.stop();
  } finally {
    process.env.NODE_ENV = savedEnv.env;
    if (savedEnv.cron === undefined) delete process.env.SUPPORT_CRON; else process.env.SUPPORT_CRON = savedEnv.cron;
  }
});

// ---------------------------------------------------------------- 7. routes
test('routes: move, redraft, notes, context, SLA, stores, macros', async () => {
  const db = tempDb();
  await runAllStores(db, { now: NOW });
  db.prepare('UPDATE cs_stores SET qa_sample_rate = 0').run();
  const checkSendAsImpl = async () => ({ ok: true, aliases: [{ email: 'support@adlerhouse.co', verified: true, isDefault: true }], error: null });
  const { server, call } = await serve(appFor(db, { now: () => NOW + 30 * 3600000, checkSendAsImpl }));
  try {
    const id = (thread) => ticket(db, thread).id;
    const versions = (ticketId) => count(db, 'SELECT MAX(version) AS n FROM cs_drafts WHERE ticket_id = ?', ticketId);

    // redraft: new version, status back to drafted, nothing sent
    const proc = id('thr-processing-1');
    await call('POST', `/api/cs/tickets/${proc}/approve`, {});
    assert.equal(ticket(db, 'thr-processing-1').status, 'approved');
    const v0 = versions(proc);
    const redraft = await call('POST', `/api/cs/tickets/${proc}/redraft`, { instruction: 'shorter' });
    assert.equal(redraft.status, 200);
    assert.equal(versions(proc), v0 + 1);
    assert.equal(ticket(db, 'thr-processing-1').status, 'drafted');
    assert.equal(redraft.body.draft.version, v0 + 1);

    // move: same mailbox only, new store + locale draft, event
    const wismo = id('thr-wismo-1');
    const w0 = versions(wismo);
    const moved = await call('POST', `/api/cs/tickets/${wismo}/move`, { store_slug: 'adler-bay' });
    assert.equal(moved.status, 200);
    const afterMove = ticket(db, 'thr-wismo-1');
    assert.equal(afterMove.store_slug, 'adler-bay');
    assert.equal(afterMove.routed_by, 'manual');
    assert.equal(versions(wismo), w0 + 1);
    assert.ok(db.prepare(`SELECT 1 FROM cs_events WHERE ticket_id = ? AND kind = 'moved'`).get(wismo));
    assert.ok(!/\b(color|favorite|zip code)\b/i.test(moved.body.draft.body));

    // 409 on duplicate thread, 400 on other mailbox / unknown
    const dup = id('thr-currency-1');
    db.prepare(`INSERT INTO cs_tickets (store_slug, gmail_thread_id, status, created_at, updated_at) VALUES ('adler-bay', 'thr-currency-1', 'new', 'x', 'x')`).run();
    assert.equal((await call('POST', `/api/cs/tickets/${dup}/move`, { store_slug: 'adler-bay' })).status, 409);
    createStore(db, { slug: 'solo-shop', name: 'Solo Shop', market: 'US' });
    assert.equal((await call('POST', '/api/cs/stores', { store_slug: 'solo-shop', display_name: 'Solo Shop', support_email: 'help@solo.example.com' })).status, 200);
    assert.equal((await call('POST', `/api/cs/tickets/${proc}/move`, { store_slug: 'solo-shop' })).status, 400);
    assert.equal((await call('POST', `/api/cs/tickets/${proc}/move`, { store_slug: 'nope' })).status, 400);

    // notes
    const note = await call('POST', `/api/cs/tickets/${proc}/notes`, { body: 'Called supplier', author: 'va' });
    assert.equal(note.status, 200);
    assert.equal((await call('POST', `/api/cs/tickets/${proc}/notes`, { body: '  ' })).status, 400);
    const detail = await call('GET', `/api/cs/tickets/${proc}`);
    assert.equal(detail.body.notes.length, 1);
    assert.equal(detail.body.notes[0].body, 'Called supplier');
    assert.equal(detail.body.store.display_name, 'Adler House');
    assert.equal(detail.body.store.locale, 'en-US');
    assert.ok(detail.body.sla.state);
    assert.equal((await call('GET', `/api/cs/tickets/${proc}/notes`)).body.notes.length, 1);

    // context: mock facts, history <= 5, admin url shape
    const ctx = await call('GET', `/api/cs/tickets/${id('thr-return-1')}/context`);
    assert.equal(ctx.status, 200);
    assert.equal(ctx.body.order.found, true);
    assert.ok(ctx.body.history.length >= 1 && ctx.body.history.length <= 5);
    assert.match(ctx.body.admin_url, /^https:\/\/[^/]+\/admin\/orders\/\d+$/);
    assert.equal(ctx.body.refunded_total, 0);
    assert.match(ctx.body.supplier_note, /Order #/);
    const failing = await serve(appFor(db, { lookupFor: () => async () => { throw new Error('shopify down'); } }));
    try {
      const bad = await failing.call('GET', `/api/cs/tickets/${id('thr-return-1')}/context?fresh=1`);
      assert.equal(bad.status, 200);
      assert.equal(bad.body.order.found, false);
      assert.deepEqual(bad.body.history, []);
      assert.match(bad.body.error, /shopify down/);
    } finally { failing.server.close(); }

    // SLA with an injected clock (30 h after NOW)
    const list = await call('GET', '/api/cs/tickets?status=drafted');
    assert.ok(list.body.tickets.every((t) => t.sla && ['ok', 'due_soon', 'overdue', 'done'].includes(t.sla.state)));
    assert.ok(list.body.tickets.some((t) => t.sla.state === 'overdue'));
    const summary = await call('GET', '/api/cs/summary');
    assert.ok(summary.body.overdue >= 1);
    assert.ok(summary.body.counts._all); // shape kept
    const due = Date.parse('2026-11-14T00:00:00Z');
    assert.equal(computeSla({ status: 'drafted', due_at: new Date(due).toISOString() }, 24, due - 20 * 3600000).state, 'ok');
    assert.equal(computeSla({ status: 'drafted', due_at: new Date(due).toISOString() }, 24, due - 5 * 3600000).state, 'due_soon');
    assert.equal(computeSla({ status: 'drafted', due_at: new Date(due).toISOString() }, 24, due + 1000).state, 'overdue');
    assert.equal(computeSla({ status: 'sent', due_at: new Date(due).toISOString() }, 24, due + 1e9).state, 'done');

    // /cs/stores extras
    createStore(db, { slug: 'urban-parker', name: 'Urban Parker', market: 'US' });
    const stores = await call('GET', '/api/cs/stores');
    assert.ok(stores.body.available_stores.some((s) => s.slug === 'urban-parker'));
    assert.ok(!stores.body.available_stores.some((s) => s.slug === 'adler-house'));
    const mailbox = stores.body.mailboxes.find((m) => m.mailbox_slug === 'adler-house');
    assert.deepEqual(mailbox.stores.sort(), ['adler-bay', 'adler-house']);
    const status = Object.fromEntries(mailbox.send_as.addresses.map((a) => [a.store_slug, a.status]));
    assert.deepEqual(status, { 'adler-house': 'verified', 'adler-bay': 'missing' });
    assert.ok(!/refresh|_enc|token/i.test(Object.keys(JSON.parse(JSON.stringify(stores.body))).join(',')));

    const created = await call('POST', '/api/cs/stores', { store_slug: 'urban-parker', display_name: 'Urban Parker', support_email: 'support@urban-parker.com', mailbox_slug: 'adler-house', locale: 'en-US' });
    assert.equal(created.status, 200);
    assert.equal(created.body.store.mailbox_slug, 'adler-house');
    assert.ok(created.body.store.agent_name && created.body.store.signature.includes('Urban Parker'));
    assert.equal((await call('POST', '/api/cs/stores', { store_slug: 'urban-parker' })).status, 409);
    assert.equal((await call('POST', '/api/cs/stores', { store_slug: 'not-a-store' })).status, 400);
    assert.equal((await call('PUT', '/api/cs/stores/urban-parker', { locale: 'xx-XX' })).status, 400);
    assert.equal((await call('PUT', '/api/cs/stores/urban-parker', { mailbox_slug: 'adler-bay' })).status, 400); // alias of an alias
    assert.equal((await call('PUT', '/api/cs/stores/adler-house', { mailbox_slug: 'adler-bay' })).status, 400);
    const put = await call('PUT', '/api/cs/stores/urban-parker', { locale: 'en-GB', sla_hours: 12, aliases: 'hello@urban-parker.com', display_name: 'UP', mailbox_slug: '' });
    assert.equal(put.status, 200);
    assert.deepEqual([put.body.store.locale, put.body.store.sla_hours, put.body.store.mailbox_slug], ['en-GB', 12, null]);

    // gmail/start refuses alias stores
    process.env.GMAIL_OAUTH_CLIENT_ID = 'id.example';
    process.env.GMAIL_OAUTH_CLIENT_SECRET = 'secret';
    try {
      const alias = await call('GET', '/api/cs/gmail/start?store=adler-bay');
      assert.equal(alias.status, 400);
      assert.match(alias.body.error, /Connect Gmail on Adler House; this store is an alias/);
      const owner = await call('GET', '/api/cs/gmail/start?store=adler-house');
      assert.equal(owner.status, 200);
      assert.match(owner.body.url, /accounts\.google\.com/);
    } finally {
      delete process.env.GMAIL_OAUTH_CLIENT_ID;
      delete process.env.GMAIL_OAUTH_CLIENT_SECRET;
    }

    // macros CRUD + rendering (UK localisation, unknown var left literal)
    const bayTicket = id('thr-ukreturn-1');
    const list1 = await call('GET', `/api/cs/macros?ticket=${bayTicket}`);
    assert.equal(list1.body.macros.length, 15);
    const track = list1.body.macros.find((m) => m.title === 'Tracking update');
    assert.match(track.rendered, /#2088/);
    assert.match(track.rendered, /LP523456789CN/);
    const made = await call('POST', '/api/cs/macros', { title: 'Colour check', body: 'Which color? Ask the neighbors. {{unknown_var}} for {{order_number}}', store_slug: null });
    assert.equal(made.status, 200);
    const rendered = (await call('GET', `/api/cs/macros?ticket=${bayTicket}`)).body.macros.find((m) => m.id === made.body.macro.id).rendered;
    assert.equal(rendered, 'Which colour? Ask the neighbours. {{unknown_var}} for #2088');
    const usRendered = (await call('GET', `/api/cs/macros?ticket=${id('thr-currency-1')}`)).body.macros.find((m) => m.id === made.body.macro.id).rendered;
    assert.match(usRendered, /Which color\?/);
    const upd = await call('PUT', `/api/cs/macros/${made.body.macro.id}`, { title: 'Color check', store_slug: 'adler-bay' });
    assert.equal(upd.body.macro.store_slug, 'adler-bay');
    assert.ok(!(await call('GET', `/api/cs/macros?ticket=${id('thr-currency-1')}`)).body.macros.some((m) => m.id === made.body.macro.id), 'store-specific macro hidden from other stores');
    assert.equal((await call('POST', '/api/cs/macros', { title: '', body: 'x' })).status, 400);
    assert.equal((await call('DELETE', `/api/cs/macros/${made.body.macro.id}`)).status, 200);
    assert.equal((await call('DELETE', `/api/cs/macros/${made.body.macro.id}`)).status, 404);
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM cs_tickets'), 14);
  } finally {
    server.close();
  }
});

test('renderMacro keeps unknown or empty vars literal', () => {
  assert.equal(renderMacro('Hi {{customer_first_name}} {{nope}} {{x}}', { customer_first_name: 'Ann', x: '' }, 'en-US'), 'Hi Ann {{nope}} {{x}}');
});

// ----------------------------------------------------------------- 8. drafts
test('drafts: locale rules, fallback spelling, QA catches US-isms and the other store', async () => {
  const db = tempDb();
  const house = getCsStore(db, 'adler-house');
  const bay = getCsStore(db, 'adler-bay');
  assert.equal(PROMPT_VERSION, 'v7');
  // The shared playbook names every store; the per-store persona part above it must not.
  const persona = (text) => text.split('PLAYBOOK (follow it')[0];
  const uk = buildSystemPrompt(bay);
  assert.match(uk, /British English \(colour, parcel, postcode, cancelled, apologise; £ amounts; dates like 12 Dec 2026\)/);
  assert.match(uk, /Adler Bay/);
  assert.ok(!/Adler House/.test(persona(uk)));
  const us = buildSystemPrompt(house);
  assert.match(us, /American English \(color, package, ZIP code, canceled; \$ amounts\)/);
  assert.ok(!/Adler Bay/.test(persona(us)));

  assert.equal(localize('Check with neighbors about the color https://x.example/color 12.50', 'en-GB'), 'Check with neighbours about the colour https://x.example/color 12.50');
  const decision = { template_key: 'general.currency', intent: 'BILLING', action: { type: 'none' }, action_type: 'none' };
  const fallbackUk = renderFallback({ decision: { ...decision, template_key: 'track.delivered' }, facts: { order_number: '#2088', delivered_at: '2026-11-06', tracking: { number: 'LP523456789CN', url: 'https://t.17track.net/en#nums=LP523456789CN' }, currency: 'GBP' }, store: bay });
  assert.match(fallbackUk, /neighbours/);
  assert.match(fallbackUk, /https:\/\/t\.17track\.net\/en#nums=LP523456789CN/);
  const fallbackUs = renderFallback({ decision: { ...decision, template_key: 'track.delivered' }, facts: { order_number: '#1', delivered_at: '2026-11-06', currency: 'USD' }, store: house });
  assert.match(fallbackUs, /neighbors/);
  const ladder = renderFallback({ decision: { template_key: 'return.standard', action: { pct: 30, amount: 17.99 }, intent: 'RETURN_COM' }, facts: { order_number: '#2088', paid_total: 59.97, currency: 'GBP' }, store: bay });
  assert.match(ladder, /30% refund \(£17\.99\)/);
  assert.ok(qaDraft(ladder, { decision: { template_key: 'return.standard', action: { pct: 30, amount: 17.99 } }, facts: { paid_total: 59.97, currency: 'GBP' }, store: bay, otherStores: [house] }).ok);

  const base = { decision, facts: { currency: 'GBP' }, otherStores: [house] };
  const flagged = qaDraft('Hi, we apologize for the color mix-up.', { ...base, store: bay });
  assert.equal(flagged.ok, false);
  assert.match(flagged.reasons.join(';'), /US spelling/);
  assert.ok(qaDraft('Hi, we apologise for the colour mix-up.', { ...base, store: bay }).ok);
  const wrongStore = qaDraft(`Thanks for writing to Adler House. Return to ${house.return_address}.`, { ...base, store: bay });
  assert.match(wrongStore.reasons.join(';'), /other store/);
  assert.match(wrongStore.reasons.join(';'), /return address/);
  assert.match(qaDraft('The colour is fine, we cancelled it.', { decision, facts: { currency: 'USD' }, store: house, otherStores: [bay] }).reasons.join(';'), /British spelling/);
});

// ----------------------------------------------------------------- 9. supplier
test('supplier note: order, items, tracking, intent — never the customer', () => {
  const facts = {
    order_number: '#1042', customer_email: 'maria@example.com', customer_first_name: 'Maria',
    shipping_address: { name: 'Maria Lopez', address1: '1 Main St', city: 'Austin', zip: '78701', country: 'US' },
    line_items: [{ title: 'Vancouver Wool Coat', qty: 2, price: 64.99 }],
    tracking: { number: 'YT2026112233445566', url: '', shipped_at: '2026-11-02T09:00:00Z' },
  };
  const note = buildSupplierNote(facts, 'WISMO');
  assert.match(note, /#1042/);
  assert.match(note, /2x Vancouver Wool Coat/);
  assert.match(note, /YT2026112233445566/);
  assert.match(note, /t\.17track\.net/);
  assert.match(note, /2026-11-02/);
  assert.match(note, /where the parcel is/);
  for (const secret of ['maria@example.com', 'Maria', 'Lopez', 'Main St', 'Austin', '78701', '@']) assert.ok(!note.includes(secret), secret);
  assert.ok(!/\+?\d[\d\s().-]{8,}\d/.test(note.replace(/YT\d+/g, '').replace(/\d{4}-\d\d-\d\d/, '')), 'no phone-like numbers');
});

// ---------------------------------------------------------------- 10. wiring
test('wiring: UI strings, scoped CSS, env docs', () => {
  const page = fs.readFileSync(path.join(ROOT, 'src/cs/SupportPage.jsx'), 'utf8');
  assert.ok(page.includes('approve-send'));
  assert.ok(page.includes('/api/cs/macros'));
  assert.ok(page.includes('/context'));
  assert.ok(page.includes('/api/cs/stores'), 'store filter is built from the API');
  assert.ok(!page.includes("['adler-house', 'Adler House']"));
  assert.ok(!page.includes('JSON.stringify'));
  const settings = fs.readFileSync(path.join(ROOT, 'src/cs/SupportSettings.jsx'), 'utf8');
  assert.ok(!settings.includes('JSON.stringify'));

  const css = fs.readFileSync(path.join(ROOT, 'src/styles.css'), 'utf8');
  const start = css.indexOf('/* CS-V2');
  const end = css.indexOf('/* Import v2 */');
  assert.ok(start > 0 && end > start, 'CS-V2 marker present before the next section');
  const block = css.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors = [...block.matchAll(/([^{}]+)\{/g)].map((m) => m[1].trim()).filter((sel) => !sel.startsWith('@'));
  assert.ok(selectors.length > 40);
  for (const group of selectors) {
    for (const sel of group.split(',')) assert.ok(sel.trim().startsWith('.cs'), `selector outside .cs: ${sel.trim()}`);
  }
  assert.match(fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8'), /SUPPORT_POLL_MINUTES/);
});
