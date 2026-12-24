import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { runStore, resweepOpenNoise } from '../server/cs/run.js';
import { classifyNoise } from '../server/cs/spam.js';
import { findOrderNumber, findTrackingNumber, identify } from '../server/cs/identify.js';

process.env.SUPPORT_MOCK = '1';
const NOW = Date.parse('2026-12-24T12:00:00Z');
const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-cs-v3-')) });
const ticket = (threadId) => db.prepare('SELECT * FROM cs_tickets WHERE gmail_thread_id = ?').get(threadId);

const customer = (id, threadId, body, extra = {}) => ({
  id, threadId, from: 'Jamie Rivera <jamie@example.com>', to: 'support@adlerhouse.co', subject: 'Return label',
  date: '2026-12-23T10:00:00Z', headers: {}, labelIds: ['INBOX'], bodyText: body, ...extra,
});
const draft = (id, threadId) => ({
  id, threadId, from: 'Adler House <support@adlerhouse.co>', to: 'jamie@example.com', subject: 'Re: Return label',
  date: '2026-12-23T11:00:00Z', headers: {}, labelIds: ['DRAFT'], bodyText: 'Hi Jamie, draft reply',
});
const adapter = (threads) => ({
  mock: true,
  async listThreads() { return Object.keys(threads).map((id) => ({ id, spam: threads[id].spam })); },
  async getThread(id) { return { id, messages: threads[id].messages }; },
});
const lookup = async ({ orderNumber, email }) => (orderNumber === '#1900' || email === 'jamie@example.com'
  ? { found: true, order_number: '#1900', paid_total: 49.99, currency: 'USD', fulfillment_status: 'fulfilled' }
  : { found: false });

test('a Gmail draft as the last message does not hide the customer', async () => {
  const gmail = adapter({ 'thr-draft': { messages: [customer('m1', 'thr-draft', 'Still waiting for a return label for #1900'), draft('d1', 'thr-draft')] } });
  const result = await runStore(db, 'adler-house', { now: NOW, gmail, lookup });
  assert.equal(result.pulled, 1);
  const t = ticket('thr-draft');
  assert.ok(t);
  assert.notEqual(t.status, 'closed');
  const out = db.prepare(`SELECT COUNT(*) AS n FROM cs_messages WHERE ticket_id = ? AND direction = 'out'`).get(t.id).n;
  assert.equal(out, 0); // the draft is never stored as our reply
});

test('a ticket closed by a draft (older build) is repaired and reopened', async () => {
  const id = db.prepare(`INSERT INTO cs_tickets (store_slug, gmail_thread_id, customer_email, customer_name, subject, status, last_inbound_at, created_at, updated_at)
    VALUES ('adler-house', 'thr-old', 'jamie@example.com', 'Jamie', 'Return label', 'closed', ?, ?, ?)`).run('2026-12-22T10:00:00Z', '2026-12-22T10:00:00Z', '2026-12-22T12:00:00Z').lastInsertRowid;
  db.prepare(`INSERT INTO cs_messages (ticket_id, direction, gmail_message_id, from_email, snippet, body_text, sent_at, created_at) VALUES (?, 'in', 'om1', 'jamie@example.com', '', 'where is my label #1900', ?, ?)`).run(id, '2026-12-22T10:00:00Z', '2026-12-22T10:00:00Z');
  db.prepare(`INSERT INTO cs_messages (ticket_id, direction, gmail_message_id, from_email, snippet, body_text, sent_at, created_at) VALUES (?, 'out', 'od1', 'support@adlerhouse.co', '', 'draft', ?, ?)`).run(id, '2026-12-22T11:00:00Z', '2026-12-22T11:00:00Z');
  db.prepare(`INSERT INTO cs_events (ticket_id, store_slug, kind, detail, created_at) VALUES (?, 'adler-house', 'replied_outside_app', '', ?)`).run(id, '2026-12-22T12:00:00Z');
  const gmail = adapter({ 'thr-old': { messages: [customer('om1', 'thr-old', 'where is my label #1900'), draft('od1', 'thr-old')] } });
  await runStore(db, 'adler-house', { now: NOW, gmail, lookup });
  const t = ticket('thr-old');
  assert.notEqual(t.status, 'closed');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM cs_messages WHERE ticket_id = ? AND direction = 'out'`).get(id).n, 0);
});

test('spam folder: keeps a real customer, drops junk silently', async () => {
  const junk = { id: 'sj1', threadId: 'thr-spam-junk', from: 'Win Big <promo@casino.biz>', to: 'support@adlerhouse.co', subject: 'You won', date: '2026-12-23T10:00:00Z', headers: {}, labelIds: ['SPAM'], bodyText: 'Claim your prize' };
  const gmail = adapter({
    'thr-spam-cust': { spam: true, messages: [customer('sc1', 'thr-spam-cust', 'Hi, my order #1900 has not arrived', { labelIds: ['SPAM'] })] },
    'thr-spam-junk': { spam: true, messages: [junk] },
  });
  await runStore(db, 'adler-house', { now: NOW, gmail, lookup });
  assert.ok(ticket('thr-spam-cust'));
  assert.equal(ticket('thr-spam-junk'), undefined);
});

test('noise rules: DMARC, tool digests, TestFlight, cold outreach; customers pass', () => {
  const n = (from, subject, bodyText = '', known = false) => classifyNoise({ from, subject, bodyText, headers: {}, isKnownCustomer: known }).noise;
  assert.equal(n('Microsoft <dmarcreport@microsoft.com>', 'Report Domain: adlerhouse.co Submitter: protection.outlook.com Report-ID: 1'), true);
  assert.equal(n('someone@outlook.com', '[Preview] Report Domain: adlerhouse.co Submitter: enterprise.protection.outlook.'), true);
  assert.equal(n('Track123 <service@track123.com>', 'Your weekly report of Track123 (Dec 10 - Dec 17)'), true);
  assert.equal(n('X via TestFlight <no_reply@email.apple.com>', 'X has invited you to test Y'), true);
  assert.equal(n('Ruth <ruth@studio.co>', 'one photo of any Adler House product', 'We create UGC'), true);
  assert.equal(n('Sam <sam@agency.io>', 'closing this out for Adler House', 'Closing the loop on my orders idea'), true);
  assert.equal(n('Alex <alex@example.com>', 'Fw: Order #ABAY9001 confirmed', 'Please confirm dispatch', true), false);
  assert.equal(n('Jo <jo@gmail.com>', 'Refund', 'I want to return my boots #1234'), false);
});

test('resweep moves old junk tickets out of Open', () => {
  const id = db.prepare(`INSERT INTO cs_tickets (store_slug, gmail_thread_id, customer_email, subject, status, created_at, updated_at)
    VALUES ('adler-house', 'thr-dmarc', 'x@outlook.com', 'Report Domain: adlerhouse.co Submitter: protection.outlook.com', 'escalated', ?, ?)`).run('2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z').lastInsertRowid;
  db.prepare(`INSERT INTO cs_messages (ticket_id, direction, gmail_message_id, from_email, snippet, body_text, sent_at, created_at) VALUES (?, 'in', 'dm1', 'dmarcreport@microsoft.com', '', 'report', ?, ?)`).run(id, '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z');
  assert.ok(resweepOpenNoise(db, ['adler-house'], NOW) >= 1);
  assert.equal(db.prepare('SELECT status FROM cs_tickets WHERE id = ?').get(id).status, 'spam');
});

test('links in forwarded Shopify mail do not create fake order or tracking numbers', () => {
  const body = 'Please confirm ABAY9001\nView your order<https://adlerbay.com/_t/c/v3/AAExampleToken0000000000-abcdefghij_klmnop-YT1234567890123456abc>';
  assert.equal(findTrackingNumber(identify({ subject: '', bodyText: body, from: 'a@b.com' }).tracking_number), '');
  assert.equal(findOrderNumber('Fw: Order #ABAY9001 confirmed'), 'ABAY9001');
});

test('platform complaints (BBB, Shopify complaint notice) are never noise and escalate as legal', async () => {
  const { decide } = await import('../server/cs/policy.js');
  const n = (from, subject, bodyText = '') => classifyNoise({ from, subject, bodyText, headers: {}, isKnownCustomer: false }).noise;
  assert.equal(n('Better Business Bureau <complaints@mbc.bbb.org>', 'You have a New Message from BBB Serving Mainland B.C. Consumer Complaint #25612799', 'Click to unsubscribe'), false);
  assert.equal(n('Shopify <no-reply@shopify.com>', 'Shopify customer complaint notice', 'identified an issue related to order number 123'), false);
  assert.equal(n('Shopify <no-reply@shopify.com>', 'Your payout is on the way'), true);
  const d = decide({ text: 'Shopify customer complaint notice\nThe customer identified an issue', store: { currency: 'USD' } });
  assert.equal(d.intent, 'LEGAL');
  assert.equal(d.escalate, true);
});
