import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/db.js';
import { buildProductPayload, pushDraftProduct, STAGED_UPLOAD_RESOURCE } from '../server/shopify.js';
import { clearShopifyTokenMemory, getShopifyAccessToken, REQUIRED_SCOPES } from '../server/shopifyAuth.js';

const CLIENT_ID = 'cid_adler_house_public';
const CLIENT_SECRET = 'sec_adler_house_private';
const SCOPES = 'read_analytics,read_inventory,write_orders,write_product_feeds,write_product_listings,write_products,write_publications';

test('draft publish uses write_products media, not write_files, and stays a draft', () => {
  assert.equal(STAGED_UPLOAD_RESOURCE, 'PRODUCT_IMAGE');
  assert.equal(REQUIRED_SCOPES.includes('write_files'), false);
  assert.deepEqual(REQUIRED_SCOPES, ['write_products', 'read_products']);
  const source = fs.readFileSync(new URL('../server/shopify.js', import.meta.url), 'utf8');
  assert.equal(source.includes('publishablePublish'), false);
  assert.equal(source.includes("resource: 'FILE'"), false);
  assert.equal(source.includes("resource: 'IMAGE'"), false);
  const payload = buildProductPayload({
    candidate: { id: 'c_draft', supplier_url: '', supplier_image_url: '', variant_map: {}, size_chart_url: '' },
    store: { slug: 'adler-house', name: 'Adler House', currency: 'USD' },
    brand: { names: ['Adler House'], category: 'Apparel' },
    copy: { chosen_title: 'Wool Coat', description_html: '<p>Wool.</p>', tags: [], seo_title: '', seo_description: '', brand_name: 'Adler', category: 'Apparel' },
    pricing: { retail: 40, compare_at: null },
  });
  assert.equal(payload.product.status, 'draft');
});

test('client credentials are encrypted, cached until an hour before expiry, and refresh on 401', async () => {
  process.env.APP_SECRET = 'test-app-secret';
  clearShopifyTokenMemory();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-shopify-auth-'));
  const previous = process.env.BOT_API_KEY;
  process.env.BOT_API_KEY = 'shopify-auth-key';
  const db = openDatabase({ dataDir: dir });
  let tokenCalls = 0;
  let productCalls = 0;
  const original = global.fetch;
  global.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.startsWith('http://127.0.0.1')) return original(url, init);
    if (target.includes('/admin/oauth/access_token')) {
      tokenCalls += 1;
      const params = new URLSearchParams(String(init.body || ''));
      assert.equal(init.headers['Content-Type'], 'application/x-www-form-urlencoded');
      assert.equal(params.get('grant_type'), 'client_credentials');
      assert.equal(params.get('client_id'), CLIENT_ID);
      assert.equal(params.get('client_secret'), CLIENT_SECRET);
      return json(200, { access_token: `minted-${tokenCalls}`, scope: SCOPES, expires_in: 86399 });
    }
    if (target.endsWith('/shop.json')) {
      return json(200, { shop: { name: 'Adler House', currency: 'USD', plan_name: 'basic' } });
    }
    if (target.endsWith('/products/count.json')) {
      return json(200, { count: 831 });
    }
    if (target.endsWith('/products.json')) {
      productCalls += 1;
      const body = JSON.parse(init.body);
      assert.equal(body.product.status, 'draft');
      if (productCalls === 1) return json(401, { errors: 'unauthorized' });
      return json(201, { product: { id: 55, handle: 'wool-coat' } });
    }
    if (target.endsWith('/locations.json')) return json(200, { locations: [] });
    return json(404, {});
  };
  const app = createApp(db);
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: 'Bearer shopify-auth-key', 'content-type': 'application/json' };
  try {
    const savedRes = await fetch(`${base}/bot/v1/stores/adler-house/shopify`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        shop_domain: 'mijgiu-xs.myshopify.com',
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
      }),
    });
    const saved = await savedRes.json();
    assert.equal(savedRes.status, 200);
    assert.equal(saved.shop_domain, 'mijgiu-xs.myshopify.com');
    assert.equal(saved.client_id_set, true);
    assert.equal(saved.client_secret_set, true);
    const savedText = JSON.stringify(saved);
    assert.equal(savedText.includes(CLIENT_ID), false);
    assert.equal(savedText.includes(CLIENT_SECRET), false);
    const row = db.prepare('SELECT shopify_client_id_enc, shopify_client_secret_enc FROM stores WHERE slug = ?').get('adler-house');
    assert.match(row.shopify_client_secret_enc, /^v1:/);
    assert.equal(row.shopify_client_secret_enc.includes(CLIENT_SECRET), false);
    assert.equal(row.shopify_client_id_enc.includes(CLIENT_ID), false);

    const listed = await fetch(`${base}/bot/v1/stores`, { headers });
    const stores = await listed.json();
    const publicText = JSON.stringify(stores);
    assert.equal(publicText.includes(CLIENT_ID), false);
    assert.equal(publicText.includes(CLIENT_SECRET), false);
    assert.equal(publicText.includes('"access_token":'), false);
    const house = stores.stores.find((store) => store.slug === 'adler-house');
    assert.equal(house.shopify_client_secret_set, true);
    assert.equal(house.shopify_connected, true);

    const store = db.prepare('SELECT slug FROM stores WHERE slug = ?').get('adler-house');
    const hydrated = (await import('../server/db.js')).getStore(db, store.slug);
    const first = await getShopifyAccessToken(db, hydrated, { fetchImpl: global.fetch });
    const second = await getShopifyAccessToken(db, hydrated, { fetchImpl: global.fetch });
    assert.equal(first.token, 'minted-1');
    assert.equal(second.token, 'minted-1');
    assert.equal(tokenCalls, 1);

    clearShopifyTokenMemory('adler-house');
    db.prepare(`UPDATE stores SET shopify_token_expires_at = ? WHERE slug = ?`).run(new Date(Date.now() + 30 * 60 * 1000).toISOString(), 'adler-house');
    const refreshed = await getShopifyAccessToken(db, hydrated, { fetchImpl: global.fetch });
    assert.equal(refreshed.token, 'minted-2');
    assert.equal(tokenCalls, 2);

    const pushed = await pushDraftProduct(hydrated, {
      product: { title: 'Wool Coat', status: 'draft' },
      inventoryQty: 0,
    }, { db, fetchImpl: global.fetch });
    assert.equal(pushed.draft, true);
    assert.equal(pushed.product_id, '55');
    assert.equal(productCalls, 2);
    assert.ok(tokenCalls >= 3);

    const testRes = await fetch(`${base}/bot/v1/stores/adler-house/shopify/test`, { headers });
    const tested = await testRes.json();
    assert.equal(tested.ok, true);
    assert.equal(tested.shop_name, 'Adler House');
    assert.equal(tested.currency, 'USD');
    assert.equal(tested.product_count, 831);
    assert.deepEqual(tested.missing_scopes, []);
    assert.equal(JSON.stringify(tested).includes(CLIENT_SECRET), false);
  } finally {
    global.fetch = original;
    server.close();
    db.close();
    if (previous == null) delete process.env.BOT_API_KEY;
    else process.env.BOT_API_KEY = previous;
    clearShopifyTokenMemory();
  }
});

function json(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}
