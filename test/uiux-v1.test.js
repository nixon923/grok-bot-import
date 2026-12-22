// UIUX-V1 — notifications, sparkline math, additive series, static wiring. No network, no browser.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildStoreDays } from '../server/metrics/storeDays.js';
import { fileURLToPath } from 'node:url';
import { buildNotifications, markSeen, unreadIds } from '../src/notifications.js';
import { sparkPath, sparkPoints } from '../src/spark.js';
import { openDatabase } from '../server/db.js';
import { dateRange } from '../server/metrics/storeDays.js';
import { buildCommandSummary } from '../server/metrics/commandSummary.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

process.env.COMPOSIO_TRANSPORT = 'rest';
delete process.env.COMPOSIO_API_KEY;

// ---- 1. buildNotifications ----
const store = (over = {}) => ({
  slug: 's1', name: 'Store One', currency: 'USD',
  sync: { status: 'ok', last_ran_at: new Date().toISOString(), jobs: [] },
  totals: { native: { chargebacks: 0, chargeback_fees: 0 } },
  momentum: { native: { google: { d1: null, d3: null, d7: null }, meta: { d1: null, d3: null, d7: null } } },
  ...over,
});
const ids = (list) => list.map((i) => i.id);

test('notifications: null sources → empty', () => {
  assert.deepEqual(buildNotifications({ cs: null, command: null, tracking: null }), []);
  assert.deepEqual(buildNotifications({}), []);
});

test('notifications: support rules', () => {
  const list = buildNotifications({ cs: { overdue: 2, needs_review: 3, ready_to_send: 1, counts: { _all: { qa_hold: 1 } } } });
  assert.deepEqual(ids(list), ['cs:overdue', 'cs:qa_hold', 'cs:ready', 'cs:review']);
  assert.deepEqual(list.map((i) => i.sev), ['bad', 'warn', 'info', 'info']);
  assert.ok(list.every((i) => i.href === '#support' && i.group === 'Support'));
  assert.equal(list[0].fp, 'overdue:2');
  const mock = buildNotifications({ cs: { mock: true, overdue: 1, counts: {} } });
  assert.match(mock[0].detail, /\(mock mode\)/);
});

test('notifications: sync, chargebacks, ROAS, warnings', () => {
  const command = {
    warnings: ['s1:google_ads_error', 's2:usd_fx_missing', 's1:sync_stale'],
    stores: [
      store({ sync: { status: 'error', jobs: [{ job: 'shopify', status: 'error', detail: 'boom' }] }, totals: { native: { chargebacks: 25, chargeback_fees: 15 } },
        momentum: { native: { google: { d3: { value: 40, spend: 50, roas: 0.8 } }, meta: { d3: { value: 240, spend: 100, roas: 2.4 } } } } }),
      store({ slug: 's2', name: 'Store Two', sync: { status: 'stale', last_ran_at: '2020-01-01T00:00:00Z', jobs: [] }, momentum: { native: { google: { d3: null }, meta: { d3: null } } } }),
      store({ slug: 's3', name: 'Store Three', sync: { status: 'never', jobs: [] } }),
      { slug: 's4', error: 'db down' },
    ],
  };
  const list = buildNotifications({ command });
  const got = ids(list);
  for (const id of ['sync:s1:error', 'cb:s1', 'roas:s1:google', 'sync:s2:stale', 'sync:s4:summary', 'ads:s1:google_ads_error', 'fx:s2']) assert.ok(got.includes(id), id);
  assert.ok(!got.includes('roas:s1:meta'), 'roas 2.4 is not red');
  assert.ok(!got.some((i) => i.startsWith('sync:s3')), 'never ignored');
  assert.ok(!got.some((i) => i.startsWith('roas:s2')), 'null window ignored');
  const sync = list.find((i) => i.id === 'sync:s1:error');
  assert.equal(sync.sev, 'bad'); assert.match(sync.detail, /shopify: boom/);
  assert.equal(list.find((i) => i.id === 'roas:s1:google').sev, 'warn');
  assert.equal(list.find((i) => i.id === 'cb:s1').href, '#command');
  // sorted bad → warn → info
  const order = { bad: 0, warn: 1, info: 2 };
  for (let i = 1; i < list.length; i++) assert.ok(order[list[i - 1].sev] <= order[list[i].sev]);
});

test('notifications: tracking alerts', () => {
  const command = { stores: [store()] };
  const tracking = { s1: { alerts: [{ id: 'capture', label: 'Capture rate', state: 'warn', detail: 'dropped 40%' }, { id: 'errors', label: 'Errors', state: 'ok', detail: 'fine' }] }, s9: null };
  const list = buildNotifications({ command, tracking });
  assert.deepEqual(ids(list), ['track:s1:capture']);
  assert.equal(list[0].title, 'Store One: Capture rate');
  assert.equal(list[0].href, '#tracking');
});

test('notifications: malformed input never throws', () => {
  assert.doesNotThrow(() => buildNotifications({ cs: 'x', command: { stores: [null, {}, { slug: 'a', sync: null, totals: null, momentum: 5 }], warnings: [1, null, 'bad'] }, tracking: { a: { alerts: 'nope' }, b: { alerts: [null, {}] } } }));
  assert.doesNotThrow(() => buildNotifications({ cs: { counts: null, overdue: 'abc' } }));
});

test('notifications: unreadIds / markSeen', () => {
  const a = { id: 'a', fp: '1' }; const b = { id: 'b', fp: '1' };
  assert.deepEqual(unreadIds([a, b], {}), ['a', 'b']);
  const seen = markSeen([a, b], {});
  assert.deepEqual(unreadIds([a, b], seen), []);
  assert.deepEqual(unreadIds([{ id: 'a', fp: '2' }, b], seen), ['a']);
  assert.deepEqual(unreadIds([a, b, { id: 'c', fp: '1' }], seen), ['c']);
  assert.deepEqual(markSeen([a], seen), { a: '1' });
});

// ---- 2. spark math ----
test('spark: gaps, short series, flat series, bounds', () => {
  const p = sparkPoints([1, null, 3, undefined, 2]);
  assert.deepEqual(p.map((x) => x.i), [0, 2, 4]);
  for (const pt of p) { assert.ok(pt.y >= 3 && pt.y <= 33); assert.ok(Number.isFinite(pt.x)); }
  assert.deepEqual(sparkPoints([]), []);
  assert.deepEqual(sparkPoints([null, null]), []);
  assert.equal(sparkPoints([5]).length, 1);
  assert.equal(sparkPath(sparkPoints([5])).includes('NaN'), false);
  assert.equal(sparkPath([]), '');
  const flat = sparkPoints([4, 4, 4]);
  assert.ok(flat.every((x) => x.y === 18));
  const path1 = sparkPath(sparkPoints([1, 5, 2, 8, 3]));
  assert.ok(path1.startsWith('M'));
  assert.ok(!path1.includes('NaN'));
  // no overshoot: control-point y stays within [min,max] of the data points
  const nums = path1.match(/-?\d+(\.\d+)?/g).map(Number);
  assert.ok(nums.length > 4);
  const big = sparkPoints([1, 1, 1, 10, 10, 10]);
  const ys = sparkPath(big).match(/C([^C]*)/g).flatMap((seg) => seg.slice(1).trim().split(/[ ,]+/).filter((_, i) => i % 2 === 1)).map(Number);
  assert.ok(ys.every((y) => y >= 3 - 1e-6 && y <= 33 + 1e-6));
});

// ---- 3. backend series ----
const NOW = '2026-12-10T20:00:00Z';
function seedDb() {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-ux1-')) });
  const fx = db.prepare(`INSERT OR REPLACE INTO fx_daily (date, base, quote, rate, rate_date, source, fetched_at) VALUES (?, ?, ?, ?, ?, 'ecb', datetime('now'))`);
  for (const d of dateRange('2026-10-01', '2026-12-10')) { fx.run(d, 'CAD', 'USD', 0.71, d); fx.run(d, 'CAD', 'GBP', 0.55, d); fx.run(d, 'GBP', 'USD', 1.25, d); }
  const shop = db.prepare(`INSERT OR REPLACE INTO metrics_shop_daily
    (store_slug, date, online_net, online_gross, returns, orders, source, fetched_at, schema_v, discounts, shop_refunds, shop_orders, refund_list_json, finalized, shop_provisional)
    VALUES (?, ?, 100, 100, 0, 2, 'shopifyql_final', '2026-12-10T00:00:00.000Z', 2, NULL, NULL, NULL, '[]', 1, 0)`);
  for (const slug of ['adler-house', 'adler-bay']) {
    for (const d of dateRange('2026-10-20', '2026-12-10')) shop.run(slug, d);
    db.prepare(`INSERT OR REPLACE INTO ads_accounts (store_slug, channel, customer_id, ads_currency, ads_time_zone, last_synced_through, enabled, created_at, updated_at)
      VALUES (?, 'google', '123', 'CAD', 'America/Vancouver', '2026-12-03', 1, datetime('now'), datetime('now'))`).run(slug);
  }
  return db;
}
const fakeGaql = async (_a, from, to) => {
  const spendByDay = new Map();
  for (const d of dateRange(from, to)) spendByDay.set(d, { spend_cad: 10, clicks: 10, impressions: 100 });
  return { spendByDay, purchasesByDay: new Map(), purchasesByPurchaseDateByDay: null, warnings: [], queryCount: 1 };
};
const deps = (over = {}) => ({ buildStoreDays, nowIso: NOW, fetchImpl: async () => { throw new Error('offline'); }, fetchGaql: fakeGaql, loadDisputesForStore: async () => ({ list: [], count: 0, amounts_available: true }), ...over });

test('series: per-store native/usd and all.series.usd', async () => {
  const db = seedDb();
  const s = await buildCommandSummary(db, { range: 'today', nocache: '1' }, deps());
  const FIELDS = ['date', 'orders', 'revenue_net', 'profit', 'google_spend', 'meta_spend', 'ad_cost'];
  for (const st of s.stores) {
    assert.ok(Array.isArray(st.series.native));
    assert.ok(st.series.native.length >= 2);
    for (const p of st.series.native) for (const f of FIELDS) assert.ok(f in p, f);
    const dates = st.series.native.map((p) => p.date);
    assert.deepEqual(dates, [...dates].sort());
    assert.equal(st.series.usd === null, st.totals.usd === null);
    assert.ok(st.totals.native && st.momentum && st.channels && st.funnel && st.sync);
  }
  const incl = s.stores.filter((x) => s.all.stores_included.includes(x.slug));
  assert.ok(incl.length > 0);
  for (const p of s.all.series.usd) {
    const sum = incl.reduce((acc, st) => acc + (st.series.usd.find((q) => q.date === p.date)?.revenue_net || 0), 0);
    assert.ok(Math.abs(p.revenue_net - sum) < 0.02, p.date);
  }
  const dates = s.all.series.usd.map((p) => p.date);
  assert.deepEqual(dates, [...dates].sort());
  // USD missing → series.usd null for that store
  const db2 = seedDb();
  db2.prepare("DELETE FROM fx_daily WHERE base = 'CAD'").run();
  db2.prepare("DELETE FROM fx_daily WHERE base = 'GBP'").run();
  const s2 = await buildCommandSummary(db2, { range: 'today', nocache: '1' }, deps());
  for (const st of s2.stores.filter((x) => !x.error)) assert.equal(st.series.usd === null, st.totals.usd === null);
});

// ---- 4. static wiring ----
test('static wiring: Shell, CC, Attribution, CSS', () => {
  const shell = read('src/Shell.jsx');
  assert.ok(shell.includes("const ADS = [['command'"));
  assert.ok(shell.includes("['command', 'Command Center', 'radar'], ['attribution', 'Attribution', 'chart']"));
  assert.ok(shell.includes("'command', 'attribution'].includes(section)"));
  for (const needle of ["'catalog'", '/api/cs/summary', '/api/command/summary', '/api/tracking/alerts/', 'Escape', 'ux-lock', 'matchMedia', 'hub.navGroups', 'hub.notif.seen']) assert.ok(shell.includes(needle), needle);
  assert.ok(!shell.includes("fetch('/api/"));
  assert.ok(!shell.includes('/api/queue/summary'));
  const cc = read('src/CommandCenter.jsx');
  // R95: the home page reads /api/command/home (built on the summary snapshots); scope/currency toggles were removed.
  for (const needle of ['/api/command/home', 'RefreshButton', 'cc.range']) assert.ok(cc.includes(needle), needle);
  // R101: one shared Refresh button for Command Center and Attribution.
  assert.ok(read('src/RefreshButton.jsx').includes('/api/metrics/refresh'));
  const at = read('src/AttributionPage.jsx');
  for (const needle of ['/api/attribution/table', 'at.store', 'at.model', 'at.currency']) assert.ok(at.includes(needle), needle);

  const css = read('src/styles.css');
  const ux = css.indexOf('/* UIUX-V1');
  const r79 = css.indexOf('/* R79 command center');
  const r80 = css.indexOf('/* R80 attribution */');
  assert.ok(ux > 0 && ux < r79 && r79 < r80);
  const tail = css.slice(ux);
  for (const m of tail.matchAll(/backdrop-filter\s*:\s*([^;]+)/g)) assert.equal(m[1].trim(), 'none');
  for (const m of tail.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    const decl = m[2].match(/border-radius\s*:\s*([^;]+)/g) || [];
    for (const d of decl) {
      const v = d.split(':')[1].trim();
      if (/^(0|1px|2px|var\(--r\))$/.test(v)) continue;
      assert.ok(v === '50%' && m[1].includes('.ux-dot'), `border-radius ${v} in ${m[1].trim()}`);
    }
  }
  const block = css.slice(r80);
  const selectors = block.split('\n').filter((l) => /\{\s*$|\{.*\}/.test(l) && !l.startsWith('@media') && !l.startsWith('/*'));
  for (const l of selectors) {
    for (const part of l.slice(0, l.indexOf('{')).trim().split(',')) assert.match(part.trim(), /^(\.at-|\.at\b)/, part);
  }
});
