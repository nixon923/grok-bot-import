import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.js';
import { getSetting, openDatabase } from '../server/db.js';

test('bot can ingest suppliers and finds in bulk, and import keeps the variant data', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-ingest-'));
  const db = openDatabase({ dataDir: dir });
  const app = createApp(db);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const key = getSetting(db, 'bot_api_key');
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const offer = 'https://detail.1688.com/offer/7123456789.html?spm=a.b';
  try {
    // r55: bot /spy/finds auto-creates supplier — no longer 400 for unsaved supplier
    const autoCreated = await fetch(`${base}/bot/v1/spy/finds`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ offer_url: offer, supplier_ref: 'shop123.1688.com', title: 'Coat' }),
    });
    assert.equal(autoCreated.status, 201);

    const shops = await fetch(`${base}/bot/v1/spy/suppliers`, {
      method: 'POST',
      headers,
      body: JSON.stringify([
        { shop_url: 'https://shop123.1688.com/page/offerlist.htm', category: 'knit', note: 'trusted' },
        { shop_url: 'https://shop123.1688.com/page/other.htm', category: 'knit', note: 'again' },
      ]),
    });
    assert.equal(shops.status, 201);
    const saved = await shops.json();
    assert.equal(saved.suppliers.length, 2);
    assert.equal(saved.suppliers[0].id, saved.suppliers[1].id);
    assert.equal(saved.suppliers[1].created, false);
    const listed = await fetch(`${base}/bot/v1/spy/suppliers`, { headers });
    const list = await listed.json();
    assert.equal(list.suppliers.length, 1);
    assert.equal(list.suppliers[0].category, 'knit');

    const payload = {
      offer_url: offer,
      supplier_ref: 'shop123.1688.com',
      image_url: 'https://cbu01.alicdn.com/img/coat.jpg',
      price_cny: 48,
      title: "Women's wool coat",
      season: 'winter',
      department: 'women',
      sort_source: 'sales',
      sales_30d: 1200,
      variant_map: { Color: ['Black', 'Camel'], Size: ['S', 'M'] },
      variant_stock: [
        { options: { Color: 'Black', Size: 'S' }, qty: 20 },
        { options: { Color: 'Black', Size: 'M' }, qty: 0, oos: true },
      ],
      size_chart_image_url: 'https://cbu01.alicdn.com/img/chart.jpg',
      size_table: { unit: 'cm', rows: [{ size: 'S', chest: 96, length: 68 }] },
      sizing_ok: true,
      sizing_note: 'Chart matches.',
      min_order: 2,
      ship_hours: 48,
      tokens_used: 900,
      notes: 'From the sales sort.',
    };
    const first = await fetch(`${base}/bot/v1/spy/finds`, { method: 'POST', headers, body: JSON.stringify([payload, { ...payload, offer_url: 'https://detail.1688.com/offer/7123456789.html' }]) });
    assert.equal(first.status, 201);
    const body = await first.json();
    assert.equal(body.finds.length, 2);
    assert.equal(body.finds[0].id, body.finds[1].id);
    assert.equal(body.finds[0].offer_url, 'https://detail.1688.com/offer/7123456789.html');
    assert.equal(body.finds[0].sales_30d, 1200);
    assert.equal(body.finds[0].sizing_ok, true);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM spy_finds').get().n, 1);

    const imported = await fetch(`${base}/api/spy/finds/${body.finds[0].id}/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ store: 'adler-bay' }),
    });
    assert.equal(imported.status, 201);
    const result = await imported.json();
    const candidate = db.prepare('SELECT supplier_url, variant_map_json, variant_stock_json, size_chart_url, size_table_json FROM candidates WHERE id = ?').get(result.candidate_id);
    assert.equal(candidate.supplier_url, 'https://detail.1688.com/offer/7123456789.html');
    assert.deepEqual(JSON.parse(candidate.variant_map_json), { Color: ['Black', 'Camel'], Size: ['S', 'M'] });
    const stock = JSON.parse(candidate.variant_stock_json);
    assert.equal(stock.length, 1);
    assert.equal(stock[0].qty, 20);
    assert.equal(candidate.size_chart_url, 'https://cbu01.alicdn.com/img/chart.jpg');
    assert.equal(JSON.parse(candidate.size_table_json).rows[0].chest, 96);
  } finally {
    server.close();
    db.close();
  }
});
