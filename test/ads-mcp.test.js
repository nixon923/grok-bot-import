// Connect MCP transport: the sandbox Python is run for real (locally, with a
// stubbed run_composio_tool), so chunking, checksums and the completeness
// checks are exercised end to end. Skips when python3 is not installed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.NODE_ENV = 'test';
delete process.env.ADS_MOCK;
process.env.COMPOSIO_API_KEY = 'ck_test_key';
delete process.env.COMPOSIO_TRANSPORT;

const { parseRpc, mcpShoppingDays, mcpSearch, CHUNK, shoppingRangeQuery, shoppingCheckQuery } = await import('../server/ads/composioMcp.js');
const { composioTransport, gaqlDaily } = await import('../server/ads/composio.js');
const { openDatabase } = await import('../server/db.js');
const { queryProducts } = await import('../server/ads/query.js');
const { toCsv } = await import('../server/ads/csv.js');

const hasPython = spawnSync('python3', ['--version']).status === 0;
const STDOUT_LIMIT = 40000;

// Synthetic day: n variant rows across n/8 parents, deterministic.
function dayRows(date, n) {
  const rows = [];
  for (let i = 0; i < n; i += 1) {
    const pid = 10000000000000 + Math.floor(i / 8);
    rows.push({
      segments: { date, productItemId: `shopify_us_${pid}_${50000000000000 + i}` },
      metrics: { impressions: String(1 + (i % 17)), clicks: String(i % 5 === 0 ? 1 : 0), costMicros: String((i % 7) * 13000), conversions: i % 97 === 0 ? 1 : 0, conversionsValue: i % 97 === 0 ? 49.99 : 0 },
    });
  }
  return rows;
}

function totalsOf(rows) {
  const by = new Map();
  for (const r of rows) {
    const t = by.get(r.segments.date) || { segments: { date: r.segments.date }, metrics: { impressions: 0, clicks: 0, costMicros: 0, conversions: 0, conversionsValue: 0 } };
    t.metrics.impressions += Number(r.metrics.impressions); t.metrics.clicks += Number(r.metrics.clicks);
    t.metrics.costMicros += Number(r.metrics.costMicros); t.metrics.conversions += r.metrics.conversions;
    t.metrics.conversionsValue += r.metrics.conversionsValue;
    by.set(r.segments.date, t);
  }
  return [...by.values()];
}

// A fetch that plays connect.composio.dev/mcp. answer(query) -> GAQL rows.
function fakeMcp(answer, { tamper, maxSpan = 999 } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    assert.equal(init.headers['x-consumer-api-key'], 'ck_test_key');
    const rpc = JSON.parse(init.body);
    assert.equal(rpc.params.name, 'COMPOSIO_REMOTE_WORKBENCH');
    const code = rpc.params.arguments.code_to_execute;
    const params = JSON.parse(Buffer.from(/P_B64 = "([^"]+)"/.exec(code)[1], 'base64').toString());
    calls.push(params);
    const answers = {};
    if (params.check_query) answers[params.check_query] = answer(params.check_query);
    const all = params.windows ? answer(params.query) : null;
    if (!params.windows && params.query) answers[params.query] = answer(params.query);
    const prelude = `import json, re\n__ANS = json.loads(${JSON.stringify(JSON.stringify(answers))})\n`
      + `__ALL = json.loads(${JSON.stringify(JSON.stringify(all))})\n__MAXSPAN = ${maxSpan}\n`
      + 'import datetime\n'
      + 'def run_composio_tool(slug, args, *, account=None):\n    assert slug == "GOOGLEADS_SEARCH_STREAM_GAQL"\n    assert account == "googleads_coft-refall"\n'
      + '    print("[INFO] Response schema for " + slug + " " + "x" * 3000)\n'
      + '    q = args["query"]\n'
      + '    if q in __ANS:\n        return ({"data": {"results": __ANS[q]}}, None)\n'
      + '    a, b = re.search(r"BETWEEN \'([0-9-]+)\' AND \'([0-9-]+)\'", q).groups()\n'
      + '    if (datetime.date.fromisoformat(b) - datetime.date.fromisoformat(a)).days + 1 > __MAXSPAN:\n'
      + '        return (None, {"slug": "ToolRouterV2_PayloadTooLarge", "status": 413})\n'
      + '    return ({"data": {"results": [r for r in __ALL if a <= r["segments"]["date"] <= b]}}, None)\n';
    const run = spawnSync('python3', ['-'], { input: prelude + code, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    let stdout = run.stdout.slice(0, STDOUT_LIMIT);
    if (tamper) stdout = tamper(stdout, params);
    const inner = { successful: true, data: { results: '', stdout, stderr: run.stderr, error: '' } };
    const text = `: connected\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: JSON.stringify(inner) }] } })}\n\n`;
    return new Response(text, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  return { fetchImpl, calls };
}

test('SSE envelope from the Connect MCP parses', () => {
  const text = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'ads', 'mcp-sse.txt'), 'utf8');
  const rpc = parseRpc(text);
  const inner = JSON.parse(rpc.result.content[0].text);
  assert.match(inner.data.stdout, /MOAR<\{"ok":1\}>MOAR/);
  assert.equal(parseRpc('{"jsonrpc":"2.0","id":1,"result":{"content":[]}}').id, 1);
});

test('transport: ck_ key uses the Connect MCP, ak_ key uses REST, override wins', () => {
  process.env.COMPOSIO_API_KEY = 'ck_test_key';
  assert.equal(composioTransport(), 'mcp');
  process.env.COMPOSIO_API_KEY = 'ak_project_key';
  assert.equal(composioTransport(), 'rest');
  process.env.COMPOSIO_TRANSPORT = 'mcp';
  assert.equal(composioTransport(), 'mcp');
  delete process.env.COMPOSIO_TRANSPORT;
  process.env.COMPOSIO_API_KEY = 'ck_test_key';
});

test('a multi-day pull is chunked, reassembled and verified against daily totals', { skip: !hasPython }, async () => {
  const rows = [...dayRows('2026-11-09', 3000), ...dayRows('2026-11-10', 3600)];
  const { fetchImpl, calls } = fakeMcp((q) => (/product_item_id/.test(q) ? rows : totalsOf(rows)));
  const stats = {};
  const { byDate, verified } = await mcpShoppingDays({ customer_id: '5957841942' }, ['2026-11-09', '2026-11-10'], { fetchImpl, stats });
  assert.equal(byDate.get('2026-11-09').length, 3000);
  assert.equal(byDate.get('2026-11-10').length, 3600);
  assert.ok(stats.mcp_calls >= 2, 'big enough to need chunk reads');
  assert.equal(stats.tool_calls, 2, 'one window + one check');
  assert.equal(calls[0].customer_id, '5957841942');
  assert.deepEqual(calls[0].windows, [['2026-11-09', '2026-11-10']]);
  assert.ok(calls.slice(1).every((c) => c.size <= CHUNK));
  assert.deepEqual(verified.map((v) => v.rows), [3000, 3600]);
  const cost = [...byDate.values()].flat().reduce((sum, r) => sum + r.cost_micros, 0);
  assert.equal(cost, rows.reduce((sum, r) => sum + Number(r.metrics.costMicros), 0));
});

test('a day with no rows still comes back (so its old rows get replaced)', { skip: !hasPython }, async () => {
  const rows = dayRows('2026-11-10', 20);
  const { fetchImpl } = fakeMcp((q) => (/product_item_id/.test(q) ? rows : totalsOf(rows)));
  const { byDate } = await mcpShoppingDays({ customer_id: '1' }, ['2026-11-09', '2026-11-10'], { fetchImpl });
  assert.deepEqual(byDate.get('2026-11-09'), []);
  assert.equal(byDate.get('2026-11-10').length, 20);
});

test('fails loudly when item rows do not add up to the account total', { skip: !hasPython }, async () => {
  const rows = dayRows('2026-11-10', 500);
  const short = rows.slice(0, 450); // Google (or a cut) lost rows
  const { fetchImpl } = fakeMcp((q) => (/product_item_id/.test(q) ? short : totalsOf(rows)));
  await assert.rejects(
    mcpShoppingDays({ customer_id: '1' }, ['2026-11-10'], { fetchImpl }),
    (error) => error.code === 'INCOMPLETE' && /2026-11-10/.test(error.message) && /cost/.test(error.message),
  );
});

test('item and account-total queries use the same date filter and keep zero-impression spend', () => {
  const range = shoppingRangeQuery('2026-11-11', '2026-11-17');
  const check = shoppingCheckQuery('2026-11-11', '2026-11-17');
  const daily = gaqlDaily('2026-11-11');
  assert.match(range, /segments\.date BETWEEN '2026-11-11' AND '2026-11-17'/);
  assert.match(check, /segments\.date BETWEEN '2026-11-11' AND '2026-11-17'/);
  assert.match(daily, /segments\.date = '2026-11-11'/);
  assert.equal(range.includes('impressions > 0'), false);
  assert.equal(check.includes('impressions > 0'), false);
  assert.equal(daily.includes('impressions > 0'), false);
  assert.equal(range.includes('('), false, 'GAQL rejects parentheses in WHERE');
  assert.equal(check.includes('('), false, 'GAQL rejects parentheses in WHERE');
});

// Live case: 2026-11-11 had one product with 0 impressions, 1 click and 2.49 cost.
// The old impressions>0 item filter dropped it, so sync failed the account-total check.
test('keeps a zero-impression row that still has spend and matches the account total', { skip: !hasPython }, async () => {
  const rows = dayRows('2026-11-11', 40);
  rows.push({
    segments: { date: '2026-11-11', productItemId: 'shopify_us_111_222' },
    metrics: { impressions: '0', clicks: '1', costMicros: '2490000', conversions: 0, conversionsValue: 0 },
  });
  const { fetchImpl } = fakeMcp((q) => (/product_item_id/.test(q) ? rows : totalsOf(rows)));
  const { byDate } = await mcpShoppingDays({ customer_id: '1' }, ['2026-11-11'], { fetchImpl });
  const day = byDate.get('2026-11-11');
  assert.equal(day.length, 41);
  const extra = day.find((row) => row.item_id === 'shopify_us_111_222');
  assert.equal(extra?.impressions, 0);
  assert.equal(extra?.clicks, 1);
  assert.equal(extra?.cost_micros, 2490000);
});

test('still fails when a zero-impression spend row is missing from the item pull', { skip: !hasPython }, async () => {
  const rows = dayRows('2026-11-11', 40);
  const withSpend = rows.concat([{
    segments: { date: '2026-11-11', productItemId: 'shopify_us_111_222' },
    metrics: { impressions: '0', clicks: '1', costMicros: '2490000', conversions: 0, conversionsValue: 0 },
  }]);
  const { fetchImpl } = fakeMcp((q) => (/product_item_id/.test(q) ? rows : totalsOf(withSpend)));
  await assert.rejects(
    mcpShoppingDays({ customer_id: '1' }, ['2026-11-11'], { fetchImpl }),
    (error) => error.code === 'INCOMPLETE' && /cost/.test(error.message) && /clicks/.test(error.message),
  );
});

test('fails loudly when a chunk is cut short in transfer', { skip: !hasPython }, async () => {
  const rows = dayRows('2026-11-10', 4000);
  const { fetchImpl } = fakeMcp(
    (q) => (/product_item_id/.test(q) ? rows : totalsOf(rows)),
    { tamper: (stdout, params) => (params.start ? stdout.replace(/MOAR<([\s\S]{10})/, 'MOAR<') : stdout) },
  );
  await assert.rejects(mcpShoppingDays({ customer_id: '1' }, ['2026-11-10'], { fetchImpl }), (error) => error.code === 'INCOMPLETE');
});

test('Google errors inside the sandbox surface as errors', { skip: !hasPython }, async () => {
  const { fetchImpl } = fakeMcp(() => []);
  const broken = async (url, init) => {
    const body = JSON.parse(init.body);
    body.params.arguments.code_to_execute = body.params.arguments.code_to_execute.replace('rows = gaql(P["query"])', 'raise Exception("USER_PERMISSION_DENIED for 5957841942")');
    return fetchImpl(url, { ...init, body: JSON.stringify(body) });
  };
  await assert.rejects(mcpSearch('SELECT customer.id FROM customer', { customer_id: '5957841942' }, { fetchImpl: broken }), /can't open Ads account/);
});

test('small generic queries come back whole in one call', { skip: !hasPython }, async () => {
  const { fetchImpl, calls } = fakeMcp(() => [{ customer: { currencyCode: 'CAD', timeZone: 'America/Vancouver' } }]);
  const rows = await mcpSearch('SELECT customer.currency_code FROM customer', { customer_id: '5957841942' }, { fetchImpl });
  assert.deepEqual(rows, [{ customer: { currencyCode: 'CAD', timeZone: 'America/Vancouver' } }]);
  assert.equal(calls.length, 1);
});

test('a missing FX day is flagged, never shown as zero spend', () => {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ads-fx-gap-')) });
  const now = new Date().toISOString();
  db.prepare(`UPDATE ads_accounts SET ads_currency = 'CAD', ads_time_zone = 'America/Vancouver' WHERE store_slug = 'adler-house'`).run();
  db.prepare(`INSERT INTO ads_products (store_slug, product_id, title, status, currency, updated_at) VALUES ('adler-house', '501', 'Coat', 'ACTIVE', 'USD', ?)`).run(now);
  const ins = db.prepare(`INSERT INTO ads_daily (store_slug, channel, date, item_id, product_id, variant_id, impressions, clicks, cost_micros, currency, fetched_at) VALUES ('adler-house','google',?,?, '501','9',100,4,?, 'CAD', ?)`);
  ins.run('2026-11-09', 'shopify_us_501_9', 10000000, now);
  ins.run('2026-11-10', 'shopify_us_501_9', 20000000, now);
  db.prepare(`INSERT INTO ads_shop_daily (store_slug, date, product_id, variant_id, qty, revenue, currency, fetched_at) VALUES ('adler-house','2026-11-10','501','9',1,50,'USD',?)`).run(now);
  // Only 11-09 has a rate.
  db.prepare(`INSERT INTO fx_daily (date, base, quote, rate, rate_date, source, fetched_at) VALUES ('2026-11-09','CAD','USD',0.71,'2026-11-09','ecb',?), ('2026-11-09','USD','CAD',1.408,'2026-11-09','ecb',?)`).run(now, now);

  const result = queryProducts(db, { store: 'adler-house', from: '2026-11-09', to: '2026-11-10', all: true });
  const row = result.rows.find((r) => r.product_id === '501');
  assert.equal(row.range.cost_ads, 30);
  assert.equal(row.range.cost_store, null, 'not 7.10 (11-10 counted as zero)');
  assert.equal(row.range.roas, null);
  assert.equal(row.range.fx_missing, true);
  assert.deepEqual(result.fx_missing_dates, ['2026-11-10']);
  assert.equal(result.totals.cost_store, null);
  const line = toCsv(result).split('\n')[1].split(',');
  assert.equal(line[6], '30.00');
  assert.equal(line[7], '', 'Cost [USD] stays blank, not 0.00');

  // With the rate stored, everything converts again.
  db.prepare(`INSERT INTO fx_daily (date, base, quote, rate, rate_date, source, fetched_at) VALUES ('2026-11-10','CAD','USD',0.70,'2026-11-10','ecb',?), ('2026-11-10','USD','CAD',1.4286,'2026-11-10','ecb',?)`).run(now, now);
  const fixed = queryProducts(db, { store: 'adler-house', from: '2026-11-09', to: '2026-11-10', all: true });
  const again = fixed.rows.find((r) => r.product_id === '501');
  assert.equal(Math.round(again.range.cost_store * 100) / 100, 21.1);
  assert.equal(again.range.fx_missing, false);
  assert.deepEqual(fixed.fx_missing_dates, []);
});

test('long ranges go in 7-day windows inside one sandbox run', { skip: !hasPython }, async () => {
  const dates = Array.from({ length: 16 }, (_, i) => `2026-10-${String(10 + i).padStart(2, '0')}`);
  const rows = dates.flatMap((d) => dayRows(d, 40));
  const { fetchImpl, calls } = fakeMcp((q) => (/product_item_id/.test(q) ? rows : totalsOf(rows)));
  const stats = {};
  const { byDate } = await mcpShoppingDays({ customer_id: '1' }, dates, { fetchImpl, stats });
  assert.deepEqual(calls[0].windows, [['2026-10-10', '2026-10-16'], ['2026-10-17', '2026-10-23'], ['2026-10-24', '2026-10-25']]);
  assert.equal(stats.tool_calls, 4);
  assert.ok(dates.every((d) => byDate.get(d).length === 40));
});

test("a window over Composio's response cap is halved until it fits", { skip: !hasPython }, async () => {
  const dates = Array.from({ length: 7 }, (_, i) => `2026-11-0${i + 1}`);
  const rows = dates.flatMap((d) => dayRows(d, 30));
  const { fetchImpl } = fakeMcp((q) => (/product_item_id/.test(q) ? rows : totalsOf(rows)), { maxSpan: 2 });
  const stats = {};
  const { byDate } = await mcpShoppingDays({ customer_id: '1' }, dates, { fetchImpl, stats });
  assert.ok(dates.every((d) => byDate.get(d).length === 30));
  assert.ok(stats.tool_calls > 4, `split into smaller windows (${stats.tool_calls} GAQL runs)`);
});
