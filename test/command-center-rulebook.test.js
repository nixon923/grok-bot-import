// Command Center ROAS rule book, per-day Google/Server ROAS, CPA / CAC, budget notifications. No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { bandMove, budgetMove } from '../server/metrics/budgetRules.js';
import { buildCommandHome, roasDays, estimateNewCustomers, blendedCpa } from '../server/metrics/commandHome.js';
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

test('home payload: budget move, days, CPA, percentages, move counts', async () => {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-rb-')) });
  seed(db);
  const h = await buildCommandHome(db, { range: 'today', stores: 'adler-house' }, { nowIso: NOW });
  const s = h.stores[0];
  assert.equal(s.days.length, 7);
  assert.equal(s.server_roas.d3, 2);
  assert.equal(s.budget.id, 'hold');
  assert.equal(s.budget.basis, 'server');
  assert.equal(s.cpa, Math.round((s.ad_cost / s.orders) * 100) / 100);
  assert.equal(s.margin_pct, Math.round((s.profit / s.revenue_net) * 10000) / 10000);
  assert.equal(s.refund_pct, Math.round((9 / 260) * 10000) / 10000);
  assert.equal(s.blended_cac, null, 'no tracked orders');
  assert.deepEqual(h.all.moves, { hold: 1 });
  const h7 = await buildCommandHome(db, { range: '14d', stores: 'adler-house' }, { nowIso: NOW });
  assert.equal(h7.stores[0].days.length, 14);
});

test('bell shows actionable budget moves only', () => {
  const home = { stores: [
    { slug: 'a', name: 'A', range: { today: '2026-12-13' }, budget: { id: 'hard_cut', label: 'Cut', change: '−50% / kill', reason: 'x' } },
    { slug: 'b', name: 'B', range: { today: '2026-12-13' }, budget: { id: 'hold', label: 'Hold', change: '0%', reason: 'y' } },
    { slug: 'c', name: 'C', range: { today: '2026-12-13' }, budget: { id: 'double', label: 'Double', change: '+100%', reason: 'z' } },
  ] };
  const items = buildNotifications({ home }).filter((i) => i.group === 'Budget');
  assert.deepEqual(items.map((i) => i.id).sort(), ['budget:a', 'budget:c']);
  assert.equal(items.find((i) => i.id === 'budget:a').sev, 'bad');
});
