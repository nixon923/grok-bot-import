import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/db.js';
import { adaptIntakeBody } from '../server/intake/normalize.js';

const brandr = {
  url: 'https://detail.1688.com/offer/7123456789012.html',
  title: '女士连帽派克',
  chosenProductName: 'Wool hooded parka',
  platform: '1688',
  images: ['https://cbu01.alicdn.com/coat.jpg'],
  descriptionImages: ['https://cbu01.alicdn.com/detail.jpg'],
  shopifyOptions: [{
    id: 'color',
    name: '颜色',
    values: [{ id: '1', value: 'navy blue', imageUrl: 'https://cbu01.alicdn.com/navy.jpg' }],
  }],
  variantCombinations: [{ optionValues: ['Navy', 'M'], skuCode: 'NV-M', inventory: 4, price: 48 }],
  unitPriceRMB: 48,
  isFreeShipping: true,
  tags: ['Women', 'Outerwear'],
  titleKeywords: ['wool', 'parka'],
  sizeChartImageUrl: 'https://cbu01.alicdn.com/chart.jpg',
  sizeChartHtmlDetected: true,
  sizeChartRows: [{ size: 'M', chest: '96' }],
  partial: true,
  partialReason: 'Login wall on one module.',
  storeId: 'adler-house',
};

test('a BRANDR payload maps variants, chart, images, tags, and warnings', () => {
  const adapted = adaptIntakeBody({
    source: 'brandr-plugin',
    url: brandr.url,
    brandr,
  });
  assert.equal(adapted.source, 'brandr-plugin');
  assert.equal(adapted.store_slug, 'adler-house');
  // chosenProductName seed removed (A6) — title is the raw 1688 title
  assert.equal(adapted.scraped.title, '女士连帽派克');
  assert.equal(adapted.scraped.price, 48);
  assert.equal(adapted.scraped.variants[0].name, 'Navy / M');
  assert.equal(adapted.scraped.variants[0].stock, 4);
  assert.ok(adapted.scraped.images.includes('https://cbu01.alicdn.com/coat.jpg'));
  assert.deepEqual(adapted.scraped.tags, ['Women', 'Outerwear']);
  assert.equal(adapted.scraped.size_chart_image_url, 'https://cbu01.alicdn.com/chart.jpg');
  assert.match(adapted.scraped.warnings[0], /Login wall/);
});

test('the intake route accepts a BRANDR fixture and queues it', async () => {
  const previous = process.env.BOT_API_KEY;
  process.env.BOT_API_KEY = 'brandr-key';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-brandr-'));
  const db = openDatabase({ dataDir: dir });
  const app = createApp(db);
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/bot/v1/intake`, {
      method: 'POST',
      headers: { authorization: 'Bearer brandr-key', 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'brandr-plugin', url: brandr.url, store_slug: 'adler-house', brandr }),
    });
    const body = await response.json();
    assert.equal(response.status, 201);
    assert.equal(body.jobs[0].source, 'brandr-plugin');
    assert.equal(body.jobs[0].store, 'adler-house');
  } finally {
    server.close();
    db.close();
    if (previous == null) delete process.env.BOT_API_KEY;
    else process.env.BOT_API_KEY = previous;
  }
});
