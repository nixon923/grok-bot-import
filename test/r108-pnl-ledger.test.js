// R108 — P&L: order ledger (revenue / refunds / fees / per-order COGS), WinWin invoice
// PDFs (drag & drop), fixed costs, overview, budget roll-up. No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { buildDeskMonth, actionSummary } from '../server/pnl/desk/build.js';
import { resolveDay } from '../server/pnl/desk/grid.js';
import { aggregateLedger, orderRow, syncLedger, ledgerState, shopCac, channelOf } from '../server/pnl/desk/ledger.js';
import { parseWinWin, readInvoicePdf } from '../server/pnl/desk/pdfInvoice.js';
import { createInvoice } from '../server/pnl/desk/invoices.js';
import { mountPnlDesk } from '../server/pnl/desk/routes.js';

const NOW = '2026-12-22T20:00:00Z';
const tempDb = () => openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r108-')) });

function gqlOrder(over = {}) {
  return {
    id: `gid://shopify/Order/${over.n || 1}`, name: `#ABAY${2580 + (over.n || 1)}`, createdAt: '2026-12-17T12:00:00Z', updatedAt: '2026-12-17T12:05:00Z',
    cancelledAt: null, test: false, sourceName: 'web', taxesIncluded: false, app: { name: 'Online Store' },
    subtotalPriceSet: { shopMoney: { amount: '60.00' } }, totalPriceSet: { shopMoney: { amount: '60.00' } }, totalTaxSet: { shopMoney: { amount: '0' } },
    fulfillments: [{ createdAt: '2026-12-18T09:00:00Z' }],
    lineItems: { nodes: [{ quantity: 1, discountedTotalSet: { shopMoney: { amount: '60.00' } }, variant: { inventoryItem: { unitCost: { amount: '15.00' } } } }] },
    refunds: [],
    transactions: [{ kind: 'SALE', status: 'SUCCESS', gateway: 'shopify_payments', fees: [{ type: 'processing_fee', rateName: 'domestic_card_not_present', amount: { amount: '1.70', currencyCode: 'GBP' }, flatFee: { amount: '0.20', currencyCode: 'GBP' }, taxAmount: { amount: '0.0', currencyCode: 'GBP' } }] }],
    ...over,
  };
}

function makePdf(lines) {
  const esc = (s) => s.replace(/[()\\]/g, (c) => `\\${c}`);
  const content = lines.map((l, i) => `BT /F1 8 Tf 40 ${780 - i * 12} Td (${esc(l)}) Tj ET`).join('\n');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n'; const offs = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}
const WW_LINES = [
  'SETTLEMENT LIST',
  'Invoice No WWSYJ20261221221821 Invoice Date 2026-12-21 Client Name',
  'Store Name dbsn1p-tm Currency USD Prepared By Diane',
  '19069790552287 ABAY2588 2026-12-17Quentin Classic Vintage Canvas Travel Ruck 1 United Kingdom 6.67 11.64 18.31 (1 pcs) 11.64 0.00 18.31',
  '19072734232799 ABAY2589 2026-12-18Nell Chiffon Shawl Overlay Ruched Midi D 1 United Kingdom 7.55 7.75 15.3 (1 pcs) 7.75 0.00 15.30',
  'Total $14.22 $19.39 $33.61 $19.39 $0 $33.61',
  'WIN-WIN FULFILLMENT',
  'Total Amount Due $33.61',
];

test('1 orderRow: Shop app vs Online Store, net ex VAT, unit cost, real fees, first fulfilment', () => {
  assert.equal(channelOf({ sourceName: '3890849', app: { name: 'Shop' } }), 'shop');
  assert.equal(channelOf({ sourceName: 'shopify_draft_order', app: { name: 'Draft Orders' } }), 'online');
  const { row, refunds } = orderRow(gqlOrder({ taxesIncluded: true, totalTaxSet: { shopMoney: { amount: '10.00' } }, refunds: [{ id: 'r1', createdAt: '2026-12-19T10:00:00Z', totalRefundedSet: { shopMoney: { amount: '20.00' } } }] }), { tz: 'Europe/London', currency: 'GBP' });
  assert.equal(row.net, 50);
  assert.equal(row.channel, 'online');
  assert.equal(row.unit_cost, 15);
  assert.equal(row.fees_real, 1.7);
  assert.equal(row.fulfilled_at, '2026-12-18T09:00:00Z');
  assert.equal(row.name_key, 'ABAY2581');
  assert.deepEqual(refunds.map((r) => [r.day, r.amount]), [['2026-12-19', 20]]);
  // Fees settled in another currency are not trusted (estimate instead).
  assert.equal(orderRow(gqlOrder(), { currency: 'USD' }).row.fees_real, null);
});

test('2 aggregate: invoice > Shopify cost > target; cancelled before ship = no sale, no COGS; after ship = loss', () => {
  const settings = { cogs_target_pct: 0.33, shop_cac: 30, shop_cac_small: 16.5, shop_cac_small_under: 40 };
  const cfg = { feePct: 0.029, feeFixed: 0.3, payoutFxFeePct: 0 };
  const mk = (n, o) => orderRow(gqlOrder({ n, ...o }), { tz: 'UTC', currency: 'GBP' }).row;
  const orders = [
    mk(1),                                                                  // invoiced
    mk(2),                                                                  // Shopify cost 15
    mk(3, { lineItems: { nodes: [{ quantity: 1, discountedTotalSet: { shopMoney: { amount: '60' } }, variant: null }] } }), // 33% × 60
    mk(4, { cancelledAt: '2026-12-17T13:00:00Z', fulfillments: [] }),       // cancelled, not shipped
    mk(5, { cancelledAt: '2026-12-18T13:00:00Z' }),                         // cancelled after it shipped
    mk(6, { sourceName: '3890849', app: { name: 'Shop' } }),                // Shop: CAC 30
    mk(7, { sourceName: '3890849', app: { name: 'Shop' }, subtotalPriceSet: { shopMoney: { amount: '30' } }, totalPriceSet: { shopMoney: { amount: '30' } } }), // small CAC
    mk(8, { fulfillments: [], transactions: [{ kind: 'SALE', status: 'SUCCESS', gateway: 'paypal', fees: [] }] }), // refunded in full before shipping
  ];
  const refunds = [
    { refund_id: 'a', order_id: orders[7].order_id, day: '2026-12-18', amount: 60 },
    { refund_id: 'b', order_id: orders[3].order_id, day: '2026-12-17', amount: 60 },
  ];
  const days = aggregateLedger({ orders, refunds, settings, cfg, invoiceCost: new Map([['ABAY2581', 18.31]]) });
  const d = days.get('2026-12-17');
  assert.equal(d.revenue, 60 * 4);          // 1, 2, 3, 8 (Online Store)
  assert.equal(d.orders, 4);
  assert.equal(d.shop_rev, 90);
  assert.equal(d.shop_orders, 2);
  assert.equal(d.shop_ads, 46.5);
  assert.equal(d.cancelled, 2);
  assert.equal(d.cogs_invoice, 18.31);
  assert.equal(d.orders_invoiced, 1);
  // 18.31 + 15 + 19.8 + 0 (#4) + 15 (#5 lost) + 15 + 15 (Shop) + 0 (#8 refunded unshipped)
  assert.equal(d.cogs, 98.11);
  assert.equal(d.cancelled_lost, 15);
  assert.equal(days.get('2026-12-18').refunds, 60); // cancelled #4 refund is not double counted
  // Real fees 1.70 × 7 + PayPal estimate 60 × 3.49% + 0.49.
  assert.equal(d.fees, Math.round((1.7 * 7 + 60 * 0.0349 + 0.49) * 100) / 100);
  assert.equal(shopCac(50, settings), 30);
  assert.equal(shopCac(10, {}), 0);
});

test('3 syncLedger: paged backfill once, then one incremental call from the last updated_at', async () => {
  const db = tempDb();
  const queries = [];
  const pages = [
    { nodes: [gqlOrder({ n: 1, createdAt: '2026-11-02T10:00:00Z', updatedAt: '2026-11-02T10:00:00Z' })], pageInfo: { hasNextPage: true, endCursor: 'c1' } },
    { nodes: [gqlOrder({ n: 2, updatedAt: '2026-12-17T12:05:00Z' })], pageInfo: { hasNextPage: false } },
  ];
  let i = 0;
  const graphql = async (_q, vars) => { queries.push(vars); return { orders: pages[Math.min(i++, pages.length - 1)] }; };
  const r1 = await syncLedger(db, 'adler-bay', { graphql, maxPages: 1 });
  assert.equal(r1.done, false);
  assert.equal(ledgerState(db, 'adler-bay').ready, false);
  const r2 = await syncLedger(db, 'adler-bay', { graphql, maxPages: 5 });
  assert.equal(r2.done, true);
  const st = ledgerState(db, 'adler-bay');
  assert.equal(st.ready, true);
  assert.equal(st.covered_from, '2026-11-02'); // first day Shopify actually returned
  assert.match(queries[1].q, /updated_at:>='2026-11-02T09:58:00.000Z'/);
  i = 1;
  await syncLedger(db, 'adler-bay', { graphql });
  assert.match(queries[queries.length - 1].q, /updated_at:>='2026-12-17T12:03:00.000Z'/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM pnl_orders').get().n, 2);
});

test('4 month: ledger revenue excludes Shop, invoices give exact COGS, fixed costs give net profit', async () => {
  const db = tempDb();
  const graphql = async () => ({ orders: { nodes: [
    gqlOrder({ n: 8, createdAt: '2026-12-17T12:00:00Z' }),
    gqlOrder({ n: 9, createdAt: '2026-12-17T13:00:00Z', sourceName: '3890849', app: { name: 'Shop' } }),
  ], pageInfo: { hasNextPage: false } } });
  await syncLedger(db, 'adler-bay', { graphql });
  const inv = createInvoice(db, 'adler-bay', { ref: 'WW1', supplier: 'WinWin', currency: 'GBP', lines: [{ order_name: 'ABAY2588', amount: 18.31 }] });
  assert.equal(inv.ok, true);
  assert.equal(inv.invoice.lines[0].order_date, '2026-12-17');
  assert.equal(createInvoice(db, 'adler-bay', { ref: 'WW1', currency: 'GBP', lines: [{ order_name: 'ABAY2588', amount: 1 }] }).duplicate, true);
  db.prepare("INSERT INTO pnl_fixed_costs (store_slug, name, amount, currency, cadence, start_month) VALUES ('adler-bay', 'Shopify', 310, 'GBP', 'month', '2026-12')").run();
  const m = buildDeskMonth(db, 'adler-bay', '2026-12', { nowIso: NOW });
  const d = m.days.find((x) => x.date === '2026-12-17');
  assert.equal(d.src.revenue, 'ledger');
  assert.equal(d.v.revenue, 60);
  assert.equal(d.v.shop_rev, 60);
  assert.equal(d.v.roas == null || d.v.roas > 0, true);
  assert.equal(d.v.fixed, 10);
  assert.equal(d.v.cogs, 33.31); // invoice 18.31 + Shop order Shopify cost 15
  assert.equal(d.v.net_profit, Math.round((d.v.profit - 10) * 100) / 100);
  assert.equal(m.overview.fixed_month, 310);
  assert.ok(m.overview.lines.some((l) => l.id === 'fixed'));
  assert.equal(m.ledger.ready, true);
});

test('5 old snapshot rows: revenue never includes the Shop app', () => {
  const live = { online_gross: 0, gross_sales: 500, discounts: 0, shop_app_gross: 120, chargebacks: 0 };
  const r = resolveDay('2026-12-01', { live }, {});
  assert.equal(r.v.revenue, 380);
  assert.equal(r.v.shop_rev, 120);
});

test('6 budget changes roll up into one total per day', () => {
  assert.deepEqual(actionSummary([{ kind: 'budget', from_value: 130, to_value: 160 }]), ['Budget 130→160']);
  assert.deepEqual(actionSummary([
    { kind: 'budget', campaign: 'A', from_value: 100, to_value: 120 },
    { kind: 'budget', campaign: 'B', from_value: 50, to_value: 80 },
    { kind: 'pause', campaign: 'C', source: 'google' },
  ]), ['Budget 150→200', 'PAUSED']);
});

test('7 WinWin settlement list → order lines (product + ship/fee + duty = total)', async () => {
  const ww = parseWinWin(WW_LINES.map((text) => ({ text })));
  assert.equal(ww.ref, 'WWSYJ20261221221821');
  assert.equal(ww.invoice_date, '2026-12-21');
  assert.equal(ww.currency, 'USD');
  assert.equal(ww.store_label, 'dbsn1p-tm');
  assert.deepEqual(ww.lines.map((l) => [l.order_name, l.product_cost, l.service_fee, l.duty, l.amount]), [['#ABAY2588', 6.67, 11.64, 0, 18.31], ['#ABAY2589', 7.55, 7.75, 0, 15.3]]);
  assert.equal(ww.sum, 33.61);
  assert.equal(ww.total, 33.61);
  const pdf = await readInvoicePdf(makePdf(WW_LINES));
  assert.equal(pdf.format, 'winwin');
  assert.equal(pdf.lines.length, 2);
  assert.equal((await readInvoicePdf(Buffer.from('nope'))).readable, false);
});

test('8 drop route: store from order prefix, duplicates skipped, refresh = one ledger call', async () => {
  const db = tempDb();
  await syncLedger(db, 'adler-bay', { graphql: async () => ({ orders: { nodes: [gqlOrder({ n: 8 }), gqlOrder({ n: 9 })], pageInfo: { hasNextPage: false } } }) });
  db.prepare("INSERT INTO fx_daily (base, quote, date, rate, rate_date, source, fetched_at) VALUES ('USD', 'GBP', '2026-12-20', 0.79, '2026-12-20', 'test', '')").run();
  let ledgerCalls = 0;
  const app = express();
  app.use(express.json());
  const api = express.Router();
  mountPnlDesk(api, db, {
    nowIso: () => NOW,
    refreshDailySnapshots: async () => ({ rows: 1 }),
    searchGaql: async () => [],
    syncLedger: async () => { ledgerCalls += 1; return { status: 'ok', pages: 1 }; },
  });
  app.use('/api', api);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const drop = () => fetch(`${base}/pnl/desk/invoices/drop?store=adler-house&name=ww.pdf`, { method: 'POST', headers: { 'content-type': 'application/pdf' }, body: makePdf(WW_LINES) }).then((r) => r.json());
  try {
    const a = await drop();
    assert.equal(a.status, 'added');
    assert.equal(a.store, 'adler-bay');
    assert.equal(a.orders, 2);
    assert.equal(a.unmatched, 0);
    const line = db.prepare("SELECT * FROM pnl_cogs_invoice_lines WHERE order_name = '#ABAY2588'").get();
    assert.equal(line.amount_store, 14.46);
    assert.equal(line.product_cost, 6.67);
    assert.equal((await drop()).status, 'duplicate');
    const r = await fetch(`${base}/pnl/desk/refresh`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ store: 'adler-bay', month: '2026-12' }) }).then((x) => x.json());
    assert.equal(r.status, 'refreshed');
    assert.equal(ledgerCalls, 1);
    const fx = await fetch(`${base}/pnl/desk/fixed`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ store: 'adler-bay', name: 'chargeback.io', amount: 49, currency: 'USD' }) }).then((x) => x.json());
    assert.ok(fx.id);
    const list = await fetch(`${base}/pnl/desk/fixed?store=adler-bay`).then((x) => x.json());
    assert.equal(list.costs[0].name, 'chargeback.io');
  } finally { server.close(); }
});
