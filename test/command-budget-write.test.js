// Live Google Ads daily-budget changes from the Command Center. All Google calls are mocked.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { mountCommandCenter } from '../server/metrics/commandRoutes.js';
import {
  canWriteBudgets, checkChange, readLiveBudget, setCampaignBudget, BudgetWriteError, WRITE_SLUG,
} from '../server/ads/budgetWrite.js';

const ON = { GOOGLE_ADS_WRITES: '1' };
const NOW = '2026-12-13T20:00:00Z';

function db() {
  const d = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-bw-')) });
  const t = new Date().toISOString();
  d.prepare(`INSERT OR REPLACE INTO ads_accounts (store_slug, channel, customer_id, ads_currency, composio_googleads_account, enabled, created_at, updated_at)
    VALUES ('adler-house', 'google', '123-456-7890', 'CAD', 'googleads_test', 1, ?, ?)`).run(t, t);
  return d;
}
const row = (amount, extra = {}) => [{
  campaign: { id: '42', name: 'PMax · Best sellers', status: 'ENABLED' },
  campaignBudget: { resourceName: 'customers/1234567890/campaignBudgets/9', amountMicros: String(amount * 1e6), explicitlyShared: false, period: 'DAILY', ...extra },
}];
function mocks(amount = 100, extra) {
  const calls = [];
  return {
    calls,
    deps: {
      env: ON, nowIso: NOW,
      searchGaqlImpl: async (q) => { calls.push(['read', q]); return row(amount, extra); },
      mutateImpl: async (args) => { calls.push([args.validate_only ? 'validate' : 'write', args]); return { results: [{}] }; },
    },
  };
}
const code = async (p) => { try { await p; return 'ok'; } catch (e) { assert.ok(e instanceof BudgetWriteError, e.message); return e.code; } };

test('off unless GOOGLE_ADS_WRITES=1; the card only offers it when a Google login is saved', async () => {
  const d = db();
  const m = mocks();
  assert.equal(await code(setCampaignBudget(d, { store: 'adler-house', campaign_id: '42', to_value: 150 }, { ...m.deps, env: {} })), 'writes_off');
  assert.equal(m.calls.length, 0, 'no Google call when off');
  assert.equal(canWriteBudgets(d, 'adler-house', {}), false);
  assert.equal(canWriteBudgets(d, 'adler-house', ON), true);
  d.prepare(`UPDATE ads_accounts SET composio_googleads_account = '' WHERE store_slug = 'adler-house'`).run();
  assert.equal(canWriteBudgets(d, 'adler-house', ON), false);
  assert.equal(await code(setCampaignBudget(d, { store: 'adler-house', campaign_id: '42', to_value: 150 }, m.deps)), 'not_configured');
});

test('reads the live budget, validates with Google, writes amount_micros only, then logs it', async () => {
  const d = db();
  const m = mocks(100);
  const out = await setCampaignBudget(d, { store: 'adler-house', campaign_id: '42', to_value: 150, note: 'Scale' }, m.deps);
  assert.deepEqual(m.calls.map((c) => c[0]), ['read', 'validate', 'write']);
  assert.match(m.calls[0][1], /FROM campaign WHERE campaign\.id = 42/);
  const w = m.calls[2][1];
  assert.equal(w.customer_id, '1234567890');
  assert.deepEqual(w.operations, [{ update: { resource_name: 'customers/1234567890/campaignBudgets/9', amount_micros: 150e6 }, update_mask: 'amount_micros' }]);
  assert.deepEqual({ from: out.from_value, to: out.to_value, cur: out.currency }, { from: 100, to: 150, cur: 'CAD' });
  const log = d.prepare(`SELECT * FROM pnl_change_log WHERE source = 'desk-live'`).all();
  assert.equal(log.length, 1);
  assert.equal(log[0].campaign, 'PMax · Best sellers');
  assert.equal(log[0].from_value, 100); assert.equal(log[0].to_value, 150); assert.equal(log[0].date, '2026-12-13');
  // a second tap within minutes is refused before any Google call
  const m2 = mocks(150);
  assert.equal(await code(setCampaignBudget(d, { store: 'adler-house', campaign_id: '42', to_value: 200 }, m2.deps)), 'too_soon');
  assert.equal(m2.calls.length, 0);
});

test('guards: at most double, at most half, ceiling, shared budgets, stale value, no-op', () => {
  const live = readLiveBudget(row(100));
  const c = (to, o) => { try { checkChange(live, to, o); return 'ok'; } catch (e) { return e.code; } };
  assert.equal(c(200), 'ok');
  assert.equal(c(201), 'too_big');
  assert.equal(c(50), 'ok');
  assert.equal(c(49), 'too_small');
  assert.equal(c(100), 'no_change');
  assert.equal(c(0), 'bad_amount');
  assert.equal(c(150, { maxDaily: 120 }), 'over_ceiling');
  assert.equal(c(150, { expectFrom: 80 }), 'stale');
  assert.equal((() => { try { checkChange(readLiveBudget(row(100, { explicitlyShared: true })), 150); } catch (e) { return e.code; } })(), 'shared_budget');
  assert.equal((() => { try { checkChange(readLiveBudget([]), 150); } catch (e) { return e.code; } })(), 'not_found');
});

test('a guard failure or a Google validation error writes nothing', async () => {
  const d = db();
  const big = mocks(100);
  assert.equal(await code(setCampaignBudget(d, { store: 'adler-house', campaign_id: '42', to_value: 500 }, big.deps)), 'too_big');
  assert.deepEqual(big.calls.map((c) => c[0]), ['read']);
  const m = mocks(100);
  m.deps.mutateImpl = async (args) => { m.calls.push([args.validate_only ? 'validate' : 'write']); throw new Error('INVALID_ARGUMENT'); };
  await assert.rejects(setCampaignBudget(d, { store: 'adler-house', campaign_id: '42', to_value: 150 }, m.deps), /INVALID_ARGUMENT/);
  assert.deepEqual(m.calls.map((c) => c[0]), ['read', 'validate']);
  assert.equal(d.prepare(`SELECT COUNT(*) n FROM pnl_change_log WHERE source = 'desk-live'`).get().n, 0);
});

test('POST /api/command/budget answers with the change or a plain error', async () => {
  const d = db();
  const m = mocks(100);
  const router = express.Router();
  router.use(express.json());
  mountCommandCenter(router, d, { nowIso: NOW, budgetWrite: m.deps });
  const app = express(); app.use('/api', router);
  const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  const post = async (body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/command/budget`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  try {
    const ok = await post({ store: 'adler-house', campaign_id: '42', to_value: 130 });
    assert.equal(ok.status, 200); assert.equal(ok.body.to_value, 130);
    const bad = await post({ store: 'adler-house', campaign_id: '43', to_value: 999 });
    assert.equal(bad.status, 400); assert.equal(bad.body.code, 'too_big');
  } finally { server.close(); }
});

test('the only Google Ads write tool is the budget one', () => {
  assert.equal(WRITE_SLUG, 'GOOGLEADS_MUTATE_CAMPAIGN_BUDGETS');
  const src = fs.readFileSync(new URL('../server/ads/budgetWrite.js', import.meta.url), 'utf8');
  assert.deepEqual([...new Set(src.match(/GOOGLEADS_[A-Z_]+/g))], ['GOOGLEADS_MUTATE_CAMPAIGN_BUDGETS']);
  assert.ok(!/status|remove:/i.test(src.match(/operations: \[[^\]]*\]/)[0]), 'only amount_micros changes');
});
