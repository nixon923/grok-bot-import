import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { classifyNoise } from '../server/cs/spam.js';
import { findOrderNumber, findTrackingNumber, identify, parseSender } from '../server/cs/identify.js';
import { classifyIntent, decide } from '../server/cs/policy.js';

const NOW = Date.parse('2026-11-13T12:00:00Z');
const fixtures = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'test/fixtures/cs/threads.json'), 'utf8'));
const scenario = (key) => fixtures.scenarios.find((s) => s.key === key);
const msg = (key) => scenario(key).thread.messages[0];

const US_STORE = {
  currency: 'USD', jurisdiction: 'US', cancel_window_hours: 3, return_window_days: 30,
  ladder_first_pct: 30, ladder_label_pct: 50, vip_order_value: 250,
  delay_code: 'THANKS15OFF', delay_code_pct: 15, delay_comp_threshold_days: 7,
};
const UK_STORE = { ...US_STORE, currency: 'GBP', jurisdiction: 'UK' };

// --- Spam rules --------------------------------------------------------------

test('bounce, noreply auto-reply, and vendor pitch are NOISE', () => {
  const bounce = classifyNoise({ ...msg('spam-bounce'), bodyText: msg('spam-bounce').body });
  assert.equal(bounce.noise, true);

  const autoReply = classifyNoise({
    from: 'no-reply@somestore.com', subject: 'Out of office',
    headers: { 'Auto-Submitted': 'auto-replied' }, bodyText: 'I am away until Monday.',
  });
  assert.equal(autoReply.noise, true);

  const pitch = classifyNoise({ ...msg('vendor-pitch'), bodyText: msg('vendor-pitch').body, isKnownCustomer: false });
  assert.equal(pitch.noise, true);
  assert.equal(pitch.reason, 'vendor pitch');
});

test('a real customer WISMO is not noise; a thank-you-only note closes', () => {
  const wismo = classifyNoise({ ...msg('wismo-tracking'), bodyText: msg('wismo-tracking').body, isKnownCustomer: true });
  assert.equal(wismo.noise, false);

  const thanks = classifyNoise({ ...msg('thanks-only'), bodyText: msg('thanks-only').body, isKnownCustomer: true });
  assert.equal(thanks.noise, true);
  assert.equal(thanks.reason, 'thank-you only');
});

// --- Identify ----------------------------------------------------------------

test('identify extracts #1042 and a 17track-looking number from sample bodies', () => {
  assert.equal(findOrderNumber('Where is my order #1042?'), '#1042');
  assert.equal(findOrderNumber('my order number is 1042'), '#1042');
  assert.equal(findOrderNumber('ref AH1042 please'), 'AH1042');
  assert.equal(findTrackingNumber('tracking LP123456789CN not moving'), 'LP123456789CN');
  assert.equal(findTrackingNumber('my tracking is YT2026112233445566'), 'YT2026112233445566');
  assert.equal(findTrackingNumber('call me at 604 555 0100'), '', 'phone numbers are not tracking');

  const parsed = identify({ from: 'Maria Lopez <maria.lopez@example.com>', subject: 'Order #1042', bodyText: 'tracking YT2026112233445566' });
  assert.equal(parsed.order_number, '#1042');
  assert.equal(parsed.tracking_number, 'YT2026112233445566');
  assert.equal(parsed.email, 'maria.lopez@example.com');
  assert.equal(parsed.name, 'Maria Lopez');
  assert.deepEqual(parseSender('plain@example.com'), { name: '', email: 'plain@example.com' });
});

// --- Policy goldens ----------------------------------------------------------

test('eligible return offers 30% of the paid total: $89.99 -> $27.00', () => {
  const s = scenario('return-eligible');
  const d = decide({ text: s.thread.messages[0].body, facts: s.order, store: US_STORE, now: NOW });
  assert.equal(d.intent, 'RETURN_COM');
  assert.equal(d.action_type, 'offer_partial_refund_30');
  assert.equal(d.action.amount, 27.0);
  assert.equal(d.action.currency, 'USD');
  assert.equal(d.template_key, 'return.standard');
  assert.equal(d.escalate, false);
});

test('a prepaid-label request moves to the 50% offer', () => {
  const s = scenario('label-request');
  const d = decide({ text: s.thread.messages[0].body, facts: s.order, store: US_STORE, now: NOW });
  assert.equal(d.action_type, 'offer_partial_refund_50');
  assert.equal(d.action.amount, 27.5, '50% of 54.99 rounded to 2dp');
  assert.equal(d.template_key, 'return.label_request');
});

test('cancel: unfulfilled at 1 hour is allowed; shipped is denied', () => {
  const inside = scenario('cancel-inside');
  const ok = decide({ text: inside.thread.messages[0].body, facts: inside.order, store: US_STORE, now: NOW });
  assert.equal(ok.intent, 'CANCEL');
  assert.equal(ok.action_type, 'cancel_order');
  assert.equal(ok.allowed, true);

  const shipped = scenario('cancel-shipped');
  const no = decide({ text: shipped.thread.messages[0].body, facts: shipped.order, store: US_STORE, now: NOW });
  assert.equal(no.intent, 'CANCEL');
  assert.equal(no.action_type, 'none', 'no cancel action when shipped');
  assert.equal(no.allowed, false);
});

test('an open chargeback always escalates and never carries a refund action', () => {
  const s = scenario('chargeback');
  const d = decide({ text: s.thread.messages[0].body, facts: s.order, store: US_STORE, now: NOW });
  assert.equal(d.intent, 'DISPUTE');
  assert.equal(d.action_type, 'escalate_dispute');
  assert.equal(d.escalate, true);
  assert.equal(d.risk, 'dispute');
  assert.ok(!/refund/.test(d.action.type));

  // Even a plain return request escalates while a dispute is open on the order.
  const sneaky = decide({ text: 'I want to return this for a refund', facts: s.order, store: US_STORE, now: NOW });
  assert.equal(sneaky.action_type, 'escalate_dispute');
});

test('UK change-of-mind includes the full-return option flag', () => {
  const s = scenario('uk-return');
  const d = decide({ text: s.thread.messages[0].body, facts: s.order, store: UK_STORE, now: NOW });
  assert.equal(d.intent, 'RETURN_COM');
  assert.equal(d.include_full_return, true);
  assert.equal(d.action_type, 'offer_partial_refund_30');
  assert.equal(d.action.amount, 18.0, '30% of 59.99');
  assert.equal(d.action.currency, 'GBP');

  const us = decide({ text: scenario('return-eligible').thread.messages[0].body, facts: scenario('return-eligible').order, store: US_STORE, now: NOW });
  assert.equal(us.include_full_return, false);
});

test('WISMO routes: tracking, processing, and no-order', () => {
  const tracked = scenario('wismo-tracking');
  const a = decide({ text: tracked.thread.messages[0].body, facts: tracked.order, store: US_STORE, now: NOW });
  assert.equal(a.intent, 'WISMO');
  assert.equal(a.template_key, 'track.in_transit');
  assert.equal(a.action_type, 'none');

  const processing = scenario('wismo-processing');
  const b = decide({ text: processing.thread.messages[0].body, facts: processing.order, store: US_STORE, now: NOW });
  assert.equal(b.template_key, 'track.processing');

  const c = decide({ text: 'Where is my order?', facts: { found: false }, store: US_STORE, now: NOW });
  assert.equal(c.action_type, 'ask_order_number');
  assert.equal(c.template_key, 'track.no_order');
});

test('fault claims ask for a photo first; currency and size-label stay no-action', () => {
  const defect = decide({ text: 'My coat arrived damaged with a ripped sleeve, order #1042', facts: scenario('wismo-tracking').order, store: US_STORE, now: NOW });
  assert.equal(defect.intent, 'DEFECT');
  assert.equal(defect.action_type, 'ask_photo');

  const currency = scenario('currency-faq');
  const cur = decide({ text: currency.thread.messages[0].body, facts: currency.order, store: US_STORE, now: NOW });
  assert.equal(cur.intent, 'BILLING');
  assert.equal(cur.template_key, 'general.currency');
  assert.equal(cur.action_type, 'none');

  const label = scenario('size-label');
  const lab = decide({ text: label.thread.messages[0].body, facts: label.order, store: US_STORE, now: NOW });
  assert.equal(lab.intent, 'SIZE_LABEL');
  assert.equal(lab.template_key, 'general.size_label');
});

test('VIP orders carry vip risk; unknown text asks for the model', () => {
  const vipFacts = { ...scenario('return-eligible').order, paid_total: 300 };
  const vip = decide({ text: 'I want to return this', facts: vipFacts, store: US_STORE, now: NOW });
  assert.equal(vip.risk, 'vip');

  const odd = decide({ text: 'zxqv blorp', facts: null, store: US_STORE, now: NOW });
  assert.equal(odd.intent, 'OTHER');
  assert.equal(odd.needs_model, true);
});

test('classifyIntent catches the ladder of rule intents', () => {
  assert.equal(classifyIntent('I opened a chargeback with my bank').intent, 'DISPUTE');
  assert.equal(classifyIntent('please cancel my order').intent, 'CANCEL');
  assert.equal(classifyIntent('the address is wrong on my order').intent, 'MODIFY');
  assert.equal(classifyIntent('send me a prepaid label').label_requested, true);
  assert.equal(classifyIntent('it is too small and does not fit').intent, 'SIZE');
  assert.equal(classifyIntent('where do you ship from?').intent, 'ORIGIN');
  assert.equal(classifyIntent('stuck at customs').intent, 'CUSTOMS');
});
