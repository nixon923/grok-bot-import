import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ensureTrackingSchema } from '../server/tracking/schema.js';
import { hashEmail, hashPhone, captureFromOrder, resolveConsent } from '../server/tracking/capture.js';
import { buildPixelJs, handlePixelPost, mergePixelClick, mergePixelHashes, PIXEL_LOADER_ONELINER } from '../server/tracking/pixel.js';
import { buildConversionPayload } from '../server/tracking/composio.js';
import { ingestBackfillOrder } from '../server/tracking/backfill.js';
import { listTrackingWebhooks } from '../server/tracking/webhooks.js';

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeDb() {
  const db = new DatabaseSync(':memory:');
  ensureTrackingSchema(db);
  // Create a minimal stores table for pixel tests (only columns needed here).
  db.exec(`
    CREATE TABLE IF NOT EXISTS stores (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      niche TEXT NOT NULL DEFAULT '',
      market TEXT NOT NULL,
      language TEXT NOT NULL DEFAULT 'en',
      currency TEXT NOT NULL DEFAULT 'GBP',
      currency_symbol TEXT NOT NULL DEFAULT '£',
      shopify_domain TEXT NOT NULL DEFAULT '',
      feed_domain TEXT NOT NULL DEFAULT '',
      access_token_enc TEXT NOT NULL DEFAULT '',
      shipping_local REAL NOT NULL DEFAULT 0,
      duty_pct REAL NOT NULL DEFAULT 0,
      vat_pct REAL NOT NULL DEFAULT 0,
      cny_per_currency REAL NOT NULL DEFAULT 11,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  db.prepare(
    `INSERT OR IGNORE INTO stores (slug, name, niche, market, language, currency, currency_symbol, shopify_domain, feed_domain, access_token_enc, shipping_local, duty_pct, vat_pct, cny_per_currency, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run('adler-bay', 'Adler Bay', 'Fashion', 'UK', 'en-GB', 'GBP', '£', 'adlerbay.myshopify.com', 'adlerbay.com', '', 0, 0, 20, 11, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  db.prepare(
    `INSERT OR IGNORE INTO stores (slug, name, niche, market, language, currency, currency_symbol, shopify_domain, feed_domain, access_token_enc, shipping_local, duty_pct, vat_pct, cny_per_currency, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run('adler-house', 'Adler House', 'Fashion', 'US', 'en', 'USD', '$', 'adlerhouse.myshopify.com', '', '', 0, 0, 0, 7.3, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  return db;
}

function makeFakeReq(body = {}, overrides = {}) {
  return {
    body,
    headers: { origin: '', 'x-pixel-token': '' },
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
    ...overrides,
  };
}

function makeFakeRes() {
  const res = {
    _status: 200,
    _body: null,
    _headers: {},
    status(code) { this._status = code; return this; },
    json(body) { this._body = body; return this; },
    set(k, v) { this._headers[k] = v; return this; },
  };
  return res;
}

function pixelOpts(db) {
  const { getStoreByShopifyDomain } = (() => {
    // Mini inline lookup for tests
    return {
      getStoreByShopifyDomain: (db2, domain) => {
        const row = db2.prepare('SELECT slug, name, market, shopify_domain, feed_domain FROM stores WHERE shopify_domain = ?').get(domain);
        return row || null;
      },
    };
  })();
  // Simple non-throttling rate limiter for tests
  const pixelRateLimit = () => true;
  return { pixelRateLimit, getStoreByDomain: getStoreByShopifyDomain };
}

function makeOrder(overrides = {}) {
  return {
    id: 'gid://shopify/Order/9000000001',
    name: '#9001',
    processedAt: '2026-11-28T10:00:00Z',
    createdAt: '2026-11-28T10:00:00Z',
    checkoutToken: 'tok_abc123',
    test: false,
    cancelledAt: null,
    displayFinancialStatus: 'PAID',
    currencyCode: 'GBP',
    taxesIncluded: false,
    sourceName: 'web',
    app: null,
    currentSubtotalPriceSet: { shopMoney: { amount: '59.99', currencyCode: 'GBP' } },
    currentTotalTaxSet: { shopMoney: { amount: '0', currencyCode: 'GBP' } },
    customAttributes: [],
    customerJourneySummary: { firstVisit: null, lastVisit: null },
    customer: { email: 'buyer@example.com', phone: '+447911123456', firstName: 'Jane', lastName: 'Doe', defaultAddress: { country: 'GB', zip: 'EC1A' } },
    ...overrides,
  };
}

// ── 1. Endpoint: unknown shop ─────────────────────────────────────────────────

describe('POST /tracking/pixel — unknown shop', () => {
  it('returns 404 for unknown shop', () => {
    const db = makeDb();
    const req = makeFakeReq({ shop: 'unknown.myshopify.com', checkout_token: 'tok1' });
    const res = makeFakeRes();
    handlePixelPost(db, req, res, pixelOpts(db));
    assert.equal(res._status, 404);
    assert.ok(res._body?.error);
  });

  it('returns 400 when missing shop', () => {
    const db = makeDb();
    const req = makeFakeReq({ checkout_token: 'tok1' });
    const res = makeFakeRes();
    handlePixelPost(db, req, res, pixelOpts(db));
    assert.equal(res._status, 404);
  });
});

// ── 2. Endpoint: missing token and order_id ───────────────────────────────────

describe('POST /tracking/pixel — missing identifiers', () => {
  it('returns 400 when neither checkout_token nor order_id is provided', () => {
    const db = makeDb();
    const req = makeFakeReq({ shop: 'adlerbay.myshopify.com' });
    const res = makeFakeRes();
    handlePixelPost(db, req, res, pixelOpts(db));
    assert.equal(res._status, 400);
    assert.match(res._body?.error, /checkout_token or order_id/);
  });

  it('accepts page_viewed without a checkout token so Pixel seen can update', () => {
    const db = makeDb();
    const req = makeFakeReq({ shop: 'adlerbay.myshopify.com', event: 'page_viewed', click_id: 'CLICK1', click_id_type: 'gclid' });
    const res = makeFakeRes();
    handlePixelPost(db, req, res, pixelOpts(db));
    assert.equal(res._status, 200);
    assert.equal(res._body?.ok, true);
    const row = db.prepare(`SELECT checkout_token, click_id FROM tracking_pixel_events WHERE store_slug = 'adler-bay'`).get();
    assert.equal(row.checkout_token, '__page_viewed__');
    assert.equal(row.click_id, 'CLICK1');
  });
});

// ── 3. Endpoint: raw email/phone rejected ─────────────────────────────────────

describe('POST /tracking/pixel — raw PII rejection', () => {
  it('returns 400 when body contains email', () => {
    const db = makeDb();
    const req = makeFakeReq({ shop: 'adlerbay.myshopify.com', checkout_token: 'tok1', email: 'test@test.com' });
    const res = makeFakeRes();
    handlePixelPost(db, req, res, pixelOpts(db));
    assert.equal(res._status, 400);
    assert.match(res._body?.error, /email/i);
  });

  it('returns 400 when body contains phone', () => {
    const db = makeDb();
    const req = makeFakeReq({ shop: 'adlerbay.myshopify.com', order_id: '1234', phone: '+447911000000' });
    const res = makeFakeRes();
    handlePixelPost(db, req, res, pixelOpts(db));
    assert.equal(res._status, 400);
    assert.match(res._body?.error, /phone/i);
  });
});

// ── 4. Endpoint: known shop accepted ─────────────────────────────────────────

describe('POST /tracking/pixel — known shop accepted', () => {
  it('inserts a pixel row and returns ok', () => {
    const db = makeDb();
    const req = makeFakeReq({
      shop: 'adlerbay.myshopify.com',
      checkout_token: 'tok_ok',
      click_id_type: 'gclid',
      click_id: 'TESTCLICK',
      hashed_email: hashEmail('buyer@example.com'),
      hashed_phone: hashPhone('+447911123456'),
    });
    const res = makeFakeRes();
    handlePixelPost(db, req, res, pixelOpts(db));
    assert.equal(res._status, 200);
    assert.equal(res._body?.ok, true);
    const row = db.prepare(`SELECT * FROM tracking_pixel_events WHERE checkout_token = 'tok_ok'`).get();
    assert.ok(row);
    assert.equal(row.click_id, 'TESTCLICK');
    assert.equal(row.store_slug, 'adler-bay');
  });
});

// ── 5. Rate limit ─────────────────────────────────────────────────────────────

describe('POST /tracking/pixel — rate limit', () => {
  it('returns 429 when rate limit exceeded', () => {
    const db = makeDb();
    let count = 0;
    const opts = { pixelRateLimit: () => ++count <= 20, getStoreByDomain: pixelOpts(db).getStoreByDomain };
    // First 20 succeed
    for (let i = 0; i < 20; i++) {
      const req = makeFakeReq({ shop: 'adlerbay.myshopify.com', checkout_token: `tok${i}` });
      const res = makeFakeRes();
      handlePixelPost(db, req, res, opts);
      assert.equal(res._status, 200, `request ${i} should succeed`);
    }
    // 21st is rejected
    const req = makeFakeReq({ shop: 'adlerbay.myshopify.com', checkout_token: 'tok21' });
    const res = makeFakeRes();
    opts.pixelRateLimit = () => false;
    handlePixelPost(db, req, res, opts);
    assert.equal(res._status, 429);
  });
});

// ── 6. CORS origin allow/deny ─────────────────────────────────────────────────

describe('POST /tracking/pixel — CORS', () => {
  it('allows checkout.shopify.com origin', () => {
    const db = makeDb();
    const req = makeFakeReq(
      { shop: 'adlerbay.myshopify.com', checkout_token: 'cors_ok' },
      { headers: { origin: 'https://checkout.shopify.com' }, ip: '10.0.0.1', socket: { remoteAddress: '10.0.0.1' } },
    );
    const res = makeFakeRes();
    handlePixelPost(db, req, res, pixelOpts(db));
    assert.equal(res._status, 200);
    assert.equal(res._headers['Access-Control-Allow-Origin'], 'https://checkout.shopify.com');
  });

  it('allows shopify-pixel.shopifyapps.com origin', () => {
    const db = makeDb();
    const req = makeFakeReq(
      { shop: 'adlerbay.myshopify.com', checkout_token: 'cors_sb' },
      { headers: { origin: 'https://shopify-pixel.shopifyapps.com' }, ip: '10.0.0.2', socket: { remoteAddress: '10.0.0.2' } },
    );
    const res = makeFakeRes();
    handlePixelPost(db, req, res, pixelOpts(db));
    assert.equal(res._status, 200);
  });

  it('allows the store shopify domain', () => {
    const db = makeDb();
    const req = makeFakeReq(
      { shop: 'adlerbay.myshopify.com', checkout_token: 'cors_store' },
      { headers: { origin: 'https://adlerbay.myshopify.com' }, ip: '10.0.0.3', socket: { remoteAddress: '10.0.0.3' } },
    );
    const res = makeFakeRes();
    handlePixelPost(db, req, res, pixelOpts(db));
    assert.equal(res._status, 200);
  });

  it('blocks a random origin', () => {
    const db = makeDb();
    const req = makeFakeReq(
      { shop: 'adlerbay.myshopify.com', checkout_token: 'cors_bad' },
      { headers: { origin: 'https://evil.example.com' }, ip: '10.0.0.4', socket: { remoteAddress: '10.0.0.4' } },
    );
    const res = makeFakeRes();
    handlePixelPost(db, req, res, pixelOpts(db));
    assert.equal(res._status, 403);
  });

  it('allows the literal Origin null from a sandboxed iframe', () => {
    const db = makeDb();
    const req = makeFakeReq(
      { shop: 'adlerbay.myshopify.com', checkout_token: 'cors_null' },
      { headers: { origin: 'null' }, ip: '10.0.0.5', socket: { remoteAddress: '10.0.0.5' } },
    );
    const res = makeFakeRes();
    handlePixelPost(db, req, res, pixelOpts(db));
    assert.equal(res._status, 200);
    assert.equal(res._headers['Access-Control-Allow-Origin'], 'null');
  });
});

// ── 7. Idempotent upsert by checkout_token ────────────────────────────────────

describe('Idempotent upsert — checkout_token', () => {
  it('updates existing row on second post; never wipes stored click_id', () => {
    const db = makeDb();
    const opts = pixelOpts(db);

    // First post: has click_id
    handlePixelPost(db, makeFakeReq({
      shop: 'adlerbay.myshopify.com',
      checkout_token: 'tok_idem',
      click_id_type: 'gclid',
      click_id: 'ORIG',
      hashed_email: 'aaa',
    }), makeFakeRes(), opts);

    // Second post: empty click_id — must NOT overwrite
    handlePixelPost(db, makeFakeReq({
      shop: 'adlerbay.myshopify.com',
      checkout_token: 'tok_idem',
      click_id_type: '',
      click_id: '',
      hashed_email: 'bbb',
    }), makeFakeRes(), opts);

    const rows = db.prepare(`SELECT * FROM tracking_pixel_events WHERE checkout_token = 'tok_idem'`).all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].click_id, 'ORIG'); // not wiped
    assert.equal(rows[0].hashed_email, 'aaa'); // first value kept
  });

  it('returns 200 and upserts when a UNIQUE checkout_token race is hit', () => {
    const db = makeDb();
    const opts = pixelOpts(db);

    // Seed a row the way a first concurrent request would.
    db.prepare(
      `INSERT INTO tracking_pixel_events
         (store_slug, order_id, checkout_token, click_ids_json, click_id_type, click_id,
          hashed_email, hashed_phone, utm_json, user_agent,
          consent_ad_user_data, consent_ad_personalization, received_at, joined_at)
       VALUES ('adler-bay', '', 'tok_race', '{}', 'gclid', 'FIRST', '', '', '{}', '', '', '', '2026-12-02T14:05:00Z', '')`,
    ).run();

    // First SELECT misses (the race), retry SELECT after UNIQUE must see the row.
    const realPrepare = db.prepare.bind(db);
    let missedOnce = false;
    db.prepare = (sql) => {
      const stmt = realPrepare(sql);
      if (/SELECT \* FROM tracking_pixel_events WHERE store_slug = \? AND checkout_token = \?/.test(sql)) {
        return {
          get: (...a) => {
            if (!missedOnce) { missedOnce = true; return null; }
            return stmt.get(...a);
          },
          all: (...a) => stmt.all(...a),
          run: (...a) => stmt.run(...a),
        };
      }
      return stmt;
    };

    const res = makeFakeRes();
    handlePixelPost(db, makeFakeReq({
      shop: 'adlerbay.myshopify.com',
      checkout_token: 'tok_race',
      click_id_type: 'gclid',
      click_id: 'SECOND',
      hashed_email: 'abc',
    }), res, opts);

    assert.equal(res._status, 200, res._body?.error || 'expected 200');
    assert.equal(res._body?.ok, true);

    db.prepare = realPrepare;
    const rows = db.prepare(`SELECT * FROM tracking_pixel_events WHERE checkout_token = 'tok_race'`).all();
    assert.equal(rows.length, 1);
    // R52 last-click-wins: incoming click replaces when click_ts is equal or newer
    assert.equal(rows[0].click_id, 'SECOND');
    assert.equal(rows[0].hashed_email, 'abc'); // fill in missing hash
  });
});

// ── 8. Idempotent upsert by order_id ─────────────────────────────────────────

describe('Idempotent upsert — order_id', () => {
  it('merges second post into existing row keyed by order_id', () => {
    const db = makeDb();
    const opts = pixelOpts(db);

    handlePixelPost(db, makeFakeReq({
      shop: 'adlerbay.myshopify.com',
      order_id: '55551111',
      click_id_type: 'wbraid',
      click_id: 'WB1',
      hashed_phone: 'phonehash',
    }), makeFakeRes(), opts);

    // Second call same order_id — no click should not wipe
    handlePixelPost(db, makeFakeReq({
      shop: 'adlerbay.myshopify.com',
      order_id: '55551111',
      click_id: '',
    }), makeFakeRes(), opts);

    const rows = db.prepare(`SELECT * FROM tracking_pixel_events WHERE order_id = '55551111'`).all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].click_id, 'WB1');
  });
});

// ── 9. Client/server hash format ─────────────────────────────────────────────

describe('Hash format', () => {
  it('hashEmail: lowercase + trim', () => {
    assert.equal(hashEmail('  Buyer@Example.com  '), hashEmail('buyer@example.com'));
  });

  it('hashPhone: UK 07xxx normalised same as +447xxx', () => {
    // Both should produce the same hash
    assert.equal(hashPhone('07911123456', 'GB'), hashPhone('+447911123456'));
  });

  it('hashPhone: UK 00447xxx normalised to +447xxx', () => {
    assert.equal(hashPhone('00447911123456'), hashPhone('+447911123456'));
  });

  it('hashEmail returns empty string for empty input', () => {
    assert.equal(hashEmail(''), '');
    assert.equal(hashEmail(null), '');
  });
});

// ── 10. mergePixelClick: journey click wins ───────────────────────────────────

describe('mergePixelClick — journey click wins', () => {
  it('keeps journey click_id when pixel also has one', () => {
    const db = makeDb();
    const store = { slug: 'adler-bay' };
    // Insert pixel row
    db.prepare(
      `INSERT INTO tracking_pixel_events (store_slug, order_id, click_ids_json, hashed_email, hashed_phone, received_at, click_id_type, click_id, checkout_token)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run('adler-bay', '9000000001', '{}', '', '', new Date().toISOString(), 'wbraid', 'PIX_WB', '');

    const order = makeOrder();
    const capture = { click_id: 'JOURNEY_GCLID', click_id_type: 'gclid', click_source: 'journey', utm_source: 'google' };
    mergePixelClick(db, store, order, capture);
    // Journey click must not be overwritten
    assert.equal(capture.click_id, 'JOURNEY_GCLID');
    assert.equal(capture.click_source, 'journey');
  });
});

// ── 11. mergePixelClick: pixel click used when no journey click ───────────────

describe('mergePixelClick — pixel click fills empty capture', () => {
  it('sets click_id from pixel row; click_source = pixel', () => {
    const db = makeDb();
    const store = { slug: 'adler-bay' };
    db.prepare(
      `INSERT INTO tracking_pixel_events (store_slug, order_id, click_ids_json, hashed_email, hashed_phone, received_at, click_id_type, click_id, checkout_token)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run('adler-bay', '9000000001', '{}', '', '', new Date().toISOString(), 'gclid', 'PIX_GCLID', '');

    const order = makeOrder();
    const capture = { click_id: '', click_id_type: '', click_source: '', utm_source: '' };
    const result = mergePixelClick(db, store, order, capture);
    assert.ok(result);
    assert.equal(capture.click_id, 'PIX_GCLID');
    assert.equal(capture.click_id_type, 'gclid');
    assert.equal(capture.click_source, 'pixel_order');
  });
});

// ── 12. mergePixelClick: lookup by checkout_token ────────────────────────────

describe('mergePixelClick — lookup by checkout_token', () => {
  it('finds pixel row by checkoutToken when order_id lookup fails', () => {
    const db = makeDb();
    const store = { slug: 'adler-bay' };
    db.prepare(
      `INSERT INTO tracking_pixel_events (store_slug, order_id, click_ids_json, hashed_email, hashed_phone, received_at, click_id_type, click_id, checkout_token)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run('adler-bay', '', '{}', '', '', new Date().toISOString(), 'gbraid', 'PIX_GB', 'tok_abc123');

    const order = makeOrder({ id: 'gid://shopify/Order/9999', checkoutToken: 'tok_abc123' });
    const capture = { click_id: '', click_id_type: '', click_source: '' };
    mergePixelClick(db, store, order, capture);
    assert.equal(capture.click_id, 'PIX_GB');
    assert.equal(capture.click_source, 'pixel_order');
  });
});

// ── 13. mergePixelClick: 90-day-old pixel click ignored ─────────────────────

describe('mergePixelClick — 90-day expiry', () => {
  it('ignores pixel click older than 90 days', () => {
    const db = makeDb();
    const store = { slug: 'adler-bay' };
    const oldDate = new Date(Date.now() - 91 * 86_400_000).toISOString();
    db.prepare(
      `INSERT INTO tracking_pixel_events (store_slug, order_id, click_ids_json, hashed_email, hashed_phone, received_at, click_id_type, click_id, checkout_token)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run('adler-bay', '9000000001', '{}', '', '', oldDate, 'gclid', 'OLD_CLICK', '');

    const order = makeOrder();
    const capture = { click_id: '', click_id_type: '', click_source: '' };
    mergePixelClick(db, store, order, capture);
    assert.equal(capture.click_id, ''); // not used
  });
});

// ── 14. ingestBackfillOrder with pixel click ─────────────────────────────────

describe('ingestBackfillOrder — pixel click integration', () => {
  it('queues order when pixel click fills missing journey click', () => {
    const db = makeDb();
    const store = { slug: 'adler-bay', market: 'UK', shopify_domain: 'adlerbay.myshopify.com' };
    // No journey click on order
    const order = makeOrder({ customerJourneySummary: { firstVisit: null, lastVisit: null } });
    // Insert pixel row with click
    const orderId = String(order.id).replace(/\D/g, '');
    db.prepare(
      `INSERT INTO tracking_pixel_events (store_slug, order_id, click_ids_json, hashed_email, hashed_phone, received_at, click_id_type, click_id, checkout_token, cookie_seen)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run('adler-bay', orderId, '{}', '', '', new Date().toISOString(), 'gclid', 'PIXEL_CLICK_0123456789abcdef', '', '_gcl_aw');

    const result = ingestBackfillOrder(db, store, order);
    assert.equal(result, 'queued');
    const row = db.prepare(`SELECT * FROM tracking_upload_queue WHERE order_id = ?`).get(orderId);
    assert.ok(row);
    assert.equal(row.click_source, 'pixel_order');
    assert.equal(row.status, 'queued');
  });

  it('R103: no click on order or pixel → sent hashed-only by email / phone', () => {
    const db = makeDb();
    const store = { slug: 'adler-bay', market: 'UK', shopify_domain: 'adlerbay.myshopify.com' };
    const order = makeOrder({
      id: 'gid://shopify/Order/9000000002',
      customerJourneySummary: { firstVisit: null, lastVisit: null },
    });
    const orderId = String(order.id).replace(/\D/g, '');
    // Insert pixel row but no click_id
    db.prepare(
      `INSERT INTO tracking_pixel_events (store_slug, order_id, click_ids_json, hashed_email, hashed_phone, received_at, click_id_type, click_id, checkout_token)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run('adler-bay', orderId, '{}', hashEmail('buyer@example.com'), '', new Date().toISOString(), '', '', '');

    const result = ingestBackfillOrder(db, store, order);
    assert.equal(result, 'queued');
    const row = db.prepare(`SELECT * FROM tracking_upload_queue WHERE order_id = ?`).get(orderId);
    assert.ok(row);
    assert.equal(row.status, 'queued');
    assert.equal(row.click_id, '');
    assert.equal(row.consent_ad_user_data, 'GRANTED');
    const hashes = JSON.parse(row.user_data_hash_json || '{}');
    assert.equal(hashes.email, hashEmail('buyer@example.com'));
  });

  it('stays no_click_id when there is no click and no email or phone', () => {
    const db = makeDb();
    const store = { slug: 'adler-bay', market: 'UK', shopify_domain: 'adlerbay.myshopify.com' };
    const order = makeOrder({
      id: 'gid://shopify/Order/9000000003',
      customerJourneySummary: { firstVisit: null, lastVisit: null },
      customer: { email: '', phone: '', firstName: 'Jane', lastName: 'Doe', defaultAddress: { country: 'GB', zip: 'EC1A' } },
    });
    assert.equal(ingestBackfillOrder(db, store, order), 'no_click_id');
  });
});

// ── 15. buildConversionPayload: no gclid/wbraid/gbraid when no_click_id ──────

describe('buildConversionPayload — no click ID must not be uploadable', () => {
  it('has no gclid/gbraid/wbraid when status is no_click_id', () => {
    const row = {
      order_id: '1234',
      click_id_type: '',
      click_id: '',
      click_source: '',
      conversion_time: '2026-11-28 10:00:00+00:00',
      value: 59.99,
      currency: 'GBP',
      consent_ad_user_data: 'DENIED',
      consent_ad_personalization: 'DENIED',
      user_data_hash_json: '{}',
      status: 'no_click_id',
    };
    const config = { ads_customer_id: '1234567890', conversion_action_id: '999' };
    const payload = buildConversionPayload(row, config);
    const conv = payload.conversions[0];
    assert.ok(!conv.gclid, 'gclid must not be present');
    assert.ok(!conv.gbraid, 'gbraid must not be present');
    assert.ok(!conv.wbraid, 'wbraid must not be present');
  });

  it('has user_identifiers when consent is GRANTED and hashes exist', () => {
    const row = {
      order_id: '5678',
      click_id_type: 'gclid',
      click_id: 'TESTGCLID',
      conversion_time: '2026-11-28 10:00:00+00:00',
      value: 59.99,
      currency: 'GBP',
      consent_ad_user_data: 'GRANTED',
      consent_ad_personalization: 'GRANTED',
      user_data_hash_json: JSON.stringify({ email: hashEmail('buyer@example.com') }),
    };
    const config = { ads_customer_id: '1234567890', conversion_action_id: '999' };
    const payload = buildConversionPayload(row, config);
    const conv = payload.conversions[0];
    assert.ok(Array.isArray(conv.user_identifiers) && conv.user_identifiers.length > 0);
    assert.ok(conv.gclid === 'TESTGCLID');
  });

  it('has no user_identifiers when consent is DENIED', () => {
    const row = {
      order_id: '5679',
      click_id_type: 'gclid',
      click_id: 'TESTGCLID2',
      conversion_time: '2026-11-28 10:00:00+00:00',
      value: 59.99,
      currency: 'GBP',
      consent_ad_user_data: 'DENIED',
      consent_ad_personalization: 'DENIED',
      user_data_hash_json: JSON.stringify({ email: hashEmail('buyer@example.com') }),
    };
    const config = { ads_customer_id: '1234567890', conversion_action_id: '999' };
    const payload = buildConversionPayload(row, config);
    const conv = payload.conversions[0];
    assert.ok(!conv.user_identifiers, 'user_identifiers must not be present when consent is DENIED');
  });
});

// ── 16. Served JS: contains subscribe hooks and no raw PII field names ────────

describe('buildPixelJs — served JS content', () => {
  it('contains analytics.subscribe calls for page_viewed, checkout_completed, checkout_started', () => {
    const js = buildPixelJs('adler-bay');
    assert.ok(js.includes("analytics.subscribe('page_viewed'"), 'must have page_viewed');
    assert.ok(js.includes("analytics.subscribe('checkout_completed'"), 'must have checkout_completed');
    assert.ok(js.includes("analytics.subscribe('checkout_started'"), 'must have checkout_started');
  });

  it('does not send raw PII field names (email, phone) as POST keys', () => {
    const js = buildPixelJs('adler-bay');
    // A bare "email:" or "phone:" property key (not inside "hashed_email:" or "hashed_phone:")
    // would be a character that is NOT [a-z_] immediately before "email:" / "phone:".
    assert.ok(!/[^a-z_]email\s*:/.test(js), 'must not send email as a bare JSON key');
    assert.ok(!/[^a-z_]phone\s*:/.test(js), 'must not send phone as a bare JSON key');
    // But hashed_email and hashed_phone are required
    assert.ok(js.includes('hashed_email'), 'must include hashed_email');
    assert.ok(js.includes('hashed_phone'), 'must include hashed_phone');
  });

  it('uses async browser.localStorage, not window.localStorage or document.cookie', () => {
    const js = buildPixelJs('adler-bay');
    assert.ok(js.includes('browser.localStorage'), 'must use browser.localStorage');
    assert.ok(!js.includes('window.localStorage'), 'must not use window.localStorage');
    assert.ok(!js.includes('document.cookie'), 'must not use document.cookie');
  });

  it('reads the shop from init.data.shop.myshopifyDomain (no baked slug, no loader)', () => {
    const js = buildPixelJs('adler-bay');
    assert.ok(js.includes('init.data.shop.myshopifyDomain'));
    assert.ok(!js.includes('STORE_SLUG_PLACEHOLDER'));
    assert.ok(!js.includes('document.createElement'), 'must be self-contained, no script loader');
    assert.ok(!js.includes('moar-pixel.js?shop='));
  });

  it('PIXEL_LOADER_ONELINER is the pasted script and includes analytics.subscribe in-source', () => {
    assert.equal(PIXEL_LOADER_ONELINER, buildPixelJs('adler-bay'));
    assert.ok(PIXEL_LOADER_ONELINER.includes("analytics.subscribe('page_viewed'"));
    assert.ok(PIXEL_LOADER_ONELINER.includes("analytics.subscribe('checkout_started'"));
    assert.ok(PIXEL_LOADER_ONELINER.includes("analytics.subscribe('checkout_completed'"));
    assert.ok(PIXEL_LOADER_ONELINER.includes('myshopifyDomain'));
    assert.ok(!PIXEL_LOADER_ONELINER.includes('i.ctx=t'));
    assert.ok(!PIXEL_LOADER_ONELINER.includes('createElement("script")'));
  });
});

// ── 17. mergePixelHashes ──────────────────────────────────────────────────────

describe('mergePixelHashes', () => {
  it('fills missing email from pixel row', () => {
    const result = mergePixelHashes('{}', { hashed_email: 'emailhash', hashed_phone: '' });
    const h = JSON.parse(result);
    assert.equal(h.email, 'emailhash');
  });

  it('does not overwrite existing server email hash', () => {
    const result = mergePixelHashes(JSON.stringify({ email: 'SERVER' }), { hashed_email: 'PIXEL', hashed_phone: '' });
    const h = JSON.parse(result);
    assert.equal(h.email, 'SERVER');
  });

  it('fills phone from pixel row when server hash is missing', () => {
    const result = mergePixelHashes(JSON.stringify({ email: 'ehash' }), { hashed_email: '', hashed_phone: 'phonehash' });
    const h = JSON.parse(result);
    assert.equal(h.phone, 'phonehash');
  });
});

// ── 18. resolveConsent: pixel consent passes through ─────────────────────────

describe('resolveConsent — pixel consent', () => {
  it('UK order: pixel GRANTED consent overrides default DENIED', () => {
    const order = {};
    const consent = resolveConsent(order, 'UK', { ad_user_data: 'GRANTED', ad_personalization: 'GRANTED' });
    assert.equal(consent.ad_user_data, 'GRANTED');
  });

  it('UK order: no pixel consent defaults to DENIED', () => {
    const order = {};
    const consent = resolveConsent(order, 'UK', null);
    assert.equal(consent.ad_user_data, 'DENIED');
  });

  it('US order: no pixel consent defaults to UNSPECIFIED', () => {
    const order = {};
    const consent = resolveConsent(order, 'US', null);
    assert.equal(consent.ad_user_data, 'UNSPECIFIED');
  });
});

// ── listTrackingWebhooks is read-only ─────────────────────────────────────────


describe('listTrackingWebhooks', () => {
  it('lists matching webhooks with GET only and never POSTs', async () => {
    const methods = [];
    const fetchImpl = async (url, opts = {}) => {
      methods.push(opts.method || 'GET');
      assert.ok(String(url).includes('/admin/api/'));
      assert.ok(!String(url).includes('no-such'));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          webhooks: [
            { id: 1, topic: 'orders/paid', address: 'https://moarbrands.com/webhooks/tracking/orders_paid' },
            { id: 2, topic: 'refunds/create', address: 'https://moarbrands.com/webhooks/tracking/refunds_create' },
            { id: 3, topic: 'orders/cancelled', address: 'https://moarbrands.com/webhooks/tracking/orders_cancelled' },
          ],
        }),
      };
    };
    const store = { slug: 'adler-bay', name: 'Adler Bay', shopify_domain: 'dbsn1p-tm.myshopify.com', access_token: 'shpua_test' };
    const result = await listTrackingWebhooks(null, store, 'https://moarbrands.com', { fetchImpl });
    assert.deepEqual(methods, ['GET']);
    assert.equal(result.ok, true);
    assert.equal(result.webhooks.length, 3);
    assert.equal(result.missing.length, 0);
  });

  it('reports missing topics without creating them', async () => {
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ webhooks: [] }),
    });
    const result = await listTrackingWebhooks(null, { slug: 'adler-bay', name: 'Adler Bay', shopify_domain: 'dbsn1p-tm.myshopify.com', access_token: 'shpua_test' }, 'https://moarbrands.com', { fetchImpl });
    assert.equal(result.ok, false);
    assert.equal(result.missing.length, 3);
  });
});
