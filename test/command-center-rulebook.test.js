// Command Center ROAS rule book, per-day Google/Server ROAS, CPA / CAC, budget notifications. No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { bandMove, budgetMove } from '../server/metrics/budgetRules.js';
import { buildCommandHome, roasDays, estimateNewCustomers, blendedCpa, campaignMoves, liveSinceSync, storeBudget } from '../server/metrics/commandHome.js';
import { upsertSnapshot } from '../server/metrics/snapshots.js';
import { dateRange } from '../server/metrics/storeDays.js';
import { buildNotifications } from '../src/notifications.js';

const NOW = '2026-12-13T20:00:00Z'; // Dec 13 midday in Los Angeles

test('five ROAS bands', () => {
  assert.equal(bandMove(3.3, 2.5).id, 'scale_hard');
  assert.equal(bandMove(3.4, 2.45).id, 'scale_steady');
  assert.equal(bandMove(2.8, 2.4).id, 'scale_steady');
  assert.equal(bandMove(2.8, 2.2).id, 'hold');
  assert.equal(bandMove(2.25, 2.39).id, 'hold'); // Adler House Dec 13 (server)
  assert.equal(bandMove(2.04, 2.15).id, 'hold'); // Adler House Dec 13 (Google)
  assert.equal(bandMove(1.7, 1.9).id, 'trim');
  assert.equal(bandMove(1.7, 2.1).id, 'hold');
  assert.equal(bandMove(1.49, 3).id, 'hard_cut');
  assert.equal(bandMove(1.6, 1.1, 4).id, 'trim', 'under 5 testing days: no 7d kill');
  assert.equal(bandMove(1.6, 1.1, 6).id, 'hard_cut');
  assert.equal(bandMove(null, 2).id, 'no_data');
});

test('low-spend momentum doubles only with healthy CPC; second day doubles again', () => {
  assert.equal(budgetMove({ d1: 3.2, d3: 2, d7: 2, spendD1Usd: 90, cpcUsd: 0.6 }).id, 'double');
  assert.equal(budgetMove({ d1: 3.2, d3: 2, d7: 2, spendD1Usd: 90, cpcUsd: 0.6 }).step, 1);
  assert.equal(budgetMove({ d1: 3.2, d3: 2, d7: 2, prevD1: 3.5, prevCpcUsd: 0.55, spendD1Usd: 90, cpcUsd: 0.6 }).step, 2);
  assert.equal(budgetMove({ d1: 3.2, d3: 2, d7: 2, spendD1Usd: 90, cpcUsd: 0.9 }).id, 'hold', 'CPC too high');
  assert.equal(budgetMove({ d1: 3.2, d3: 2, d7: 2, spendD1Usd: 168, cpcUsd: 0.6 }).id, 'hold', 'not low spend');
  // Adler House Dec 13: $168 USD, server 1.49 / 2.25 / 2.39, CPC 0.67 → Hold.
  assert.equal(budgetMove({ d1: 1.49, d3: 2.25, d7: 2.39, spendD1Usd: 168, cpcUsd: 0.67 }).id, 'hold');
});

test('3-day wait after a budget change unless outlier momentum; cuts never wait', () => {
  const w = budgetMove({ d1: 2.5, d3: 3.5, d7: 2.6, spendD1Usd: 400, daysSinceChange: 1 });
  assert.equal(w.id, 'wait');
  assert.equal(w.next, 'scale_hard');
  assert.equal(budgetMove({ d1: 4.5, d3: 3.5, d7: 2.6, spendD1Usd: 400, daysSinceChange: 1 }).id, 'scale_hard');
  assert.equal(budgetMove({ d1: 1, d3: 1.2, d7: 2, spendD1Usd: 400, daysSinceChange: 0 }).id, 'hard_cut');
  assert.equal(budgetMove({ d1: 2, d3: 3.5, d7: 2.6, spendD1Usd: 400, daysSinceChange: 3 }).id, 'scale_hard');
});

test('CPA and CAC', () => {
  assert.equal(blendedCpa(100, 4), 25);
  assert.equal(blendedCpa(100, 0), null);
  assert.equal(estimateNewCustomers(10, { new: 3, returning: 1 }), 7.5, 'tracked new share scaled to all orders');
  assert.equal(estimateNewCustomers(10, { new: 0, returning: 0 }), null, 'no tracking → unknown, never ∞ CAC');
});

/** One server-tracked Google order (last paid Google, store day `date`). */
function serverOrder(db, campaign, date, value, id = `${campaign}-${date}`) {
  db.prepare(`INSERT OR REPLACE INTO tracking_order_attribution (store_slug, order_id, order_ts, value, last_click_channel, last_paid_channel, attr_campaign)
    VALUES ('adler-house', ?, ?, ?, 'google', 'google', ?)`).run(id, Date.parse(`${date}T18:00:00Z`), value, campaign);
}

function seed(db) {
  dateRange('2026-12-01', '2026-12-13').forEach((date, i) => {
    upsertSnapshot(db, {
      store_slug: 'adler-house', date, currency: 'USD', orders: 4, online_orders: 4, shop_app_orders: 0,
      gross_sales: 260, discounts: 0, refunds: 9, chargebacks: 0, chargeback_fees: 0, net_revenue: 251,
      cogs: 80, cogs_is_estimate: 0, payment_fees: 10, fees_is_estimate: 0, mb_fee: 0,
      google_spend: 100 + i, meta_spend: 0, net_profit: 251 - 80 - 10 - (100 + i), usd_fx_rate: 1,
      google_server_value: (100 + i) * 2, meta_server_value: 0, google_clicks: 200, google_impressions: 4000,
      provisional: date === '2026-12-13' ? 1 : 0, synced_at: '2026-12-13T19:00:00.000Z',
    });
    db.prepare(`INSERT INTO metrics_google_entities_daily (store_slug, date, level, entity_id, name, spend, spend_store, platform_value, platform_value_store)
      VALUES ('adler-house', ?, 'campaign', 'c1', 'PMax', ?, ?, ?, ?)`).run(date, 100 + i, 100 + i, 150 + i, 150 + i);
  });
}

test('every day carries Google + Server ROAS for the day, 3d and 7d', () => {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-rb-')) });
  seed(db);
  const days = roasDays(db, 'adler-house', '2026-12-13', 7);
  assert.equal(days.length, 7);
  assert.equal(days[0].date, '2026-12-13');
  assert.equal(days[0].server.d1, 2);
  assert.equal(days[0].server.d7, 2);
  // Google: Σ value ÷ Σ spend over 3 days (days 10..12 → spend 110..112).
  assert.equal(days[0].google.d3, Math.round(((160 + 161 + 162) / (110 + 111 + 112)) * 10000) / 10000);
  assert.equal(days[0].cpc_usd, Math.round((112 / 200) * 100) / 100);
  assert.equal(days[0].margin_pct, Math.round(((251 - 90 - 112) / 251) * 10000) / 10000);
});

test('home payload: ROAS for the selected day (day/3d/7d) or range average; CPA; percentages', async () => {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-rb-')) });
  seed(db);
  const h = await buildCommandHome(db, { range: 'today', stores: 'adler-house' }, { nowIso: NOW });
  const s = h.stores[0];
  assert.equal(s.roas_mode, 'day');
  assert.deepEqual(Object.keys(s.server_roas), ['d1', 'd3', 'd7']);
  assert.equal(s.server_roas.d3, 2);
  assert.equal(s.google_roas.d1, Math.round((162 / 112) * 10000) / 10000);
  assert.equal(s.budget.id, 'hold');
  assert.equal(s.cpa, Math.round((s.ad_cost / s.orders) * 100) / 100);
  assert.equal(s.margin_pct, Math.round((s.profit / s.revenue_net) * 10000) / 10000);
  assert.equal(s.refund_pct, Math.round((9 / 260) * 10000) / 10000);
  assert.equal(s.blended_cac, null, 'no tracked orders');
  assert.equal(h.all.roas_mode, 'day');
  assert.equal(h.all.server_roas.d7, 2);

  // Yesterday: windows end on the selected day, not today.
  const y = await buildCommandHome(db, { range: 'yesterday', stores: 'adler-house' }, { nowIso: NOW });
  assert.equal(y.stores[0].google_roas.d1, Math.round((161 / 111) * 10000) / 10000);
  assert.equal(y.stores[0].roas.today, Math.round((251 / 111) * 10000) / 10000);

  // Several days → one spend-weighted average per source.
  const r = await buildCommandHome(db, { range: '7d', stores: 'adler-house' }, { nowIso: NOW });
  assert.equal(r.stores[0].roas_mode, 'range');
  const sp = [106, 107, 108, 109, 110, 111, 112];
  const gv = sp.reduce((t, x) => t + x + 50, 0) / sp.reduce((t, x) => t + x, 0);
  assert.equal(r.stores[0].google_roas.range, Math.round(gv * 10000) / 10000);
  assert.ok(!('d1' in r.stores[0].google_roas));
  assert.equal(r.all.roas_mode, 'range');
});

test('campaign moves: rule book per Google campaign, worst first, budget suggestion from change log', () => {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-rb-')) });
  seed(db); // c1: ROAS ~1.45 day, ~1.47 3d → cut
  dateRange('2026-12-01', '2026-12-13').forEach((date, i) => serverOrder(db, 'c1', date, 150 + i));
  dateRange('2026-12-01', '2026-12-13').forEach((date) => {
    db.prepare(`INSERT INTO metrics_google_entities_daily (store_slug, date, level, entity_id, name, spend, spend_store, clicks, platform_value, platform_value_store)
      VALUES ('adler-house', ?, 'campaign', 'c2', 'Winner', 200, 200, 400, 800, 800)`).run(date);
    serverOrder(db, 'c2', date, 800);
  });
  db.prepare(`INSERT INTO pnl_change_log (store_slug, date, channel, kind, campaign, from_value, to_value) VALUES ('adler-house', '2026-12-05', 'google', 'budget', 'Winner', 80, 100)`).run();
  const out = campaignMoves(db, 'adler-house', '2026-12-13');
  assert.deepEqual(out.campaigns.map((c) => c.id), ['c1', 'c2']);
  const [cut, win] = out.campaigns;
  assert.equal(cut.move.id, 'hard_cut');
  assert.equal(win.move.id, 'scale_hard');
  assert.deepEqual(win.budget, { value: 100, currency: 'CAD', since: '2026-12-05', to: [150, 200] });
  assert.equal(win.cpc_usd, 0.5);
  assert.deepEqual(out.counts, { hard_cut: 1, scale_hard: 1 });
  // A budget change 1 day ago → wait (unless outlier momentum).
  db.prepare(`INSERT INTO pnl_change_log (store_slug, date, channel, kind, campaign, from_value, to_value) VALUES ('adler-house', '2026-12-12', 'google', 'budget', 'Winner', 100, 150)`).run();
  const w = campaignMoves(db, 'adler-house', '2026-12-13').campaigns.find((c) => c.id === 'c2');
  assert.equal(w.move.id, 'scale_hard', 'day ROAS 4.0 with 3d ≥ 3.3 is outlier momentum');
});

test('campaign moves follow Server ROAS, not Google-reported ROAS', () => {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-rb-')) });
  dateRange('2026-12-01', '2026-12-13').forEach((date) => {
    // Google claims ROAS 4; our tracking sees 1.2 (by name: utm_campaign carried the name).
    db.prepare(`INSERT INTO metrics_google_entities_daily (store_slug, date, level, entity_id, name, spend, spend_store, clicks, platform_value, platform_value_store)
      VALUES ('adler-house', ?, 'campaign', 'g1', 'Brand Search', 100, 100, 200, 400, 400)`).run(date);
    serverOrder(db, 'Brand Search', date, 150, `a-${date}`);
    serverOrder(db, 'Brand Search', date, 0, `b-${date}`);
  });
  // A refund comes off the server value: 150 − 30 = 120 on the last day.
  db.prepare(`INSERT INTO pnl_order_refunds (store_slug, order_id, refund_id, amount) VALUES ('adler-house', 'a-2026-12-13', 'r1', 30)`).run();
  const c = campaignMoves(db, 'adler-house', '2026-12-13', 'America/Vancouver').campaigns[0];
  assert.equal(c.roas_basis, 'server');
  assert.equal(c.roas.d1, 1.2);
  assert.equal(c.roas.d7, Math.round(((150 * 6 + 120) / 700) * 10000) / 10000);
  assert.equal(c.google_roas.d7, 4, 'Google ROAS is kept for reference only');
  assert.equal(c.move.id, 'hard_cut', 'Server 3d < 1.5 cuts, whatever Google says');
});

test('no server-tracked Google orders in 7 days = tracking gap: no move, never Google ROAS', () => {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-rb-')) });
  dateRange('2026-12-01', '2026-12-13').forEach((date) => {
    db.prepare(`INSERT INTO metrics_google_entities_daily (store_slug, date, level, entity_id, name, spend, spend_store, clicks, platform_value, platform_value_store)
      VALUES ('adler-house', ?, 'campaign', 'g1', 'PMax', 100, 100, 200, 500, 500)`).run(date);
  });
  const c = campaignMoves(db, 'adler-house', '2026-12-13', 'America/Vancouver').campaigns[0];
  assert.equal(c.move.id, 'no_data');
  assert.match(c.move.reason, /check tracking/);
  // Store move: server 7d = 0 → gap; Google ROAS 5 is not used.
  const day = { server: { d1: 0, d3: 0, d7: 0 }, google: { d1: 5, d3: 5, d7: 5 }, spend_usd: 100, cpc_usd: 0.5 };
  const s = storeBudget(db, 'adler-house', [day, day], '2026-12-13');
  assert.equal(s.id, 'no_data');
  assert.equal(s.basis, 'server');
  // Server missing (no spend) → no data, not Google.
  const none = { server: { d1: null, d3: null, d7: null }, google: { d1: 5, d3: 5, d7: 5 }, spend_usd: 0, cpc_usd: null };
  assert.equal(storeBudget(db, 'adler-house', [none, none], '2026-12-13').id, 'no_data');
});

test('live top-up counts webhook orders after the snapshot sync, store day only', () => {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-rb-')) });
  const ins = db.prepare(`INSERT INTO tracking_order_attribution (store_slug, order_id, order_ts, value, is_returning) VALUES ('adler-house', ?, ?, ?, 0)`);
  ins.run('old', Date.parse('2026-12-13T18:00:00Z'), 50);
  ins.run('new', Date.parse('2026-12-13T21:00:00Z'), 70);
  ins.run('tomorrow', Date.parse('2026-12-14T09:00:00Z'), 30); // Dec 14 01:00 in LA
  const live = liveSinceSync(db, 'adler-house', '2026-12-13', 'America/Los_Angeles', '2026-12-13T19:00:00.000Z');
  assert.deepEqual(live, { orders: 1, revenue: 70, since: '2026-12-13T19:00:00.000Z' });
});

test('bell shows stores with campaign moves to make', () => {
  const home = { stores: [
    { slug: 'a', name: 'A', range: { to: '2026-12-13' }, campaigns: [{ id: '1', move: { id: 'hard_cut' } }, { id: '2', move: { id: 'scale_steady' } }] },
    { slug: 'b', name: 'B', range: { to: '2026-12-13' }, campaigns: [{ id: '3', move: { id: 'hold' } }] },
  ] };
  const items = buildNotifications({ home }).filter((i) => i.group === 'Budget');
  assert.deepEqual(items.map((i) => i.id), ['budget:a']);
  assert.equal(items[0].sev, 'bad');
  assert.equal(items[0].title, 'A: 2 campaigns to change');
  assert.equal(items[0].detail, '1 cut · 1 scale');
});

test('booster: campaigns under $10/day are labelled, never moved; campaigns without 3-day spend drop off', () => {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-rb-')) });
  seed(db);
  dateRange('2026-12-01', '2026-12-13').forEach((date) => {
    db.prepare(`INSERT INTO metrics_google_entities_daily (store_slug, date, level, entity_id, name, spend, spend_store, clicks, platform_value, platform_value_store)
      VALUES ('adler-house', ?, 'campaign', 'boost', 'Booster', 4, 4, 6, 0, 0)`).run(date);
  });
  dateRange('2026-12-01', '2026-12-09').forEach((date) => {
    db.prepare(`INSERT INTO metrics_google_entities_daily (store_slug, date, level, entity_id, name, spend, spend_store, clicks, platform_value, platform_value_store)
      VALUES ('adler-house', ?, 'campaign', 'paused', 'Paused', 50, 50, 80, 100, 100)`).run(date);
  });
  const out = campaignMoves(db, 'adler-house', '2026-12-13');
  const boost = out.campaigns.find((c) => c.id === 'boost');
  assert.equal(boost.move.id, 'booster', 'ROAS 0 at $4/day is noise, not a cut');
  assert.ok(!out.campaigns.find((c) => c.id === 'paused'), 'no spend in 3 days → hidden');
});

test('POAS = profit before ads ÷ ad spend; webhook orders since sync go into revenue, orders and profit', async () => {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-rb-')) });
  seed(db);
  const base = await buildCommandHome(db, { range: 'today', stores: 'adler-house' }, { nowIso: NOW });
  const s0 = base.stores[0];
  // Dec 13: net revenue 251, net profit 251-80-10-112 = 49, spend 112 → POAS (49+112)/112
  assert.equal(s0.poas.d1, Math.round(((49 + 112) / 112) * 10000) / 10000);
  db.prepare(`INSERT INTO tracking_order_attribution (store_slug, order_id, order_ts, value, is_returning) VALUES ('adler-house', 'w1', ?, 100, 0)`)
    .run(Date.parse('2026-12-13T19:30:00Z')); // after the 19:00 sync
  const h = await buildCommandHome(db, { range: 'today', stores: 'adler-house' }, { nowIso: NOW });
  const s = h.stores[0];
  const rate = (49 + 112) / 251; // today's profit before ads per $ of revenue
  assert.equal(s.revenue_net, 351);
  assert.equal(s.orders, s0.orders + 1);
  assert.equal(s.profit, Math.round((49 + 100 * rate) * 100) / 100);
  assert.equal(s.live_orders, 1);
  assert.equal(h.all.revenue_net, 351);
  assert.ok(s.roas.today > s0.roas.today);
});
