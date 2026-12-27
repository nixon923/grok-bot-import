// R114: support desk v6, the calm desk. Readable email text (no HTML/CSS/tracking links),
// the "what happened" story, chargeback risk with reasons, the how-to-handle guide,
// one marker per inbox row, objection rules in the prompt, dark-mode Send contrast.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { openDatabase } from '../server/db.js';
import { chargebackRisk, handleGuide, moodOf, story } from '../server/cs/approach.js';
import { cleanEmailText, htmlToText, looksLikeHtml } from '../server/cs/cleanText.js';
import { listDeskTickets, rowMark } from '../server/cs/desk.js';
import { deskTicket } from '../server/cs/deskRoutes.js';
import { extractText } from '../server/cs/gmail.js';
import { buildSystemPrompt, formatThread, PROMPT_VERSION } from '../server/cs/prompts.js';
import { runStore } from '../server/cs/run.js';
import { getCsStore } from '../server/cs/schema.js';

process.env.SUPPORT_MOCK = '1';
const NOW = Date.parse('2026-12-25T06:00:00Z');
const DAY = 86400000;
mock.timers.enable({ apis: ['Date'], now: NOW });
const tempDb = () => openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r114-')) });
const b64 = (s) => Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_');

const SHOPIFY_HTML = `<!DOCTYPE html><html><head><title>Order AH1350 confirmed</title>
<style type="text/css">.button__cell { background: #1990C6; } @media (max-width: 600px) { .container { width: 94% !important; } }</style>
<!--[if mso]><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]--></head>
<body><span class="preheader" style="display:none">&#847; &zwnj; &nbsp; &#847; &zwnj; &nbsp;</span>
<table class="body"><tr><td><h2>Order #AH1350</h2></td></tr><tr><td><p>Thank you for your order!</p></td></tr>
<tr><td><a href="https://www.adlerhouse.co/_t/c/v3/AACIDiRhfBMkWskq">View your order</a></td></tr><tr><td>We&rsquo;re getting it ready &amp; will email you.</td></tr></table></body></html>`;

// Yahoo/AOL-style plain text of a forwarded Shopify email: CSS rules, link targets, image tags.
const FORWARDED_TEXT = `Hi,

They are too tight. How do I return them?

Thanks,
Alex

---------- Forwarded message ---------
From: Adler House <store+93165781239@t.shopifyemail.com>
Subject: Order #AH1350 confirmed

.button__cell {
  background: #1990C6;
}
@media (max-width: 600px) {
  .container { width: 94% !important; }
}
Adler House
<https://www.adlerhouse.co/_t/c/v3/AADlXkstfbOyOSa6PEiUziywTjhVQBoRm4Ej_Af0NixRpUykIDOb3Ib_72Srenf9f5FhAq3nXXy6IV2I4rA4OogUMlujf6veH1fDukuwbbvSJ8UQTzR6ySu9MDpi22eVVDoNxAOMnT4i0YKX37qfPNdxydJ>
Order #AH1350
Track order with [image: Shop]
<https://www.adlerhouse.co/_t/c/v3/AABvczD3OOtDWWk7mJb15kmkvShgGkdeat94zxFR0Tv>`;

test('clean text: Shopify HTML becomes plain sentences (no head, CSS, comments, padding)', () => {
  assert.equal(looksLikeHtml(SHOPIFY_HTML), true);
  const text = htmlToText(SHOPIFY_HTML);
  assert.match(text, /Order #AH1350/);
  assert.match(text, /Thank you for your order!/);
  assert.match(text, /We\u2019re getting it ready & will email you\./);
  assert.match(text, /View your order/);
  for (const junk of ['button__cell', '@media', '{', 'PixelsPerInch', '96', '\u034f', 'zwnj', '<', 'Order AH1350 confirmed']) assert.ok(!text.includes(junk), `left "${junk}" in: ${text}`);
});

test('clean text: forwarded plain text loses CSS, link targets and [image:] tags, keeps the customer', () => {
  const text = cleanEmailText(FORWARDED_TEXT);
  assert.match(text, /^Hi,\n\nThey are too tight\. How do I return them\?/);
  assert.match(text, /Order #AH1350/);
  for (const junk of ['button__cell', '@media', 'background:', '!important', '<https', '[image', 'adlerhouse.co/_t']) assert.ok(!text.includes(junk), `left "${junk}"`);
  // A short link the customer typed stays; a giant one is shortened; colons in sentences survive.
  assert.equal(cleanEmailText('Tracking: https://t.17track.net/en#nums=YT123 and my size is M: thanks!'), 'Tracking: https://t.17track.net/en#nums=YT123 and my size is M: thanks!');
  assert.equal(cleanEmailText(`see https://x.co/${'a'.repeat(200)} ok`), 'see [link] ok');
  assert.equal(cleanEmailText(''), '');
  assert.equal(cleanEmailText(null), '');
});

test('clean text: Gmail intake reads HTML hiding in a text/plain part, and HTML-only mail', () => {
  const plainHtml = { mimeType: 'multipart/alternative', parts: [{ mimeType: 'text/plain', body: { data: b64(SHOPIFY_HTML) } }] };
  assert.ok(!extractText(plainHtml).includes('button__cell'));
  assert.match(extractText(plainHtml), /Thank you for your order!/);
  const htmlOnly = { mimeType: 'text/html', body: { data: b64(SHOPIFY_HTML) } };
  assert.ok(!extractText(htmlOnly).includes('@media'));
  const normal = { mimeType: 'text/plain', body: { data: b64('Where is my order #1042?') } };
  assert.equal(extractText(normal), 'Where is my order #1042?');
});

test('clean text: the writer sees the clean thread, and forwards fold away', () => {
  const thread = formatThread([{ own: false, at: '2026-12-15T22:28:07Z', text: FORWARDED_TEXT }]);
  assert.match(thread, /They are too tight/);
  assert.ok(!thread.includes('Forwarded message'), 'the forwarded Shopify email is not sent to the writer');
  assert.ok(!thread.includes('button__cell'));
});

// Ticket 45 (real shape): fit return, chargeback threat, offer, chose return, shipped it back.
const T45 = [
  { direction: 'in', sent_at: '2026-12-15T22:28:07Z', body_text: FORWARDED_TEXT },
  { direction: 'in', sent_at: '2026-12-16T22:12:33Z', body_text: "Hi,\n\nI haven't received a reply to my previous email.\nIf I don't receive a reply by tomorrow, I will contact my credit card\ncompany to file a chargeback.\n\nBest,\nAlex" },
  { direction: 'out', sent_at: '2026-12-17T02:36:39Z', body_text: "Hi Alex,\n\nYou have two options:\n1. Keep the sneakers and we'll refund 50% ($45.00)\n2. Return them to our address." },
  { direction: 'in', sent_at: '2026-12-21T06:05:33Z', body_text: 'Hi Clara,\n\nThanks for the reply.\n\nI would like to return the sneakers for a full refund.\n\nBest,\nAlex\n\nOn Wed, Dec 16, 2026 at 6:36 PM Adler House Support <support@adlerhouse.co>\nwrote:\n\n> Hi Alex,' },
  { direction: 'out', sent_at: '2026-12-24T17:50:33Z', body_text: 'Hi Alex, thanks for your note.' },
  { direction: 'in', sent_at: '2026-12-24T19:55:54Z', body_text: "Hi Clara,\n\nI didn't initiate a chargeback.\n\nI replied and sent\nthe snickers yesterday by UPS 1Z3330GX6700027410.\nPlease send me the refund once you receive the snickers." },
];
const FACTS = { found: true, order_number: '#AH1350', created_at: '2026-11-21T00:00:00Z', paid_total: 89.99, currency: 'USD', fulfillment_status: 'fulfilled', tracking: { number: 'GFUS01086361624326', carrier: 'YunExpress', shipped_at: '2026-11-28T00:00:00Z' } };

test('story: what happened, dated, in plain words (negated threats are not threats)', () => {
  const s = story({ facts: FACTS, messages: T45, limit: 10 });
  const texts = s.map((e) => e.text);
  assert.deepEqual(texts, [
    'Ordered · $89.99', 'Shipped · YunExpress', 'Wants to return it (fit)', 'Threatened a chargeback',
    'We offered 50% back', 'Chose to return it', 'We replied', 'Sent it back by UPS · 1Z3330GX6700027410',
  ]);
  assert.equal(s[0].date, 'Nov 21');
  assert.equal(s.find((e) => e.text === 'Threatened a chargeback').tone, 'red');
  assert.equal(story({ facts: FACTS, messages: T45 }).length, 7, 'keeps the newest 7');
  assert.equal(moodOf(T45), 'neutral');
});

test('story: repeat messages merge, opened chargebacks and Shopify disputes show in red', () => {
  const again = [
    { direction: 'in', sent_at: '2026-12-20T10:00:00Z', body_text: 'Hello?' },
    { direction: 'in', sent_at: '2026-12-21T10:00:00Z', body_text: 'Hello??' },
    { direction: 'in', sent_at: '2026-12-22T10:00:00Z', body_text: 'Anyone there' },
  ];
  assert.deepEqual(story({ messages: again }).map((e) => e.text), ['Wrote to us', 'Wrote again 2×, no reply yet']);
  const opened = story({ facts: { ...FACTS, has_open_dispute: true }, messages: [{ direction: 'in', sent_at: '2026-12-22T10:00:00Z', body_text: "I've opened a chargeback with my bank." }] });
  assert.ok(opened.some((e) => e.text === 'Says they opened a chargeback' && e.tone === 'red'));
  assert.ok(opened.some((e) => e.text === 'Chargeback open in Shopify'));
});

test('chargeback risk: filed, high when a threat is unanswered, medium once they calm down', () => {
  const store = { sla_hours: 24 };
  assert.deepEqual(chargebackRisk({ facts: { ...FACTS, has_open_dispute: true }, messages: T45 }).level, 'filed');
  const threatOnly = T45.slice(0, 2);
  const high = chargebackRisk({ ticket: { intent: 'DISPUTE' }, facts: FACTS, messages: threatOnly, store, now: NOW });
  assert.equal(high.level, 'high');
  assert.match(high.reasons[0], /Threatened a chargeback Dec 16$/);
  assert.ok(high.reasons.some((r) => /Waiting 9 days for us/.test(r)));
  const calmer = chargebackRisk({ ticket: { intent: 'DISPUTE' }, facts: FACTS, messages: T45, store, now: NOW });
  assert.equal(calmer.level, 'medium');
  assert.match(calmer.reasons[0], /calmer since/);
  const refunded = chargebackRisk({ facts: { ...FACTS, refunds: [{ amount: 89.99 }] }, messages: threatOnly, store, now: NOW });
  assert.notEqual(refunded.level, 'high');
  assert.ok(refunded.reasons.includes('Already refunded in full'));
  const calm = chargebackRisk({ facts: { ...FACTS, tracking: { ...FACTS.tracking, shipped_at: new Date(NOW - 3 * DAY).toISOString() } }, messages: [{ direction: 'in', sent_at: new Date(NOW - 3600000).toISOString(), body_text: 'What size should I get?' }], store, now: NOW });
  assert.deepEqual(calm, { level: 'low', score: 0, reasons: [] });
  const notMe = chargebackRisk({ messages: [{ direction: 'in', sent_at: '2026-12-24T10:00:00Z', body_text: 'I did not place this order, someone used my card' }], now: NOW });
  assert.ok(notMe.reasons.includes('They say they did not place the order'));
});

test('guide: the playbook for the customer in front of you, or nothing when routine', () => {
  const at = (h) => new Date(NOW - h * 3600000).toISOString();
  const pick = (messages, extra = {}) => handleGuide({ messages, ...extra })?.key || null;
  assert.equal(pick(T45, { facts: FACTS }), 'agreed');
  assert.equal(pick(T45.slice(0, 2), { facts: FACTS }), 'threat');
  assert.equal(pick(T45, { facts: { ...FACTS, has_open_dispute: true } }), 'filed');
  const offered = [{ direction: 'out', sent_at: at(30), body_text: 'We can refund 30% and you keep it.' }, { direction: 'in', sent_at: at(2), body_text: 'No thanks, I want my money back, a full refund.' }];
  assert.equal(pick(offered, { offers: [{ pct: 30, status: 'offered' }] }), 'declined');
  assert.equal(pick([{ direction: 'in', sent_at: at(2), body_text: 'This is a SCAM and totally unacceptable!!!' }]), 'angry');
  assert.equal(pick([{ direction: 'in', sent_at: at(2), body_text: 'I would like to talk to my lawyer about this' }]), 'legal');
  assert.equal(pick([{ direction: 'in', sent_at: at(2), body_text: 'Where is my order?' }], { ticket: { intent: 'WISMO' } }), null);
  assert.equal(pick([{ direction: 'in', sent_at: at(9), body_text: 'Hi' }, { direction: 'in', sent_at: at(2), body_text: 'Hello?' }]), 'waiting');
  const g = handleGuide({ messages: T45.slice(0, 2), facts: FACTS });
  assert.equal(g.tips.length, 3);
  assert.equal(g.tone, 'red');
});

test('desk: ticket detail carries the story, risk, guide and clean message text', async () => {
  const db = tempDb();
  await runStore(db, 'adler-house', { now: NOW - DAY });
  const id = db.prepare('SELECT id FROM cs_tickets ORDER BY id LIMIT 1').get().id;
  db.prepare('UPDATE cs_messages SET body_text = ? WHERE ticket_id = ? AND direction = ?').run(FORWARDED_TEXT, id, 'in');
  const detail = deskTicket(db, id, { now: NOW });
  assert.ok(Array.isArray(detail.story) && detail.story.length >= 1);
  assert.ok(['low', 'medium', 'high', 'filed'].includes(detail.risk.level));
  assert.ok(Array.isArray(detail.risk.reasons));
  assert.ok('guide' in detail && 'mood' in detail);
  const text = detail.messages.find((m) => m.direction === 'in').body_text;
  assert.ok(!text.includes('button__cell') && !text.includes('<https'), 'the desk shows readable text');
  assert.match(db.prepare('SELECT body_text FROM cs_messages WHERE ticket_id = ? AND direction = ?').get(id, 'in').body_text, /button__cell/, 'the original stays stored');
});

test('inbox: at most one marker per row, and only when it changes what you do', async () => {
  assert.deepEqual(rowMark({ order_facts_json: JSON.stringify({ has_open_dispute: true }) }), { kind: 'risk', label: 'Chargeback filed' });
  assert.deepEqual(rowMark({ subject: 'Re: order', preview: 'I will file a chargeback tomorrow', has_draft: 1 }), { kind: 'risk', label: 'Chargeback risk' });
  assert.deepEqual(rowMark({ risk: 'fraud' }), { kind: 'risk', label: 'Not their order' });
  assert.deepEqual(rowMark({ status: 'escalated', has_draft: 1 }), { kind: 'manager', label: 'Manager' });
  assert.deepEqual(rowMark({ draft_status: 'pending_claude', has_draft: 0 }), { kind: 'writing', label: 'Writing' });
  assert.deepEqual(rowMark({ has_draft: 1, action_type: 'offer_partial_refund_30' }), { kind: 'money', label: 'Refund' });
  assert.deepEqual(rowMark({ has_draft: 1 }, { safe: true }), { kind: 'ready', label: 'Ready' });
  assert.equal(rowMark({ has_draft: 1 }), null);
  const db = tempDb();
  await runStore(db, 'adler-house', { now: NOW - DAY });
  const list = listDeskTickets(db, { view: 'open', now: NOW });
  assert.ok(list.tickets.length > 0);
  for (const t of list.tickets) {
    assert.ok('mark' in t);
    assert.ok(!/<https?:/.test(t.preview), 'previews are clean');
  }
});

test('prompt v6: objection and anger rules reach the writer', () => {
  assert.equal(PROMPT_VERSION, 'v6');
  const db = tempDb();
  const prompt = buildSystemPrompt(getCsStore(db, 'adler-house'), { playbook: '' });
  assert.match(prompt, /Objections, handled kindly and firmly/);
  assert.match(prompt, /I want a full refund, not a partial/);
  assert.match(prompt, /Angry or upset: open with one sincere, specific sorry/);
  assert.match(prompt, /Do not re-offer options/);
});

test('UI: dark theme colours never point at themselves, and Send stays readable in both themes', () => {
  const support = fs.readFileSync(new URL('../src/cs/support.css', import.meta.url), 'utf8');
  assert.doesNotMatch(support, /--sx-([a-z0-9-]+):\s*var\(--sx-\1\)/, 'a self-referencing variable leaves the button transparent');
  const desk = fs.readFileSync(new URL('../src/cs/desk.css', import.meta.url), 'utf8');
  const dark = desk.match(/\.sx\.sx-dark \{([^}]*)\}/)[1];
  for (const v of ['--dk-send:', '--dk-send-ink:', '--dk-warn-btn:', '--dk-warn-btn-ink:']) assert.ok(dark.includes(v), `${v} set for dark`);
  assert.match(dark, /--dk-warn-btn-ink: #1d1d1f/, 'Confirm & send: dark text on amber');
  const page = fs.readFileSync(new URL('../src/cs/SupportPage.jsx', import.meta.url), 'utf8');
  assert.ok(!/<Thumb /.test(page), 'no product photos in the inbox');
  assert.ok(!/storeHue|sx-store-dot/.test(page), 'no per-store colour dots');
});

test('v7: styled, escaped and Outlook HTML reads as text, not code', () => {
  assert.equal(cleanEmailText('Hello\n<p dir="ltr" style="margin:0">My parcel is late</p>'), 'Hello\n\nMy parcel is late');
  assert.equal(cleanEmailText('&lt;table style=&quot;width:100%&quot;&gt;&lt;tr&gt;&lt;td&gt;Order #1234&lt;/td&gt;&lt;/tr&gt;&lt;/table&gt;'), 'Order #1234');
  assert.equal(cleanEmailText('<o:p></o:p> Hello <span lang=EN-US>world</span>'), 'Hello world');
  assert.equal(cleanEmailText('v\\:* {behavior:url(#default#VML);}\no\\:* {behavior:url(#default#VML);}\nHello'), 'Hello');
  assert.equal(cleanEmailText('I paid 5 < 10 and a > b, is <that> ok?'), 'I paid 5 < 10 and a > b, is <that> ok?', 'plain text with angle brackets stays');
  assert.equal(looksLikeHtml('<b>one</b> tag pair'), true);
  assert.equal(looksLikeHtml('a <b> lonely'), false);
});

test('v7: inbox sorts newest or oldest first by their latest email', async () => {
  const db = tempDb();
  await runStore(db, 'adler-house', { now: NOW - DAY });
  const at = (list) => list.tickets.map((t) => t.last_inbound_at);
  const newest = at(listDeskTickets(db, { view: 'open', sort: 'newest', now: NOW }));
  const oldest = at(listDeskTickets(db, { view: 'open', sort: 'oldest', now: NOW }));
  assert.ok(newest.length > 1);
  assert.deepEqual(newest, [...newest].sort().reverse());
  assert.deepEqual(oldest, [...oldest].sort());
});
