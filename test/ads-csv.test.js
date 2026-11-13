import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { mock } from 'node:test';
import { openDatabase } from '../server/db.js';
import { csvHeader, csvRow, toCsv } from '../server/ads/csv.js';
import { mockFetch } from '../server/ads/mock.js';
import { deriveMetrics } from '../server/ads/query.js';
import { syncStore } from '../server/ads/sync.js';

process.env.ADS_MOCK = '1';

// Pin the clock like the other ads tests: mock data is seeded per (product:date).
mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-12T12:00:00-05:00').getTime() });

const here = path.dirname(fileURLToPath(import.meta.url));

test('the CAD/USD header equals the Pythago fixture byte for byte', () => {
  const fixture = fs.readFileSync(path.join(here, 'fixtures', 'ads', 'pythago-header.csv'), 'utf8');
  assert.equal(`${csvHeader('CAD', 'USD')}\n`, fixture);
  assert.equal(csvHeader('CAD', 'USD').split(',').length, 45);
});

// §2.1 golden numbers: 147.76 CAD → 103.68 USD, 187 clicks over 5,599 impressions,
// QTY 4, CV 199.96 USD → CTR 3.3399, CPC 0.79, CPA 36.94, ROAS 1.93.
test('the golden row reproduces 147.76 / 103.68 / 3.3399 / 0.79 / 36.94 / 1.93', () => {
  const range = deriveMetrics(
    { impressions: 5599, clicks: 187, cost_ads: 147.76, cost_store: 103.68, conv: 3 },
    { qty: 4, cv_store: 199.96, cv_ads: 284.9 },
  );
  const empty = deriveMetrics(null, null);
  const row = {
    title: 'Golden Jacket',
    product_id: '424242',
    status: 'ACTIVE',
    variant_count: 3,
    tags: ['winter'], // one tag: the golden row is parsed with a plain split(',')
    published_at: '2026-10-23',
    range,
    d14: empty,
    d7: empty,
  };
  const cells = csvRow(row, { ads: 'CAD', store: 'USD' }).split(',');
  const byName = Object.fromEntries(csvHeader('CAD', 'USD').split(',').map((name, i) => [name, cells[i]]));
  assert.equal(byName['Cost (30d) [CAD]'], '147.76');
  assert.equal(byName['Cost (30d) [USD]'], '103.68');
  assert.equal(byName['CTR (30d)'], '3.3399');
  assert.equal(byName['CPC (30d) [CAD]'], '0.79');
  assert.equal(byName['CPA (30d) [CAD]'], '36.94');
  assert.equal(byName['ROAS (30d)'], '1.93');
  assert.equal(byName['Conversions (30d)'], '3.00');
  assert.equal(byName['Offline Quantity (30d)'], '4');
  assert.equal(byName['Conversion Value (30d) [USD]'], '199.96');
  assert.equal(byName['Offline Revenue (30d) [USD]'], '199.96', 'CV and Offline Revenue carry the same number');
  // The empty 7d block renders zeros, never blanks or "—".
  assert.equal(byName['ROAS (7d)'], '0.00');
  assert.equal(byName['CTR (7d)'], '0.0000');
  assert.equal(byName['Currency (Google Ads)'], 'CAD');
  assert.equal(byName['Currency (Store)'], 'USD');
});

test('RFC-4180 quoting: commas and quotes in names, tags joined with ", "', () => {
  const empty = deriveMetrics(null, null);
  const row = {
    title: 'Coat, "Classic" edition',
    product_id: '7',
    status: 'DRAFT',
    variant_count: 1,
    tags: ['a', 'b'],
    published_at: '',
    range: empty,
    d14: empty,
    d7: empty,
  };
  const line = csvRow(row, { ads: 'CAD', store: 'USD' });
  assert.ok(line.startsWith('"Coat, ""Classic"" edition",7,DRAFT,1,"a, b",,'));
});

test('GET /api/ads/export.csv downloads every matched row with the right filename', async () => {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-ads-csv-')) });
  await syncStore(db, 'adler-house', { backfill: true, fetchImpl: mockFetch });
  const { createApp } = await import('../server/app.js');
  const app = createApp(db);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${base}/api/ads/export.csv?store=adler-house`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/csv/);
    assert.match(
      response.headers.get('content-disposition'),
      /^attachment; filename="performance-adler-house-\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}\.csv"$/,
    );
    const text = await response.text();
    assert.ok(!text.startsWith('\uFEFF'), 'no BOM');
    assert.ok(!text.includes('\r'), 'LF endings only');
    const lines = text.split('\n');
    assert.equal(lines.at(-1), '', 'trailing newline');
    assert.equal(lines[0], csvHeader('CAD', 'USD'));
    assert.equal(lines.length - 2, 12, 'one line per product, Unmapped not exported');

    // A preset narrows the rows; the export honours the same query params.
    const preset = await fetch(`${base}/api/ads/export.csv?store=adler-house&preset=low-roas`);
    const presetLines = (await preset.text()).split('\n');
    assert.equal(presetLines.length - 2, 6);

    // toCsv and the route agree.
    const { queryProducts } = await import('../server/ads/query.js');
    assert.equal(text, toCsv(queryProducts(db, { store: 'adler-house', all: true })));
  } finally {
    server.close();
  }
});
