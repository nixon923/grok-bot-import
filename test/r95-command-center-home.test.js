// R95 — Command Center home: DB-only home endpoint, blended ROAS / CAC, campaign
// suggestions, quick-access signals, routing and sidebar static checks. No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { mountCommandCenter } from '../server/metrics/commandRoutes.js';
import { buildCommandSummary } from '../server/metrics/commandSummary.js';
import { buildCommandHome, campaignMoves, blendedRoas, blendedCac, newCustomers, quickAccess } from '../server/metrics/commandHome.js';
import { upsertSnapshot } from '../server/metrics/snapshots.js';
import { dateRange, dateAdd } from '../server/metrics/storeDays.js';
import { flagFor } from '../src/flags.js';
import { resolveSection } from '../src/route.js';

const NOW = '2026-12-17T20:00:00Z'; // 12:00 in Los Angeles, 20:00 in London
const read = (p) => fs.readFileSync(p, 'utf8');

function tempDb() {
  return openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r95-')) });
}

// Day i (0 = 2026-12-01): revenue grows, spend varies, so daily-ratio average ≠ sum ratio.
function seedSnapshots(db, slug, { currency = 'USD', fx = 1, from = '2026-11-20', to = '2026-12-17' } = {}) {
  dateRange(from, to).forEach((date, i) => {
    const gross = 100 + i * 10;
    const google = i % 3 === 0 ? 0 : 20 + i;
    const meta = i % 2 ? 5 : 0;
    upsertSnapshot(db, {
      store_slug: slug, date, currency, orders: 2 + (i % 3), online_orders: 2, shop_app_orders: 0,
      gross_sales: gross, discounts: 5, refunds: 3, chargebacks: 0, chargeback_fees: 0,
      net_revenue: gross - 8, cogs: 30, cogs_is_estimate: 0, payment_fees: 4, fees_is_estimate: 0, mb_fee: 0,
      google_spend: google, meta_spend: meta, net_profit: gross - 8 - 30 - 4 - google - meta,
      usd_fx_rate: fx, google_server_value: google * 2, meta_server_value: 0, google_clicks: 1, google_impressions: 10,
      provisional: 0, synced_at: '2026-12-17T19:55:00.000Z',
    });
  });
}

function setup() {
  const db = tempDb();
  seedSnapshots(db, 'adler-house');
  seedSnapshots(db, 'adler-bay', { currency: 'GBP', fx: 1.25 });
  return db;
}

async function serve(db, deps = {}) {
  const router = express.Router();
  mountCommandCenter(router, db, { nowIso: NOW, ...deps });
  const app = express(); app.use('/api', router);
  const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  const get = async (q) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/command/${q}`);
    return { status: res.status, body: await res.json(), cache: res.headers.get('cache-control') };
  };
  return { get, close: () => server.close() };
}

// ---- 1. routing ----
test('1 home route: empty → command, unknown → command, #imports and #queue keep working', () => {
  assert.equal(resolveSection(''), 'command');
  assert.equal(resolveSection('#'), 'command');
  assert.equal(resolveSection('#/'), 'command');
  assert.equal(resolveSection('#nope'), 'command');
  assert.equal(resolveSection('#imports'), 'imports');
  assert.equal(resolveSection('#queue'), 'imports');
  assert.equal(resolveSection('#attribution'), 'attribution');
  assert.equal(resolveSection('#spy/abc'), 'spy');
});

// ---- 2 + 3. endpoint DB-only + parity ----
test('2 home endpoint is DB-only and returns all, stores[] with market, quick_access', async () => {
  const db = setup();
  let external = 0;
  const boom = () => { external += 1; throw new Error('no network in tests'); };
  const srv = await serve(db, { searchGaql: boom, makeGraphql: boom, fetchImpl: boom, fxFetchImpl: boom });
  try {
    const { status, body, cache } = await srv.get('home?range=today');
    assert.equal(status, 200);
    assert.equal(cache, 'no-store');
    assert.equal(external, 0);
    assert.ok(body.all && body.quick_access);
    for (const k of ['picks', 'imports', 'support', 'attribution']) assert.ok(k in body.quick_access, k);
    const house = body.stores.find((s) => s.slug === 'adler-house');
    const bay = body.stores.find((s) => s.slug === 'adler-bay');
    assert.equal(house.market, 'US');
    assert.equal(bay.market, 'UK');
    assert.equal(bay.currency, 'GBP');
    assert.equal((await srv.get('home?range=bogus')).status, 400);
  } finally { srv.close(); }
});

test('3 parity: home all.* equals /api/command/summary all.totals (today, 7d, mtd)', async () => {
  const db = setup();
  for (const range of ['today', '7d', 'mtd']) {
    const home = await buildCommandHome(db, { range }, { nowIso: NOW });
    const sum = await buildCommandSummary(db, { range }, { nowIso: NOW });
    for (const k of ['revenue_net', 'refunds', 'profit', 'ad_cost']) assert.equal(home.all[k], sum.all.totals[k], `${range} ${k}`);
    for (const st of sum.stores) {
      const h = home.stores.find((s) => s.slug === st.slug);
      for (const k of ['revenue_net', 'refunds', 'profit', 'ad_cost']) assert.equal(h[k], st.totals.native[k], `${range} ${st.slug} ${k}`);
    }
  }
});

// ---- 4. blended ROAS ----
test('4 blended ROAS = Σ revenue ÷ Σ spend; today has today/p3d/p7d, other ranges only range', async () => {
  assert.equal(blendedRoas({ revenue_net: 100, ad_cost: 0 }), null);
  assert.equal(blendedRoas({ revenue_net: 300, ad_cost: 120 }), 2.5);
  const db = setup();
  const t = await buildCommandHome(db, { range: 'today' }, { nowIso: NOW });
  assert.deepEqual(Object.keys(t.all.roas).sort(), ['p3d', 'p7d', 'today']);
  const s7 = await buildCommandSummary(db, { range: '7d' }, { nowIso: NOW });
  const house7 = s7.stores.find((s) => s.slug === 'adler-house').totals.native;
  const house = t.stores.find((s) => s.slug === 'adler-house');
  assert.equal(house.roas.p7d, Math.round((house7.revenue_net / house7.ad_cost) * 10000) / 10000);
  assert.equal(t.all.roas.p7d, Math.round((s7.all.totals.revenue_net / s7.all.totals.ad_cost) * 10000) / 10000);
  // Not an average of daily ratios.
  const days = dateRange('2026-12-11', '2026-12-17').map((d, i) => i);
  void days;
  const rows = db.prepare(`SELECT net_revenue r, google_spend + meta_spend s FROM metrics_daily_snapshot WHERE store_slug = 'adler-house' AND date BETWEEN '2026-12-11' AND '2026-12-17'`).all();
  const avg = rows.filter((r) => r.s > 0).reduce((a, r) => a + r.r / r.s, 0) / rows.filter((r) => r.s > 0).length;
  assert.notEqual(Math.round(avg * 10000) / 10000, house.roas.p7d);
  // 2026-12-17 is i=27 → google = 0 when i%3==0 (27%3==0), meta = 5 (odd) → spend 5.
  for (const range of ['mtd', '7d']) {
    const h = await buildCommandHome(db, { range }, { nowIso: NOW });
    assert.deepEqual(Object.keys(h.all.roas), ['range']);
    assert.deepEqual(Object.keys(h.stores[0].roas), ['range']);
  }
  const empty = tempDb();
  const e = await buildCommandHome(empty, { range: 'today', stores: 'adler-house' }, { nowIso: NOW });
  assert.equal(e.all.roas.today, null);
  assert.equal(e.stores[0].roas.today, null);
});

// ---- 5. blended CAC ----
function addOrder(db, slug, id, iso, returning) {
  db.prepare(`INSERT INTO tracking_order_attribution (store_slug, order_id, order_ts, value, is_returning, last_click_channel, last_paid_channel)
    VALUES (?, ?, ?, 50, ?, 'google', 'google')`).run(slug, id, new Date(iso).getTime(), returning ? 1 : 0);
}

test('5 blended CAC = ad spend ÷ new customers, reporting days; 0 new → null', async () => {
  assert.equal(blendedCac(100, 0), null);
  assert.equal(blendedCac(100, 4), 25);
  const db = setup();
  // 2026-12-17 22:30 in Vancouver = 2026-12-18 05:30 UTC → still Dec 17 for adler-house.
  addOrder(db, 'adler-house', 'late', '2026-12-18T05:30:00Z', false);
  addOrder(db, 'adler-house', 'a', '2026-12-17T18:00:00Z', false);
  addOrder(db, 'adler-house', 'b', '2026-12-17T18:10:00Z', true);
  // 2026-12-17 06:30 UTC = Dec 16 23:30 in Vancouver → not today.
  addOrder(db, 'adler-house', 'early', '2026-12-17T06:30:00Z', false);
  assert.equal(newCustomers(db, 'adler-house', '2026-12-17', '2026-12-17', 'America/Los_Angeles'), 2);
  const h = await buildCommandHome(db, { range: 'today' }, { nowIso: NOW });
  const house = h.stores.find((s) => s.slug === 'adler-house');
  assert.equal(house.new_customers, 2);
  assert.equal(house.blended_cac, Math.round((house.ad_cost / 2) * 100) / 100);
  const bay = h.stores.find((s) => s.slug === 'adler-bay');
  assert.equal(bay.blended_cac, null);
  assert.equal(h.all.new_customers, 2);
  assert.equal(h.all.blended_cac, Math.round((h.all.ad_cost / 2) * 100) / 100);
});

// ---- 6. flags ----
test('6 market flag mapping', () => {
  assert.equal(flagFor('US'), '🇺🇸');
  assert.equal(flagFor('UK'), '🇬🇧');
  assert.equal(flagFor('CA'), '🇨🇦');
  assert.equal(flagFor('DE'), '🇩🇪');
  assert.equal(flagFor('gb'), '🇬🇧');
  assert.equal(flagFor(''), '');
  assert.equal(flagFor(null), '');
  assert.equal(flagFor('XX1'), '');
});

// ---- 7. campaign actions ----
function campaignDay(db, slug, id, date, spend, value, conv = 1) {
  db.prepare(`INSERT OR REPLACE INTO metrics_google_entities_daily
    (store_slug, date, level, entity_id, name, spend, spend_store, platform_conv, platform_value, platform_value_store, updated_at)
    VALUES (?, ?, 'campaign', ?, ?, ?, ?, ?, ?, ?, '')`).run(slug, date, id, `Camp ${id}`, spend, spend, conv, value, value);
  // The same value as one server-tracked Google order: moves follow Server ROAS.
  db.prepare(`INSERT OR REPLACE INTO tracking_order_attribution (store_slug, order_id, order_ts, value, last_click_channel, last_paid_channel, attr_campaign)
    VALUES (?, ?, ?, ?, 'google', 'google', ?)`).run(slug, `${id}-${date}`, Date.parse(`${date}T18:00:00Z`), value, id);
}
const TODAY = '2026-12-17';
function seedCampaign(db, id, { days = 7, spend = 10, value, conv = 1, startAgo = 10 } = {}) {
  for (let i = startAgo; i >= 0; i--) {
    const date = dateAdd(TODAY, -i);
    if (i >= days && i < startAgo) continue;
    campaignDay(db, 'adler-house', id, date, spend, value, conv);
  }
}

test('7 campaign moves follow the ROAS rule book (Server ROAS), worst first, zero spend skipped', () => {
  const db = tempDb();
  seedCampaign(db, 'raise', { value: 40 });              // ROAS 4 → scale hard
  seedCampaign(db, 'lower', { value: 10 });              // ROAS 1 → cut
  seedCampaign(db, 'hold', { value: 20 });               // ROAS 2 → hold
  seedCampaign(db, 'trim', { value: 17 });               // ROAS 1.7 → trim
  seedCampaign(db, 'idle', { value: 0, spend: 0 });      // zero spend → skipped
  const out = campaignMoves(db, 'adler-house', TODAY);
  const by = Object.fromEntries(out.campaigns.map((c) => [c.id, c]));
  assert.equal(by.raise.move.id, 'scale_hard');
  assert.equal(by.lower.move.id, 'hard_cut');
  assert.equal(by.hold.move.id, 'hold');
  assert.equal(by.trim.move.id, 'trim');
  assert.ok(!by.idle);
  assert.deepEqual(out.campaigns.map((c) => c.id), ['lower', 'trim', 'raise', 'hold']);
  assert.deepEqual(by.raise.roas, { d1: 4, d3: 4, d7: 4 });
  assert.equal(by.raise.budget, null, 'no logged budget → no amount');
  const src = read('server/metrics/commandHome.js');
  assert.ok(!/mutate|searchGaql|fetch\(/.test(src), 'no Google Ads calls');
});

// ---- 8. quick access ----
test('8 quick access signals come from the right sources', async () => {
  const db = setup();
  const qa0 = quickAccess(db, { stores: [], nowMs: Date.parse(NOW) });
  assert.equal(qa0.picks.latest_at, null);
  assert.equal(qa0.imports.latest_at, null);
  assert.equal(qa0.support.latest_at, null);
  assert.equal(qa0.attribution.latest_at, null);

  const pick = db.prepare(`INSERT INTO pick_items (week, store_slug, source, source_id, family_key, status, created_at) VALUES ('shelf', 'adler-house', 'spy', ?, ?, ?, ?)`);
  pick.run(1, 'f1', 'open', '2026-12-17T10:00:00.000Z');
  pick.run(2, 'f2', 'skipped', '2026-12-17T12:00:00.000Z');
  const job = db.prepare(`INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, lane, payload_json, created_at, updated_at) VALUES (?, ?, ?, 'adler-house', 'bot', 'done', ?, '{}', ?, ?)`);
  job.run('j1', 'https://a.test/1', 'k1', 'ready', '2026-12-16T00:00:00.000Z', '2026-12-17T11:00:00.000Z');
  job.run('j2', 'https://a.test/2', 'k2', 'pushed', '2026-12-17T15:00:00.000Z', '2026-12-17T15:00:00.000Z');
  const cols = db.prepare('PRAGMA table_info(cs_tickets)').all().filter((c) => c.notnull && c.dflt_value == null && !c.pk).map((c) => c.name);
  const vals = { store_slug: 'adler-house', status: 'drafted', created_at: '2026-12-17T09:00:00.000Z', updated_at: '2026-12-17T13:00:00.000Z' };
  const names = [...new Set([...cols, 'store_slug', 'status', 'created_at', 'updated_at'])];
  db.prepare(`INSERT INTO cs_tickets (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(...names.map((n) => vals[n] ?? 'x'));
  const sent = { ...vals, status: 'sent', updated_at: '2026-12-17T16:00:00.000Z' };
  db.prepare(`INSERT INTO cs_tickets (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(...names.map((n) => (n === 'id' ? 'y' : sent[n] ?? 'y')));

  const stores = [
    { slug: 'adler-house', sync: { status: 'ok', jobs: [] } },
    { slug: 'adler-bay', sync: { status: 'error', last_ran_at: '2026-12-17T14:00:00.000Z', jobs: [{ status: 'error', ran_at: '2026-12-17T14:00:00.000Z' }] } },
  ];
  const qa = quickAccess(db, { stores, nowMs: Date.parse(NOW) });
  assert.equal(qa.picks.latest_at, '2026-12-17T10:00:00.000Z');
  assert.equal(qa.imports.latest_at, '2026-12-17T11:00:00.000Z');
  assert.equal(qa.support.latest_at, '2026-12-17T13:00:00.000Z');
  assert.equal(qa.attribution.latest_at, '2026-12-17T14:00:00.000Z');
  const stale = quickAccess(db, { stores: [{ slug: 'adler-house', sync: { status: 'stale', last_ran_at: '2026-12-17T10:00:00.000Z' } }], nowMs: Date.parse(NOW) });
  assert.equal(stale.attribution.latest_at, '2026-12-17T13:00:00.000Z');
});

// ---- 9 + 11. static checks ----
test('9 sidebar: rail hides text, mobile drawer off-canvas, Command Center first', () => {
  const css = read('src/styles.css');
  const rail = css.slice(css.indexOf('/* rail */'));
  assert.match(rail, /\.app\.nav-closed[^{}]*\.sb-label[^{}]*\{\s*display:\s*none/);
  assert.ok(rail.includes('.sb-ghead'));
  const mobile = css.slice(css.indexOf('/* --- mobile (≤ 860px)'));
  assert.match(mobile, /> aside[^{}]*\{[^}]*transform:\s*translateX\(-100%\)[^}]*visibility:\s*hidden/);
  const shell = read('src/Shell.jsx');
  const nav = shell.slice(shell.indexOf('<nav aria-label="Sections">'));
  const first = nav.match(/href=\{?[`'"]#?\$?\{?([a-z-]+)/);
  assert.ok(nav.indexOf('sb-home') > -1 && nav.indexOf('sb-home') < nav.indexOf('GROUPS.map'), 'home link sits above the groups');
  assert.ok(first);
  assert.match(shell, /const HOME = \['command', 'Command Center'/);
});

test('11 home layout: four quick tiles, five metrics, no removed cards', () => {
  const src = read('src/CommandCenter.jsx');
  for (const s of ['AI Picks', 'Import', 'Customer Support', 'Attribution', '#picks', '#imports', '#support', '#attribution']) assert.ok(src.includes(s), s);
  for (const s of ['Revenue', 'Refunds', 'Net Profit', 'Blended ROAS', 'Blended CAC', 'Ad Spend', 'Per store', 'All stores']) assert.ok(src.includes(s), s);
  for (const s of ['label="MER"', 'Google server ROAS', 'Funnel', 'Channels', 'label="Orders"']) assert.ok(!src.includes(s), s);
  assert.ok(src.includes('/api/command/home'));
  assert.ok(read('src/route.js').includes('home.seen.'));
  assert.ok(src.includes('sectionSeenAt'));
});

test('avg CPC: Google spend ÷ clicks for the dates, per store and USD for all stores', async () => {
  const db = setup();
  const home = await buildCommandHome(db, { range: '7d' }, { nowIso: NOW });
  const house = home.stores.find((s) => s.slug === 'adler-house');
  const bay = home.stores.find((s) => s.slug === 'adler-bay');
  const days = dateRange(dateAdd('2026-12-17', -6), '2026-12-17');
  const start = dateRange('2026-11-20', '2026-12-17').indexOf(days[0]);
  const spend = days.reduce((t, _, k) => { const i = start + k; return t + (i % 3 === 0 ? 0 : 20 + i); }, 0);
  assert.equal(house.google_clicks, 7);
  assert.equal(house.avg_cpc, Math.round((spend / 7) * 100) / 100);
  assert.equal(bay.avg_cpc, house.avg_cpc, 'GBP store in its own currency');
  assert.equal(bay.avg_cpc_usd, Math.round((spend * 1.25 / 7) * 100) / 100);
  assert.equal(home.all.avg_cpc, Math.round(((spend + spend * 1.25) / 14) * 100) / 100);
});
