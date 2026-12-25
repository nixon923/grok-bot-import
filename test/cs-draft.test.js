import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { decide } from '../server/cs/policy.js';
import { TEMPLATES, buildSystemPrompt, buildUserPrompt, renderFallback, fillTemplate, templateVars } from '../server/cs/prompts.js';
import { qaDraft } from '../server/cs/qa.js';
import { draftReply, supportMockEnabled } from '../server/cs/draft.js';

process.env.SUPPORT_MOCK = '1';

const NOW = Date.parse('2026-11-13T12:00:00Z');
const fixtures = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'test/fixtures/cs/threads.json'), 'utf8'));
const scenario = (key) => fixtures.scenarios.find((s) => s.key === key);

const STORE = {
  store_slug: 'adler-house', agent_name: 'Clara', signature: 'Clara | Adler House Customer Support',
  currency: 'USD', jurisdiction: 'US', tone_profile: 'warm, short, professional, no filler',
  return_address: 'Adler House, 4144 St George St, Vancouver, BC, Canada, V5V 4A2',
  refund_policy_url: 'https://adler.house/policies/refund-policy',
  ships_from_statement: 'Adler House is based in Vancouver, Canada. To keep products accessible and affordable, we ship most orders directly from our warehouse in China.',
  delay_code: 'THANKS15OFF', delay_code_pct: 15, ladder_first_pct: 30, ladder_label_pct: 50,
  cancel_window_hours: 3, return_window_days: 30, vip_order_value: 250, delay_comp_threshold_days: 7,
  ai_disclosure_mode: 'on_ask',
};

function returnDecision() {
  const s = scenario('return-eligible');
  return { decision: decide({ text: s.thread.messages[0].body, facts: s.order, store: STORE, now: NOW }), facts: s.order };
}

test('QA fails a draft with an invented amount and passes a factual one', () => {
  const { decision, facts } = returnDecision();
  assert.equal(decision.action.amount, 27.0);

  const bad = qaDraft('Hi, we can offer you a $40 refund and you keep the dress.', { decision, facts, store: STORE });
  assert.equal(bad.ok, false);
  assert.match(bad.reasons.join(' '), /\$40/);

  const good = qaDraft(
    'Hi Priya, sorry it was not right. You can keep it with a 30% refund ($27.00), exchange it, or return it for a full refund. Policy: https://adler.house/policies/refund-policy\n\nWarm regards,\nClara | Adler House Customer Support',
    { decision, facts, store: STORE },
  );
  assert.deepEqual(good.reasons, []);
  assert.equal(good.ok, true);
});

test('QA rejects invented codes, banned wording and unsupported refund claims', () => {
  const { decision, facts } = returnDecision();
  assert.equal(qaDraft('Use code SAVE20NOW for a discount.', { decision, facts, store: STORE }).ok, false);
  assert.equal(qaDraft('Use code THANKS15 at checkout.', { decision, facts, store: STORE }).ok, false);
  assert.equal(qaDraft('Sorry from all of us at Alder House.', { decision, facts, store: STORE }).ok, false);
  assert.equal(qaDraft('Your order has been refunded already.', { decision, facts, store: STORE }).ok, false);
  assert.equal(qaDraft('We will email you a prepaid label shortly.', { decision, facts, store: STORE }).ok, false);
  assert.equal(qaDraft('We don\'t provide prepaid labels, but a 30% refund ($27.00) is on the table.', { decision, facts, store: STORE }).ok, true);
});

test('template fallback renders a reviewable draft that passes QA', () => {
  const { decision, facts } = returnDecision();
  const body = renderFallback({ decision, facts, store: STORE });
  assert.match(body, /\$27\.00/);
  assert.match(body, /4144 St George St/);
  assert.match(body, /Clara \| Adler House Customer Support$/);
  assert.equal(qaDraft(body, { decision, facts, store: STORE }).ok, true);
});

test('every template placeholder resolves from templateVars keys', () => {
  const { decision, facts } = returnDecision();
  const vars = templateVars({ decision, facts, store: STORE });
  for (const [key, template] of Object.entries(TEMPLATES)) {
    for (const match of template.matchAll(/\{\{(\w+)\}\}/g)) {
      assert.ok(match[1] in vars, `${key} placeholder ${match[1]} exists in templateVars`);
    }
    assert.ok(!/\{\{/.test(fillTemplate(template, vars)), `${key} fills completely`);
  }
});

test('prompts carry persona, facts-only rule and banned wording; thread is trimmed', () => {
  const { decision, facts } = returnDecision();
  const system = buildSystemPrompt(STORE);
  assert.match(system, /You are Clara/);
  assert.match(system, /THANKS15OFF/);
  assert.match(system, /Never use: "Sahara"/);
  const user = buildUserPrompt({ decision, facts, store: STORE, thread: 'x'.repeat(20000) });
  assert.ok(user.length < 15000, 'thread trimmed to the last 12000 chars');
  assert.match(user, /DECISION/);
  assert.match(user, /"amount":27/);
});

test('mock mode drafts are labeled mock, pass QA, and never call the network', async () => {
  assert.equal(supportMockEnabled(), true, 'SUPPORT_MOCK=1 implies mock');
  const { decision, facts } = returnDecision();
  const originalFetch = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => { called += 1; throw new Error('no network in mock'); };
  try {
    const draft = await draftReply(null, { store: STORE, decision, facts, thread: 'please refund' });
    assert.equal(draft.is_mock, 1);
    assert.equal(draft.model, 'mock');
    assert.equal(draft.qa_ok, 1);
    assert.equal(draft.prompt_version, 'v6');
    assert.equal(called, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('cancel fallbacks branch on allowed vs denied', () => {
  const inside = scenario('cancel-inside');
  const allowed = decide({ text: inside.thread.messages[0].body, facts: inside.order, store: STORE, now: NOW });
  assert.match(renderFallback({ decision: allowed, facts: inside.order, store: STORE }), /stop before it ships/);

  const shipped = scenario('cancel-shipped');
  const denied = decide({ text: shipped.thread.messages[0].body, facts: shipped.order, store: STORE, now: NOW });
  assert.match(renderFallback({ decision: denied, facts: shipped.order, store: STORE }), /already shipped/);
});
