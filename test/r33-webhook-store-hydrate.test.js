/**
 * R33: webhook handler must hydrate the store (decrypt client secret / token)
 * before processOrderPaid. A raw SELECT * leaves only *_enc columns, which
 * looks like "Shopify credentials missing" even when Settings is connected.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import { openDatabase, getStore, getStoreByShopifyDomain, updateStore } from '../server/db.js';
import { shopifyConfigured } from '../server/shopifyAuth.js';
import { processOrderPaid } from '../server/tracking/webhooks.js';
import { mountTrackingWebhooks } from '../server/tracking/routes.js';

process.env.NODE_ENV = 'test';
if (!process.env.APP_SECRET) process.env.APP_SECRET = 'r33-webhook-hydrate-test';

const DOMAIN = 'dbsn1p-tm.myshopify.com';
const SECRET = 'webhook-client-secret';
const TOKEN = 'shpua_test_token';

function makeFullDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r33-'));
  return openDatabase({ dataDir: dir });
}


function seedGclCookie(db, orderId) {
  db.prepare(
    `INSERT INTO tracking_pixel_events
       (store_slug, order_id, click_ids_json, hashed_email, hashed_phone, received_at,
        click_id_type, click_id, checkout_token, cookie_seen)
     VALUES ('adler-bay', ?, '{}', '', '', ?, '', '', '', '_gcl_aw')`,
  ).run(String(orderId), new Date().toISOString());
}

function seedBay(db) {
  updateStore(db, 'adler-bay', {
    shopify_domain: DOMAIN,
    shopify_client_id: 'client-id',
    shopify_client_secret: SECRET,
    access_token: TOKEN,
  });
}

function rawBay(db) {
  return db.prepare('SELECT * FROM stores WHERE slug = ?').get('adler-bay');
}

function paidOrderPayload(orderId, { gclid = 'CjwKCAiA_CLICK123_hydrated_0123456789' } = {}) {
  const landing = gclid
    ? `https://adlerbay.com/products/boot?gclid=${gclid}`
    : 'https://adlerbay.com/products/boot';
  return {
    data: {
      order: {
        id: `gid://shopify/Order/${orderId}`,
        name: '#ABAY2567',
        processedAt: '2026-12-01T07:22:03Z',
        test: false,
        cancelledAt: null,
        displayFinancialStatus: 'PAID',
        currencyCode: 'GBP',
        taxesIncluded: false,
        sourceName: 'web',
        app: null,
        currentSubtotalPriceSet: { shopMoney: { amount: '49.99', currencyCode: 'GBP' } },
        currentTotalTaxSet: { shopMoney: { amount: '0' } },
        customAttributes: [],
        customerJourneySummary: {
          firstVisit: {
            landingPage: landing,
            occurredAt: '2026-12-01T07:19:16Z',
            utmParameters: { source: 'google', medium: 'cpc', campaign: 'Google Shopping' },
          },
          lastVisit: null,
        },
        customer: {
          email: 'buyer@example.com',
          phone: '',
          firstName: 'A',
          lastName: 'B',
          emailMarketingConsent: { marketingState: 'NOT_SUBSCRIBED' },
          defaultAddress: { country: 'GB', zip: 'SW1A 1AA' },
        },
        refunds: { nodes: [] },
      },
    },
  };
}

function graphFetch(orderId, opts) {
  const body = paidOrderPayload(orderId, opts);
  return async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/admin/oauth/access_token')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: TOKEN, expires_in: 86400, scope: 'read_orders' }),
        text: async () => JSON.stringify({ access_token: TOKEN, expires_in: 86400, scope: 'read_orders' }),
      };
    }
    const posted = JSON.parse(init.body || '{}');
    assert.equal(posted.variables?.id, `gid://shopify/Order/${orderId}`);
    return {
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
}

describe('getStoreByShopifyDomain hydrates credentials', () => {
  it('decrypts client secret and token; a raw SELECT * does not', () => {
    const db = makeFullDb();
    seedBay(db);

    const raw = rawBay(db);
    assert.ok(raw.shopify_client_secret_enc, 'encrypted secret is stored');
    assert.equal(raw.shopify_client_secret, undefined);
    assert.equal(raw.access_token, undefined);
    assert.equal(shopifyConfigured(raw), false);

    const store = getStoreByShopifyDomain(db, DOMAIN);
    assert.equal(store.slug, 'adler-bay');
    assert.equal(store.shopify_domain, DOMAIN);
    assert.equal(store.shopify_client_secret, SECRET);
    assert.equal(store.access_token, TOKEN);
    assert.equal(shopifyConfigured(store), true);
    assert.equal(getStoreByShopifyDomain(db, 'other.myshopify.com'), null);
    assert.equal(getStoreByShopifyDomain(db, ''), null);
  });
});

describe('processOrderPaid with raw vs hydrated store', () => {
  it('throws credentials-missing on a raw store row', async () => {
    const db = makeFullDb();
    seedBay(db);
    const raw = rawBay(db);
    await assert.rejects(
      () => processOrderPaid(db, raw, { id: '19035194032351' }, null, { fetchImpl: graphFetch('19035194032351') }),
      /Shopify credentials missing/,
    );
    const queued = db.prepare(
      `SELECT id FROM tracking_upload_queue WHERE store_slug = ? AND order_id = ?`,
    ).get('adler-bay', '19035194032351');
    assert.equal(queued, undefined);
  });

  it('queues a conversion when the store is hydrated', async () => {
    const db = makeFullDb();
    seedBay(db);
    seedGclCookie(db, '19035194032351');
    const store = getStore(db, 'adler-bay');
    const status = await processOrderPaid(db, store, { id: '19035194032351' }, null, {
      fetchImpl: graphFetch('19035194032351'),
    });
    assert.equal(status, 'queued');
    const row = db.prepare(
      `SELECT status, click_id_type, click_source, order_name FROM tracking_upload_queue
        WHERE store_slug = ? AND order_id = ? AND event_type = 'conversion'`,
    ).get('adler-bay', '19035194032351');
    assert.equal(row.status, 'queued');
    assert.equal(row.click_id_type, 'gclid');
    assert.equal(row.click_source, 'journey');
    assert.equal(row.order_name, '#ABAY2567');
  });
});

describe('webhook route hydrates the store before processing', () => {
  it('accepts a valid HMAC and enqueues using decrypted credentials', async () => {
    const db = makeFullDb();
    seedBay(db);
    seedGclCookie(db, '19035194032351');

    const originalFetch = globalThis.fetch;
    globalThis.fetch = graphFetch('19035194032351');
    try {
      const handlers = {};
      const mockApp = {
        get: (path, ...rest) => { handlers[`GET ${path}`] = rest[rest.length - 1]; },
        post: (path, ...rest) => { handlers[`POST ${path}`] = rest[rest.length - 1]; },
        options: (path, handler) => { handlers[`OPTIONS ${path}`] = handler; },
      };
      mountTrackingWebhooks(mockApp, db);
      const handler = handlers['POST /webhooks/tracking/orders_paid'];
      const rawBody = JSON.stringify({ id: 19035194032351, financial_status: 'paid' });
      const hmac = createHmac('sha256', SECRET).update(rawBody).digest('base64');

      const { promise, resolve } = Promise.withResolvers();
      let statusCode = 0;
      const mockRes = {
        status: (code) => {
          statusCode = code;
          return { json: () => resolve(), send: () => resolve() };
        },
        send: () => { statusCode = statusCode || 200; resolve(); },
      };
      handler(
        {
          headers: {
            'x-shopify-shop-domain': DOMAIN,
            'x-shopify-webhook-id': 'wh-r33',
            'x-shopify-hmac-sha256': hmac,
          },
          rawBody,
        },
        mockRes,
        (err) => { if (err) throw err; resolve(); },
      );
      await promise;
      assert.equal(statusCode, 200);

      // processOrderPaid runs after the 200 response
      await new Promise((r) => setTimeout(r, 50));
      const row = db.prepare(
        `SELECT status, click_id_type FROM tracking_upload_queue
          WHERE store_slug = 'adler-bay' AND order_id = '19035194032351'`,
      ).get();
      assert.ok(row, 'order should be queued after webhook');
      assert.equal(row.status, 'queued');
      assert.equal(row.click_id_type, 'gclid');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
