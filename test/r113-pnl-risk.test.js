// R113 — P&L Monthly: what Shopify's medium-risk orders turned into (chargeback,
// return / refund after shipping, cancelled), this month and the month before,
// with the 120-day chargeback window. No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { ledgerQuery, orderRiskLevel, orderRow, syncLedger, ledgerState, LEDGER_VERSION } from '../server/pnl/desk/ledger.js';
import { orderOutcome, riskOutcomes } from '../server/pnl/desk/risk.js';
import { mountPnlDesk } from '../server/pnl/desk/routes.js';

const NOW = '2026-12-22T20:00:00Z';
const slug = 'adler-house';
const tempDb = () => openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r113-')) });

function gql(over = {}) {
  return {
    id: 'gid://shopify/Order/1', name: '#AH1', createdAt: '2026-12-17T12:00:00Z', updatedAt: '2026-12-17T12:05:00Z',
    cancelledAt: null, test: false, sourceName: 'web', taxesIncluded: false, app: { name: 'Online Store' },
    subtotalPriceSet: { shopMoney: { amount: '60.00' } }, totalPriceSet: { shopMoney: { amount: '60.00' } }, totalTaxSet: { shopMoney: { amount: '0' } },
    fulfillments: [], lineItems: { nodes: [] }, refunds: [], transactions: [],
    risk: { recommendation: 'INVESTIGATE', assessments: [{ riskLevel: 'MEDIUM' }] },
    ...over,
  };
}

test('1 risk level per order: medium / high / low, unknown when not assessed', () => {
  assert.equal(orderRiskLevel(gql()), 'medium');
  assert.equal(orderRiskLevel({ risk: { recommendation: 'CANCEL', assessments: [{ riskLevel: 'HIGH' }] } }), 'high');
  assert.equal(orderRiskLevel({ risk: { recommendation: 'ACCEPT', assessments: [{ riskLevel: 'LOW' }] } }), 'low');
  assert.equal(orderRiskLevel({ risk: { recommendation: 'NONE', assessments: [] } }), '');
  assert.equal(orderRiskLevel({}), '');
  assert.equal(orderRow(gql(), { tz: 'America/Los_Angeles', currency: 'USD' }).row.risk_level, 'medium');
  assert.match(ledgerQuery(), /risk \{ recommendation assessments \{ riskLevel \} \}/);
  assert.doesNotMatch(ledgerQuery(true, false), /risk \{/);
  assert.equal(LEDGER_VERSION, 4);
});

test('2 ledger stores risk; a token that cannot read risk drops it once and keeps going', async () => {
  const db = tempDb();
  const qs = [];
  let fail = true;
  const graphql = async (query) => {
    qs.push(query);
    if (fail && /risk \{/.test(query)) throw new Error("Field 'risk' doesn't exist on type 'Order'");
    return { orders: { nodes: [gql(/risk \{/.test(query) ? {} : { risk: undefined })], pageInfo: { hasNextPage: false } } };
  };
  await syncLedger(db, slug, { graphql, nowIso: NOW });
  assert.equal(ledgerState(db, slug).no_risk, true);
  assert.equal(db.prepare('SELECT risk_level FROM pnl_orders').get().risk_level, '');
  assert.doesNotMatch(qs.at(-1), /risk \{/);
  fail = false;
  const db2 = tempDb();
  await syncLedger(db2, slug, { graphql: async () => ({ orders: { nodes: [gql()], pageInfo: { hasNextPage: false } } }), nowIso: NOW });
  assert.equal(db2.prepare('SELECT risk_level FROM pnl_orders').get().risk_level, 'medium');
});

test('3 outcome: chargeback > cancelled > returned after ship > clean', () => {
  const o = { cancelled_at: '', fulfilled_at: '2026-12-02T00:00:00Z' };
  assert.equal(orderOutcome(o, [], [{ status: 'NEEDS_RESPONSE' }]), 'chargeback');
  assert.equal(orderOutcome(o, [{ amount: 30, created_at: '2026-12-10T00:00:00Z' }]), 'returned');
  assert.equal(orderOutcome({ ...o, fulfilled_at: '' }, [{ amount: 30, created_at: '2026-12-01T00:00:00Z' }]), 'cancelled');
  assert.equal(orderOutcome({ ...o, cancelled_at: '2026-12-01T00:00:00Z' }, []), 'cancelled');
  assert.equal(orderOutcome(o, []), 'clean');
});

function seed(db) {
  const ins = db.prepare(`INSERT INTO pnl_orders (store_slug, order_id, name, name_key, day, created_at, channel, net, total, cancelled_at, fulfilled_at, risk_level)
    VALUES (?, ?, ?, ?, ?, ?, 'online', ?, ?, ?, ?, ?)`);
  // December: 4 medium (1 chargeback, 1 returned, 1 cancelled, 1 clean), 2 low (1 returned).
  ins.run(slug, 'o1', '#AH1', 'AH1', '2026-12-02', '2026-12-02T18:00:00Z', 80, 80, '', '2026-12-03T00:00:00Z', 'medium');
  ins.run(slug, 'o2', '#AH2', 'AH2', '2026-12-03', '2026-12-03T18:00:00Z', 60, 60, '', '2026-12-04T00:00:00Z', 'medium');
  ins.run(slug, 'o3', '#AH3', 'AH3', '2026-12-04', '2026-12-04T18:00:00Z', 40, 40, '2026-12-04T19:00:00Z', '', 'medium');
  ins.run(slug, 'o4', '#AH4', 'AH4', '2026-12-05', '2026-12-05T18:00:00Z', 50, 50, '', '2026-12-06T00:00:00Z', 'medium');
  ins.run(slug, 'o5', '#AH5', 'AH5', '2026-12-05', '2026-12-05T19:00:00Z', 50, 50, '', '2026-12-06T00:00:00Z', 'low');
  ins.run(slug, 'o6', '#AH6', 'AH6', '2026-12-06', '2026-12-06T19:00:00Z', 50, 50, '', '2026-12-07T00:00:00Z', 'low');
  // November: 1 medium from the support desk's order check (ledger has no risk yet), chargeback.
  ins.run(slug, 'o7', '#AH7', 'AH7', '2026-11-20', '2026-11-20T18:00:00Z', 90, 90, '', '2026-11-21T00:00:00Z', '');
  const ref = db.prepare('INSERT INTO pnl_order_refunds (store_slug, refund_id, order_id, day, amount, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  ref.run(slug, 'r2', 'o2', '2026-12-12', 60, '2026-12-12T00:00:00Z');
  ref.run(slug, 'r6', 'o6', '2026-12-14', 50, '2026-12-14T00:00:00Z');
  const disp = db.prepare(`INSERT INTO store_disputes (store_slug, dispute_id, order_name, status, type, amount, amounts_available, fetched_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)`);
  disp.run(slug, 'd1', '#AH1', 'NEEDS_RESPONSE', 'CHARGEBACK', 80, NOW);
  disp.run(slug, 'd7', '#AH7', 'LOST', 'CHARGEBACK', 90, NOW);
  db.prepare(`INSERT INTO cs_order_checks (store_slug, order_id, order_number, risk_level, status, created_at) VALUES (?, 'o7', '#AH7', 'medium', 'no_reply', ?)`).run(slug, NOW);
  db.prepare(`INSERT INTO cs_order_checks (store_slug, order_id, order_number, risk_level, status, created_at) VALUES (?, 'o4', '#AH4', 'medium', 'confirmed', ?)`).run(slug, NOW);
}

test('4 month + month before: counts, rates, other orders, 120-day window', () => {
  const db = tempDb();
  seed(db);
  const r = riskOutcomes(db, slug, '2026-12', { nowIso: NOW });
  assert.equal(r.window_days, 120);
  const [dec, nov] = r.months;
  assert.equal(dec.month, '2026-12');
  assert.equal(nov.month, '2026-11');
  assert.deepEqual([dec.medium.orders, dec.medium.chargeback, dec.medium.returned, dec.medium.cancelled, dec.medium.clean], [4, 1, 1, 1, 1]);
  assert.equal(dec.medium.revenue, 230);
  assert.equal(dec.medium.chargeback_amount, 80);
  assert.equal(dec.medium.chargeback_rate, 0.25);
  assert.equal(dec.medium.bad_rate, 0.5);
  assert.deepEqual([dec.other.orders, dec.other.returned, dec.other.chargeback], [2, 1, 0]);
  assert.equal(dec.window_ends, '2027-04-30');
  assert.equal(dec.window_open, true);
  assert.equal(dec.medium_in_window, 4);
  assert.equal(dec.list[0].outcome, 'chargeback');
  assert.equal(dec.list.at(-1).outcome, 'clean');
  assert.equal(dec.list.find((o) => o.order === '#AH4').check, 'confirmed');
  // November's medium order is known only from the order check.
  assert.deepEqual([nov.medium.orders, nov.medium.chargeback], [1, 1]);
  assert.equal(nov.list[0].dispute.status, 'lost');
  assert.equal(nov.window_ends, '2027-03-30');
  // August closes Dec 29 (still open on Dec 22); July is closed.
  assert.equal(riskOutcomes(db, slug, '2026-08', { nowIso: NOW }).months[0].window_ends, '2026-12-29');
  assert.equal(riskOutcomes(db, slug, '2026-07', { nowIso: NOW }).months[0].window_open, false);
});

test('5 route: GET /api/pnl/desk/risk', async () => {
  const db = tempDb();
  seed(db);
  const app = express();
  const api = express.Router();
  mountPnlDesk(api, db, { nowIso: () => NOW });
  app.use('/api', api);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const bad = await fetch(`${base}/api/pnl/desk/risk?store=${slug}&month=dec`);
    assert.equal(bad.status, 400);
    const ok = await (await fetch(`${base}/api/pnl/desk/risk?store=${slug}&month=2026-12`)).json();
    assert.equal(ok.months[0].medium.orders, 4);
    assert.equal(ok.disputes_amounts, true);
  } finally { server.close(); }
});
