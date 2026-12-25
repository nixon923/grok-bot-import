// R109 — P&L CFO: exact Shopify fees (the rateFee bug), local-currency fees,
// per-product COGS + one-click price, media-buyer text, all stores in USD,
// channels per store, fixed/variable costs for Grok (QuickBooks). No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { buildAllStoresMonth, buildDeskMonth, fixedBreakdown } from '../server/pnl/desk/build.js';
import { aggregateLedger, feeAmount, isFxFee, ledgerQuery, orderRow, syncLedger, ledgerState, LEDGER_VERSION } from '../server/pnl/desk/ledger.js';
import { mediaBuyerReport, block, dayTitle, ordinal } from '../server/pnl/desk/report.js';
import { analyzeProducts, compareFor, suggestPrice, variantPrices, applyProductPrice } from '../server/pnl/desk/products.js';
import { fxRate } from '../server/pnl/desk/fx.js';
import { upsertFixedCosts, setVariableCosts, cfoBrief } from '../server/pnl/desk/cfo.js';
import { saveSettings, getSettings } from '../server/pnl/desk/settings.js';
import { mountPnlDesk } from '../server/pnl/desk/routes.js';
import { mountPnlBot } from '../server/pnl/desk/bot.js';
import { resolveDay } from '../server/pnl/desk/grid.js';

const NOW = '2026-12-22T20:00:00Z';
const tempDb = () => openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r109-')) });

// The fee shape Shopify really returns (read live from Adler House #AH1502).
const REAL_FEES = [
  { type: 'processing_fee', rate: '0.035', rateName: 'international_card_not_present', flatFee: { amount: '0.21', currencyCode: 'USD' }, amount: { amount: '1.61', currencyCode: 'USD' }, taxAmount: { amount: '0.0', currencyCode: 'USD' } },
  { type: 'international_currency_payout_fee', rate: '0.015', rateName: 'international_currency_payout_fee', flatFee: { amount: '0.0', currencyCode: 'USD' }, amount: { amount: '0.58', currencyCode: 'USD' }, taxAmount: { amount: '0.0', currencyCode: 'USD' } },
];

function gql(over = {}) {
  const n = over.n || 1;
  return {
    id: `gid://shopify/Order/${n}`, name: `#AH${1500 + n}`, createdAt: '2026-12-20T18:00:00Z', updatedAt: '2026-12-20T18:05:00Z',
    cancelledAt: null, test: false, sourceName: 'web', taxesIncluded: false, presentmentCurrencyCode: 'USD', app: { name: 'Online Store' },
    subtotalPriceSet: { shopMoney: { amount: '39.99' } }, totalPriceSet: { shopMoney: { amount: '39.99' } }, totalTaxSet: { shopMoney: { amount: '0' } },
    fulfillments: [{ createdAt: '2026-12-21T09:00:00Z' }],
    lineItems: { nodes: [{ quantity: 1, title: 'Linen Shirt', sku: 'LS-1', discountedTotalSet: { shopMoney: { amount: '39.99' } }, variant: { id: `gid://shopify/ProductVariant/${n}1`, title: 'M', product: { id: 'gid://shopify/Product/77', title: 'Linen Shirt' }, inventoryItem: { id: 'gid://shopify/InventoryItem/9', unitCost: { amount: '10.00' } } } }] },
    refunds: [],
    transactions: [{ kind: 'AUTHORIZATION', status: 'SUCCESS', gateway: 'shopify_payments', fees: [] }, { kind: 'CAPTURE', status: 'SUCCESS', gateway: 'shopify_payments', fees: REAL_FEES }],
    ...over,
  };
}

test('1 fees: real Shopify fee rows (amount, payout FX) are read exactly — no rateFee', () => {
  assert.doesNotMatch(ledgerQuery(true), /rateFee/);
  assert.match(ledgerQuery(true), /amount \{ amount currencyCode \}/);
  assert.equal(feeAmount(REAL_FEES[0]), 1.61);
  assert.equal(isFxFee(REAL_FEES[1]), true);
  assert.equal(isFxFee(REAL_FEES[0]), false);
  const { row, lines } = orderRow(gql(), { tz: 'America/Los_Angeles', currency: 'USD' });
  assert.equal(row.fees_real, 2.19);
  assert.equal(row.fx_fee_real, 1);
  assert.equal(row.presentment, 'USD');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].product_id, 'gid://shopify/Product/77');
  assert.equal(lines[0].unit_cost, 10);
});

test('2 fees: real fees are not topped up; estimates add payout FX and local-currency conversion', () => {
  const cfg = { feePct: 0.035, feeFixed: 0.21, payoutFxFeePct: 0.015, currency: 'USD' };
  const base = { day: '2026-12-20', net: 100, total: 100, gateway: 'shopify_payments', name: '#AH1', unit_cost: 30 };
  const days = aggregateLedger({
    orders: [
      { ...base, order_id: '1', fees_real: 3.71, fx_fee_real: 1 },
      { ...base, order_id: '2', fees_real: null, presentment: 'USD' },
      { ...base, order_id: '3', fees_real: null, presentment: 'CAD' },
    ],
    settings: { local_fx_fee_pct: 0.015 }, cfg, from: '2026-12-01', to: '2026-12-31',
  });
  const d = days.get('2026-12-20');
  // 3.71 real + (3.5 + 0.21 + 1.5) + (3.5 + 0.21 + 1.5 + 1.5 local)
  assert.equal(d.fees, Math.round((3.71 + 5.21 + 6.71) * 100) / 100);
  assert.equal(d.fees_est, Math.round((5.21 + 6.71) * 100) / 100);
});

test('3 ledger v2: re-reads every order once (real fees + lines), then goes incremental again', async () => {
  const db = tempDb();
  db.prepare('INSERT INTO pnl_desk_state (key, value, updated_at) VALUES (?, ?, ?)').run('ledger:adler-house', JSON.stringify({ since: '2026-12-20T00:00:00Z', backfill_done: true, covered_from: '2026-10-25', no_fees: true }), NOW);
  const qs = [];
  const graphql = async (query, vars) => { qs.push({ query, vars }); return { orders: { nodes: [gql()], pageInfo: { hasNextPage: false } } }; };
  const r = await syncLedger(db, 'adler-house', { graphql });
  assert.match(qs[0].vars.q, /updated_at:>='2026-08-01T00:00:00Z'/);
  assert.match(qs[0].query, /fees \{ type rateName amount/);
  assert.equal(r.fees, 'real');
  const st = ledgerState(db, 'adler-house');
  assert.equal(st.version, LEDGER_VERSION);
  assert.equal(st.no_fees, false);
  assert.equal(st.covered_from, '2026-10-25');
  assert.equal(db.prepare('SELECT fees_real FROM pnl_orders').get().fees_real, 2.19);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM pnl_order_lines').get().n, 1);
  await syncLedger(db, 'adler-house', { graphql });
  assert.match(qs[1].vars.q, /updated_at:>='2026-12-20T18:03:00.000Z'/);
});

test('4 media buyer text: exact format, actual ROAS, true profit', () => {
  assert.equal(ordinal(1), '1st'); assert.equal(ordinal(12), '12th'); assert.equal(ordinal(22), '22nd'); assert.equal(ordinal(23), '23rd');
  assert.equal(dayTitle('2026-12-18'), 'Dec 18th, 2026 Fri');
  const t = block(dayTitle('2026-12-18'), { revenue: 226.18, orders: 3, gads_ads: 254.17, gads_store: 180.46, roas: 1.25, cpc_store: 0.75, net_profit: -54.2 }, 'USD', 'CAD');
  assert.equal(t, 'Dec 18th, 2026 Fri\n\n* Revenue: $226.18 USD (3 orders)\n* Spend: $254 CAD ($180 USD)\n* 1.25 ROAS\n* $0.75 USD CPC\n* -$54 USD profit');
  const row = (date, rev) => ({ date, future: false, v: { revenue: rev, orders: 1, gads_ads: 100, gads_store: 71, roas: rev / 71, cpc_store: 0.5, net_profit: rev - 80, profit: rev - 70, clicks: 142 } });
  const m = {
    store: { name: 'Adler Bay', currency: 'GBP', ads_currency: 'CAD' }, month: '2026-12', today: '2026-12-22',
    days: [row('2026-12-20', 90), row('2026-12-21', 120), row('2026-12-22', 10)],
    total: { revenue: 220, net_pct: 0.1 }, overview: { projected: 400, beroas: 1.58 },
  };
  const txt = mediaBuyerReport(m, { kind: 'daily' });
  assert.match(txt, /^Adler Bay\n\nDec 21st, 2026 Mon\n\n\* Revenue: £120\.00 GBP \(1 order\)/);
  assert.match(txt, /Dec 20th, 2026 Sun/);
  // MTD runs through yesterday: 90 + 120, not today's 10.
  assert.match(txt, /December, 2026 \(month to date\)\n\n\* Revenue: £210\.00 GBP \(2 orders\)/);
  assert.match(txt, /on pace for £400 GBP/);
  assert.match(txt, /Break-even ROAS 1\.58/);
  assert.match(mediaBuyerReport(m, { kind: 'month' }), /December, 2026\n\n\* Revenue: £220\.00 GBP/);
});

test('5 products: actual invoiced COGS → high / low flags, charm price suggestion, compare-at ≤ 50% off', () => {
  const orders = [
    { order_id: 'a', name: '#AH1', name_key: 'AH1', net: 39.99, created_at: '2026-12-20T00:00:00Z' },
    { order_id: 'b', name: '#AH2', name_key: 'AH2', net: 79.98, created_at: '2026-12-21T00:00:00Z' },
    { order_id: 'c', name: '#AH3', name_key: 'AH3', net: 100, created_at: '2026-12-21T00:00:00Z' },
  ];
  const lines = [
    { order_id: 'a', product_id: 'P1', product_title: 'Linen Shirt', variant_id: 'v1', qty: 1, gross: 39.99, unit_cost: 10 },
    { order_id: 'b', product_id: 'P1', product_title: 'Linen Shirt', variant_id: 'v1', qty: 2, gross: 79.98, unit_cost: 10 },
    { order_id: 'c', product_id: 'P2', product_title: 'Silk Scarf', variant_id: 'v2', qty: 1, gross: 100, unit_cost: 20 },
  ];
  const invoiceCost = new Map([['AH1', 16], ['AH2', 32], ['AH3', 22]]);
  const ps = analyzeProducts({ orders, lines, invoiceCost, settings: { cogs_target_pct: 0.33 } });
  const shirt = ps.find((p) => p.product_id === 'P1');
  assert.equal(shirt.flag, 'high');
  assert.equal(shirt.unit_cost_actual, 16);
  assert.equal(shirt.cogs_pct_actual, 0.4001);
  assert.equal(shirt.suggested_price, 49.99); // 16 / 0.33 = 48.48 → 49.99
  assert.ok(shirt.impact < 0);
  const scarf = ps.find((p) => p.product_id === 'P2');
  assert.equal(scarf.flag, 'low');
  assert.equal(scarf.suggested_price, 69.99); // 22 / 0.33 = 66.67 → 69.99
  assert.equal(suggestPrice(16, 0.33, 1.2), 59.99); // VAT-inclusive store
  assert.equal(compareFor(44.99, 39.99, 99), 89); // would be 115 → capped at the largest $x9 under 2×
  assert.equal(compareFor(49.99, 39.99, 59), 75);
  assert.equal(compareFor(49.99, 39.99, null), null);
  assert.equal(compareFor(59.99, 39.99, 69), 105); // 42% off kept: 59.99 × 69 / 39.99 = 103.5 → 105
  assert.equal(compareFor(34.99, 39.99, 69), 69); // lower price: compare-at stays, never lowered
  const vp = variantPrices([{ id: 'a', price: '39.99' }, { id: 'b', price: '44.99' }], 54.99);
  assert.deepEqual(vp.map((v) => v.price), [49.99, 54.99]);
});

test('6 apply price + cost to Shopify: one bulk update, logged', async () => {
  const db = tempDb();
  const calls = [];
  const graphql = async (q, vars) => {
    calls.push({ q, vars });
    if (/PnlProductVariants/.test(q)) return { data: { product: { id: vars.id, title: 'Linen Shirt', variants: { nodes: [{ id: 'gid://shopify/ProductVariant/1', price: '39.99', compareAtPrice: '79.00', inventoryItem: { id: 'i', unitCost: { amount: '10.00' } } }] } } }, errors: [] };
    return { data: { productVariantsBulkUpdate: { productVariants: [], userErrors: [] } }, errors: [] };
  };
  const r = await applyProductPrice(db, 'adler-house', { product_id: 'gid://shopify/Product/77', price: 49.99, unit_cost: 16 }, graphql);
  assert.equal(r.ok, true);
  const v = calls[1].vars.variants[0];
  assert.equal(v.price, '49.99');
  assert.equal(v.compareAtPrice, '99');
  assert.deepEqual(v.inventoryItem, { cost: '16' });
  assert.equal(db.prepare('SELECT new_price FROM pnl_price_changes').get().new_price, 49.99);
  assert.equal((await applyProductPrice(db, 'adler-house', { product_id: 'x', price: 1 }, graphql)).ok, false);
  // Shopify returns the old price → reported, not "done".
  const stale = async (q, vars) => (/PnlProductVariants/.test(q) ? graphql(q, vars) : { data: { productVariantsBulkUpdate: { productVariants: [{ id: 'gid://shopify/ProductVariant/1', price: '39.99' }], userErrors: [] } }, errors: [] });
  const bad = await applyProductPrice(db, 'adler-house', { product_id: 'gid://shopify/Product/77', price: 49.99 }, stale);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /kept the old price/);
});

test('7 FX: fixed costs in any currency convert at the ECB month rate', () => {
  const db = tempDb();
  db.prepare("INSERT INTO fx_daily (date, base, quote, rate, rate_date, source, fetched_at) VALUES ('2026-12-01', 'CAD', 'USD', 0.73, '2026-12-01', 'ecb', ''), ('2026-12-01', 'GBP', 'USD', 1.25, '2026-12-01', 'ecb', '')").run();
  assert.equal(fxRate(db, 'CAD', 'USD', '2026-12'), 0.73);
  assert.equal(Math.round(fxRate(db, 'USD', 'CAD', '2026-12') * 1e4) / 1e4, Math.round((1 / 0.73) * 1e4) / 1e4);
  assert.equal(Math.round(fxRate(db, 'CAD', 'GBP', '2026-12') * 1e4) / 1e4, Math.round((0.73 / 1.25) * 1e4) / 1e4);
  upsertFixedCosts(db, 'adler-house', [{ name: 'Shopify Basic', amount: 50, currency: 'CAD', category: 'platform', ext_id: 'qb-1' }]);
  const b = fixedBreakdown(db, 'adler-house', '2026-12', 'USD');
  assert.equal(b[0].monthly, 36.5);
});

test('8 Grok/QuickBooks writers: upsert by QuickBooks id, variable costs spread / added', () => {
  const db = tempDb();
  assert.deepEqual(upsertFixedCosts(db, 'adler-house', [{ name: 'Klaviyo', amount: 45, ext_id: 'qb-9' }, { name: '', amount: 1 }], { source: 'grok' }), { added: 1, updated: 0, errors: [{ i: 1, error: 'name and a non-negative amount are required' }] });
  assert.equal(upsertFixedCosts(db, 'adler-house', [{ name: 'Klaviyo Email', amount: 60, ext_id: 'qb-9' }]).updated, 1);
  assert.equal(db.prepare('SELECT amount FROM pnl_fixed_costs').get().amount, 60);
  const r = setVariableCosts(db, 'adler-house', [{ date: '2026-12', field: 'va', amount: 310 }, { date: '2026-12-05', field: 'other', amount: 20 }, { date: '2026-12-05', field: 'other', amount: 5, mode: 'add' }, { date: '2026-12-05', field: 'cogs', amount: 1 }]);
  assert.equal(r.set, 33);
  assert.equal(r.errors.length, 1);
  const m = buildDeskMonth(db, 'adler-house', '2026-12', { nowIso: NOW });
  assert.equal(m.total.va, 220); // 10 / day × 22 days so far
  assert.equal(m.days.find((d) => d.date === '2026-12-05').v.other, 25);
});

test('9 channels per store + email; all stores in USD; CFO brief', () => {
  const db = tempDb();
  assert.equal(saveSettings(db, 'adler-bay', { channels: ['meta', 'google', 'email'] }).settings.channels.join(','), 'google,meta,email');
  assert.equal(saveSettings(db, 'adler-bay', { channels: ['tiktok'] }).ok, false);
  assert.equal(getSettings(db, 'adler-house').ads_fx_mode, 'daily');
  const r = resolveDay('2026-12-10', { manual: { revenue: 100, email_ads: 5, other: 3 }, ledger: null }, {});
  assert.equal(r.v.ads_total, 5);
  assert.equal(r.v.profit, 92);
  db.prepare("INSERT INTO fx_daily (date, base, quote, rate, rate_date, source, fetched_at) VALUES ('2026-12-10', 'GBP', 'USD', 1.25, '2026-12-10', 'ecb', '')").run();
  for (const [s, v] of [['adler-house', 100], ['adler-bay', 80]]) db.prepare("INSERT INTO pnl_desk_overrides (store_slug, date, field, value) VALUES (?, '2026-12-10', 'revenue', ?)").run(s, v);
  const all = buildAllStoresMonth(db, '2026-12', { nowIso: NOW });
  assert.equal(all.store.currency, 'USD');
  assert.equal(all.days.find((d) => d.date === '2026-12-10').v.revenue, 200); // 100 + £80 × 1.25
  assert.equal(all.stores.length, 2);
  assert.ok(all.weeks.length >= 5);
  const b = cfoBrief(db, '2026-12', { nowIso: NOW });
  assert.equal(b.stores.length, 2);
  assert.ok(b.all_stores_usd);
  assert.ok(b.actions.some((a) => /no fixed costs/.test(a)));
});

test('10 routes: all-stores month, report, products, apply; bot P&L API needs the key', async () => {
  const db = tempDb();
  const app = express();
  app.use(express.json());
  const api = express.Router();
  const priceCalls = [];
  mountPnlDesk(api, db, {
    nowIso: () => NOW,
    priceGraphql: async (q, vars) => { priceCalls.push(vars); return /PnlProductVariants/.test(q) ? { data: { product: { id: vars.id, title: 'X', variants: { nodes: [{ id: 'v', price: '30.00' }] } } }, errors: [] } : { data: { productVariantsBulkUpdate: { userErrors: [] } }, errors: [] }; },
  });
  app.use('/api', api);
  const auth = (req, res, next) => (req.get('authorization') === 'Bearer k' ? next() : res.status(401).json({ error: 'no' }));
  mountPnlBot(app, db, auth);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const j = (p, opt = {}) => fetch(base + p, { ...opt, headers: { 'content-type': 'application/json', ...(opt.headers || {}) }, body: opt.body ? JSON.stringify(opt.body) : undefined }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    const all = await j('/api/pnl/desk/month?store=all&month=2026-12');
    assert.equal(all.status, 200);
    assert.equal(all.body.all_stores, true);
    const rep = await j('/api/pnl/desk/report?store=adler-house&kind=daily');
    assert.match(rep.body.text, /Dec 21st, 2026 Mon/);
    assert.match(rep.body.text, /Dec 20th, 2026 Sun/);
    assert.match((await j('/api/pnl/desk/report?store=all&kind=month')).body.text, /———/);
    const pr = await j('/api/pnl/desk/products?store=adler-house&month=2026-12');
    assert.deepEqual(pr.body.high, []);
    const ap = await j('/api/pnl/desk/products/apply', { method: 'POST', body: { store: 'adler-house', product_id: 'gid://shopify/Product/5', price: 34.99 } });
    assert.equal(ap.status, 200);
    assert.equal(priceCalls[1].variants[0].price, '34.99');
    assert.equal((await j('/bot/v1/pnl/brief')).status, 401);
    const H = { authorization: 'Bearer k' };
    const fx = await j('/bot/v1/pnl/fixed-costs', { method: 'POST', headers: H, body: { store: 'adler-house', costs: [{ name: 'Shopify Basic', amount: 39, currency: 'USD', category: 'platform', ext_id: 'qb-shopify' }] } });
    assert.equal(fx.body.added, 1);
    const vc = await j('/bot/v1/pnl/variable-costs', { method: 'POST', headers: H, body: { store: 'adler-house', entries: [{ date: '2026-12-01', field: 'va', amount: 25 }] } });
    assert.equal(vc.body.set, 1);
    const brief = await j('/bot/v1/pnl/brief?month=2026-12', { headers: H });
    assert.equal(brief.status, 200);
    assert.ok(brief.body.stores.find((s) => s.slug === 'adler-house').fixed_month > 0);
    assert.equal((await j('/bot/v1/pnl/fixed-costs', { method: 'POST', headers: H, body: { store: 'nope', costs: [{ name: 'a', amount: 1 }] } })).status, 400);
  } finally { server.close(); }
});
