// R111 — P&L: COGS check on active products only, order-by-order reconciliation
// against supplier invoices. Support: "not received, refund me" on an unshipped
// order is never a keep-it partial refund; phone numbers are not order numbers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { productCogs, syncProductStatus } from '../server/pnl/desk/products.js';
import { reconcile, reconcileOrders } from '../server/pnl/desk/reconcile.js';
import { aggregateLedger } from '../server/pnl/desk/ledger.js';
import { classifyIntent, decide } from '../server/cs/policy.js';
import { mentionedOrderNumbers } from '../server/cs/desk.js';

const NOW = '2026-12-22T20:00:00Z';
const tempDb = () => openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r111-')) });
const P = (n) => `gid://shopify/Product/${n}`;

function seedOrder(db, { id, name, day, net, unit = null, fulfilled = '', cancelled = '', fees = 2, lines = [] }) {
  db.prepare(`INSERT INTO pnl_orders (store_slug, order_id, name, name_key, day, created_at, updated_at, channel, net, total, tax, cancelled_at, fulfilled_at,
    unit_cost, cost_missing_value, fees_real, fx_fee_real, gateway, test, synced_at) VALUES ('adler-house', ?, ?, ?, ?, ?, ?, 'online', ?, ?, 0, ?, ?, ?, 0, ?, 0, 'shopify_payments', 0, ?)`)
    .run(id, name, name.replace('#', ''), day, `${day}T12:00:00Z`, `${day}T12:00:00Z`, net, net, cancelled, fulfilled, unit, fees, NOW);
  lines.forEach((l, i) => db.prepare(`INSERT INTO pnl_order_lines (store_slug, order_id, idx, product_id, product_title, qty, gross, unit_cost) VALUES ('adler-house', ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, i, l.product_id, l.title || 'Boots', l.qty || 1, l.gross ?? net, l.unit_cost ?? null));
}
function seedInvoice(db, ref, lines) {
  const id = db.prepare(`INSERT INTO pnl_cogs_invoices (store_slug, ref, supplier, currency, total, fx_to_store, created_at) VALUES ('adler-house', ?, 'WinWin', 'USD', 0, 1, ?)`).run(ref, NOW).lastInsertRowid;
  for (const [order, amount, date = ''] of lines) {
    db.prepare(`INSERT INTO pnl_cogs_invoice_lines (invoice_id, store_slug, order_name, order_date, amount, amount_store) VALUES (?, 'adler-house', ?, ?, ?, ?)`).run(id, order, date, amount, amount);
  }
}

test('COGS check: high/low list ACTIVE products only; drafts and archived are counted, not listed', async () => {
  const db = tempDb();
  seedOrder(db, { id: 'o1', name: '#AH1001', day: '2026-12-05', net: 50, fulfilled: '2026-12-06T00:00:00Z', lines: [{ product_id: P(1), title: 'Live boot' }] });
  seedOrder(db, { id: 'o2', name: '#AH1002', day: '2026-12-05', net: 50, fulfilled: '2026-12-06T00:00:00Z', lines: [{ product_id: P(2), title: 'Draft boot' }] });
  seedOrder(db, { id: 'o3', name: '#AH1003', day: '2026-12-05', net: 50, fulfilled: '2026-12-06T00:00:00Z', lines: [{ product_id: P(3), title: 'Unknown boot' }] });
  seedInvoice(db, 'W1', [['AH1001', 25], ['AH1002', 25], ['AH1003', 25]]); // 50% COGS each → high

  // Status comes from one Shopify `nodes` call per 250 products.
  const calls = [];
  const graphql = async (q, vars) => {
    calls.push(vars.ids);
    return { data: { nodes: vars.ids.map((id) => (id === P(1) ? { id, status: 'ACTIVE', title: 'Live boot' } : id === P(2) ? { id, status: 'DRAFT', title: 'Draft boot' } : null)) }, errors: [] };
  };
  const st = await syncProductStatus(db, 'adler-house', { graphql, nowIso: NOW });
  assert.equal(st.status, 'ok');
  assert.equal(st.calls, 1);
  assert.equal(calls[0].length, 3);
  // P(3) came back null (deleted on Shopify).
  assert.equal(db.prepare("SELECT status FROM pnl_product_status WHERE product_id = ?").get(P(3)).status, 'DELETED');

  const r = productCogs(db, 'adler-house', '2026-12-01', '2026-12-31');
  assert.deepEqual(r.high.map((p) => p.title), ['Live boot']);
  assert.equal(r.not_active, 2);
  assert.equal(r.products.find((p) => p.product_id === P(2)).status, 'DRAFT');

  // A wrong-shaped answer stores nothing (never marks products deleted by mistake).
  db.prepare('DELETE FROM pnl_product_status').run();
  const bad = await syncProductStatus(db, 'adler-house', { graphql: async () => ({ data: {}, errors: [{ message: 'Access denied' }] }), nowIso: NOW });
  assert.equal(bad.status, 'error');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM pnl_product_status').get().n, 0);
  // Status unknown → still listed (better shown than silently hidden).
  assert.equal(productCogs(db, 'adler-house', '2026-12-01', '2026-12-31').high.length, 3);
});

test('reconcile: per-order Shopify vs invoice, with the checks that need a person', () => {
  const db = tempDb();
  seedOrder(db, { id: 'a', name: '#AH2001', day: '2026-12-02', net: 60, unit: 18, fulfilled: '2026-12-03T00:00:00Z' }); // invoiced, ok
  seedOrder(db, { id: 'b', name: '#AH2002', day: '2026-12-02', net: 60, unit: 18, fulfilled: '2026-12-03T00:00:00Z' }); // shipped, no invoice
  seedOrder(db, { id: 'c', name: '#AH2003', day: '2026-12-02', net: 60, unit: 18, cancelled: '2026-12-02T15:00:00Z' }); // billed but cancelled
  seedOrder(db, { id: 'd', name: '#AH2004', day: '2026-12-02', net: 40, unit: 10, fulfilled: '2026-12-03T00:00:00Z' }); // two invoices + gap + loss
  seedInvoice(db, 'W1', [['AH2001', 19], ['AH2003', 18], ['AH2004', 30], ['AH9999', 12, '2026-12-02']]);
  seedInvoice(db, 'W2', [['AH2004', 15]]);

  const r = reconcileOrders(db, 'adler-house', '2026-12-01', '2026-12-31', { nowIso: NOW });
  const by = Object.fromEntries(r.rows.map((x) => [x.order, x]));
  assert.equal(by['#AH2001'].cogs_source, 'invoice');
  assert.deepEqual(by['#AH2001'].checks, []);
  assert.equal(by['#AH2001'].profit, 60 - 2 - 19);
  assert.deepEqual(by['#AH2002'].checks, ['shipped_no_invoice']);
  assert.equal(by['#AH2002'].cogs_source, 'shopify');
  assert.ok(by['#AH2003'].checks.includes('invoice_on_cancelled'));
  assert.equal(by['#AH2003'].revenue, 0);
  assert.deepEqual(by['#AH2004'].checks.sort(), ['cost_gap', 'double_invoice', 'loss']);
  assert.equal(by['#AH2004'].invoice_cost, 45);
  assert.deepEqual(r.unmatched, [{ order: 'AH9999', amount: 12, ref: 'W1' }]);
  assert.equal(r.totals.orders, 4);
  assert.equal(r.totals.invoiced, 3);
  assert.ok(r.checks.find((c) => c.code === 'unmatched_line').n === 1);
  assert.match(r.csv.split('\n')[0], /^order,day,channel,status/);
  assert.ok(r.csv.includes('AH9999'));
});

test('reconcile totals agree with the P&L ledger day totals', () => {
  const orders = [
    { order_id: 'x', name: '#AH1', name_key: 'AH1', day: '2026-12-02', net: 80, total: 80, gateway: 'shopify_payments', fees_real: null, fulfilled_at: '2026-12-03', unit_cost: 20 },
    { order_id: 'y', name: '#AH2', name_key: 'AH2', day: '2026-12-02', net: 50, total: 50, gateway: 'paypal', fees_real: null, fulfilled_at: '' },
  ];
  const settings = { cogs_target_pct: 0.33 };
  const cfg = { currency: 'USD', feePct: 0.029, feeFixed: 0.3 };
  const day = aggregateLedger({ orders, settings, cfg, invoiceCost: new Map([['AH1', 25]]) }).get('2026-12-02');
  const rec = reconcile({ orders, invoiceLines: [{ order_name: 'AH1', amount_store: 25, invoice_id: 1 }], settings, cfg, now: Date.parse(NOW) });
  assert.equal(rec.totals.fees, day.fees);
  assert.equal(rec.totals.cogs, day.cogs);
  assert.equal(rec.totals.revenue, day.revenue);
});

const STORE = { currency: 'USD', jurisdiction: 'US', cancel_window_hours: 3, return_window_days: 30, ladder_first_pct: 30, ladder_label_pct: 50, vip_order_value: 250, processing_days_max: 5 };
const UNSHIPPED = { found: true, order_number: '#AH1387', created_at: '2026-11-28T10:00:00Z', paid_total: 159.99, currency: 'USD', fulfillment_status: 'unfulfilled', tracking: null, delivered_at: null };
const EVA = 'List order, #: AH1387\nSent from my iPhone\nI purchased boots and was charged 11/28/26 to my account and to date have not received. Please refund my account asap. Please respond to this message\nAnd contact me\nTel#: 631-428-2156\nEva Sansone';

test('support: "not received, refund me" on an unshipped order → manager, no partial refund, no return address', () => {
  assert.equal(classifyIntent(EVA).intent, 'WISMO');
  const d = decide({ text: EVA, facts: UNSHIPPED, store: STORE, now: Date.parse('2026-12-23T15:00:00Z') });
  assert.equal(d.intent, 'WISMO');
  assert.equal(d.escalate, true);
  assert.equal(d.template_key, 'track.overdue');
  assert.equal(d.risk, 'late_unshipped');
  assert.ok(!/partial_refund/.test(d.action_type));
  assert.equal(d.refund_requested, true);

  // Same message two days after the order: still processing, no escalation.
  const early = decide({ text: EVA, facts: { ...UNSHIPPED, created_at: '2026-12-21T10:00:00Z' }, store: STORE, now: Date.parse('2026-12-23T15:00:00Z') });
  assert.equal(early.template_key, 'track.processing');
  assert.equal(early.escalate, false);
});

test('support: return / size words on a never-shipped order never get the keep-it ladder', () => {
  const now = Date.parse('2026-12-23T15:00:00Z');
  const ret = decide({ text: 'Please process this return and refund me', facts: UNSHIPPED, store: STORE, now });
  assert.equal(ret.escalate, true);
  assert.ok(!/partial_refund/.test(ret.action_type));
  // Fresh order + refund ask → cancel rules.
  const fresh = decide({ text: 'I want a refund please', facts: { ...UNSHIPPED, created_at: '2026-12-23T14:00:00Z' }, store: STORE, now });
  assert.equal(fresh.intent, 'CANCEL');
  // Shipped orders keep the normal ladder.
  const shipped = decide({ text: 'Please process this return', facts: { ...UNSHIPPED, fulfillment_status: 'fulfilled', tracking: { number: 'YT1234567890123', shipped_at: '2026-12-01T00:00:00Z' }, delivered_at: '2026-12-10T00:00:00Z' }, store: STORE, now });
  assert.equal(shipped.action_type, 'offer_partial_refund_30');
});

test('support: intent wording edge cases', () => {
  assert.equal(classifyIntent("I haven't received my refund yet").intent, 'REFUND_STATUS');
  assert.equal(classifyIntent('I never got a reply about my return').intent, 'RETURN_COM');
  assert.equal(classifyIntent("haven't received the return label").intent, 'RETURN_COM');
  assert.equal(classifyIntent('Package never arrived, refund please').intent, 'WISMO');
  assert.equal(classifyIntent('my order is late and I still have not received it').intent, 'DELAY');
});

test('support: phone numbers, dates, money and ZIP codes are not order numbers', () => {
  assert.deepEqual(mentionedOrderNumbers(EVA, 'AH'), ['1387']);
  assert.deepEqual(mentionedOrderNumbers('Smithtown, NY 11787 — order AH1387, paid $159.99 on 2026-11-28', 'AH'), ['1387']);
  assert.deepEqual(mentionedOrderNumbers('Orders AH1387 and AH1402', 'AH').sort(), ['1387', '1402']);
  assert.deepEqual(mentionedOrderNumbers('Re: Order #1042 and order 1043', ''), ['1042', '1043']);
});

test('support: late unshipped order shows a manager flag', async () => {
  const { edgeFlags } = await import('../server/cs/desk.js');
  const flags = edgeFlags({ ticket: { subject: 'List order', intent: 'WISMO' }, facts: UNSHIPPED, messages: [{ direction: 'in', body_text: EVA }], store: STORE, now: Date.parse('2026-12-23T15:00:00Z') });
  const late = flags.find((f) => f.key === 'late_unshipped');
  assert.ok(late && late.manager);
  assert.ok(!flags.some((f) => f.key === 'multiple_orders'));
});
