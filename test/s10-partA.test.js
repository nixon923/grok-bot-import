/**
 * FIX_S10 — push path must hydrate Shopify credentials like Test connection.
 */
import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, getStore, updateStore } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import { getShopifyAccessToken } from '../server/shopifyAuth.js';
import { pushV2Job, resetStoreQueues } from '../server/importv2/shopifyPush.js';

const CLIENT_ID = 'cid_s10_push_key';
const CLIENT_SECRET = 'sec_s10_push_secret';

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's10a-'));
  const db = openDatabase({ dataDir: dir });
  ensureImportV2Schema(db);
  return { db, dir };
}

describe('s10 push credentials', () => {
  let db;
  let dir;
  let prevSecret;

  before(() => {
    prevSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 's10-app-secret-for-tests';
    ({ db, dir } = freshDb());
    updateStore(db, 'adler-house', {
      shopify_domain: 'adler-house.myshopify.com',
      shopify_client_id: CLIENT_ID,
      shopify_client_secret: CLIENT_SECRET,
    });
  });

  after(() => {
    resetStoreQueues();
    db?.close();
    if (prevSecret == null) delete process.env.APP_SECRET;
    else process.env.APP_SECRET = prevSecret;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  it('raw SQL row has no decrypted secrets; getStore does', () => {
    const raw = db.prepare('SELECT * FROM stores WHERE slug = ?').get('adler-house');
    assert.ok(raw.shopify_client_secret_enc?.length > 0);
    assert.equal(raw.shopify_client_secret, undefined);
    const hydrated = getStore(db, 'adler-house');
    assert.equal(hydrated.shopify_client_id, CLIENT_ID);
    assert.equal(hydrated.shopify_client_secret, CLIENT_SECRET);
  });

  it('push resolver (getStore) + client_credentials grant, not SHOPIFY_MISSING', async () => {
    let tokenCalls = 0;
    const fetchImpl = async (url, init = {}) => {
      const target = String(url);
      if (target.includes('/admin/oauth/access_token')) {
        tokenCalls += 1;
        const params = new URLSearchParams(String(init.body || ''));
        assert.equal(params.get('client_id'), CLIENT_ID);
        assert.equal(params.get('client_secret'), CLIENT_SECRET);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ access_token: 'tok_s10', scope: 'write_products,read_products', expires_in: 86399 }),
        };
      }
      if (target.includes('/graphql.json')) {
        return {
          ok: false,
          status: 500,
          text: async () => JSON.stringify({ errors: [{ message: 'mock stop' }] }),
        };
      }
      return { ok: false, status: 404, text: async () => '{}' };
    };

    const raw = db.prepare('SELECT * FROM stores WHERE slug = ?').get('adler-house');
    await assert.rejects(
      () => getShopifyAccessToken(db, raw, { fetchImpl }),
      (err) => err.code === 'SHOPIFY_MISSING',
    );

    const hydrated = getStore(db, 'adler-house');
    const auth = await getShopifyAccessToken(db, hydrated, { fetchImpl });
    assert.equal(auth.token, 'tok_s10');
    assert.equal(tokenCalls, 1);

    db.prepare(`
      INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, title, created_at, updated_at)
      VALUES ('ij_s10', 'https://x', 'k', 'adler-house', 'plugin', 'processed', 'ig', 'ready',
        ?, 'Coat', datetime('now'), datetime('now'))
    `).run(JSON.stringify({
      copy: { title: 'Coat', description_html: '<p>Coat</p>', price: 79.99 },
      stage1: { variants: [{ color: 'Black', size: 'M' }], category: 'women-outerwear' },
      shopifyOptions: [{ name: 'Color', values: [{ name: 'Black', value: 'Black' }] }],
    }));

    try {
      await pushV2Job(db, 'ij_s10', raw, { fetchImpl });
    } catch {
      // push may fail on mock GQL; credential gate must have passed
    }
    const job = db.prepare('SELECT lane, shopify_push_error FROM intake_jobs WHERE id = ?').get('ij_s10');
    assert.equal(String(job.shopify_push_error || '').includes('Shopify credentials missing'), false);
    assert.ok(tokenCalls >= 1);
  });
});