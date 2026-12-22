import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ensureTrackingSchema } from '../server/tracking/schema.js';
import {
  clampBackfillDays,
  backfillSinceDate,
  backfillFilter,
  ingestBackfillOrder,
  isClickTooOld,
  clickTimeFromOrder,
  existingConversion,
  formatBackfillLine,
  runBackfillWithStore,
} from '../server/tracking/backfill.js';
import { captureFromOrder } from '../server/tracking/capture.js';

function makeDb() {
  const db = new DatabaseSync(':memory:');
  ensureTrackingSchema(db);
  return db;
}

const store = { slug: 'adler-bay', market: 'UK', shopify_domain: 'dbsn1p-tm.myshopify.com' };


function seedGclCookie(db, storeSlug, orderId) {
  db.prepare(
    `INSERT INTO tracking_pixel_events
       (store_slug, order_id, click_ids_json, hashed_email, hashed_phone, received_at,
        click_id_type, click_id, checkout_token, cookie_seen)
     VALUES (?, ?, '{}', '', '', ?, '', '', '', '_gcl_aw')`,
  ).run(storeSlug, String(orderId), new Date().toISOString());
}


function makeOrder(overrides = {}) {
  return {
    id: 'gid://shopify/Order/5000000001',
    name: '#1001',
    processedAt: '2026-11-28T10:00:00Z',
    createdAt: '2026-11-28T10:00:00Z',
    test: false,
    cancelledAt: null,
    displayFinancialStatus: 'PAID',
    currencyCode: 'GBP',
    taxesIncluded: false,
    sourceName: 'web',
    app: null,
    currentSubtotalPriceSet: { shopMoney: { amount: '49.99', currencyCode: 'GBP' } },
    currentTotalTaxSet: { shopMoney: { amount: '0', currencyCode: 'GBP' } },
    customAttributes: [],
    customerJourneySummary: {
      firstVisit: {
        landingPage: 'https://adlerbay.com/products/coat?gclid=CLICK123',
        occurredAt: '2026-11-27T18:00:00Z',
        utmParameters: { source: 'google', medium: 'cpc', campaign: 'uk' },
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
    ...overrides,
  };
}

describe('backfill window', () => {
  it('defaults to 7 days and caps at 90', () => {
    assert.equal(clampBackfillDays(undefined), 7);
    assert.equal(clampBackfillDays(0), 7);
    assert.equal(clampBackfillDays(-3), 7);
    assert.equal(clampBackfillDays(3), 3);
    assert.equal(clampBackfillDays(90), 90);
    assert.equal(clampBackfillDays(200), 90);
  });

  it('builds a paid-order filter for the chosen window', () => {
    const now = new Date('2026-12-01T12:00:00Z');
    assert.equal(backfillSinceDate(7, now), '2026-11-24');
    assert.equal(backfillFilter(7, now), "financial_status:paid created_at:>='2026-11-24'");
    assert.equal(backfillSinceDate(90, now), '2026-09-02');
  });
});

describe('90-day click cutoff', () => {
  const now = Date.parse('2026-12-01T12:00:00Z');

  it('skips a click older than 90 days', () => {
    const order = makeOrder({
      customerJourneySummary: {
        firstVisit: {
          landingPage: 'https://adlerbay.com/?gclid=OLDCLICK',
          occurredAt: '2026-08-31T12:00:00Z',
        },
      },
    });
    const capture = captureFromOrder(order);
    assert.equal(capture.click_id, 'OLDCLICK');
    assert.equal(isClickTooOld(order, capture, now), true);
    const db = makeDb();
    assert.equal(ingestBackfillOrder(db, store, order, { now }), 'too_old');
    assert.equal(existingConversion(db, store.slug, '5000000001'), null);
  });

  it('queues a click within 90 days', () => {
    const order = makeOrder({
      customerJourneySummary: {
        firstVisit: {
          landingPage: 'https://adlerbay.com/?gclid=NEWCLICK',
          occurredAt: '2026-11-20T12:00:00Z',
        },
      },
    });
    const capture = captureFromOrder(order);
    assert.equal(isClickTooOld(order, capture, now), false);
    assert.equal(clickTimeFromOrder(order, capture).toISOString(), '2026-11-20T12:00:00.000Z');
    const db = makeDb();
    seedGclCookie(db, store.slug, '5000000001');
    assert.equal(ingestBackfillOrder(db, store, order, { now }), 'queued');
    const row = existingConversion(db, store.slug, '5000000001');
    assert.equal(row.status, 'queued');
  });
});

describe('no click id and idempotency', () => {
  it('records an order with no ad click and no email / phone as no_click_id', () => {
    const db = makeDb();
    const order = makeOrder({
      customerJourneySummary: { firstVisit: { landingPage: 'https://adlerbay.com/products/coat', occurredAt: '2026-11-27T18:00:00Z' }, lastVisit: null },
      customAttributes: [],
      customer: { email: '', phone: '', firstName: 'A', lastName: 'B', defaultAddress: { country: 'GB', zip: 'SW1A 1AA' } },
    });
    assert.equal(ingestBackfillOrder(db, store, order), 'no_click_id');
    const row = existingConversion(db, store.slug, '5000000001');
    assert.equal(row.status, 'no_click_id');
  });

  it('R103: an order with no ad click but an email is queued hashed-only', () => {
    const db = makeDb();
    const order = makeOrder({
      customerJourneySummary: { firstVisit: { landingPage: 'https://adlerbay.com/products/coat', occurredAt: '2026-11-27T18:00:00Z' }, lastVisit: null },
      customAttributes: [],
    });
    assert.equal(ingestBackfillOrder(db, store, order), 'queued');
    assert.equal(existingConversion(db, store.slug, '5000000001').status, 'queued');
  });

  it('does not insert a second time for the same order', () => {
    const db = makeDb();
    const order = makeOrder();
    seedGclCookie(db, store.slug, '5000000001');
    assert.equal(ingestBackfillOrder(db, store, order), 'queued');
    assert.equal(ingestBackfillOrder(db, store, order), 'already_in_queue');
    const n = db.prepare(`SELECT COUNT(*) AS n FROM tracking_upload_queue WHERE store_slug = ? AND order_id = ?`).get(store.slug, '5000000001').n;
    assert.equal(n, 1);
  });
});

describe('runBackfillWithStore', () => {
  it('pages Shopify results, uses the window filter, and never uploads', async () => {
    const db = makeDb();
    const now = Date.parse('2026-12-01T12:00:00Z');
    const page1 = {
      nodes: [makeOrder(), makeOrder({ id: 'gid://shopify/Order/5000000002', name: '#1002', customerJourneySummary: { firstVisit: { landingPage: '/', occurredAt: '2026-11-28T10:00:00Z' } }, customer: { email: '', phone: '', firstName: 'A', lastName: 'B', defaultAddress: { country: 'GB', zip: 'SW1A 1AA' } } })],
      pageInfo: { hasNextPage: true, endCursor: 'CURSOR1' },
    };
    const page2 = {
      nodes: [makeOrder({ id: 'gid://shopify/Order/5000000003', name: '#1003' })],
      pageInfo: { hasNextPage: false, endCursor: null },
    };
    seedGclCookie(db, store.slug, '5000000001');
    seedGclCookie(db, store.slug, '5000000003');
    const calls = [];
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      const cursor = body.variables?.cursor;
      const page = cursor === 'CURSOR1' ? page2 : page1;
      return { ok: true, json: async () => ({ data: { orders: page } }) };
    };

    const result = await runBackfillWithStore(db, store, { days: 7, fetchImpl, now, mock: true });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].variables.filter, "financial_status:paid created_at:>='2026-11-24'");
    assert.equal(calls[1].variables.cursor, 'CURSOR1');
    assert.equal(result.found, 3);
    assert.equal(result.queued, 2);
    assert.equal(result.no_click_id, 1);
    assert.equal(result.already_in_queue, 0);
    assert.equal(result.too_old, 0);
    assert.match(result.message, /Found 3 orders from the last 7 days/);
    assert.match(result.message, /Nothing was sent to Google/);

    // Second run is idempotent.
    const again = await runBackfillWithStore(db, store, { days: 7, fetchImpl, now, mock: true });
    assert.equal(again.found, 3);
    assert.equal(again.queued, 0);
    assert.equal(again.already_in_queue, 3);
  });
});

describe('formatBackfillLine', () => {
  it('summarises counts in one plain line', () => {
    const line = formatBackfillLine({ found: 12, queued: 2, already_in_queue: 3, no_click_id: 5, too_old: 1, skipped: 1, days: 7 });
    assert.equal(line, 'Found 12 orders from the last 7 days: 2 added, 3 already listed, 5 had no ad click, 1 was older than 90 days, 1 skipped. Nothing was sent to Google — click Run queue now to test them.');
  });
});
