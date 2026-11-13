import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { ensureFx, getRates } from '../server/ads/fx.js';

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-ads-fx-'));
  return openDatabase({ dataDir: dir });
}

// Frankfurter stub: rangeRates is { '2026-01-02': 0.7, ... } (business days only).
function fxFetch(rangeRates, { singleDay } = {}) {
  const calls = [];
  const impl = (url) => {
    calls.push(String(url));
    const u = new URL(url);
    const quote = u.searchParams.get('to');
    const seg = u.pathname.replace(/^\/v1\//, '');
    if (seg.includes('..')) {
      const rates = {};
      for (const [date, rate] of Object.entries(rangeRates)) rates[date] = { [quote]: rate };
      return Promise.resolve(new Response(JSON.stringify({ rates }), { status: 200 }));
    }
    // single-day look-back probe
    const body = singleDay ? { date: singleDay.date, rates: { [quote]: singleDay.rate } } : { rates: {} };
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  };
  impl.calls = calls;
  return impl;
}

test('weekend days are filled with the previous business day rate', async () => {
  const db = tempDb();
  // 2026-01-02 Fri, 03 Sat, 04 Sun, 05 Mon
  const fetchImpl = fxFetch({ '2026-01-02': 0.70, '2026-01-05': 0.72 });
  await ensureFx(db, { from: '2026-01-02', to: '2026-01-05', base: 'CAD', quote: 'USD', fetchImpl });
  const rows = db.prepare(`SELECT date, rate, rate_date, source FROM fx_daily WHERE base = 'CAD' ORDER BY date`).all();
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((r) => [r.date, r.rate, r.rate_date, r.source]), [
    ['2026-01-02', 0.70, '2026-01-02', 'ecb'],
    ['2026-01-03', 0.70, '2026-01-02', 'ecb'], // Saturday uses Friday, final
    ['2026-01-04', 0.70, '2026-01-02', 'ecb'], // Sunday uses Friday, final
    ['2026-01-05', 0.72, '2026-01-05', 'ecb'],
  ]);
  // Both directions are stored.
  const inverse = db.prepare(`SELECT rate FROM fx_daily WHERE base = 'USD' AND quote = 'CAD' AND date = '2026-01-02'`).get();
  assert.ok(Math.abs(inverse.rate - 1 / 0.70) < 1e-9);
});

test('stored history never changes when the source later disagrees', async () => {
  const db = tempDb();
  await ensureFx(db, { from: '2026-01-05', to: '2026-01-05', base: 'CAD', quote: 'USD', fetchImpl: fxFetch({ '2026-01-05': 0.72 }) });
  // Next sync covers the same day plus a new one, and "revises" the old day.
  await ensureFx(db, { from: '2026-01-05', to: '2026-01-06', base: 'CAD', quote: 'USD', fetchImpl: fxFetch({ '2026-01-05': 0.99, '2026-01-06': 0.73 }) });
  const old = db.prepare(`SELECT rate FROM fx_daily WHERE date = '2026-01-05' AND base = 'CAD'`).get();
  assert.equal(old.rate, 0.72, 'first stored rate is frozen');
  const fresh = db.prepare(`SELECT rate FROM fx_daily WHERE date = '2026-01-06' AND base = 'CAD'`).get();
  assert.equal(fresh.rate, 0.73);
});

test('a carry row is replaced when the real rate arrives', async () => {
  const db = tempDb();
  // Tuesday 2026-01-06 has no published rate yet (synced early in the day): carry from Monday.
  await ensureFx(db, { from: '2026-01-05', to: '2026-01-06', base: 'CAD', quote: 'USD', fetchImpl: fxFetch({ '2026-01-05': 0.72 }) });
  const carry = db.prepare(`SELECT rate, source FROM fx_daily WHERE date = '2026-01-06' AND base = 'CAD'`).get();
  assert.equal(carry.source, 'carry');
  assert.equal(carry.rate, 0.72);
  // Later the real Tuesday rate is published.
  await ensureFx(db, { from: '2026-01-05', to: '2026-01-06', base: 'CAD', quote: 'USD', fetchImpl: fxFetch({ '2026-01-05': 0.72, '2026-01-06': 0.74 }) });
  const real = db.prepare(`SELECT rate, source FROM fx_daily WHERE date = '2026-01-06' AND base = 'CAD'`).get();
  assert.equal(real.source, 'ecb');
  assert.equal(real.rate, 0.74);
});

test('same currency means rate 1 and no fetch', async () => {
  const db = tempDb();
  const fetchImpl = fxFetch({});
  await ensureFx(db, { from: '2026-01-02', to: '2026-01-05', base: 'USD', quote: 'USD', fetchImpl });
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fx_daily').get().n, 0);
  const rates = getRates(db, 'USD', 'USD', '2026-01-02', '2026-01-05');
  assert.equal(rates.size, 4);
  for (const rate of rates.values()) assert.equal(rate, 1);
});

test('conversion is per day then summed, not one rate on the total', async () => {
  const db = tempDb();
  await ensureFx(db, { from: '2026-01-05', to: '2026-01-06', base: 'CAD', quote: 'USD', fetchImpl: fxFetch({ '2026-01-05': 0.70, '2026-01-06': 0.80 }) });
  const costByDay = { '2026-01-05': 100, '2026-01-06': 50 };
  const rates = getRates(db, 'CAD', 'USD', '2026-01-05', '2026-01-06');
  const perDay = Object.entries(costByDay).reduce((sum, [date, cost]) => sum + cost * rates.get(date), 0);
  assert.equal(perDay, 100 * 0.70 + 50 * 0.80); // 110
  const totalCost = 150;
  for (const single of rates.values()) {
    assert.notEqual(perDay, totalCost * single, 'a single total rate gives a different answer');
  }
});
