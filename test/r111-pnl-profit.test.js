// R111 — P&L profit tracking: variable costs (chargeback.io alerts, per order /
// per refund / % rules), the break-even ladder, fixed-cost groups, product status
// + price verdict at today's Shopify price, and the invoice ↔ order match. No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { buildDeskMonth, fixedGroups } from '../server/pnl/desk/build.js';
import { resolveDay, assembleMonth } from '../server/pnl/desk/grid.js';
import { upsertVariableCosts, variableRow, listVariableCosts } from '../server/pnl/desk/variable.js';
import { analyzeProducts, productCogs, syncProductCatalog, isActive } from '../server/pnl/desk/products.js';
import { invoiceMatch, orderMatch } from '../server/pnl/desk/match.js';
import { createInvoice } from '../server/pnl/desk/invoices.js';
import { saveSettings } from '../server/pnl/desk/settings.js';
import { mountPnlDesk } from '../server/pnl/desk/routes.js';

const NOW = '2026-12-22T20:00:00Z';
const tempDb = () => openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r111-')) });
const slug = 'adler-house';

function seedLedger(db) {
  db.prepare('INSERT OR REPLACE INTO pnl_desk_state (key, value, updated_at) VALUES (?, ?, ?)').run(`ledger:${slug}`, JSON.stringify({ since: NOW, backfill_done: true, covered_from: '2026-12-01', last_run: NOW, version: 3 }), NOW);
  const o = db.prepare(`INSERT INTO pnl_orders (store_slug, order_id, name, name_key, day, created_at, channel, net, total, cancelled_at, fulfilled_at, unit_cost, fees_real, gateway)
    VALUES (?, ?, ?, ?, ?, ?, 'online', ?, ?, ?, ?, ?, 0, 'shopify_payments')`);
  const l = db.prepare('INSERT INTO pnl_order_lines (store_slug, order_id, idx, product_id, product_title, variant_id, qty, gross, unit_cost) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?)');
  // #AH1 shipped + invoiced, #AH2 shipped no invoice, #AH3 not shipped, #AH4 cancelled.
  o.run(slug, 'o1', '#AH1', 'AH1', '2026-12-05', '2026-12-05T18:00:00Z', 50, 50, '', '2026-12-06T00:00:00Z', 10);
  o.run(slug, 'o2', '#AH2', 'AH2', '2026-12-05', '2026-12-05T19:00:00Z', 100, 100, '', '2026-12-06T00:00:00Z', 20);
  o.run(slug, 'o3', '#AH3', 'AH3', '2026-12-06', '2026-12-06T19:00:00Z', 40, 40, '', '', 8);
  o.run(slug, 'o4', '#AH4', 'AH4', '2026-12-06', '2026-12-06T20:00:00Z', 40, 40, '2026-12-06T21:00:00Z', '', 8);
  l.run(slug, 'o1', 'gid://shopify/Product/1', 'Linen Shirt', 'v1', 1, 50, 10);
  l.run(slug, 'o2', 'gid://shopify/Product/2', 'Wool Coat', 'v2', 1, 100, 20);
  l.run(slug, 'o3', 'gid://shopify/Product/1', 'Linen Shirt', 'v1', 1, 40, 8);
  l.run(slug, 'o4', 'gid://shopify/Product/3', 'Old Scarf', 'v3', 1, 40, 8);
  db.prepare("INSERT INTO pnl_order_refunds (store_slug, refund_id, order_id, day, amount, created_at) VALUES (?, 'r1', 'o2', '2026-12-07', 100, '')").run(slug);
}

test('1 variable costs: once × qty, per order, per refund, % — land on their day and come off profit', () => {
  assert.equal(variableRow({ name: 'x', kind: 'once', amount: 5 }).error, 'a one-off cost needs date YYYY-MM-DD');
  assert.equal(variableRow({ name: 'x', kind: 'pct', amount: 2 }).error, 'pct is a share: 0.01 = 1%');
  const r = resolveDay('2026-12-05', { manual: { revenue: 200, orders: 4 }, varCosts: { once: 45, rules: [{ kind: 'per_order', amount: 0.5 }, { kind: 'pct', amount: 0.01 }] } }, {});
  assert.equal(r.v.var_costs, 45 + 2 + 2);
  assert.equal(r.v.profit, 200 - 49);
  const db = tempDb();
  seedLedger(db);
  const up = upsertVariableCosts(db, slug, [
    { name: 'chargeback.io auto-refund', kind: 'once', amount: 15, qty: 3, date: '2026-12-07', category: 'chargebacks' },
    { name: 'Packaging', kind: 'per_order', amount: 1 },
    { name: 'chargeback.io alert', kind: 'per_refund', amount: 15 },
  ]);
  assert.equal(up.added, 3);
  // Same name + date again updates, not duplicates.
  assert.equal(upsertVariableCosts(db, slug, [{ name: 'chargeback.io auto-refund', kind: 'once', amount: 15, qty: 2, date: '2026-12-07' }]).updated, 1);
  assert.equal(listVariableCosts(db, slug).length, 3);
  const m = buildDeskMonth(db, slug, '2026-12', { nowIso: NOW });
  const d7 = m.days.find((d) => d.date === '2026-12-07');
  assert.equal(d7.v.refund_count, 1);
  assert.equal(d7.v.var_costs, 30 + 15); // 2 × 15 + one refund × 15
  assert.equal(m.days.find((d) => d.date === '2026-12-05').v.var_costs, 2); // two orders × 1
  assert.equal(m.total.var_costs, 30 + 15 + 3); // 3 non-cancelled orders × 1
  const names = m.variable_costs.map((c) => c.name);
  assert.ok(names.includes('chargeback.io auto-refund'));
  assert.equal(m.variable_costs.find((c) => c.name === 'chargeback.io alert').basis, '1 refunds');
  assert.ok(m.overview.lines.some((l) => l.id === 'variable' && l.value === -48));
});

test('2 Shopify chargeback fee shows with variable costs but is counted once (in Fees)', () => {
  const r = resolveDay('2026-12-05', { live: { online_gross: 100, chargeback_fees: 15, payment_fees: 3 } }, {});
  assert.equal(r.v.cb_fees, 15);
  assert.equal(r.v.fees, 18);
  assert.equal(r.v.var_costs, null);
});

test('3 break-even ladder: product → variable → other ads; fixed costs stay out of ROAS', () => {
  const mk = (date, v) => ({ date, in_month: true, future: false, has_data: true, dow: 'Mon', v, src: {}, diff: {} });
  const base = { revenue: 1000, shop_rev: 0, cogs: 300, fees: 40, refunds: 0, gads_store: 300, var_costs: 20, va: 10, shop_ads: 50 };
  const out = assembleMonth({ month: '2026-12', settings: { cogs_target_pct: 0.33 }, all: [mk('2026-12-01', { ...base, fixed: 70 })] });
  const L = out.targets.ladder;
  assert.deepEqual(L.map((s) => s.id), ['product', 'variable', 'ads']);
  assert.equal(L[0].roas, 1.52); // 1 / (1 − .30 − .04)
  assert.equal(L[1].roas, 1.59); // + 3% (VA 10 + variable 20)
  assert.equal(L[2].roas, 1.72); // + 5% shop ads
  assert.equal(L[2].roas, out.targets.with_overhead.beroas);
  // 1 / (.58 − t): 10% → 2.08, 20% → 2.63, 30% → 3.57, 40% → 5.56
  assert.deepEqual(out.targets.with_overhead.troas.map((r) => [r.margin, r.roas]), [[0.1, 2.08], [0.2, 2.63], [0.3, 3.57], [0.4, 5.56]]);
  // Same ROAS targets whatever the fixed costs or the volume.
  const noFixed = assembleMonth({ month: '2026-12', settings: { cogs_target_pct: 0.33 }, all: [mk('2026-12-01', { ...base, fixed: 0 })] });
  const big = assembleMonth({ month: '2026-12', settings: { cogs_target_pct: 0.33 }, all: [mk('2026-12-01', { ...Object.fromEntries(Object.entries({ ...base, fixed: 70 }).map(([k, x]) => [k, x * 10])) })] });
  assert.deepEqual(out.targets.with_overhead, noFixed.targets.with_overhead);
  assert.deepEqual(out.targets.with_overhead, big.targets.with_overhead);
  // Shop revenue: ROAS is Online ÷ Google, so the break-even scales by Online's share.
  const shop = assembleMonth({ month: '2026-12', settings: {}, all: [mk('2026-12-01', { revenue: 800, shop_rev: 200, cogs: 300, fees: 0 })] });
  assert.equal(shop.targets.at_actual.beroas, 1.14); // 0.8 / 0.7
});

test('4 fixed costs grouped by category, biggest first', () => {
  const g = fixedGroups([{ name: 'Shopify', category: 'platform', monthly: 40 }, { name: 'Upcart', category: 'apps', monthly: 30 }, { name: 'WeTracked', category: 'apps', monthly: 49 }, { name: 'Railway', category: '', monthly: 5 }]);
  assert.deepEqual(g.map((x) => [x.label, x.monthly, x.items.length]), [['Apps', 79, 2], ['Platform', 40, 1], ['Uncategorised', 5, 1]]);
});

test('5 products: verdict at today\'s Shopify price, active-only suggestions, cost updates, per-sale profit', () => {
  const orders = [{ order_id: 'a', name: '#AH1', name_key: 'AH1', net: 40, created_at: '2026-12-01' }, { order_id: 'b', name: '#AH2', name_key: 'AH2', net: 40, created_at: '2026-12-02' }];
  const lines = [
    { order_id: 'a', product_id: 'P1', product_title: 'Shirt', qty: 1, gross: 40, unit_cost: 10 },
    { order_id: 'b', product_id: 'P2', product_title: 'Scarf', qty: 1, gross: 40, unit_cost: 16 },
  ];
  const invoiceCost = new Map([['AH1', 16], ['AH2', 16]]);
  const catalog = new Map([['P1', { status: 'ACTIVE', price_max: 54.99, unit_cost: 10 }], ['P2', { status: 'DRAFT', price_max: 39.99, unit_cost: 16 }]]);
  const ps = analyzeProducts({ orders, lines, invoiceCost, settings: { cogs_target_pct: 0.33 }, catalog, metrics: { roas: 3, fee_pct: 0.04, refund_pct: 0.05, mb_pct: 0.1 } });
  const shirt = ps.find((p) => p.product_id === 'P1');
  // Sold at 40 (40% COGS) but already raised to 54.99 → 29% now: no new price.
  assert.equal(shirt.cogs_pct_actual, 0.4);
  assert.equal(shirt.cogs_pct_now, 0.291);
  assert.equal(shirt.flag, 'low');
  assert.equal(shirt.suggested_price, 49.99); // room to lower: the charm price at 33% COGS
  assert.equal(shirt.cost_update, 16); // Shopify still says 10
  // One sale at 54.99, billed cost 16: net 54.99 × .971 − .30 = 53.10, profit 37.10, BEROAS 53.10 / 37.10.
  assert.equal(shirt.unit_cost, 16);
  assert.equal(shirt.cost_source, 'invoice');
  assert.equal(shirt.profit_unit, 37.1);
  assert.equal(shirt.be_roas, 1.43);
  assert.equal(shirt.suggested_profit, 32.24); // at 49.99
  assert.equal(shirt.suggested_be_roas, 1.5);
  const scarf = ps.find((p) => p.product_id === 'P2');
  assert.equal(scarf.status, 'DRAFT');
  assert.equal(isActive(scarf), false);
  assert.equal(scarf.cost_update, null); // within 5% / $0.50
});

test('6 catalog sync: one call per 50 products; deleted products marked; suggestions skip drafts', async () => {
  const db = tempDb();
  seedLedger(db);
  const calls = [];
  const graphql = async (_q, { ids }) => {
    calls.push(ids);
    return { nodes: ids.map((id) => (id.endsWith('/3') ? null : { id, title: id.endsWith('/1') ? 'Linen Shirt' : 'Wool Coat', status: id.endsWith('/2') ? 'DRAFT' : 'ACTIVE', handle: 'h', totalInventory: 5, priceRangeV2: { minVariantPrice: { amount: '49.99' }, maxVariantPrice: { amount: '49.99' } }, compareAtPriceRange: { maxVariantCompareAtPrice: { amount: '99.0' } }, variantsCount: { count: 3 }, variants: { nodes: [{ inventoryItem: { unitCost: { amount: '10.0' } } }] } })) };
  };
  const r = await syncProductCatalog(db, slug, { graphql, nowIso: NOW });
  assert.equal(r.status, 'ok');
  assert.equal(calls.length, 1);
  assert.equal((await syncProductCatalog(db, slug, { graphql, nowIso: NOW })).status, 'fresh');
  const rows = Object.fromEntries(db.prepare('SELECT product_id, status, price_max FROM pnl_products').all().map((x) => [x.product_id.slice(-1), x]));
  assert.equal(rows['1'].status, 'ACTIVE');
  assert.equal(rows['2'].status, 'DRAFT');
  assert.equal(rows['3'].status, 'DELETED');
  const pc = productCogs(db, slug, '2026-12-01', '2026-12-31');
  assert.equal(pc.catalog_ready, true);
  assert.ok(pc.inactive.some((p) => p.status === 'DRAFT'));
  assert.ok([...pc.high, ...pc.low, ...pc.cost_updates].every((p) => p.status === 'ACTIVE'));
});

test('7 invoice ↔ order match: invoiced / missing / waiting / cancelled, lines with no order, late rematch', () => {
  const db = tempDb();
  saveSettings(db, slug, {});
  seedLedger(db);
  createInvoice(db, slug, { ref: 'WW-1', currency: 'USD', invoice_date: '2026-12-10', lines: [{ order_name: '#AH1', amount: 18 }, { order_name: '#AH9', amount: 7 }] });
  let m = invoiceMatch(db, slug, '2026-12');
  const by = Object.fromEntries(m.orders.map((o) => [o.name, o]));
  assert.equal(by['#AH1'].state, 'invoiced');
  assert.equal(by['#AH1'].gap, 8);
  assert.equal(by['#AH1'].gap_flag, true);
  assert.equal(by['#AH1'].cogs_pct, 0.36);
  assert.equal(by['#AH1'].items[0].title, 'Linen Shirt');
  assert.equal(by['#AH2'].state, 'missing');
  assert.equal(by['#AH3'].state, 'waiting');
  assert.equal(by['#AH4'].state, 'cancelled');
  assert.equal(m.summary.unmatched, 1);
  assert.equal(m.unmatched[0].order_name, '#AH9');
  // #AH9 reaches the ledger later: the line attaches to its day.
  db.prepare("INSERT INTO pnl_orders (store_slug, order_id, name, name_key, day, channel, net, total) VALUES (?, 'o9', '#AH9', 'AH9', '2026-12-08', 'online', 30, 30)").run(slug);
  m = invoiceMatch(db, slug, '2026-12');
  assert.equal(m.rematched, 1);
  assert.equal(m.summary.unmatched, 0);
  assert.equal(db.prepare("SELECT order_date FROM pnl_cogs_invoice_lines WHERE order_name = '#AH9'").get().order_date, '2026-12-08');
  assert.equal(orderMatch({ order_id: 'x', net: 10, fulfilled_at: '' }, [], null, 10).state, 'refunded');
});

test('8 routes: variable costs CRUD, match, enriched invoice', async () => {
  const db = tempDb();
  seedLedger(db);
  const inv = createInvoice(db, slug, { ref: 'WW-2', currency: 'USD', lines: [{ order_name: '#AH2', amount: 22 }] });
  const app = express();
  app.use(express.json());
  const api = express.Router();
  mountPnlDesk(api, db, { nowIso: () => NOW });
  app.use('/api', api);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const j = (p, opt = {}) => fetch(base + p, { ...opt, headers: { 'content-type': 'application/json' }, body: opt.body ? JSON.stringify(opt.body) : undefined }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    assert.equal((await j('/api/pnl/desk/variable', { method: 'POST', body: { store: slug, name: 'Kie', kind: 'once', amount: 50 } })).status, 400);
    const add = await j('/api/pnl/desk/variable', { method: 'POST', body: { store: slug, name: 'Kie credits', kind: 'once', amount: 50, date: '2026-12-09', category: 'ai' } });
    assert.equal(add.status, 200);
    assert.equal((await j(`/api/pnl/desk/variable?store=${slug}`)).body.costs.length, 1);
    const month = await j(`/api/pnl/desk/month?store=${slug}&month=2026-12`);
    assert.equal(month.body.variable_costs[0].monthly, 50);
    assert.ok(Array.isArray(month.body.fixed_groups));
    assert.ok(month.body.overview.ladder.length >= 1);
    assert.equal((await j(`/api/pnl/desk/variable/${add.body.id}?store=${slug}`, { method: 'DELETE' })).body.ok, true);
    const mt = await j(`/api/pnl/desk/match?store=${slug}&month=2026-12`);
    assert.equal(mt.body.summary.invoiced, 1);
    const one = await j(`/api/pnl/desk/invoices/${inv.invoice.id}`);
    assert.equal(one.body.invoice.lines[0].match.items[0].title, 'Wool Coat');
    assert.equal(one.body.invoice.lines[0].match.shopify_cost, 20);
    const pr = await j(`/api/pnl/desk/products?store=${slug}&month=2026-12`);
    assert.equal(pr.status, 200);
    assert.ok('cost_updates' in pr.body && 'inactive' in pr.body);
  } finally { server.close(); }
});
