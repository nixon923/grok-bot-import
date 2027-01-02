// R107 — PNL desk: sheet history, live vs sheet vs manual, COGS (invoice / top-up / estimate),
// shop-day Google spend, change log, parsers, routes. No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import test from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { buildDeskMonth } from '../server/pnl/desk/build.js';
import { resolveDay, targetRoas, weekRange } from '../server/pnl/desk/grid.js';
import { parseSheetValues, tsvToValues, tabToMonth, parseAction } from '../server/pnl/desk/importer.js';
import { parseInvoiceText, pdfToText, createInvoice, normOrder } from '../server/pnl/desk/invoices.js';
import { rebucketHourly, parseChangeEvent, zonesDiffer, refreshAdsShopDays } from '../server/pnl/desk/googleSync.js';
import { mountPnlDesk } from '../server/pnl/desk/routes.js';

const NOW = '2026-12-22T12:00:00Z';
const tempDb = () => openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r107-')) });

function snap(db, slug, date, over = {}) {
  const row = {
    store_slug: slug, date, currency: slug === 'adler-bay' ? 'GBP' : 'USD', orders: 3, online_orders: 3, shop_app_orders: 0,
    gross_sales: 0, discounts: 0, refunds: 0, chargebacks: 0, chargeback_fees: 0, net_revenue: 0, cogs: 0, cogs_is_estimate: 1,
    payment_fees: 5, fees_is_estimate: 1, mb_fee: 0, google_spend: 71, meta_spend: 0, net_profit: 0, usd_fx_rate: 1,
    google_server_value: 0, meta_server_value: 0, google_clicks: 100, google_impressions: 1000, provisional: 0, synced_at: NOW,
    online_gross: 300, online_refunds: 0, shop_app_gross: 0, shop_app_refunds: 0, google_spend_ads: 100, ads_fx_rate: 0.71, ...over,
  };
  const cols = Object.keys(row);
  db.prepare(`INSERT OR REPLACE INTO metrics_daily_snapshot (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => row[c]));
}

test('1 seed: Adler House December matches the old sheet; Nov/Oct COGS = top-up method', () => {
  const db = tempDb();
  const dec = buildDeskMonth(db, 'adler-house', '2026-12', { nowIso: NOW });
  assert.equal(dec.total.revenue, 6149.91);
  assert.equal(dec.total.refunds, 296.98);
  assert.equal(dec.total.gads_ads, 3679.88);
  assert.equal(dec.total.gads_store, 2612.71);
  assert.equal(dec.total.roas, 2.35);
  assert.equal(dec.total.shop_rev, 471.46);
  assert.deepEqual(dec.days.map((d) => d.week_roas).filter((x) => x != null), [2.83, 2.64, 1.78]);
  assert.equal(dec.quality.sheet, 20);
  // December top-ups were one BuckyDrop pool for both stores → split by USD revenue.
  assert.ok(dec.topup.share > 0.5 && dec.topup.share < 1);
  const nov = buildDeskMonth(db, 'adler-house', '2026-11', { nowIso: NOW });
  assert.equal(nov.total.cogs, 3644.64);
  assert.equal(nov.total.revenue, 8762.24);
  const oct = buildDeskMonth(db, 'adler-house', '2026-10', { nowIso: NOW });
  assert.equal(oct.total.cogs, 1818.38);
  assert.equal(oct.days.find((d) => d.date === '2026-10-03').action, 'Budget 130→160');
  assert.equal(oct.days.find((d) => d.date === '2026-10-08').action, 'RESTART');
  // Media-buyer fee started Oct 14.
  assert.equal(oct.days.find((d) => d.date === '2026-10-13').v.mb_fee, 0);
  assert.ok(oct.days.find((d) => d.date === '2026-10-14').v.mb_fee > 0);
  const bay = buildDeskMonth(db, 'adler-bay', '2026-12', { nowIso: NOW });
  assert.equal(bay.total.revenue, 961.79);
  assert.equal(bay.total.gads_store, 617.78);
  assert.ok(Math.abs(bay.topup.share + dec.topup.share - 1) < 1e-9);
});

test('2 priority: manual > live > sheet, sheet differences are kept for reconciling', () => {
  const db = tempDb();
  snap(db, 'adler-house', '2026-12-16', { online_gross: 200.96, online_refunds: 89.99 });
  let m = buildDeskMonth(db, 'adler-house', '2026-12', { nowIso: NOW });
  let d = m.days.find((x) => x.date === '2026-12-16');
  assert.equal(d.src.revenue, 'live');
  assert.equal(d.v.revenue, 200.96);
  assert.equal(d.diff.revenue, 190.96);
  assert.equal(d.src.gads_ads, 'live');
  assert.equal(d.v.gads_store, 71); // fixed 0.71 × 100 CAD
  assert.equal(d.src.shop_rev, 'sheet'); // sheet-only field stays
  db.prepare("INSERT INTO pnl_desk_overrides (store_slug, date, field, value) VALUES ('adler-house', '2026-12-16', 'revenue', 210)").run();
  m = buildDeskMonth(db, 'adler-house', '2026-12', { nowIso: NOW });
  d = m.days.find((x) => x.date === '2026-12-16');
  assert.equal(d.v.revenue, 210);
  assert.equal(d.src.revenue, 'manual');
  assert.equal(m.quality.manual_cells, 1);
});

test('3 profit: subtracts refunds by default (old sheet did not), fees, ads, MB fee, COGS', () => {
  const s = { cogs_target_pct: 0.33, mb_fee_pct: 0.1, ads_fx_mode: 'fixed', ads_fx_fixed: 0.71, hist_fee_pct: 0.029, hist_fee_fixed: 0.3 };
  const r = resolveDay('2026-12-20', { sheet: { revenue: 347.94, refunds: 206.99, gads_ads: 132.57 } }, s);
  assert.equal(r.v.gads_store, 94.12);
  assert.equal(r.v.fees, 10.39);
  assert.equal(r.v.cogs, 114.82);
  assert.equal(r.v.profit, -87.79);
  const sheetStyle = resolveDay('2026-12-20', { sheet: { revenue: 347.94, refunds: 206.99, gads_ads: 132.57 } }, { ...s, profit_minus_refunds: false });
  assert.equal(sheetStyle.v.profit, 119.2);
});

test('4 invoice: covered days use exact COGS matched by order day; others estimate', () => {
  const db = tempDb();
  db.prepare(`INSERT INTO tracking_order_attribution (store_slug, order_id, order_name, order_ts) VALUES ('adler-bay', '1', '#AB1001', ?)`).run(Date.parse('2026-12-19T23:30:00Z'));
  const out = createInvoice(db, 'adler-bay', { ref: 'X1', currency: 'GBP', period_from: '2026-12-19', period_to: '2026-12-20', lines: [{ order_name: 'ab1001', amount: 11.2 }, { order_name: 'AB1002', amount: 9.8, date: '2026-12-20' }] });
  assert.ok(out.ok, out.error);
  assert.equal(out.invoice.lines.find((l) => l.order_name === '#AB1001').order_date, '2026-12-19'); // London day
  const m = buildDeskMonth(db, 'adler-bay', '2026-12', { nowIso: NOW });
  const d19 = m.days.find((x) => x.date === '2026-12-19');
  assert.equal(d19.src.cogs, 'invoice');
  assert.equal(d19.v.cogs, 11.2);
  assert.equal(m.days.find((x) => x.date === '2026-12-20').v.cogs, 9.8);
  assert.notEqual(m.days.find((x) => x.date === '2026-12-18').src.cogs, 'invoice');
  assert.equal(m.quality.cogs_invoice, 2);
});

test('5 shop day: Google hourly spend re-bucketed from Vancouver into London', async () => {
  assert.equal(zonesDiffer('Europe/London', 'America/Vancouver'), true);
  assert.equal(zonesDiffer('America/Vancouver', 'America/Vancouver'), false);
  // 2026-12-20 17:00 Vancouver (UTC−7) = 2026-12-21 00:00 London.
  const rows = [
    { segments: { date: '2026-12-20', hour: 16 }, metrics: { costMicros: 4_000_000, clicks: 2 } },
    { segments: { date: '2026-12-20', hour: 17 }, metrics: { costMicros: 6_000_000, clicks: 3 } },
  ];
  const m = rebucketHourly(rows, 'America/Vancouver', 'Europe/London');
  assert.deepEqual(m.get('2026-12-20'), { spend_ads: 4, clicks: 2 });
  assert.deepEqual(m.get('2026-12-21'), { spend_ads: 6, clicks: 3 });

  const db = tempDb();
  db.prepare(`INSERT OR REPLACE INTO ads_accounts (store_slug, channel, customer_id, ads_currency, ads_time_zone, enabled, created_at, updated_at)
    VALUES ('adler-bay', 'google', '5563750550', 'CAD', 'America/Vancouver', 1, datetime('now'), datetime('now'))`).run();
  const queries = [];
  const r = await refreshAdsShopDays(db, 'adler-bay', '2026-12-20', '2026-12-21', {
    nowIso: NOW, searchGaqlImpl: async (q) => { queries.push(q); return rows; },
  });
  assert.equal(r.queries, 1);
  assert.match(queries[0], /segments\.hour.*FROM customer.*'2026-12-19' AND '2026-12-22'/);
  snap(db, 'adler-bay', '2026-12-20', { google_spend_ads: 10, ads_fx_rate: 0.55 });
  const shared = buildDeskMonth(db, 'adler-bay', '2026-12', { nowIso: NOW }).days.find((x) => x.date === '2026-12-20');
  assert.equal(shared.v.gads_ads, 10, 'the reporting day is the Ads account day');
  db.prepare("INSERT OR REPLACE INTO metrics_daily_snapshot_store SELECT * FROM metrics_daily_snapshot WHERE store_slug = 'adler-bay'").run();
  const day = buildDeskMonth(db, 'adler-bay', '2026-12', { nowIso: NOW, clock: 'store' }).days.find((x) => x.date === '2026-12-20');
  assert.equal(day.src.gads_ads, 'shopday');
  assert.equal(day.v.gads_ads, 4);
  assert.equal(day.v.gads_store, 2.2); // daily 0.55 for Bay
});

test('6 change_event → budget / pause entries in the shop day', () => {
  const names = new Map([['111', 'PMAX Main']]);
  const e = parseChangeEvent({ changeEvent: {
    changeDateTime: '2026-12-20 18:15:00.000000', changeResourceType: 'CAMPAIGN_BUDGET', changedFields: 'amount_micros',
    oldResource: { campaignBudget: { amountMicros: '130000000' } }, newResource: { campaignBudget: { amountMicros: '160000000' } },
    campaign: 'customers/1/campaigns/111', userEmail: 'tony@example.com',
  } }, { names, adsTz: 'America/Vancouver', shopTz: 'Europe/London' });
  assert.equal(e.kind, 'budget');
  assert.equal(e.from_value, 130);
  assert.equal(e.to_value, 160);
  assert.equal(e.campaign, 'PMAX Main');
  assert.equal(e.date, '2026-12-21'); // 18:15 Vancouver = 01:15 London next day
  const p = parseChangeEvent({ changeEvent: { changeDateTime: '2026-12-20 09:00:00', changeResourceType: 'CAMPAIGN', changedFields: 'status', oldResource: { campaign: { status: 'ENABLED' } }, newResource: { campaign: { status: 'PAUSED' } } } }, {});
  assert.equal(p.kind, 'pause');
  assert.deepEqual(parseAction('130 > 160'), { kind: 'budget', from_value: 130, to_value: 160, note: '' });
});

test('7 sheet paste parser: daily table, weekly grid fills blanks, FX label', () => {
  assert.equal(tabToMonth('DEC 26'), '2026-12');
  const tsv = [
    'DAY\tDATE\tREVENUE\tREFUNDS\tTRANS %\tGADS CAD\tGADS USD\tMB FEE\tROAS\tSHOP REV\tSHOP ADS\tROAS\tCOGS\tCOGS %\tCOGS TOP UP\tPROFIT\tPROFIT %\tPOAS\tCVR\tCPC CAD\tCPC USD\tACTION',
    'Tue\tDec 1\t$228.55\t\t6.93\t$143.75\t$102.06\t10\t2.24\t\t\t#DIV/0!\t$104.61\t46%\t\t$4.74\t2.08%\t0.05\t\t$0.96\t$0.68\t',
    'Wed\tDec 2\t$1,219.97\t89.99\t6.68\t$167.56\t$118.97\t12\t1.85\t54.99\t30\t\t\t\t497.11\t\t\t\t\t$1.04\t$0.74\t130>160',
    'Thu\tDec 3\t\t\t\t\t',
    'DECEMBER\t\t$6149.91',
    '\t\tCAD TO USD',
    '\t\t0.71',
    '\tWEEK 1\tDec 1\tDec 2\tDec 3',
    '\tREVENUE\t$999\t$1\t$314.96',
    '\tADS (CAD)\t\t\t$118.81',
  ].join('\n');
  const p = parseSheetValues(tsvToValues(tsv), '2026-12');
  assert.equal(p.fx, 0.71);
  assert.equal(p.rows.length, 3);
  assert.deepEqual(p.rows[1], { date: '2026-12-02', revenue: 1219.97, refunds: 89.99, gads_ads: 167.56, shop_rev: 54.99, shop_ads: 30, topup: 497.11, cpc_ads: 1.04, action: '130>160' });
  assert.equal(p.rows[0].revenue, 228.55); // daily wins over the weekly grid
  assert.equal(p.rows[2].revenue, 314.96); // weekly fills the blank day
  assert.equal(p.rows[2].gads_ads, 118.81);
});

test('8 invoice text + simple PDF', () => {
  assert.equal(normOrder('ah 1224'), '#AH1224');
  assert.equal(normOrder('1224', 'AH'), '#AH1224');
  const t = parseInvoiceText('BuckyDrop invoice USD\n#AH1301 2026-12-19 2 pcs $12.40\nAH1302  18.75\nshipping note\nTotal: 31.15');
  assert.deepEqual(t.lines.map((l) => [l.order_name, l.amount, l.date]), [['#AH1301', 12.4, '2026-12-19'], ['#AH1302', 18.75, '']]);
  assert.equal(t.sum, 31.15);
  assert.equal(t.total, 31.15);
  assert.equal(t.currency, 'USD');
  const content = 'BT /F1 10 Tf 50 700 Td (#AH1301  12.40) Tj ET\nBT 50 680 Td [(#AH13) 20 (02  18.75)] TJ ET';
  const z = zlib.deflateSync(Buffer.from(content, 'latin1'));
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj << /Length ' + z.length + ' /Filter /FlateDecode >>\nstream\n', 'latin1'), z, Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1')]);
  const text = pdfToText(pdf);
  assert.deepEqual(parseInvoiceText(text).lines.map((l) => [l.order_name, l.amount]), [['#AH1301', 12.4], ['#AH1302', 18.75]]);
  assert.equal(pdfToText(Buffer.from('not a pdf')), '');
});

test('9 targets: BEROAS/TROAS from cost shares (sheet: 36% COGS → 1.64)', () => {
  assert.equal(targetRoas({ cogsPct: 0.36, feePct: 0.029 }).beroas, 1.64);
  assert.equal(targetRoas({ cogsPct: 0.33, feePct: 0.029, targets: [0.1] }).troas[0].roas, 1.85);
  assert.equal(targetRoas({ cogsPct: 0.33, feePct: 0.029, mbPct: 0.1 }).beroas, 1.72);
  assert.deepEqual(weekRange('2026-12'), { from: '2026-11-30', to: '2027-01-03' });
});

test('10 routes: month, cell edit/clear, settings validation, refresh cooldown, no calls on read', async () => {
  const db = tempDb();
  let calls = 0;
  const app = express();
  app.use(express.json());
  const api = express.Router();
  let nowMs = Date.parse(NOW);
  mountPnlDesk(api, db, {
    nowIso: () => NOW, nowMs: () => nowMs,
    refreshDailySnapshots: async () => { calls += 1; return { rows: 22 }; },
    searchGaql: async () => { calls += 1; return []; },
  });
  app.use('/api', api);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const j = (p, opt = {}) => fetch(base + p, { ...opt, headers: { 'content-type': 'application/json' }, body: opt.body ? JSON.stringify(opt.body) : undefined }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    const m = await j('/pnl/desk/month?store=adler-house&month=2026-12');
    assert.equal(m.status, 200);
    assert.equal(m.body.total.revenue, 6149.91);
    assert.equal(calls, 0);
    assert.equal((await j('/pnl/desk/cell', { method: 'PUT', body: { store: 'adler-house', date: '2026-12-17', field: 'shop_ads', value: 35 } })).status, 200);
    assert.equal((await j('/pnl/desk/cell', { method: 'PUT', body: { store: 'adler-house', date: '2026-12-17', field: 'profit', value: 1 } })).status, 400);
    let d = (await j('/pnl/desk/month?store=adler-house&month=2026-12')).body.days.find((x) => x.date === '2026-12-17');
    assert.equal(d.v.shop_ads, 35);
    await j('/pnl/desk/cell', { method: 'PUT', body: { store: 'adler-house', date: '2026-12-17', field: 'shop_ads', value: null } });
    d = (await j('/pnl/desk/month?store=adler-house&month=2026-12')).body.days.find((x) => x.date === '2026-12-17');
    assert.equal(d.v.shop_ads, 30);
    assert.equal((await j('/pnl/desk/settings', { method: 'PUT', body: { store: 'adler-house', settings: { ads_fx_mode: 'weird' } } })).status, 400);
    const s = await j('/pnl/desk/settings', { method: 'PUT', body: { store: 'adler-house', settings: { cogs_target_pct: 0.3, invoice_start: '2026-12-21' } } });
    assert.equal(s.body.settings.cogs_target_pct, 0.3);
    const c = await j('/pnl/desk/changes', { method: 'POST', body: { store: 'adler-house', date: '2026-12-21', kind: 'budget', from_value: 160, to_value: 200 } });
    assert.ok(c.body.id);
    const r1 = await j('/pnl/desk/refresh', { method: 'POST', body: { store: 'adler-house', month: '2026-12' } });
    assert.equal(r1.body.status, 'refreshed');
    const before = calls;
    nowMs += 10_000;
    const r2 = await j('/pnl/desk/refresh', { method: 'POST', body: { store: 'adler-house', month: '2026-12' } });
    assert.equal(r2.body.status, 'cooldown');
    assert.equal(calls, before);
    assert.equal((await j('/pnl/desk/month?store=nope&month=2026-12')).status, 400);
  } finally { server.close(); }
});
