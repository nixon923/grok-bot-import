// One reporting clock for every store (server/lib/reportingDay.js): a day means the same
// hours for all stores, spend and sales sit on the same day, and "Store time" still gives
// Shopify admin's own daily totals for one store.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { dayOf, dayRange, firstFullDay, getReportingTz, isValidTz, sameDay, setReportingTz, shiftDay, tzLabel } from '../server/lib/reportingDay.js';
import { buildCommandHome } from '../server/metrics/commandHome.js';
import { buildCommandSummary } from '../server/metrics/commandSummary.js';
import { buildAttributionTable } from '../server/metrics/attributionTable.js';
import { mountMetrics } from '../server/metrics/routes.js';
import { backfillDailySnapshots, buildWidgetPayload, readSnapshots, refreshDailySnapshots, snapshotClockStale } from '../server/metrics/snapshots.js';
import { dateRange } from '../server/metrics/storeDays.js';
import { refreshAdsShopDays } from '../server/pnl/desk/googleSync.js';
import { buildDeskMonth } from '../server/pnl/desk/build.js';
import { ensureSavedDays } from '../server/pnl/desk/clock.js';
import { syncLedger } from '../server/pnl/desk/ledger.js';
import { buildPulse } from '../server/pulse/pulse.js';
import { rebuildShopSales } from '../server/ads/sync.js';
import { applySettings, presentSettings } from '../server/settings.js';

const VAN = 'America/Vancouver';
const LON = 'Europe/London';
const H = 3600_000;
const hours = (date, tz) => (dayRange(date, tz).endMs - dayRange(date, tz).startMs) / H;
const money = (n) => ({ shopMoney: { amount: String(n) } });

/** One Shopify order as the ledger query returns it. */
function order(at, amount, extra = {}) {
  const n = Date.parse(at) / 60_000 - 29_000_000; // the same order keeps its id on every sync
  return {
    id: `gid://shopify/Order/${n}`, name: `#ABAY${n}`, createdAt: at, updatedAt: at, cancelledAt: null, test: false,
    taxesIncluded: false, sourceName: 'web', app: { name: 'Online Store' }, presentmentCurrencyCode: 'GBP',
    subtotalPriceSet: money(amount), totalPriceSet: money(amount), totalTaxSet: money(0),
    lineItems: { nodes: [] }, refunds: [], fulfillments: [], transactions: [], ...extra,
  };
}
const refund = (id, at, amount) => ({ id: `gid://shopify/Refund/${id}`, createdAt: at, totalRefundedSet: money(amount) });

function tempDb() {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-clock-')) });
  const fx = db.prepare(`INSERT OR REPLACE INTO fx_daily (date, base, quote, rate, rate_date, source, fetched_at) VALUES (?, ?, ?, ?, ?, 'ecb', datetime('now'))`);
  for (const d of dateRange('2026-12-01', '2027-01-05')) {
    fx.run(d, 'CAD', 'USD', 0.7, d); fx.run(d, 'CAD', 'GBP', 0.5, d); fx.run(d, 'GBP', 'USD', 1.25, d);
  }
  const acc = db.prepare(`INSERT OR REPLACE INTO ads_accounts (store_slug, channel, customer_id, ads_currency, ads_time_zone, enabled, created_at, updated_at)
    VALUES (?, 'google', '123', 'CAD', ?, 1, datetime('now'), datetime('now'))`);
  acc.run('adler-bay', VAN);
  acc.run('adler-house', VAN);
  return db;
}

/** Google spend from a list of [UTC time, CAD], answered per day or per hour in the account's zone. */
function google(spend, adsTz = VAN) {
  const hourIn = (ms) => Number(new Intl.DateTimeFormat('en-US', { timeZone: adsTz, hour: '2-digit', hourCycle: 'h23' }).format(ms));
  return async (q) => {
    if (/conversion_action_category/.test(q)) return [];
    const byHour = /segments\.hour/.test(q);
    const acc = new Map();
    for (const [at, cad] of spend) {
      const ms = Date.parse(at);
      const key = `${dayOf(ms, adsTz)}|${byHour ? hourIn(ms) : ''}`;
      acc.set(key, (acc.get(key) || 0) + cad);
    }
    return [...acc].map(([k, cad]) => {
      const [date, hour] = k.split('|');
      return { segments: { date, ...(byHour ? { hour: Number(hour) } : {}) }, metrics: { costMicros: cad * 1e6, clicks: cad, impressions: cad * 10 } };
    });
  };
}

const depsFor = (searchGaql) => ({
  searchGaql,
  fetchImpl: async () => { throw new Error('offline'); },
  fxFetchImpl: async () => { throw new Error('offline'); },
  makeGraphql: () => async () => { throw new Error('no live Shopify in tests'); },
  loadDisputesForStore: async () => ({ list: [], count: 0, amounts_available: true }),
});

// 01:00 in London on Jan 2 is still Jan 1 in Vancouver.
const LATE = '2027-01-02T01:00:00Z';
const ORDERS = () => [
  order('2026-12-30T12:00:00Z', 10),                        // both clocks: Dec 30
  order('2027-01-01T12:00:00Z', 40),                        // both clocks: Jan 1
  order(LATE, 100),                                         // London Jan 2, Vancouver Jan 1
  order('2027-01-01T02:00:00Z', 25, { refunds: [refund('r1', '2027-01-02T02:00:00Z', 25)] }), // London Jan 1, Vancouver Dec 31; refund London Jan 2, Vancouver Jan 1
];
const SPEND = [['2027-01-01T12:30:00Z', 20], ['2027-01-02T00:30:00Z', 60]]; // 60 CAD just before the late order

async function seed(db, nowIso, { orders = ORDERS(), spend = SPEND, lookback = 3 } = {}) {
  const graphql = async () => ({ orders: { nodes: orders, pageInfo: { hasNextPage: false } } });
  await syncLedger(db, 'adler-bay', { graphql, nowIso });
  const today = dayOf(nowIso, getReportingTz(db));
  const gaql = google(spend);
  await refreshAdsShopDays(db, 'adler-bay', shiftDay(today, -lookback), today, { searchGaqlImpl: gaql, nowIso });
  await refreshDailySnapshots(db, 'adler-bay', { from: shiftDay(today, -lookback), to: today, deps: depsFor(gaql), nowIso });
}
const bay = (out) => out.stores.find((s) => s.slug === 'adler-bay');

test('helper: default zone, setting, label, unknown zone', () => {
  const db = tempDb();
  assert.equal(getReportingTz(db), process.env.REPORTING_TZ || VAN);
  assert.equal(tzLabel(VAN), 'Vancouver time');
  assert.equal(setReportingTz(db, LON), LON);
  assert.equal(getReportingTz(db), LON);
  assert.throws(() => setReportingTz(db, 'Mars/Base'), /Unknown time zone/);
  assert.equal(getReportingTz(db), LON, 'a bad value changes nothing');
  setReportingTz(db, '');
  assert.equal(getReportingTz(db), VAN);
  assert.equal(isValidTz(''), false);
});

test('helper: DST days are 23 and 25 hours in both zones, and no instant is lost or counted twice', () => {
  assert.equal(hours('2026-03-08', VAN), 23);
  assert.equal(hours('2025-11-02', VAN), 25);
  assert.equal(hours('2026-03-29', LON), 23);
  assert.equal(hours('2026-10-25', LON), 25);
  for (const tz of [VAN, LON]) {
    for (const [from, to] of [['2026-03-06', '2026-03-31'], ['2025-10-24', '2025-11-04'], ['2026-10-23', '2026-11-03']]) {
      for (let d = from; d <= to; d = shiftDay(d, 1)) {
        const r = dayRange(d, tz);
        assert.equal(dayOf(r.startMs, tz), d);
        assert.equal(dayOf(r.startMs - 1, tz), shiftDay(d, -1));
        assert.equal(dayOf(r.endMs - 1, tz), d);
        assert.equal(r.endMs, dayRange(shiftDay(d, 1), tz).startMs, `${tz} ${d}`);
      }
    }
  }
  assert.equal(sameDay('2026-12-20', VAN, LON), false);
  assert.equal(dayOf(LATE, LON), '2027-01-02');
  assert.equal(dayOf(LATE, VAN), '2027-01-01');
  assert.equal(dayOf('not a time', VAN), '');
});

test('a UK order at 01:00 UK on Jan 2 is in Today on Jan 1 and in Yesterday on Jan 2', async () => {
  const db = tempDb();
  // Jan 1, 18:30 in Vancouver: already Jan 2 in London.
  const evening = '2027-01-02T02:30:00Z';
  await seed(db, evening);
  const today = bay(await buildCommandHome(db, { range: 'today' }, { nowIso: evening }));
  assert.equal(today.range.today, '2027-01-01');
  assert.equal(today.orders, 2);
  assert.equal(today.revenue_net, 115, '40 + 100 − 25 refunded this Vancouver day');
  assert.equal(today.refunds, 25);

  // The next Vancouver morning.
  const morning = '2027-01-02T17:00:00Z';
  await seed(db, morning);
  const y = bay(await buildCommandHome(db, { range: 'yesterday' }, { nowIso: morning }));
  assert.deepEqual([y.range.from, y.range.to], ['2027-01-01', '2027-01-01']);
  assert.equal(y.orders, 2);
  assert.equal(y.revenue_net, 115);
  const t = bay(await buildCommandHome(db, { range: 'today' }, { nowIso: morning }));
  assert.equal(t.orders, 0);
  assert.equal(t.google_spend, 0);
});

test('switching days never loses a sale: the days add up to the range, for every hour of a day', async () => {
  const db = tempDb();
  for (let h = 0; h < 24; h += 6) {
    const now = new Date(Date.parse('2027-01-02T03:00:00Z') + h * H).toISOString();
    await seed(db, now);
    const get = async (range) => bay(await buildCommandSummary(db, { range }, { nowIso: now })).totals.native;
    const [a, b, seven] = [await get('today'), await get('yesterday'), await get('3d')];
    assert.ok(a.orders + b.orders >= 2, now);
    assert.equal(seven.orders >= a.orders + b.orders, true);
    const all = readSnapshots(db, 'adler-bay', '2026-12-30', '2027-01-03');
    assert.equal(all.reduce((s, r) => s + r.orders, 0), 4, `every order exactly once at ${now}`);
  }
});

test('every store shares the same Today and Yesterday', async () => {
  const db = tempDb();
  const now = '2027-01-02T02:30:00Z';
  for (const [range, day] of [['today', '2027-01-01'], ['yesterday', '2026-12-31']]) {
    const out = await buildCommandSummary(db, { range }, { nowIso: now });
    assert.ok(out.stores.length >= 2);
    for (const s of out.stores) assert.deepEqual([s.range.from, s.range.to], [day, day], s.slug);
    assert.equal(out.clock.label, 'Vancouver time');
  }
  const at = await buildAttributionTable(db, { range: 'today', store: 'all' }, { nowIso: now });
  for (const r of Object.values(at.range.per_store)) assert.equal(r.today, '2027-01-01');
  assert.equal(buildPulse(db, { tz: LON }, { nowMs: Date.parse(now) }).tz, VAN);
  for (const s of buildWidgetPayload(db, { nowIso: now }).stores || []) assert.notEqual(s.today?.date, '2027-01-02');
});

test('UK spend and UK orders line up on the same Vancouver day, in Command Center, P&L and Attribution', async () => {
  const db = tempDb();
  const now = '2027-01-02T05:00:00Z';
  await seed(db, now);
  const [jan1] = readSnapshots(db, 'adler-bay', '2027-01-01', '2027-01-01');
  assert.equal(jan1.tz, VAN);
  assert.equal(jan1.google_spend, 40, 'all 80 CAD × 0.5, on the day of the sales it brought');
  assert.equal(jan1.net_revenue, 115);
  const s = bay(await buildCommandHome(db, { range: 'today' }, { nowIso: now }));
  assert.equal(s.roas.today, Math.round((115 / 40) * 10000) / 10000);
  const row = buildDeskMonth(db, 'adler-bay', '2027-01', { nowIso: now }).days.find((d) => d.date === '2027-01-01');
  assert.equal(row.v.revenue, 140);
  assert.equal(row.v.refunds, 25);
  assert.equal(row.v.gads_store, 40);
  assert.equal(row.src.gads_ads, 'live', 'never the store-day spend on the reporting clock');
  const at = await buildAttributionTable(db, { range: 'today', store: 'adler-bay' }, { nowIso: now });
  assert.equal(at.totals.spend, 40);
});

test('an Ads account in another zone is moved onto the reporting day hour by hour', async () => {
  const db = tempDb();
  const now = '2027-01-02T05:00:00Z';
  db.prepare("UPDATE ads_accounts SET ads_time_zone = ? WHERE store_slug = 'adler-bay'").run(LON);
  await syncLedger(db, 'adler-bay', { graphql: async () => ({ orders: { nodes: ORDERS(), pageInfo: { hasNextPage: false } } }), nowIso: now });
  const gaql = google(SPEND, LON);
  await refreshAdsShopDays(db, 'adler-bay', '2026-12-31', '2027-01-01', { searchGaqlImpl: gaql, nowIso: now });
  await refreshDailySnapshots(db, 'adler-bay', { from: '2026-12-31', to: '2027-01-01', deps: depsFor(gaql), nowIso: now });
  assert.equal(readSnapshots(db, 'adler-bay', '2027-01-01', '2027-01-01')[0].google_spend, 40);
});

test('Store time gives the store\'s own Shopify days; off by default; one store only', async () => {
  const db = tempDb();
  const now = '2027-01-02T05:00:00Z';
  // What Shopify admin shows for Adler Bay (London days), already settled for Jan 1.
  db.prepare(`INSERT OR REPLACE INTO pnl_ads_shopday (store_slug, channel, date, spend_ads, clicks, ads_currency, complete, synced_at) VALUES ('adler-bay', 'google', '2026-12-31', 0, 0, 'CAD', 1, ?)`).run(now);
  await seed(db, now);
  const own = (range) => buildCommandHome(db, { range, clock: 'store', stores: 'adler-bay' }, { nowIso: now }).then(bay);
  const t = await own('today');
  assert.equal(t.range.today, '2027-01-02');
  assert.deepEqual([t.orders, t.revenue_net, t.refunds], [1, 75, 25], 'London Jan 2: 100 − 25');
  assert.equal(t.google_spend, 30, '60 CAD spent after London midnight');
  const y = await own('yesterday');
  assert.deepEqual([y.orders, y.revenue_net, y.refunds], [2, 65, 0], 'London Jan 1: 40 + 25');
  assert.equal(y.google_spend, 10);
  assert.equal(y.clock.label, 'Store time · London');

  const m = buildDeskMonth(db, 'adler-bay', '2027-01', { nowIso: now, clock: 'store' });
  const days = Object.fromEntries(m.days.map((d) => [d.date, d.v]));
  assert.equal(m.today, '2027-01-02');
  assert.deepEqual([days['2027-01-01'].revenue, days['2027-01-02'].revenue, days['2027-01-02'].refunds], [65, 100, 25]);
  assert.deepEqual([days['2027-01-01'].gads_ads, days['2027-01-02'].gads_ads], [20, 60]);

  assert.equal(bay(await buildCommandHome(db, { range: 'today' }, { nowIso: now })).clock.mode, 'reporting');
  await assert.rejects(buildCommandHome(db, { range: 'today', clock: 'store' }, { nowIso: now }), /one store/);
});

test('Shopify\'s own settled day wins when both clocks have the same hours', async () => {
  const db = tempDb();
  setReportingTz(db, LON);
  const now = '2027-01-03T12:00:00Z';
  // ShopifyQL's final row: an extra £5 order the ledger does not hold.
  db.prepare(`INSERT OR REPLACE INTO metrics_shop_daily (store_slug, date, online_net, online_gross, returns, orders, source, fetched_at, schema_v, discounts, gross_sales_pre_discount,
    shop_gross, shop_refunds, shop_orders, refund_list_json, finalized, shop_provisional) VALUES ('adler-bay', '2027-01-01', 70, 70, 0, 3, 'shopifyql_final', ?, 2, 0, 70, 0, 0, 0, '[]', 1, 0)`).run(now);
  await seed(db, now);
  const [jan1, jan2] = readSnapshots(db, 'adler-bay', '2027-01-01', '2027-01-02');
  assert.equal(jan1.net_revenue, 70);
  assert.equal(jan2.net_revenue, 75);
  assert.equal(jan2.google_spend, 30, 'the Vancouver Ads account moved onto London days');
  assert.equal(readSnapshots(db, 'adler-bay', '2027-01-01', '2027-01-02', 'store').length, 2, 'store time reads the same rows');
});

test('changing the reporting zone re-buckets saved orders and refunds, and marks snapshots for a rebuild', async () => {
  const db = tempDb();
  const now = '2027-01-02T05:00:00Z';
  await seed(db, now);
  const day = (at) => db.prepare('SELECT day FROM pnl_orders WHERE created_at = ?').get(at).day;
  assert.equal(day(LATE), '2027-01-01');
  assert.equal(ensureSavedDays(db).status, 'current');
  const gaql = google(SPEND);
  await backfillDailySnapshots(db, { deps: depsFor(gaql), nowIso: now, slugs: ['adler-bay'] });
  assert.equal(snapshotClockStale(db), false);
  const warnings = applySettings(db, { reporting_tz: LON });
  assert.equal(warnings.length, 1);
  assert.equal(presentSettings(db).reporting_tz, LON);
  assert.equal(snapshotClockStale(db), true);
  const r = ensureSavedDays(db);
  assert.equal(r.status, 'ok');
  assert.equal(day(LATE), '2027-01-02');
  assert.equal(db.prepare('SELECT day FROM pnl_order_refunds').get().day, '2027-01-02');
  assert.equal((await backfillDailySnapshots(db, { deps: depsFor(gaql), nowIso: now, slugs: ['adler-bay'] })).status, 'ok');
  assert.equal(readSnapshots(db, 'adler-bay', '2027-01-02', '2027-01-02')[0].orders, 1);
});

test('reports cached on one clock are not shown after the zone changes', async () => {
  const db = tempDb();
  const now = new Date(dayRange('2027-01-02', LON).startMs + H).toISOString();
  const a = await buildAttributionTable(db, { range: 'today', store: 'adler-bay' }, { nowIso: now });
  setReportingTz(db, LON);
  const b = await buildAttributionTable(db, { range: 'today', store: 'adler-bay' }, { nowIso: now });
  assert.equal(a.range.per_store['adler-bay'].today, '2027-01-01');
  assert.equal(b.range.per_store['adler-bay'].today, '2027-01-02');
});

test('product sales (Performance) are re-read once per reporting zone', async () => {
  const db = tempDb();
  db.prepare(`INSERT INTO ads_shop_daily (store_slug, date, product_id, variant_id, qty, revenue, refund_qty, refunds, currency, fetched_at) VALUES ('adler-bay', '2027-01-02', '1', '2', 1, 100, 0, 0, 'GBP', '')`).run();
  db.prepare(`INSERT INTO ads_shop_daily (store_slug, date, product_id, variant_id, qty, revenue, refund_qty, refunds, currency, fetched_at) VALUES ('adler-bay', '2027-01-01', '1', '2', 1, 40, 0, 0, 'GBP', '')`).run();
  let calls = 0;
  const graphql = async () => {
    calls += 1;
    return { orders: { nodes: [{ createdAt: LATE, test: false, refunds: [], lineItems: { nodes: [{ quantity: 1, product: { legacyResourceId: '1' }, variant: { legacyResourceId: '2' }, discountedTotalSet: money(100) }] } }], pageInfo: { hasNextPage: false } } };
  };
  const opts = { graphql, nowIso: '2027-01-02T05:00:00Z' };
  assert.equal((await rebuildShopSales(db, 'adler-bay', opts)).status, 'ok');
  assert.deepEqual(db.prepare('SELECT date, revenue FROM ads_shop_daily').all().map((r) => ({ ...r })), [{ date: '2027-01-01', revenue: 100 }]);
  assert.equal((await rebuildShopSales(db, 'adler-bay', opts)).status, 'current');
  assert.equal(calls, 1);
});

test('external metrics API: shop days by default, one clock only with tz', async () => {
  const before = process.env.METRICS_API_TOKEN;
  process.env.METRICS_API_TOKEN = 'metrics-test-token';
  const db = tempDb();
  const now = '2027-01-02T05:00:00Z';
  await seed(db, now);
  db.prepare(`INSERT OR REPLACE INTO metrics_shop_daily (store_slug, date, online_net, online_gross, returns, orders, source, fetched_at, schema_v, discounts, gross_sales_pre_discount,
    shop_gross, shop_refunds, shop_orders, refund_list_json, finalized, shop_provisional) VALUES ('adler-bay', '2027-01-01', 65, 65, 0, 2, 'shopifyql_final', ?, 2, 0, 65, 0, 0, 0, '[]', 1, 0)`).run(now);
  const app = express();
  mountMetrics(app, db, { fetchImpl: depsFor(google(SPEND)).fetchImpl, makeGraphql: depsFor().makeGraphql, loadDisputesForStore: depsFor().loadDisputesForStore, fetchGaql: async () => ({ spendByDay: new Map(), purchasesByDay: new Map() }) });
  const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  const get = (q) => fetch(`http://127.0.0.1:${server.address().port}/metrics/v1/adler-bay?from=2027-01-01&to=2027-01-01${q}`, { headers: { authorization: 'Bearer metrics-test-token' } });
  try {
    const plain = await (await get('')).json();
    assert.equal(plain.shop_day_tz, LON);
    assert.equal(plain.ads_day_tz, VAN);
    const moved = await (await get('&tz=reporting')).json();
    assert.equal(moved.shop_day_tz, VAN);
    assert.equal(moved.days[0].shop.refunds, 25, 'the refund at 02:00 UK on Jan 2');
    assert.equal(moved.days[0].shop.refund_list.length, 1);
    assert.equal(plain.days[0].shop.refunds, 0, 'London Jan 1 had no refund');
    assert.equal(plain.days[0].shop.refund_list.length, 0);
    assert.equal(moved.ads_day_tz, VAN);
    const tokyo = await (await get('&tz=Asia/Tokyo')).json();
    assert.equal(tokyo.shop_day_tz, 'Asia/Tokyo');
    assert.equal(tokyo.ads_day_tz, VAN, 'no hourly spend saved for Tokyo: not claimed');
    assert.ok(tokyo.warnings.includes('ads_spend_on_ads_account_day'));
    assert.equal((await get('&tz=Nowhere/City')).status, 400);
  } finally {
    server.close();
    if (before == null) delete process.env.METRICS_API_TOKEN; else process.env.METRICS_API_TOKEN = before;
  }
});

test('the ledger never claims a day it holds only part of', () => {
  const db = tempDb();
  assert.equal(firstFullDay('2026-08-01T00:00:00Z', VAN), '2026-08-01');
  assert.equal(firstFullDay('2026-08-01T07:00:00Z', VAN), '2026-08-01');
  assert.equal(firstFullDay('2026-08-01T07:00:01Z', VAN), '2026-08-02');
  const put = db.prepare('INSERT OR REPLACE INTO pnl_desk_state (key, value, updated_at) VALUES (?, ?, ?)');
  put.run('ledger:adler-bay', JSON.stringify({ backfill_done: true, covered_from: '2026-08-01' }), '');
  const from = () => JSON.parse(db.prepare("SELECT value FROM pnl_desk_state WHERE key = 'ledger:adler-bay'").get().value).covered_from;
  ensureSavedDays(db, { force: true });
  assert.equal(from(), '2026-08-01');
  setReportingTz(db, LON); ensureSavedDays(db);
  assert.equal(from(), '2026-08-02', 'London Aug 1 began an hour before the first order read');
  setReportingTz(db, VAN); ensureSavedDays(db);
  assert.equal(from(), '2026-08-01', 'moving back and forth does not eat days');
});
