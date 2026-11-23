import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/db.js';
import { adaptIntakeBody, normalizeIntakeUrl } from '../server/intake/normalize.js';
import { enqueueIntake, mintPluginToken, revokePluginToken, runIntakeJob } from '../server/intake/run.js';

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function json(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });
  const data = await response.json();
  return { status: response.status, data };
}

test('plugin payload adapter and 1688 dedupe key', () => {
  const adapted = adaptIntakeBody({
    productUrl: 'https://detail.1688.com/offer/7123456789.html?spm=a.b',
    from: 'brandr-plugin',
    productTitle: 'Wool coat',
    price_cny: 48,
    imageList: ['https://cbu01.alicdn.com/img/coat.jpg'],
    skuList: [{ skuName: 'Black / M', sku: 'BLK-M', qty: 3, price: 48 }],
    sizeTable: { unit: 'cm', rows: [{ size: 'M', chest: 96 }] },
    sizeChartImage: 'https://cbu01.alicdn.com/img/chart.jpg',
  });
  assert.equal(adapted.source, 'brandr-plugin');
  assert.equal(adapted.scraped.title, 'Wool coat');
  assert.equal(adapted.scraped.currency, 'CNY');
  assert.equal(adapted.scraped.variants[0].name, 'Black / M');
  assert.equal(adapted.scraped.size_chart_image_url, 'https://cbu01.alicdn.com/img/chart.jpg');
  const key = normalizeIntakeUrl(adapted.url);
  assert.equal(key.key, '1688:7123456789');
  assert.equal(normalizeIntakeUrl('https://detail.1688.com/offer/7123456789.html?utm_source=x').key, key.key);
});

test('intake dedupes, records stages, fails, and retries', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-intake-'));
  const db = openDatabase({ dataDir: dir });
  const scraped = {
    title: 'Wool coat',
    price: 48,
    currency: 'CNY',
    images: ['https://example.com/coat.jpg'],
    variants: [{ name: 'Black / M', sku: 'BLK-M', stock: 3, price: 48 }, { name: 'Black / S', stock: 0 }],
    size_table: { unit: 'cm', rows: [{ size: 'M' }] },
  };
  const first = enqueueIntake(db, {
    url: 'https://detail.1688.com/offer/8123456789.html?spm=1',
    store_slug: 'adler-house',
    source: 'bot',
    scraped,
  }, { kind: 'bot', id: 'bot' }, { process: false });
  const again = enqueueIntake(db, {
    url: 'https://detail.1688.com/offer/8123456789.html?utm_source=x',
    store_slug: 'adler-house',
    source: 'bot',
    scraped,
  }, { kind: 'bot', id: 'bot' }, { process: false });
  assert.equal(again.jobs[0].id, first.jobs[0].id);
  assert.equal(again.jobs[0].deduped, true);
  const fakeCopy = async () => ({
    source: 'vertex',
    chosen_title: 'Retried Coat',
    description_html: '<p>Warm.</p>',
    seo_title: 'Wool coat',
    tokens: 0,
    tags: [],
  });
  const done = await runIntakeJob(db, first.jobs[0].id, { generateCopy: fakeCopy, kie: null });
  assert.equal(done.stage, 'ready_for_review');
  assert.equal(done.tokens_used, 0);
  assert.ok(done.stages.reading >= 0);
  assert.ok(done.stages.cleaning >= 0);
  assert.ok(done.stages.pricing >= 0);
  const row = db.prepare('SELECT size_table_json FROM candidates WHERE id = ?').get(done.candidate_id);
  assert.match(row.size_table_json, /cm/);

  const broken = enqueueIntake(db, {
    url: 'https://detail.1688.com/offer/8000000001.html',
    store_slug: 'adler-house',
    source: 'bot',
  }, { kind: 'bot', id: 'bot' }, { process: false });
  const failed = await runIntakeJob(db, broken.jobs[0].id);
  assert.equal(failed.stage, 'failed');
  assert.match(failed.error, /No scraped payload/);
  db.prepare('UPDATE intake_jobs SET payload_json = ? WHERE id = ?').run(JSON.stringify({
    url: 'https://detail.1688.com/offer/8000000001.html',
    kind: '1688',
    normalized_url: 'https://detail.1688.com/offer/8000000001.html',
    source: 'bot',
    scraped: { ...scraped, title: 'Retried coat' },
  }), broken.jobs[0].id);
  const { retryIntake } = await import('../server/intake/run.js');
  const retried = await retryIntake(db, [broken.jobs[0].id], { generateCopy: fakeCopy, kie: null });
  assert.equal(retried.jobs[0].stage, 'ready_for_review');
  assert.equal(retried.jobs[0].title, 'Retried Coat');
  db.close();
});

test('bot key and plugin token auth, then a shopify product.js read', async () => {
  const previous = process.env.BOT_API_KEY;
  process.env.BOT_API_KEY = 'test-bot-key';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-intake-http-'));
  const db = openDatabase({ dataDir: dir });
  const minted = mintPluginToken(db, 'Sam');
  const product = http.createServer((req, res) => {
    if (req.url === '/products/coat.js') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ title: 'Public coat', product_type: 'Jacket', images: ['https://example.com/p.jpg'], variants: [{ title: 'M', price: '128.00', available: true, sku: 'M' }] }));
      return;
    }
    res.statusCode = 404;
    res.end('no');
  });
  await new Promise((resolve) => product.listen(0, '127.0.0.1', resolve));
  const productPort = product.address().port;
  const app = createApp(db);
  const server = await listen(app);
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const denied = await json(`${base}/bot/v1/intake`, { method: 'POST', body: JSON.stringify({ url: 'https://example.com/p' }) });
    assert.equal(denied.status, 401);
    const plugin = await json(`${base}/bot/v1/intake`, {
      method: 'POST',
      headers: { authorization: `Bearer ${minted.token}` },
      body: JSON.stringify({
        productUrl: `http://127.0.0.1:${productPort}/products/plugin-coat`,
        source: 'brandr-plugin',
        title: 'Plugin coat',
        price: 40,
        currency: 'CNY',
        images: ['https://example.com/plugin.jpg'],
      }),
    });
    assert.equal(plugin.status, 201);
    assert.equal(plugin.data.jobs[0].source, 'brandr-plugin');
    revokePluginToken(db, minted.id);
    const revoked = await json(`${base}/bot/v1/queue`, { headers: { authorization: `Bearer ${minted.token}` } });
    assert.equal(revoked.status, 401);

    const shopify = await json(`${base}/bot/v1/intake`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-bot-key' },
      body: JSON.stringify({ url: `http://127.0.0.1:${productPort}/products/coat`, store_slug: 'adler-bay', source: 'bot' }),
    });
    assert.equal(shopify.status, 201);
    const id = shopify.data.jobs[0].id;
    let job = null;
    const inFlight = new Set(['queued', 'reading', 'images', 'copy', 'processing', 'cropping', 'fetching']);
    for (let i = 0; i < 80; i += 1) {
      const listed = await json(`${base}/bot/v1/queue?filter=all`, { headers: { authorization: 'Bearer test-bot-key' } });
      job = listed.data.jobs.find((item) => item.id === id);
      if (job && !inFlight.has(job.stage)) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(job.stage, 'failed');
    assert.match(job.error, /Copy failed/);
    assert.match(job.title, /Public coat/i);
    assert.equal(job.tokens_used, 0);
    const zip = await fetch(`${base}/extension.zip`);
    assert.equal(zip.status, 200);
    assert.match(zip.headers.get('content-type'), /zip/);
    const bytes = Buffer.from(await zip.arrayBuffer());
    assert.ok(bytes.length > 100);
  } finally {
    server.close();
    product.close();
    db.close();
    if (previous == null) delete process.env.BOT_API_KEY;
    else process.env.BOT_API_KEY = previous;
  }
});
