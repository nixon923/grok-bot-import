/**
 * FIX_S9 Part A1/A2 acceptance tests.
 */
import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.js';
import { openDatabase, getStore } from '../server/db.js';
import { initCrypto } from '../server/crypto.js';
import { applyGeneratedVariantThumbs, generatedUrlForOption } from '../server/importv2/pipeline.js';
import { shopifyConfigured } from '../server/shopifyAuth.js';

const CLIENT_ID = 'cid_s9_test_key';
const CLIENT_SECRET = 'sec_s9_test_secret_value';

describe('s9 part A', () => {
  describe('A1 store Save persists Shopify credentials', () => {
    let db;
    let dir;
    let app;
    let server;
    let base;
    let prevSecret;
    let prevKey;

    before(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 's9a-'));
      prevSecret = process.env.APP_SECRET;
      prevKey = process.env.BOT_API_KEY;
      process.env.APP_SECRET = 's9-app-secret-for-tests';
      process.env.BOT_API_KEY = 's9-test-admin';
      db = openDatabase({ dataDir: dir });
      initCrypto(dir);
      app = createApp(db);
      server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      base = `http://127.0.0.1:${server.address().port}`;
    });

    after(() => {
      server?.close();
      db?.close();
      if (prevSecret == null) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = prevSecret;
      if (prevKey == null) delete process.env.BOT_API_KEY;
      else process.env.BOT_API_KEY = prevKey;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });

    it('PUT encrypts client id/secret, returns *_set without echoing values', async () => {
      const res = await fetch(`${base}/api/stores/adler-house`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: 'Bearer s9-test-admin' },
        body: JSON.stringify({
          shopify_domain: 'test.myshopify.com',
          shopify_client_id: CLIENT_ID,
          shopify_client_secret: CLIENT_SECRET,
        }),
      });
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(body.store.shopify_client_id_set, true);
      assert.equal(body.store.shopify_client_secret_set, true);
      const text = JSON.stringify(body);
      assert.equal(text.includes(CLIENT_ID), false);
      assert.equal(text.includes(CLIENT_SECRET), false);
      const row = db.prepare('SELECT shopify_client_secret_enc FROM stores WHERE slug = ?').get('adler-house');
      assert.match(row.shopify_client_secret_enc, /^v1:/);
      assert.equal(row.shopify_client_secret_enc.includes(CLIENT_SECRET), false);
    });

    it('blank re-save keeps stored client secret', async () => {
      const res = await fetch(`${base}/api/stores/adler-house`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: 'Bearer s9-test-admin' },
        body: JSON.stringify({ name: 'Adler House' }),
      });
      assert.equal(res.status, 200);
      const hydrated = getStore(db, 'adler-house');
      assert.equal(hydrated.shopify_client_id, CLIENT_ID);
      assert.equal(hydrated.shopify_client_secret, CLIENT_SECRET);
      assert.equal(shopifyConfigured(hydrated), true);
    });

    it('returns clear error when APP_SECRET is missing', async () => {
      const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 's9a-noapp-'));
      const prev = process.env.APP_SECRET;
      delete process.env.APP_SECRET;
      const db2 = openDatabase({ dataDir: dir2 });
      initCrypto(dir2);
      const app2 = createApp(db2);
      const srv = await new Promise((resolve) => {
        const s = app2.listen(0, '127.0.0.1', () => resolve(s));
      });
      const url = `http://127.0.0.1:${srv.address().port}/api/stores/adler-house`;
      try {
        const res = await fetch(url, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', authorization: 'Bearer s9-test-admin' },
          body: JSON.stringify({ shopify_client_secret: 'new-secret' }),
        });
        const body = await res.json();
        assert.ok(res.status >= 400);
        assert.match(body.error, /APP_SECRET/i);
      } finally {
        srv.close();
        db2.close();
        if (prev == null) delete process.env.APP_SECRET;
        else process.env.APP_SECRET = prev;
        try { fs.rmSync(dir2, { recursive: true, force: true }); } catch {}
      }
    });
  });

  describe('A2 generated variant thumbs (Coffee → Brown)', () => {
    it('maps Brown generation onto Coffee option + both variantImages keys', () => {
      const generated = [
        { url: '/m/black', type: 'generated', colour: 'Black' },
        { url: '/m/brown', type: 'generated', colour: 'Brown' },
      ];
      const payload = {
        _colourRenames: { Coffee: 'Brown' },
        _cleanedColours: ['Black', 'Brown'],
        shopifyOptions: [{
          name: 'Color',
          values: [{ name: 'Black', value: 'Black' }, { name: 'Coffee', value: 'Coffee' }],
        }],
        image_pipeline: { variantImages: { Black: 'img_20', Coffee: 'img_16' } },
      };
      assert.equal(generatedUrlForOption('Coffee', generated, payload._colourRenames), '/m/brown');
      assert.equal(generatedUrlForOption('Black', generated, payload._colourRenames), '/m/black');
      applyGeneratedVariantThumbs(payload, generated);
      const coffeeVal = payload.shopifyOptions[0].values.find((v) => v.name === 'Coffee');
      const blackVal = payload.shopifyOptions[0].values.find((v) => v.name === 'Black');
      assert.equal(blackVal.imageUrl, '/m/black');
      assert.equal(coffeeVal.imageUrl, '/m/brown');
      assert.equal(payload.image_pipeline.variantImages.Black, '/m/black');
      assert.equal(payload.image_pipeline.variantImages.Brown, '/m/brown');
      assert.equal(payload.image_pipeline.variantImages.Coffee, '/m/brown');
    });

    it('unmatched colour keeps supplier thumb on the option', () => {
      const payload = {
        _colourRenames: {},
        shopifyOptions: [{
          name: 'Color',
          values: [{ name: 'Navy', value: 'Navy', imageUrl: 'https://supplier/navy.jpg' }],
        }],
        image_pipeline: { variantImages: { Navy: 'img_9' } },
      };
      applyGeneratedVariantThumbs(payload, [{ url: '/m/black', colour: 'Black' }]);
      assert.equal(payload.shopifyOptions[0].values[0].imageUrl, 'https://supplier/navy.jpg');
    });
  });
});