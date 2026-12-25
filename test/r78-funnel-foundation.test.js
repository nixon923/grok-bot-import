// R78: Funnel data foundation — Meta spend fix, ATC/IC capture, campaign
// attribution, Meta + Google entity tables, daily rollup + prune.
// No live network: Meta, FX and GAQL are all injected fakes.
process.env.NODE_ENV = 'test';

import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';

import { ensureTrackingSchema } from '../server/tracking/schema.js';
import { ensureAdsSchema } from '../server/ads/schema.js';
import { ensureMetaSchema } from '../server/meta/schema.js';
import { buildPixelJs, handlePixelPost, resolveFunnelTouch, insertFunnelEvent } from '../server/tracking/pixel.js';
import { attributeOrder, attributeAndStore, deriveAttrFields } from '../server/tracking/attribution.js';
import { fetchMetaSpend, loadMetaSpend, resolveMetaAdAccount, sumMetaSpendStore, fetchInsightsAll } from '../server/metrics/channels.js';
import { syncMetaEntities, syncGoogleEntities, metaPurchaseStats, getStoreInfo } from '../server/metrics/entities.js';
import { runMetricsSyncForStore, listSyncStores } from '../server/metrics/syncJobs.js';
import { mountMetricsSyncAdmin } from '../server/metrics/syncAdmin.js';
import {
  reclassifyTouchpoints, backfillOrderAttribution, rollupFunnelDaily, pruneRawFunnel,
} from '../server/tracking/funnelMaintenance.js';

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeDb() {
  const db = new DatabaseSync(':memory:');
  ensureTrackingSchema(db);
  ensureAdsSchema(db);
  ensureMetaSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS stores (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      market TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'GBP',
      shopify_domain TEXT NOT NULL DEFAULT '',
      feed_domain TEXT NOT NULL DEFAULT ''
    )
  `);
  db.prepare('INSERT OR IGNORE INTO stores (slug, name, market, currency, shopify_domain, feed_domain) VALUES (?,?,?,?,?,?)')
    .run('adler-bay', 'Adler Bay', 'UK', 'GBP', 'adlerbay.myshopify.com', 'adlerbay.com');
  db.prepare('INSERT OR IGNORE INTO stores (slug, name, market, currency, shopify_domain, feed_domain) VALUES (?,?,?,?,?,?)')
    .run('adler-house', 'Adler House', 'US', 'USD', 'adlerhouse.myshopify.com', '');
  return db;
}

function makeFakeReq(body = {}, overrides = {}) {
  return { body, headers: { origin: '' }, ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' }, ...overrides };
}

function makeFakeRes() {
  return {
    _status: 200, _body: null, _headers: {},
    status(code) { this._status = code; return this; },
    json(body) { this._body = body; return this; },
    set(k, v) { this._headers[k] = v; return this; },
    end() { return this; },
  };
}

function lookupStore(db2, domain) {
  return db2.prepare('SELECT slug, name, market, shopify_domain, feed_domain FROM stores WHERE shopify_domain = ?').get(domain) || null;
}

function pixelOpts({ limit = Infinity } = {}) {
  const counts = new Map();
  const keys = [];
  const pixelRateLimit = (key) => {
    keys.push(key);
    const n = (counts.get(key) || 0) + 1;
    counts.set(key, n);
    return n <= limit;
  };
  return { pixelRateLimit, getStoreByDomain: lookupStore, keys };
}

function post(db, body, opts = pixelOpts()) {
  const res = makeFakeRes();
  handlePixelPost(db, makeFakeReq(body), res, opts);
  return res;
}

// Fake Meta Graph transport: routes on level= / after= in the URL.
function metaTransport(handler) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const u = new URL(String(url));
    const out = handler(u, calls.length);
    const status = out?.status ?? 200;
    const payload = out?.json ?? out;
    return { ok: status >= 200 && status < 300, status, json: async () => payload, headers: { get: () => null } };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

const failingFx = async () => ({ ok: false, status: 503, json: async () => ({}) });

function seedFx(db, base, quote, date, rate) {
  db.prepare('INSERT OR REPLACE INTO fx_daily (date, base, quote, rate, rate_date, source, fetched_at) VALUES (?,?,?,?,?,?,?)')
    .run(date, base, quote, rate, date, 'ecb', new Date().toISOString());
}

function setMetaAccount(db, slug, id) {
  db.prepare(`INSERT INTO meta_launch_settings (store_slug, ad_account_id, updated_at) VALUES (?,?,?)
              ON CONFLICT(store_slug) DO UPDATE SET ad_account_id = excluded.ad_account_id`).run(slug, id, '');
}

let savedToken;
let savedComposio;
function withToken() {
  savedToken = process.env.META_ACCESS_TOKEN;
  process.env.META_ACCESS_TOKEN = 'test-token-xyz';
  delete process.env.META_ACCESS_TOKEN_ADLER_BAY;
  delete process.env.META_ACCESS_TOKEN_ADLER_HOUSE;
}
function restoreToken() {
  if (savedToken === undefined) delete process.env.META_ACCESS_TOKEN;
  else process.env.META_ACCESS_TOKEN = savedToken;
}

// ── 1–3: Meta spend ─────────────────────────────────────────────────────────

describe('R78 A: Meta spend sync', () => {
  beforeEach(withToken);
  afterEach(restoreToken);

  it('uses the parsed JSON and writes metrics_meta_spend_daily', async () => {
    const db = makeDb();
    setMetaAccount(db, 'adler-house', 'act_123');
    const fetchImpl = metaTransport(() => ({ data: [{ date_start: '2026-12-01', spend: '12.50', clicks: '30', impressions: '900', account_currency: 'USD' }] }));
    const r = await fetchMetaSpend(db, 'adler-house', '2026-12-01', '2026-12-01', { fetchImpl, fxFetchImpl: failingFx });
    assert.equal(r.status, 'ok');
    assert.equal(r.rows, 1);
    const row = db.prepare('SELECT * FROM metrics_meta_spend_daily WHERE store_slug = ?').get('adler-house');
    assert.equal(row.spend, 12.5);
    assert.equal(row.clicks, 30);
    assert.equal(row.impressions, 900);
    assert.equal(row.spend_store, 12.5);
    assert.equal(row.fx_rate, 1);
    assert.equal(row.store_currency, 'USD');
  });

  it('HTTP error → unavailable with the redacted message, never throws', async () => {
    const db = makeDb();
    setMetaAccount(db, 'adler-house', 'act_123');
    const fetchImpl = metaTransport(() => ({ status: 400, json: { error: { message: 'bad access_token=test-token-xyz' } } }));
    const r = await fetchMetaSpend(db, 'adler-house', '2026-12-01', '2026-12-01', { fetchImpl, fxFetchImpl: failingFx });
    assert.equal(r.status, 'unavailable');
    assert.match(r.reason, /bad/);
    assert.ok(!r.reason.includes('test-token-xyz'));
  });

  it('no token → no_token; no account → no_ad_account', async () => {
    const db = makeDb();
    delete process.env.META_ACCESS_TOKEN;
    // R113: with no token, the Meta login in Composio still counts as access, so
    // "no token" only means no_token when Composio is not configured either.
    const savedKey = process.env.COMPOSIO_API_KEY;
    delete process.env.COMPOSIO_API_KEY;
    let r;
    try {
      r = await fetchMetaSpend(db, 'adler-house', '2026-12-01', '2026-12-01', { fetchImpl: failingFx });
    } finally {
      if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
      else process.env.COMPOSIO_API_KEY = savedKey;
    }
    assert.deepEqual(r, { status: 'unavailable', reason: 'no_token' });
    process.env.META_ACCESS_TOKEN = 't';
    r = await fetchMetaSpend(db, 'adler-house', '2026-12-01', '2026-12-01', { fetchImpl: failingFx });
    assert.deepEqual(r, { status: 'unavailable', reason: 'no_ad_account' });
  });

  it('resolveMetaAdAccount normalizes and rejects garbage; URL has one act_', async () => {
    const db = makeDb();
    setMetaAccount(db, 'adler-house', '123');
    assert.equal(resolveMetaAdAccount(db, 'adler-house'), 'act_123');
    setMetaAccount(db, 'adler-house', 'act_123');
    assert.equal(resolveMetaAdAccount(db, 'adler-house'), 'act_123');
    setMetaAccount(db, 'adler-house', '');
    assert.equal(resolveMetaAdAccount(db, 'adler-house'), '');
    setMetaAccount(db, 'adler-house', 'not-an-account');
    assert.equal(resolveMetaAdAccount(db, 'adler-house'), '');
    assert.equal(resolveMetaAdAccount(db, 'unknown-store'), '');

    setMetaAccount(db, 'adler-house', '123');
    const fetchImpl = metaTransport(() => ({ data: [] }));
    await fetchMetaSpend(db, 'adler-house', '2026-12-01', '2026-12-01', { fetchImpl, fxFetchImpl: failingFx });
    const url = fetchImpl.calls[0];
    assert.equal(url.split('act_').length - 1, 1);
    assert.ok(url.includes('/act_123/insights'));
    assert.ok(url.includes('limit=500'));
  });

  it('converts USD account spend into GBP store currency with carry-forward and missing days', async () => {
    const db = makeDb();
    setMetaAccount(db, 'adler-bay', 'act_9');
    seedFx(db, 'USD', 'GBP', '2026-12-02', 0.8);
    const fetchImpl = metaTransport(() => ({
      data: [
        { date_start: '2026-12-01', spend: '5', account_currency: 'USD' },   // before any rate → missing
        { date_start: '2026-12-02', spend: '12.50', account_currency: 'USD' },
        { date_start: '2026-12-03', spend: '10', account_currency: 'USD' },  // carry-forward
      ],
    }));
    const r = await fetchMetaSpend(db, 'adler-bay', '2026-12-01', '2026-12-03', { fetchImpl, fxFetchImpl: failingFx });
    assert.equal(r.status, 'ok');
    assert.equal(r.fx_missing_days, 1);
    assert.equal(r.store_currency, 'GBP');
    const rows = loadMetaSpend(db, 'adler-bay', '2026-12-01', '2026-12-03');
    assert.equal(rows.length, 3);
    assert.equal(rows[0].spend_store, null);
    assert.equal(rows[1].spend, 12.5);
    assert.equal(rows[1].currency, 'USD');
    assert.equal(rows[1].spend_store, 10);
    assert.equal(rows[1].store_currency, 'GBP');
    assert.equal(rows[1].fx_rate, 0.8);
    assert.equal(rows[2].spend_store, 8);
    assert.equal(rows[2].fx_rate, 0.8);
  });

  it('old 6-column insert/select still works on metrics_meta_spend_daily', () => {
    const db = makeDb();
    db.prepare(`INSERT INTO metrics_meta_spend_daily (store_slug, date, spend, currency, clicks, impressions, fetched_at)
                VALUES ('adler-bay','2026-12-01',3,'GBP',1,2,'x')`).run();
    const row = db.prepare('SELECT store_slug, date, spend, currency, clicks, impressions FROM metrics_meta_spend_daily').get();
    assert.equal(row.spend, 3);
    const loaded = loadMetaSpend(db, 'adler-bay', '2026-12-01', '2026-12-01');
    assert.equal(loaded[0].spend_store, null);
    assert.equal(loaded[0].store_currency, '');
  });

  it('fetchInsightsAll follows paging cursors', async () => {
    const fetchImpl = metaTransport((u) => (u.searchParams.get('after') === 'c1'
      ? { data: [{ n: 2 }] }
      : { data: [{ n: 1 }], paging: { next: 'https://x', cursors: { after: 'c1' } } }));
    const rows = await fetchInsightsAll('/act_1/insights', { level: 'ad' }, 't', fetchImpl);
    assert.deepEqual(rows.map((r) => r.n), [1, 2]);
  });
});

// ── 4: consumer ─────────────────────────────────────────────────────────────

describe('R78 A3: Meta spend consumer', () => {
  it('sums spend_store; same-currency rows without spend_store use raw spend; missing FX flagged', () => {
    assert.deepEqual(sumMetaSpendStore([{ spend: 10, currency: 'USD', spend_store: 8 }, { spend: 5, currency: 'GBP', spend_store: null }], 'GBP'), { total: 13, missing: false });
    assert.deepEqual(sumMetaSpendStore([{ spend: 10, currency: 'USD', spend_store: null }], 'GBP'), { total: 0, missing: true });
    assert.deepEqual(sumMetaSpendStore([], 'GBP'), { total: 0, missing: false });
  });
});

// ── 5–6: Pixel ATC / IC + classifier ────────────────────────────────────────

const SHOP = 'adlerbay.myshopify.com';

describe('R78 B: pixel add-to-cart + initiate-checkout', () => {
  it('ATC without a checkout token writes one idempotent funnel row', () => {
    const db = makeDb();
    const body = {
      shop: SHOP, event: 'atc', event_id: 'ev-1', client_id: 'c1', product_id: '111', variant_id: '222',
      quantity: 2, value: '59.98', currency: 'GBP', click_id_type: 'gclid', click_id: 'G-1',
      utm_json: JSON.stringify({ source: 'google', medium: 'cpc', campaign: '123' }),
    };
    let res = post(db, body);
    assert.equal(res._status, 200);
    assert.deepEqual(res._body, { ok: true });
    let rows = db.prepare('SELECT * FROM tracking_funnel_events').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].event, 'atc');
    assert.equal(rows[0].product_id, '111');
    assert.equal(rows[0].variant_id, '222');
    assert.equal(rows[0].quantity, 2);
    assert.equal(rows[0].value, 59.98);
    assert.equal(rows[0].currency, 'GBP');
    assert.equal(rows[0].channel, 'google');
    assert.equal(rows[0].utm_campaign, '123');
    res = post(db, body);
    assert.equal(res._status, 200);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tracking_funnel_events').get().n, 1);
    post(db, { ...body, event_id: 'ev-2' });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tracking_funnel_events').get().n, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tracking_pixel_events').get().n, 0);
  });

  it('ATC rate limit uses its own key; page_viewed is unaffected', () => {
    const db = makeDb();
    const opts = pixelOpts({ limit: 2 });
    const atc = (i) => post(db, { shop: SHOP, event: 'atc', event_id: `e${i}`, client_id: 'c9' }, opts);
    assert.equal(atc(1)._status, 200);
    assert.equal(atc(2)._status, 200);
    assert.equal(atc(3)._status, 429);
    const pv = post(db, { shop: SHOP, event: 'page_viewed', client_id: 'c9' }, opts);
    assert.equal(pv._status, 200);
    assert.ok(opts.keys.includes('adler-bay:c9:atc'));
    assert.ok(opts.keys.includes('adler-bay:c9'));
  });

  it('raw email → 400; unknown shop → 404', () => {
    const db = makeDb();
    assert.equal(post(db, { shop: SHOP, event: 'atc', email: 'a@b.c' })._status, 400);
    assert.equal(post(db, { shop: 'nope.myshopify.com', event: 'atc' })._status, 404);
  });

  it('checkout_started writes one ic row keyed by the token; checkout_completed writes none', () => {
    const db = makeDb();
    const body = { shop: SHOP, event: 'checkout_started', checkout_token: 'tok-1', client_id: 'c2', value: '80.00', currency: 'GBP' };
    assert.equal(post(db, body)._status, 200);
    assert.equal(post(db, body)._status, 200);
    const rows = db.prepare("SELECT * FROM tracking_funnel_events WHERE event = 'ic'").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].event_id, 'tok-1');
    assert.equal(rows[0].value, 80);
    assert.equal(rows[0].currency, 'GBP');
    post(db, { shop: SHOP, event: 'checkout_completed', checkout_token: 'tok-1', order_id: '55', client_id: 'c2' });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tracking_funnel_events').get().n, 1);
  });

  it('resolveFunnelTouch precedence', () => {
    assert.equal(resolveFunnelTouch({ click_id_type: 'gclid', click_id: 'g1' }).channel, 'google');
    assert.equal(resolveFunnelTouch({ utm_json: JSON.stringify({ source: 'klaviyo' }) }).channel, 'email');
    const meta = resolveFunnelTouch({
      utm_json: JSON.stringify({ source: '', medium: '' }),
      last_touch_json: JSON.stringify({ ts: 1, utm: { source: 'facebook', medium: 'paid', campaign: 'C1', term: 'S1', content: 'A1' }, click_type: 'fbclid', click_id: 'fb1' }),
    });
    assert.equal(meta.channel, 'meta');
    assert.equal(meta.utm_campaign, 'C1');
    assert.equal(meta.utm_term, 'S1');
    assert.equal(meta.utm_content, 'A1');
    assert.deepEqual(deriveAttrFields(meta, 'meta'), { attr_campaign: 'C1', attr_adset: 'S1', attr_ad: 'A1' });
    // The pixel re-sends the stored click: same click as last touch → keep last touch UTMs
    const resent = resolveFunnelTouch({
      click_id_type: 'fbclid', click_id: 'fb1',
      last_touch_json: JSON.stringify({ utm: { source: 'facebook', medium: 'paid', campaign: 'C1' }, click_type: 'fbclid', click_id: 'fb1' }),
    });
    assert.equal(resent.utm_campaign, 'C1');
    assert.equal(resolveFunnelTouch({}).channel, 'direct');
    const macro = resolveFunnelTouch({ utm_json: JSON.stringify({ source: 'facebook', medium: 'paid', campaign: '{{campaign.id}}' }) });
    assert.equal(macro.utm_campaign, '');
    assert.equal(macro.channel, 'meta');
  });

  it('insertFunnelEvent reports inserted', () => {
    const db = makeDb();
    const store = { slug: 'adler-bay', shopify_domain: SHOP };
    assert.deepEqual(insertFunnelEvent(db, store, { event: 'atc', event_id: 'x', client_id: 'c' }), { inserted: true });
    assert.deepEqual(insertFunnelEvent(db, store, { event: 'atc', event_id: 'x', client_id: 'c' }), { inserted: false });
    assert.deepEqual(insertFunnelEvent(db, store, { event: 'nope' }), { inserted: false });
  });
});

describe('R78 B2: touchpoint classifier wiring + pixel JS', () => {
  it('email UTMs → email touchpoint; external referrer → organic', () => {
    const db = makeDb();
    post(db, { shop: SHOP, event: 'page_viewed', client_id: 'e1', utm_json: JSON.stringify({ source: 'newsletter', medium: 'email' }) });
    post(db, { shop: SHOP, event: 'page_viewed', client_id: 'o1', referrer_host: 'www.bing.com' });
    const ch = Object.fromEntries(db.prepare('SELECT client_id, channel FROM tracking_touchpoints').all().map((r) => [r.client_id, r.channel]));
    assert.equal(ch.e1, 'email');
    assert.equal(ch.o1, 'organic');
  });

  it('served pixel subscribes to product_added_to_cart and keeps the 5 originals', () => {
    const js = buildPixelJs('x');
    assert.ok(js.includes("analytics.subscribe('product_added_to_cart'"));
    for (const ev of ['page_viewed', 'checkout_started', 'checkout_contact_info_submitted', 'payment_info_submitted', 'checkout_completed']) {
      assert.ok(js.includes(`analytics.subscribe('${ev}'`), ev);
    }
    assert.ok(js.includes("postFunnelEvent('atc'"));
    assert.ok(js.includes('// R78: adds product_added_to_cart + checkout value'));
    assert.ok(!js.includes('`'));
    // No template interpolation leaked into the served body (the pre-existing
    // regex-escape character class `[...${}...]` is literal, not an interpolation).
    assert.ok(!/\$\{[A-Za-z_]/.test(js));
    const atcBlock = js.slice(js.indexOf('// ── Funnel event (R78)'), js.indexOf("analytics.subscribe('checkout_started'"));
    assert.ok(!atcBlock.includes('${'));
    assert.ok(atcBlock.includes('replace(/\\D/g'));
    assert.doesNotThrow(() => new Function('analytics', 'init', 'browser', 'customerPrivacy', js));
  });
});

// ── 7–8: Order attribution ──────────────────────────────────────────────────

describe('R78 C: campaign / ad set / ad on orders', () => {
  it('deriveAttrFields per channel', () => {
    assert.deepEqual(deriveAttrFields({ utm_campaign: '111', utm_content: '222', utm_term: 'kw' }, 'google'), { attr_campaign: '111', attr_adset: '222', attr_ad: '' });
    assert.deepEqual(deriveAttrFields({ utm_campaign: 'C', utm_term: 'S', utm_content: 'A' }, 'meta'), { attr_campaign: 'C', attr_adset: 'S', attr_ad: 'A' });
    assert.deepEqual(deriveAttrFields({ utm: { id: 'UID', term: 'S' } }, 'meta'), { attr_campaign: 'UID', attr_adset: 'S', attr_ad: '' });
    assert.deepEqual(deriveAttrFields({ utm_campaign: 'bf', utm_term: 't', utm_content: 'c' }, 'email'), { attr_campaign: 'bf', attr_adset: 't', attr_ad: 'c' });
    assert.deepEqual(deriveAttrFields({ utm_campaign: '{{campaign.id}}', utm_term: ' {adset} ', utm_content: '{{ad.id}}' }, 'meta'), { attr_campaign: '', attr_adset: '', attr_ad: '' });
  });

  const order = (o = {}) => ({
    id: 'gid://shopify/Order/700', name: '#700', processedAt: '2026-12-05T12:00:00Z', sourceName: 'web',
    currencyCode: 'GBP', currentSubtotalPriceSet: { shopMoney: { amount: '50', currencyCode: 'GBP' } },
    currentTotalTaxSet: { shopMoney: { amount: '0', currencyCode: 'GBP' } }, ...o,
  });
  const orderTs = new Date('2026-12-05T12:00:00Z').getTime();

  function seedTouch(db, t) {
    db.prepare(`INSERT INTO tracking_touchpoints (store_slug, client_id, ts, kind, channel, click_type, click_id,
                 utm_source, utm_medium, utm_campaign, utm_content, utm_term, utm_id, referrer_host, landing_path, created_at)
                VALUES (?,?,?,'visit',?,?,?,?,?,?,?,?,?,?,?,'')`).run(
      t.store_slug || 'adler-bay', t.client_id || 'cl', t.ts, t.channel, t.click_type || '', t.click_id || '',
      t.utm_source || '', t.utm_medium || '', t.utm_campaign || '', t.utm_content || '', t.utm_term || '', t.utm_id || '',
      t.referrer_host || '', t.landing_path || '');
  }

  it('attributeAndStore stores the paid winner, last-touch fallback, pixel JSON fallback', () => {
    const db = makeDb();
    const store = { slug: 'adler-bay', market: 'UK' };
    seedTouch(db, { ts: orderTs - 3600_000 * 5, channel: 'meta', click_type: 'fbclid', click_id: 'fb', utm_source: 'facebook', utm_medium: 'paid', utm_campaign: 'MC', utm_term: 'MS', utm_content: 'MA' });
    seedTouch(db, { ts: orderTs - 3600_000, channel: 'email', utm_source: 'klaviyo', utm_campaign: 'NEWS' });
    let r = attributeAndStore(db, store, order(), { pixelRow: { client_id: 'cl' } });
    assert.equal(r.last_click_channel, 'email');
    assert.equal(r.last_paid_channel, 'meta');
    let row = db.prepare('SELECT * FROM tracking_order_attribution WHERE order_id = ?').get('700');
    assert.equal(row.attr_campaign, 'MC');
    assert.equal(row.attr_adset, 'MS');
    assert.equal(row.attr_ad, 'MA');
    assert.equal(row.attr_v, 1);

    // No paid touch → last touch
    const db2 = makeDb();
    seedTouch(db2, { ts: orderTs - 3600_000, channel: 'email', utm_source: 'klaviyo', utm_campaign: 'NEWS', utm_term: 'T' });
    attributeAndStore(db2, store, order(), { pixelRow: { client_id: 'cl' } });
    row = db2.prepare('SELECT * FROM tracking_order_attribution').get();
    assert.equal(row.attr_campaign, 'NEWS');
    assert.equal(row.attr_adset, 'T');

    // Empty path → pixel last_touch_json
    const db3 = makeDb();
    r = attributeAndStore(db3, store, order(), {
      pixelRow: { client_id: 'nobody', click_id: 'fbx', click_id_type: 'fbclid', last_touch_json: JSON.stringify({ utm: { campaign: 'PJ', term: 'PS', content: 'PA' } }) },
    });
    assert.equal(r.last_click_channel, 'meta');
    row = db3.prepare('SELECT * FROM tracking_order_attribution').get();
    assert.deepEqual([row.attr_campaign, row.attr_adset, row.attr_ad], ['PJ', 'PS', 'PA']);
  });

  it('shop_app override returns empty attr fields', () => {
    const r = attributeOrder({
      order: order({ sourceName: 'shop', app: { name: 'Shop' } }),
      path: [{ ts: orderTs - 1000, channel: 'meta', click_id: 'x', click_type: 'fbclid', utm_campaign: 'C' }],
    });
    assert.equal(r.rule, 'shop_app');
    assert.deepEqual([r.attr_campaign, r.attr_adset, r.attr_ad], ['', '', '']);
  });

  it('backfillOrderAttribution fills legacy rows once', async () => {
    const db = makeDb();
    seedTouch(db, { ts: 5000, channel: 'google', click_type: 'gclid', click_id: 'g', utm_source: 'google', utm_medium: 'cpc', utm_campaign: '999', utm_content: '888' });
    const ins = db.prepare(`INSERT INTO tracking_order_attribution (store_slug, order_id, order_ts, last_click_channel, last_paid_channel, last_paid_ts, last_touch_json)
                            VALUES ('adler-bay', ?, ?, ?, ?, ?, ?)`);
    ins.run('1', 3, 'google', 'google', 5000, '{}');
    ins.run('2', 2, 'meta', 'meta', 0, JSON.stringify({ utm: { campaign: 'MC', term: 'MS', content: 'MA' } }));
    ins.run('3', 1, 'direct', 'direct', 0, '{}');
    const r = await backfillOrderAttribution(db, { slug: 'adler-bay', batch: 2 });
    assert.deepEqual(r, { processed: 3, with_campaign: 2 });
    const rows = Object.fromEntries(db.prepare('SELECT * FROM tracking_order_attribution').all().map((x) => [x.order_id, x]));
    assert.deepEqual([rows['1'].attr_campaign, rows['1'].attr_adset, rows['1'].attr_ad], ['999', '888', '']);
    assert.deepEqual([rows['2'].attr_campaign, rows['2'].attr_adset, rows['2'].attr_ad], ['MC', 'MS', 'MA']);
    assert.deepEqual([rows['3'].attr_campaign, rows['3'].attr_v], ['', 1]);
    assert.ok(Object.values(rows).every((x) => x.attr_v === 1));
    assert.deepEqual(await backfillOrderAttribution(db, { slug: 'adler-bay' }), { processed: 0, with_campaign: 0 });
  });
});

// ── 9: Meta entities ────────────────────────────────────────────────────────

describe('R78 D: Meta entities', () => {
  beforeEach(withToken);
  afterEach(restoreToken);

  it('metaPurchaseStats priority, value, roas fallback', () => {
    assert.deepEqual(metaPurchaseStats({
      spend: '10',
      actions: [{ action_type: 'purchase', value: '3' }, { action_type: 'omni_purchase', value: '4' }],
      action_values: [{ action_type: 'omni_purchase', value: '120' }, { action_type: 'purchase', value: '90' }],
    }), { conv: 4, value: 120 });
    assert.deepEqual(metaPurchaseStats({ spend: '10', actions: [{ action_type: 'purchase', value: '2' }], purchase_roas: [{ action_type: 'purchase', value: '3.5' }] }), { conv: 2, value: 35 });
    assert.deepEqual(metaPurchaseStats({}), { conv: 0, value: 0 });
  });

  function entityTransport({ spendMul = 1, failLevel = null } = {}) {
    return metaTransport((u) => {
      const level = u.searchParams.get('level');
      const after = u.searchParams.get('after');
      if (level === failLevel) return { status: 400, json: { error: { message: `${level} broke` } } };
      const base = { date_start: '2026-12-01', clicks: '5', impressions: '100', account_currency: 'USD',
        actions: [{ action_type: 'omni_purchase', value: '1' }], action_values: [{ action_type: 'omni_purchase', value: '50' }] };
      if (level === 'campaign') return { data: [{ ...base, campaign_id: 'C1', campaign_name: 'Camp', spend: String(10 * spendMul) }] };
      if (level === 'adset') return { data: [{ ...base, adset_id: 'S1', adset_name: 'Set', campaign_id: 'C1', spend: String(10 * spendMul) }] };
      if (level === 'ad') {
        if (after === 'p2') return { data: [{ ...base, ad_id: 'A2', ad_name: 'Ad2', adset_id: 'S1', campaign_id: 'C1', spend: '4' }] };
        return { data: [{ ...base, ad_id: 'A1', ad_name: 'Ad1', adset_id: 'S1', campaign_id: 'C1', spend: '6' }], paging: { next: 'https://n', cursors: { after: 'p2' } } };
      }
      return { data: [] };
    });
  }

  it('writes campaign/adset/ad with parent chain, pagination and FX; re-run updates in place', async () => {
    const db = makeDb();
    setMetaAccount(db, 'adler-bay', 'act_5');
    seedFx(db, 'USD', 'GBP', '2026-12-01', 0.8);
    let r = await syncMetaEntities(db, 'adler-bay', '2026-12-01', '2026-12-01', { fetchImpl: entityTransport(), fxFetchImpl: failingFx });
    assert.equal(r.status, 'ok');
    assert.equal(r.rows, 4);
    const rows = Object.fromEntries(db.prepare('SELECT * FROM metrics_meta_entities_daily').all().map((x) => [x.entity_id, x]));
    assert.equal(rows.C1.level, 'campaign');
    assert.equal(rows.C1.parent_id, '');
    assert.equal(rows.S1.parent_id, 'C1');
    assert.equal(rows.A1.parent_id, 'S1');
    assert.equal(rows.A2.parent_id, 'S1');
    assert.equal(rows.C1.spend, 10);
    assert.equal(rows.C1.spend_store, 8);
    assert.equal(rows.C1.platform_conv, 1);
    assert.equal(rows.C1.platform_value, 50);
    assert.equal(rows.C1.platform_value_store, 40);
    assert.equal(rows.C1.store_currency, 'GBP');
    r = await syncMetaEntities(db, 'adler-bay', '2026-12-01', '2026-12-01', { fetchImpl: entityTransport({ spendMul: 2 }), fxFetchImpl: failingFx });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM metrics_meta_entities_daily').get().n, 4);
    assert.equal(db.prepare("SELECT spend FROM metrics_meta_entities_daily WHERE entity_id = 'C1'").get().spend, 20);
    const state = db.prepare("SELECT * FROM metrics_sync_state WHERE job = 'meta_entities'").get();
    assert.equal(state.status, 'ok');
  });

  it('one failing level leaves the others written and reports the error', async () => {
    const db = makeDb();
    setMetaAccount(db, 'adler-bay', 'act_5');
    const r = await syncMetaEntities(db, 'adler-bay', '2026-12-01', '2026-12-01', { fetchImpl: entityTransport({ failLevel: 'adset' }), fxFetchImpl: failingFx });
    assert.match(r.levels.adset.error, /adset broke/);
    assert.equal(r.levels.campaign.rows, 1);
    assert.equal(r.levels.ad.rows, 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM metrics_meta_entities_daily WHERE level = 'adset'").get().n, 0);
    // FX missing → store columns NULL
    assert.equal(db.prepare("SELECT spend_store FROM metrics_meta_entities_daily WHERE entity_id = 'C1'").get().spend_store, null);
  });

  it('no token → skipped', async () => {
    const db = makeDb();
    delete process.env.META_ACCESS_TOKEN;
    const r = await syncMetaEntities(db, 'adler-bay', '2026-12-01', '2026-12-01', { fetchImpl: failingFx });
    assert.equal(r.status, 'skipped');
  });
});

// ── 10: Google entities ─────────────────────────────────────────────────────

function enableGoogle(db, slug, { currency = 'CAD', enabled = 1, customer = '123' } = {}) {
  db.prepare(`INSERT INTO ads_accounts (store_slug, channel, customer_id, ads_currency, enabled, composio_googleads_account, created_at, updated_at)
              VALUES (?, 'google', ?, ?, ?, 'googleads_test', '', '')
              ON CONFLICT(store_slug, channel) DO UPDATE SET customer_id = excluded.customer_id,
                ads_currency = excluded.ads_currency, enabled = excluded.enabled`).run(slug, customer, currency, enabled);
}

function gaqlFake({ snake = false, emptyLower = false, throwAd = false, throwPurchases = false, mul = 1 } = {}) {
  const queries = [];
  const fn = async (query) => {
    queries.push(query);
    const isPurch = query.includes('conversion_action_category');
    const from = query.match(/FROM (\w+)/)[1];
    if (isPurch && throwPurchases) throw new Error('purchases denied');
    if (from === 'ad_group_ad' && throwAd) throw new Error('ad_group_ad rejected');
    if (emptyLower && from !== 'campaign') return [];
    const seg = (extra = {}) => ({ date: '2026-12-01', ...extra });
    const met = (micros, clicks, imps) => (snake ? { cost_micros: String(micros * mul), clicks, impressions: imps } : { costMicros: String(micros * mul), clicks, impressions: imps });
    const cat = (c) => (snake ? { conversion_action_category: c } : { conversionActionCategory: c });
    const pm = (conv, value) => (snake ? { conversions: conv, conversions_value: value } : { conversions: conv, conversionsValue: value });
    const ent = {
      campaign: { campaign: { id: 11, name: 'PMax' } },
      ad_group: snake ? { ad_group: { id: 22, name: 'AG' }, campaign: { id: 11 } } : { adGroup: { id: 22, name: 'AG' }, campaign: { id: 11 } },
      ad_group_ad: snake ? { ad_group_ad: { ad: { id: 33 } }, ad_group: { id: 22 }, campaign: { id: 11 } } : { adGroupAd: { ad: { id: 33 } }, adGroup: { id: 22 }, campaign: { id: 11 } },
    }[from];
    if (isPurch) {
      return [
        { ...ent, segments: { ...seg(), ...cat('PURCHASE') }, metrics: pm(2, 100) },
        { ...ent, segments: { ...seg(), ...cat('ADD_TO_CART') }, metrics: pm(9, 900) },
      ];
    }
    return [
      { ...ent, segments: seg(), metrics: met(25_000_000, 10, 1000) },
      { ...ent, segments: { date: '2026-12-02' }, metrics: met(0, 0, 0) }, // dropped
    ];
  };
  fn.queries = queries;
  return fn;
}

describe('R78 D: Google entities', () => {
  it('camelCase rows: campaign / ad group / ad, purchases only, CAD → GBP', async () => {
    const db = makeDb();
    enableGoogle(db, 'adler-bay');
    seedFx(db, 'CAD', 'GBP', '2026-12-01', 0.5);
    const r = await syncGoogleEntities(db, 'adler-bay', '2026-12-01', '2026-12-02', { searchGaqlImpl: gaqlFake(), fxFetchImpl: failingFx, adsMock: false });
    assert.equal(r.status, 'ok');
    assert.equal(r.rows, 3);
    const rows = Object.fromEntries(db.prepare('SELECT * FROM metrics_google_entities_daily').all().map((x) => [x.level, x]));
    assert.equal(rows.campaign.entity_id, '11');
    assert.equal(rows.campaign.name, 'PMax');
    assert.equal(rows.campaign.spend, 25);
    assert.equal(rows.campaign.spend_store, 12.5);
    assert.equal(rows.campaign.platform_conv, 2);
    assert.equal(rows.campaign.platform_value, 100);
    assert.equal(rows.campaign.platform_value_store, 50);
    assert.equal(rows.campaign.currency, 'CAD');
    assert.equal(rows.adset.entity_id, '22');
    assert.equal(rows.adset.parent_id, '11');
    assert.equal(rows.ad.entity_id, '33');
    assert.equal(rows.ad.parent_id, '22');
    assert.equal(rows.ad.name, 'Ad 33');
  });

  it('snake_case rows parse identically; upsert is idempotent', async () => {
    const a = makeDb();
    const b = makeDb();
    enableGoogle(a, 'adler-bay');
    enableGoogle(b, 'adler-bay');
    await syncGoogleEntities(a, 'adler-bay', '2026-12-01', '2026-12-01', { searchGaqlImpl: gaqlFake(), fxFetchImpl: failingFx, adsMock: false });
    await syncGoogleEntities(b, 'adler-bay', '2026-12-01', '2026-12-01', { searchGaqlImpl: gaqlFake({ snake: true }), fxFetchImpl: failingFx, adsMock: false });
    const q = 'SELECT level, entity_id, parent_id, name, spend, clicks, impressions, platform_conv, platform_value FROM metrics_google_entities_daily ORDER BY level';
    assert.deepEqual(a.prepare(q).all(), b.prepare(q).all());
    await syncGoogleEntities(a, 'adler-bay', '2026-12-01', '2026-12-01', { searchGaqlImpl: gaqlFake({ mul: 2 }), fxFetchImpl: failingFx, adsMock: false });
    assert.equal(a.prepare('SELECT COUNT(*) AS n FROM metrics_google_entities_daily').get().n, 3);
    assert.equal(a.prepare("SELECT spend FROM metrics_google_entities_daily WHERE level = 'campaign'").get().spend, 50);
  });

  it('PMax (no ad groups/ads) is ok; ad_group_ad throwing keeps campaign + adset', async () => {
    let db = makeDb();
    enableGoogle(db, 'adler-bay');
    let r = await syncGoogleEntities(db, 'adler-bay', '2026-12-01', '2026-12-01', { searchGaqlImpl: gaqlFake({ emptyLower: true }), fxFetchImpl: failingFx, adsMock: false });
    assert.equal(r.status, 'ok');
    assert.ok(!r.levels.adset.error && !r.levels.ad.error);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM metrics_google_entities_daily').get().n, 1);

    db = makeDb();
    enableGoogle(db, 'adler-bay');
    r = await syncGoogleEntities(db, 'adler-bay', '2026-12-01', '2026-12-01', { searchGaqlImpl: gaqlFake({ throwAd: true }), fxFetchImpl: failingFx, adsMock: false });
    assert.equal(r.status, 'ok');
    assert.match(r.levels.ad.error, /rejected/);
    assert.deepEqual(db.prepare('SELECT level FROM metrics_google_entities_daily ORDER BY level').all().map((x) => x.level), ['adset', 'campaign']);
    assert.match(db.prepare("SELECT detail FROM metrics_sync_state WHERE job = 'google_entities'").get().detail, /ad=/);
  });

  it('purchases query failing → spend written, conv 0, warning', async () => {
    const db = makeDb();
    enableGoogle(db, 'adler-bay');
    const r = await syncGoogleEntities(db, 'adler-bay', '2026-12-01', '2026-12-01', { searchGaqlImpl: gaqlFake({ throwPurchases: true }), fxFetchImpl: failingFx, adsMock: false });
    assert.equal(r.status, 'ok');
    assert.equal(r.levels.campaign.warning, 'purchases_unavailable');
    const row = db.prepare("SELECT * FROM metrics_google_entities_daily WHERE level = 'campaign'").get();
    assert.equal(row.spend, 25);
    assert.equal(row.platform_conv, 0);
  });

  it('mock / disabled / no customer → skipped', async () => {
    const db = makeDb();
    enableGoogle(db, 'adler-bay');
    assert.equal((await syncGoogleEntities(db, 'adler-bay', '2026-12-01', '2026-12-01', { searchGaqlImpl: gaqlFake(), adsMock: true })).status, 'skipped');
    enableGoogle(db, 'adler-bay', { enabled: 0 });
    assert.equal((await syncGoogleEntities(db, 'adler-bay', '2026-12-01', '2026-12-01', { searchGaqlImpl: gaqlFake(), adsMock: false })).status, 'skipped');
    enableGoogle(db, 'adler-bay', { customer: '' });
    assert.equal((await syncGoogleEntities(db, 'adler-bay', '2026-12-01', '2026-12-01', { searchGaqlImpl: gaqlFake(), adsMock: false })).status, 'skipped');
    assert.equal((await syncGoogleEntities(db, 'no-such-store', '2026-12-01', '2026-12-01', { searchGaqlImpl: gaqlFake(), adsMock: false })).status, 'skipped');
  });
});

// ── 11: Orchestration ───────────────────────────────────────────────────────

describe('R78 A4: sync orchestration', () => {
  beforeEach(withToken);
  afterEach(restoreToken);

  it('Meta failing does not stop Google; each job reports its status', async () => {
    const db = makeDb();
    setMetaAccount(db, 'adler-bay', 'act_5');
    enableGoogle(db, 'adler-bay');
    const fetchImpl = metaTransport(() => ({ status: 400, json: { error: { message: 'meta down' } } }));
    const out = await runMetricsSyncForStore(db, 'adler-bay', {
      from: '2026-12-01', to: '2026-12-01', fetchImpl, fxFetchImpl: failingFx, searchGaqlImpl: gaqlFake(), adsMock: false,
    });
    assert.equal(out.results.meta_spend.status, 'unavailable');
    assert.equal(out.results.meta_entities.status, 'error');
    assert.equal(out.results.google_entities.status, 'ok');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM metrics_google_entities_daily').get().n, 3);
    const st = Object.fromEntries(db.prepare("SELECT job, status FROM metrics_sync_state WHERE store_slug = 'adler-bay'").all().map((r) => [r.job, r.status]));
    assert.equal(st.meta_spend, 'error');
    assert.equal(st.google_entities, 'ok');
  });

  it('listSyncStores unions PNL, Meta settings and ads accounts', () => {
    const db = makeDb();
    setMetaAccount(db, 'meta-only', 'act_1');
    enableGoogle(db, 'google-only');
    enableGoogle(db, 'google-off', { enabled: 0 });
    const s = listSyncStores(db);
    for (const slug of ['adler-house', 'adler-bay', 'meta-only', 'google-only']) assert.ok(s.includes(slug), slug);
    assert.ok(!s.includes('google-off'));
  });

  it('30-day catch-up runs once', async () => {
    const db = makeDb();
    setMetaAccount(db, 'adler-house', 'act_7');
    const fetchImpl = metaTransport(() => ({ data: [] }));
    const opts = { from: '2026-12-01', to: '2026-12-01', jobs: ['meta_spend'], fetchImpl, fxFetchImpl: failingFx };
    const first = await runMetricsSyncForStore(db, 'adler-house', opts);
    assert.equal(first.results.meta_backfill30.status, 'ok');
    assert.equal(db.prepare("SELECT status FROM metrics_sync_state WHERE store_slug = 'adler-house' AND job = 'meta_backfill30'").get().status, 'ok');
    const callsAfterFirst = fetchImpl.calls.length;
    assert.ok(callsAfterFirst > 5); // 5 chunks × (spend + 3 levels) + the window call
    const second = await runMetricsSyncForStore(db, 'adler-house', opts);
    assert.equal(second.results.meta_backfill30, undefined);
    assert.equal(fetchImpl.calls.length, callsAfterFirst + 1);
  });
});

// ── 12–14: Rollup, prune, reclassify ────────────────────────────────────────

function seedTp(db, slug, ts, { channel = 'direct', utm_campaign = '', utm_medium = '', utm_source = '', client = 'c' } = {}) {
  db.prepare(`INSERT INTO tracking_touchpoints (store_slug, client_id, ts, kind, channel, utm_source, utm_medium, utm_campaign, created_at)
              VALUES (?,?,?,'visit',?,?,?,?,'')`).run(slug, client + ts, ts, channel, utm_source, utm_medium, utm_campaign);
}
function seedEv(db, slug, ts, event, { channel = 'direct', utm_campaign = '', value = 0, id = '' } = {}) {
  db.prepare(`INSERT INTO tracking_funnel_events (store_slug, client_id, ts, event, event_id, channel, utm_campaign, value, created_at)
              VALUES (?,?,?,?,?,?,?,?,'')`).run(slug, 'c', ts, event, id || `${event}${ts}${utm_campaign}`, channel, utm_campaign, value);
}

describe('R78 E: rollup + prune', () => {
  it('buckets by store-local day (America/Los_Angeles) and is idempotent', () => {
    const db = makeDb();
    assert.equal(getStoreInfo(db, 'adler-house').timezone, 'America/Los_Angeles');
    const t = (iso) => new Date(iso).getTime();
    // 03:00 UTC on Dec 2 = Dec 1 local
    seedTp(db, 'adler-house', t('2026-12-02T03:00:00Z'), { channel: 'meta', utm_campaign: 'M1' });
    seedTp(db, 'adler-house', t('2026-12-02T04:00:00Z'), { channel: 'meta', utm_campaign: 'M1' });
    seedTp(db, 'adler-house', t('2026-12-02T20:00:00Z'), { channel: 'google', utm_campaign: 'G1' });
    seedEv(db, 'adler-house', t('2026-12-02T03:30:00Z'), 'atc', { channel: 'meta', utm_campaign: 'M1', value: 20 });
    seedEv(db, 'adler-house', t('2026-12-02T03:40:00Z'), 'ic', { channel: 'meta', utm_campaign: 'M1', value: 45.5 });
    seedEv(db, 'adler-house', t('2026-12-02T21:00:00Z'), 'atc', { channel: 'google', utm_campaign: 'G1', value: 10 });
    seedEv(db, 'adler-house', t('2026-12-05T21:00:00Z'), 'atc', { channel: 'google', utm_campaign: 'G1', value: 99 }); // outside
    const r = rollupFunnelDaily(db, 'adler-house', '2026-12-01', '2026-12-02');
    assert.deepEqual(r, { days: 2, rows: 2 });
    const q = 'SELECT date, channel, utm_campaign, sessions, atc, ic, atc_value, ic_value FROM tracking_funnel_daily ORDER BY date';
    const first = db.prepare(q).all();
    assert.deepEqual(first.map((x) => ({ ...x })), [
      { date: '2026-12-01', channel: 'meta', utm_campaign: 'M1', sessions: 2, atc: 1, ic: 1, atc_value: 20, ic_value: 45.5 },
      { date: '2026-12-02', channel: 'google', utm_campaign: 'G1', sessions: 1, atc: 1, ic: 0, atc_value: 10, ic_value: 0 },
    ]);
    rollupFunnelDaily(db, 'adler-house', '2026-12-01', '2026-12-02');
    assert.deepEqual(db.prepare(q).all(), first);
    assert.equal(db.prepare("SELECT status FROM metrics_sync_state WHERE job = 'funnel_rollup'").get().status, 'ok');
  });

  it('prune rolls up THEN deletes old rows; recent rows and attribution untouched', () => {
    const db = makeDb();
    const now = new Date('2026-12-10T12:00:00Z').getTime();
    const old = now - 130 * 86_400_000;
    const recent = now - 10 * 86_400_000;
    seedTp(db, 'adler-bay', old, { channel: 'meta' });
    seedEv(db, 'adler-bay', old, 'atc', { channel: 'meta', value: 5 });
    seedTp(db, 'adler-bay', recent);
    seedEv(db, 'adler-bay', recent, 'ic', { value: 7 });
    db.prepare("INSERT INTO tracking_order_attribution (store_slug, order_id, order_ts) VALUES ('adler-bay','o1',?)").run(old);
    const r = pruneRawFunnel(db, { now });
    assert.deepEqual(r['adler-bay'], { rolled: true, deletedTouchpoints: 1, deletedEvents: 1 });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tracking_touchpoints').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tracking_funnel_events').get().n, 1);
    const oldDay = new Date(old).toISOString().slice(0, 10);
    const daily = db.prepare('SELECT * FROM tracking_funnel_daily WHERE date = ?').get(oldDay);
    assert.equal(daily.sessions, 1);
    assert.equal(daily.atc, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tracking_order_attribution').get().n, 1);
    // Second prune: nothing old left; daily rollup retained
    pruneRawFunnel(db, { now });
    assert.equal(db.prepare('SELECT atc FROM tracking_funnel_daily WHERE date = ?').get(oldDay).atc, 1);
  });

  it('prune keeps raw rows when the rollup fails', () => {
    const db = makeDb();
    const now = new Date('2026-12-10T12:00:00Z').getTime();
    seedTp(db, 'adler-bay', now - 200 * 86_400_000);
    seedEv(db, 'adler-house', now - 200 * 86_400_000, 'atc');
    const r = pruneRawFunnel(db, {
      now,
      rollupImpl: (d, slug, f, t) => { if (slug === 'adler-bay') throw new Error('boom'); return rollupFunnelDaily(d, slug, f, t); },
    });
    assert.equal(r['adler-bay'].rolled, false);
    assert.match(r['adler-bay'].error, /boom/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tracking_touchpoints WHERE store_slug = 'adler-bay'").get().n, 1);
    assert.equal(r['adler-house'].rolled, true);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tracking_funnel_events WHERE store_slug = 'adler-house'").get().n, 0);
  });

  it('reclassifyTouchpoints fixes old direct rows once', async () => {
    const db = makeDb();
    seedTp(db, 'adler-bay', 1, { channel: 'direct', utm_medium: 'email', utm_source: 'news' });
    seedTp(db, 'adler-bay', 2, { channel: 'direct' });
    seedTp(db, 'adler-bay', 3, { channel: 'direct', utm_source: 'facebook', utm_medium: 'paid' });
    const r = await reclassifyTouchpoints(db, { batch: 2 });
    assert.deepEqual(r, { skipped: false, scanned: 3, updated: 2 });
    assert.deepEqual(db.prepare('SELECT channel FROM tracking_touchpoints ORDER BY ts').all().map((x) => x.channel), ['email', 'direct', 'meta']);
    assert.ok(db.prepare("SELECT 1 FROM metrics_backfill_state WHERE key = 'r78_touchpoint_channels'").get());
    db.prepare("UPDATE tracking_touchpoints SET channel = 'direct'").run();
    assert.equal((await reclassifyTouchpoints(db)).skipped, true);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tracking_touchpoints WHERE channel = 'direct'").get().n, 3);
  });
});

// ── Schema ──────────────────────────────────────────────────────────────────

describe('R78 schema', () => {
  it('is additive and idempotent with the exact unique indexes', () => {
    const db = makeDb();
    ensureTrackingSchema(db);
    ensureTrackingSchema(db);
    const idx = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name));
    for (const name of ['idx_funnel_events_dedup', 'idx_funnel_events_ts', 'idx_funnel_events_channel_ts', 'idx_funnel_daily_date',
      'idx_meta_entities_key', 'idx_meta_entities_lvl', 'idx_google_entities_key', 'idx_google_entities_lvl', 'idx_order_attr_ts']) {
      assert.ok(idx.has(name), name);
    }
    const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    for (const c of ['attr_campaign', 'attr_adset', 'attr_ad', 'attr_v']) assert.ok(cols('tracking_order_attribution').includes(c));
    for (const c of ['spend_store', 'store_currency', 'fx_rate']) assert.ok(cols('metrics_meta_spend_daily').includes(c));
    assert.ok(cols('metrics_sync_state').includes('rows'));
  });
});

// ── 15: Admin ───────────────────────────────────────────────────────────────

describe('R78 A5: admin routes', () => {
  async function withServer(db, fn) {
    const app = express();
    app.use(express.json());
    const router = express.Router();
    mountMetricsSyncAdmin(router, db);
    app.use(router);
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      await fn(async (method, path, body) => {
        const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, body: await res.json() };
      });
    } finally {
      server.close();
    }
  }

  it('validates input and reports status', async () => {
    const db = makeDb();
    seedTp(db, 'adler-bay', new Date('2026-12-01T12:00:00Z').getTime());
    await withServer(db, async (call) => {
      assert.equal((await call('POST', '/metrics/sync', { from: '2026-13-01', to: '2026-12-02' })).status, 400);
      assert.equal((await call('POST', '/metrics/sync', { from: '2026-12-05', to: '2026-12-01' })).status, 400);
      assert.equal((await call('POST', '/metrics/sync', { from: '2026-10-01', to: '2026-12-01' })).status, 400);
      assert.equal((await call('POST', '/metrics/sync', { jobs: ['nope'] })).status, 400);
      const ok = await call('POST', '/metrics/sync', { store: 'adler-bay', from: '2026-12-01', to: '2026-12-01', jobs: ['funnel_rollup'] });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.results[0].results.funnel_rollup.status, 'ok');
      const st = await call('GET', '/metrics/sync-status?store=adler-bay');
      assert.equal(st.status, 200);
      assert.equal(st.body.tables.tracking_funnel_daily.count, 1);
      assert.equal(st.body.tables.metrics_meta_spend_daily.count, 0);
      assert.ok(st.body.state.some((r) => r.job === 'funnel_rollup'));
      const all = await call('GET', '/metrics/sync-status');
      assert.equal(all.status, 200);
      assert.equal(all.body.store, null);
    });
  });
});
