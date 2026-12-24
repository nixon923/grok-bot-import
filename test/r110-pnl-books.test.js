// R110 — CFO books bridge: Shopify payouts, Bank of Canada rates, GST from tax
// lines, true profit for any period, QuickBooks JE proposals, posted log,
// deadlines. No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { canadaTax, orderRow, syncLedger, ledgerQuery, LEDGER_VERSION } from '../server/pnl/desk/ledger.js';
import { payoutRow, payoutCash, syncPayouts, listPayouts, PAYOUTS_QUERY } from '../server/pnl/desk/payouts.js';
import { parseValet, ensureBocRates, cadRateMonth, cadRateOn } from '../server/pnl/desk/bocfx.js';
import {
  fiscalYear, monthsBetween, journalLines, monthSales, booksMonth, gstReport, cfoCalendar, trueProfitReport,
  markPosted, listPosted, saveAccounts, listAccounts, bookAccount, storeCode,
} from '../server/pnl/desk/books.js';

const NOW = '2026-12-24T20:00:00Z';
const tempDb = () => openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r110-')) });
const money = (a, cur = 'USD') => ({ amount: String(a), currencyCode: cur });

function order(over = {}) {
  const n = over.n || 1;
  return {
    id: `gid://shopify/Order/${n}`, name: `#AH${2000 + n}`, createdAt: '2026-12-10T18:00:00Z', updatedAt: '2026-12-10T18:05:00Z',
    cancelledAt: null, test: false, sourceName: 'web', taxesIncluded: false, presentmentCurrencyCode: 'USD', app: { name: 'Online Store' },
    subtotalPriceSet: { shopMoney: { amount: '100.00' } }, totalPriceSet: { shopMoney: { amount: '105.00' } }, totalTaxSet: { shopMoney: { amount: '5.00' } },
    taxLines: [{ title: 'GST', rate: 0.05, priceSet: { shopMoney: { amount: '5.00' } } }],
    fulfillments: [], lineItems: { nodes: [] }, refunds: [],
    transactions: [{ kind: 'SALE', status: 'SUCCESS', gateway: 'shopify_payments', fees: [{ type: 'processing_fee', amount: money('3.35'), flatFee: money('0.30'), taxAmount: money('0') }] }],
    ...over,
  };
}

function payout(over = {}) {
  return {
    id: `gid://shopify/ShopifyPaymentsPayout/${over.n || 1}`, issuedAt: '2026-12-12T10:00:00Z', status: 'PAID', transactionType: 'DEPOSIT',
    net: money(over.net ?? '96.65'),
    summary: {
      chargesGross: money('105.00'), chargesFee: money('3.35'), refundsFeeGross: money('0'), refundsFee: money('0'),
      adjustmentsGross: money(over.adj ?? '-5.00'), adjustmentsFee: money('0'), reservedFundsGross: money('0'), reservedFundsFee: money('0'),
      retriedPayoutsGross: money('0'), advanceGross: money('0'),
    },
    ...over.raw,
  };
}

async function seedLedger(db, nodes) {
  const graphql = async () => ({ orders: { nodes, pageInfo: { hasNextPage: false } } });
  await syncLedger(db, 'adler-house', { graphql, nowIso: NOW });
}
function seedBoc(db, rows) {
  const up = db.prepare('INSERT OR REPLACE INTO pnl_fx_boc (date, currency, cad, fetched_at) VALUES (?, ?, ?, ?)');
  for (const [d, cur, cad] of rows) up.run(d, cur, cad, NOW);
}

test('1 GST: tax lines → GST/HST vs PST/QST; other countries ignored; ledger v3 reads them', () => {
  assert.deepEqual(canadaTax([{ title: 'GST', priceSet: { shopMoney: { amount: '5' } } }, { title: 'BC PST', priceSet: { shopMoney: { amount: '7' } } }]), { gst: 5, pst: 7 });
  assert.deepEqual(canadaTax([{ title: 'HST', priceSet: { shopMoney: { amount: '13' } } }, { title: 'QC QST', priceSet: { shopMoney: { amount: '9.98' } } }]), { gst: 13, pst: 9.98 });
  assert.deepEqual(canadaTax([{ title: 'California State Tax', priceSet: { shopMoney: { amount: '8' } } }, { title: 'GB VAT', priceSet: { shopMoney: { amount: '20' } } }]), { gst: 0, pst: 0 });
  assert.equal(LEDGER_VERSION, 3);
  assert.match(ledgerQuery(true), /taxLines \{ title rate priceSet/);
  const { row } = orderRow(order(), { tz: 'America/Los_Angeles', currency: 'USD' });
  assert.equal(row.gst, 5);
  assert.equal(row.pst, 0);
});

test('2 payouts: summary row, signed cash, incremental sync, scope errors do not throw', async () => {
  const r = payoutRow(payout(), { tz: 'America/Los_Angeles' });
  assert.equal(r.net, 96.65); assert.equal(r.charges_gross, 105); assert.equal(r.adjustments_gross, -5); assert.equal(r.day, '2026-12-12');
  assert.equal(payoutCash({ net: 40, direction: 'WITHDRAWAL' }), -40);
  assert.match(PAYOUTS_QUERY, /sortKey: ISSUED_AT/);

  const db = tempDb();
  const qs = [];
  const graphql = async (q, vars) => { qs.push(vars); return { shopifyPaymentsAccount: { payouts: { nodes: [payout(), payout({ n: 2, raw: { issuedAt: '2026-12-20T10:00:00Z', status: 'SCHEDULED' } })], pageInfo: { hasNextPage: false } } } }; };
  const s = await syncPayouts(db, 'adler-house', { graphql, nowIso: NOW });
  assert.equal(s.status, 'ok'); assert.equal(s.payouts, 2);
  assert.match(qs[0].q, /issued_at:>='2025-08-01/);
  await syncPayouts(db, 'adler-house', { graphql, nowIso: NOW });
  assert.match(qs[1].q, /issued_at:>='2026-12-10T10:00:00.000Z'/, 're-reads the last 10 days');
  assert.equal(listPayouts(db, 'adler-house', '2026-12-01', '2026-12-31').length, 2);

  const denied = await syncPayouts(tempDb(), 'adler-house', { graphql: async () => { throw new Error('Access denied for payouts field. Required access: read_shopify_payments_payouts'); } });
  assert.equal(denied.status, 'no_scope');
  const none = await syncPayouts(tempDb(), 'adler-house', { graphql: async () => ({ shopifyPaymentsAccount: null }) });
  assert.equal(none.status, 'no_account');
});

test('3 Bank of Canada: Valet parse, once a day, monthly average + day rate, ECB fallback flagged', async () => {
  const json = { observations: [{ d: '2026-11-30', FXUSDCAD: { v: '1.4000' }, FXGBPCAD: { v: '1.7800' } }, { d: '2026-12-01', FXUSDCAD: { v: '1.4100' } }, { d: '2026-12-02', FXUSDCAD: { v: '1.4300' } }] };
  assert.equal(parseValet(json).length, 4);
  const db = tempDb();
  let calls = 0;
  const fetchImpl = async (url) => { calls += 1; assert.match(url, /bankofcanada\.ca\/valet\/observations\/FXUSDCAD,FXGBPCAD/); return { ok: true, json: async () => json }; };
  assert.equal((await ensureBocRates(db, { fetchImpl, today: '2026-12-24' })).rows, 4);
  assert.equal((await ensureBocRates(db, { fetchImpl, today: '2026-12-24' })).status, 'fresh');
  assert.equal(calls, 1);
  assert.deepEqual(cadRateMonth(db, 'USD', '2026-12'), { rate: 1.42, source: 'boc', days: 2 });
  assert.equal(cadRateOn(db, 'USD', '2026-12-06').rate, 1.43, 'weekend uses the last published day');
  assert.equal(cadRateMonth(db, 'CAD', '2026-12').rate, 1);
  assert.equal(cadRateMonth(db, 'EUR', '2026-12').source, 'ecb_fallback');
});

test('4 fiscal years, months, deadlines (T2 Jan 31, tax balance Oct 31, GST Mar 31)', () => {
  assert.equal(fiscalYear('2025-08').code, 'Y1'); assert.equal(fiscalYear('2026-07').code, 'Y1'); assert.equal(fiscalYear('2026-08').code, 'Y2');
  assert.equal(fiscalYear('2025-09').from, '2025-08-13');
  assert.deepEqual(monthsBetween('2026-11-20', '2027-01-05'), ['2026-11', '2026-12', '2027-01']);
  const cal = cfoCalendar('2026-12-24');
  const t2 = cal.find((d) => d.what === 'Y1 T2 return due');
  assert.equal(t2.date, '2027-01-31'); assert.equal(t2.days_left, 38);
  const bal = cal.find((d) => d.what === 'Y1 corporate tax balance due');
  assert.equal(bal.date, '2026-10-31'); assert.ok(bal.days_left < 0, 'overdue items still show');
  assert.equal(cal.find((d) => d.what.startsWith('GST/HST return 2026')).date, '2027-03-31');
  assert.ok(cal.some((d) => d.what === 'Close 2026-11 in QuickBooks'));
});

test('5 journal lines: debits = credits to the cent after FX, zero lines dropped', () => {
  const lines = journalLines([
    { role: 'bank', account: 'Airwallex USD', amount: 33.33 }, { role: 'fees', account: 'Fees', amount: 33.33 }, { role: 'zero', account: 'Z', amount: 0 },
    { role: 'sales', account: 'Sales', amount: -66.66 },
  ], { rate: 1.3779, balance: 'sales' });
  assert.equal(lines.length, 3);
  const d = lines.filter((l) => l.posting === 'Debit').reduce((t, l) => t + l.amount, 0);
  const c = lines.filter((l) => l.posting === 'Credit').reduce((t, l) => t + l.amount, 0);
  assert.equal(Math.round(d * 100), Math.round(c * 100));
});

test('6 month sales: by gateway, shipping, GST and refunds with their GST share', () => {
  const orders = [
    { order_id: 'a', day: '2026-12-10', total: 105, net: 100, tax: 5, gst: 5, pst: 0, gateway: 'shopify_payments' },
    { order_id: 'b', day: '2026-12-11', total: 60, net: 50, tax: 0, gst: 0, pst: 0, gateway: 'paypal' },
    { order_id: 'x', day: '2026-12-11', total: 99, net: 99, tax: 0, gst: 0, pst: 0, gateway: 'shopify_payments', cancelled_at: '2026-12-12' },
  ];
  const s = monthSales({ orders, refunds: [{ order_id: 'a', day: '2026-12-15', amount: 52.5 }], month: '2026-12' });
  assert.equal(s.shopify.orders, 1); assert.equal(s.shopify.gst, 5); assert.equal(s.shopify.refunds_gst, 2.5);
  assert.equal(s.paypal.shipping, 10);
});

test('7 books month: payouts JE balanced, GST carved out, posted status, duplicate guard; clearing method balanced', async () => {
  const db = tempDb();
  await seedLedger(db, [order()]);
  await syncPayouts(db, 'adler-house', { graphql: async () => ({ shopifyPaymentsAccount: { payouts: { nodes: [payout()], pageInfo: { hasNextPage: false } } } }), nowIso: NOW });
  seedBoc(db, [['2026-12-01', 'USD', 1.4], ['2026-12-02', 'USD', 1.44]]);
  const b = booksMonth(db, { month: '2026-12', store: 'adler-house', nowIso: NOW });
  const s = b.stores[0];
  const je = s.entries[0];
  assert.equal(je.doc_number, 'Y2-SHOP-AH-2612');
  assert.equal(je.currency, 'USD'); assert.equal(je.exchange_rate, 1.42);
  assert.ok(je.balanced, JSON.stringify(je));
  const line = (role) => je.lines.find((l) => l.role === role);
  assert.equal(line('bank_payout').amount, 96.65);
  assert.equal(line('chargebacks').amount, 5);
  assert.equal(line('gst_payable').posting, 'Credit'); assert.equal(line('gst_payable').amount, 5);
  assert.equal(line('sales').amount, 100);
  assert.equal(je.status, 'proposed');
  assert.ok(s.checks.some((k) => k.code === 'open_month'));
  assert.ok(b.before_posting.length >= 3);

  markPosted(db, [{ doc_number: 'Y2-SHOP-AH-2612', store: 'adler-house', period: '2026-12', qbo_id: '812', amount_cad: 148.76 }]);
  markPosted(db, [{ doc_number: 'Y2-SHOP-AH-2612', store: 'adler-house', period: '2026-12', qbo_id: '813' }]);
  assert.equal(listPosted(db, { period: '2026-12' }).length, 1, 'same doc once');
  assert.equal(booksMonth(db, { month: '2026-12', store: 'adler-house', nowIso: NOW }).stores[0].entries[0].qbo_id, '813');
  assert.equal(markPosted(db, [{ doc_number: 'X'.repeat(22) }]).errors.length, 1);

  const cl = booksMonth(db, { month: '2026-12', store: 'adler-house', method: 'clearing', nowIso: NOW }).stores[0];
  assert.equal(cl.entries.length, 2);
  for (const e of cl.entries) assert.ok(e.balanced, `${e.doc_number} balanced`);
  assert.equal(cl.entries[0].doc_number, 'Y2-SALES-AH-2612');
  assert.equal(cl.entries[0].currency, 'CAD');
});

test('8 accounts: default names per store, saved ids win, per-store override', () => {
  const db = tempDb();
  assert.equal(storeCode('adler-bay'), 'AB'); assert.equal(storeCode('urban-parker'), 'UP');
  assert.equal(bookAccount(db, 'sales', 'adler-house', 'Adler House').name, 'Sales - Adler House');
  saveAccounts(db, [{ role: 'bank_payout', id: '35' }, { role: 'sales', store: 'adler-house', name: 'Sales AH', id: '79' }]);
  assert.deepEqual(bookAccount(db, 'bank_payout', 'adler-bay', 'Adler Bay'), { role: 'bank_payout', name: 'Airwallex USD', id: '35' });
  assert.equal(bookAccount(db, 'sales', 'adler-house', 'Adler House').id, '79');
  assert.equal(bookAccount(db, 'sales', 'adler-bay', 'Adler Bay').id, null);
  assert.equal(saveAccounts(db, [{ role: 'nope' }]).ok, false);
  assert.ok(listAccounts(db).stores.length >= 1);
});

test('9 GST report: line 101 / 103 in CAD, refunds give GST back, coverage', async () => {
  const db = tempDb();
  await seedLedger(db, [order({ refunds: [{ id: 'gid://shopify/Refund/1', createdAt: '2026-12-15T10:00:00Z', totalRefundedSet: { shopMoney: { amount: '52.50' } } }] }), order({ n: 2, taxLines: [], totalTaxSet: { shopMoney: { amount: '0' } }, totalPriceSet: { shopMoney: { amount: '100.00' } } })]);
  seedBoc(db, [['2026-12-01', 'USD', 1.4]]);
  const g = gstReport(db, { from: '2026-12-01', to: '2026-12-31' });
  const s = g.stores.find((x) => x.store === 'adler-house');
  assert.equal(s.orders, 2); assert.equal(s.canadian_orders, 1);
  assert.equal(s.gst_collected, 5); assert.equal(s.gst_refunded, 2.5);
  assert.equal(s.line_103_cad, 3.5); // (5 − 2.5) × 1.4
  assert.equal(s.line_101_cad, 210); // (100 + 100 − 50 ex GST refund) × 1.4
});

test('10 true profit report: period, prior, MTD, trailing 4 weeks, payouts, checks, calendar', async () => {
  const db = tempDb();
  await seedLedger(db, [order()]);
  const r = trueProfitReport(db, { to: '2026-12-23', days: 14, store: 'adler-house', nowIso: NOW });
  assert.deepEqual(r.period, { from: '2026-12-10', to: '2026-12-23', days: 14 });
  assert.deepEqual(r.prior, { from: '2026-11-26', to: '2026-12-09' });
  assert.equal(r.month_to_date.from, '2026-12-01');
  const s = r.stores[0];
  assert.ok(s.period.days > 0);
  assert.ok('net_profit' in s.period && 'break_even_roas' in s.period && 'net_profit_cad' in s.period);
  assert.ok(s.checks.some((k) => k.code === 'payouts_sync'));
  assert.ok(r.calendar.some((d) => d.what === 'Y1 T2 return due'));
  assert.ok(Array.isArray(r.actions));
});
