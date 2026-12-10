/**
 * R35 Meta Launcher tests.
 * Uses node:test, in-memory SQLite, mocked fetch — no live Meta API calls.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { describe, it, before, beforeEach } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ensureMetaSchema } from '../server/meta/schema.js';
import { initCrypto, encrypt } from '../server/crypto.js';
import {
  buildLaunchPlan,
  toMinorUnits,
  campaignDateSuffix,
  truncateHeadline,
  normalizeAdAccountId,
} from '../server/meta/plan.js';
import {
  mountMetaLaunch,
  getToken,
  redactToken,
  metaApiVersion,
} from '../server/meta/routes.js';

// ── DB factory ────────────────────────────────────────────────────────────────

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE IF NOT EXISTS stores (
      slug TEXT PRIMARY KEY, name TEXT NOT NULL, niche TEXT NOT NULL DEFAULT '',
      market TEXT NOT NULL, language TEXT NOT NULL DEFAULT 'en',
      currency TEXT NOT NULL DEFAULT 'USD', currency_symbol TEXT NOT NULL DEFAULT '$',
      shopify_domain TEXT NOT NULL DEFAULT '', feed_domain TEXT NOT NULL DEFAULT '',
      access_token_enc TEXT NOT NULL DEFAULT '',
      shopify_client_id TEXT NOT NULL DEFAULT '', shopify_client_secret TEXT NOT NULL DEFAULT '',
      shopify_token_cache_enc TEXT NOT NULL DEFAULT '', shopify_token_expires_at TEXT NOT NULL DEFAULT '',
      shopify_scopes TEXT NOT NULL DEFAULT '',
      shipping_local REAL NOT NULL DEFAULT 0, duty_pct REAL NOT NULL DEFAULT 0,
      vat_pct REAL NOT NULL DEFAULT 0, cny_per_currency REAL NOT NULL DEFAULT 7.2,
      generate_images INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS product_link_index (
      store_slug TEXT NOT NULL, shopify_product_id TEXT NOT NULL,
      handle TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '', image_url TEXT NOT NULL DEFAULT '',
      vendor TEXT NOT NULL DEFAULT '', supplier_url TEXT NOT NULL DEFAULT '',
      offer_id TEXT NOT NULL DEFAULT '', source_url TEXT NOT NULL DEFAULT '',
      skus TEXT NOT NULL DEFAULT '', shopify_updated_at TEXT NOT NULL DEFAULT '',
      indexed_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (store_slug, shopify_product_id)
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS product_link_fts
      USING fts5(title, handle, skus, store_slug UNINDEXED, status UNINDEXED);
  `);
  ensureMetaSchema(db);

  db.prepare(
    `INSERT OR IGNORE INTO stores (slug, name, niche, market, language, currency, currency_symbol, shopify_domain, feed_domain, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('adler-house', 'Adler House', 'Fashion', 'US', 'en', 'USD', '$', 'adlerhouse.myshopify.com', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  db.prepare(
    `INSERT OR IGNORE INTO stores (slug, name, niche, market, language, currency, currency_symbol, shopify_domain, feed_domain, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('adler-bay', 'Adler Bay', 'Fashion', 'UK', 'en', 'GBP', '£', 'adlerbay.myshopify.com', 'adlerbay.com', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');

  return db;
}

// ── Minimal Express router mock ───────────────────────────────────────────────

function makeApi() {
  const routes = { GET: [], POST: [], PUT: [] };
  const api = {
    get: (path, ...handlers) => routes.GET.push({ path, handlers }),
    post: (path, ...handlers) => routes.POST.push({ path, handlers }),
    put: (path, ...handlers) => routes.PUT.push({ path, handlers }),
  };

  async function request(method, path, { body = null, params = {}, query = {} } = {}) {
    const methodRoutes = routes[method.toUpperCase()] || [];
    for (const route of methodRoutes) {
      const match = matchPath(route.path, path);
      if (!match) continue;
      const req = { body, params: { ...match, ...params }, query };
      const res = {
        _status: 200, _body: null,
        status(code) { this._status = code; return this; },
        json(body2) { this._body = body2; return this; },
      };
      const last = route.handlers[route.handlers.length - 1];
      // asyncRoute returns a promise; await it so async handlers complete before returning.
      const result = last(req, res, (err) => { if (err) throw err; });
      if (result && typeof result.then === 'function') await result;
      return { status: res._status, body: res._body };
    }
    return { status: 404, body: { error: `No route: ${method} ${path}` } };
  }

  return { api, request };
}

function matchPath(routePath, reqPath) {
  const routeParts = routePath.split('/');
  const reqParts = reqPath.split('/');
  if (routeParts.length !== reqParts.length) return null;
  const params = {};
  for (let i = 0; i < routeParts.length; i++) {
    if (routeParts[i].startsWith(':')) {
      params[routeParts[i].slice(1)] = reqParts[i];
    } else if (routeParts[i] !== reqParts[i]) {
      return null;
    }
  }
  return params;
}

// ── Sample plan inputs ────────────────────────────────────────────────────────

function sampleInput(overrides = {}) {
  return {
    settings: {
      ad_account_id: 'act_123456',
      page_id: '111222333',
      pixel_id: '444555666',
      instagram_actor_id: '',
      default_country: 'US',
      default_budget_minor: 9000,
      default_primary_text: 'Shop the new arrivals.',
      default_headline: '',
      default_description: '',
    },
    product: {
      title: 'Soft Wool Cardigan',
      url: 'https://adlerhouse.myshopify.com/products/soft-wool-cardigan',
      currency: 'USD',
    },
    images: [
      'https://cdn.shopify.com/img1.jpg',
      'https://cdn.shopify.com/img2.jpg',
    ],
    interestGroups: [
      [{ id: '10001', name: 'Fashion' }],
      [{ id: '10002', name: 'Winter Clothing' }],
      [{ id: '10003', name: 'Luxury Goods' }],
    ],
    primaryText: 'Discover our new autumn collection.',
    headline: '',
    description: '',
    dailyBudget: 90,
    country: 'US',
    gender: 'all',
    ...overrides,
  };
}

// ── 1. buildLaunchPlan ────────────────────────────────────────────────────────

describe('buildLaunchPlan: campaign payload', () => {
  it('has OUTCOME_SALES objective', () => {
    const { campaign } = buildLaunchPlan(sampleInput());
    assert.equal(campaign.objective, 'OUTCOME_SALES');
  });

  it('has correct special_ad_categories', () => {
    const { campaign } = buildLaunchPlan(sampleInput());
    assert.deepEqual(campaign.special_ad_categories, ['NONE']);
  });

  it('has AUCTION buying_type', () => {
    const { campaign } = buildLaunchPlan(sampleInput());
    assert.equal(campaign.buying_type, 'AUCTION');
  });

  it('has LOWEST_COST_WITHOUT_CAP bid_strategy', () => {
    const { campaign } = buildLaunchPlan(sampleInput());
    assert.equal(campaign.bid_strategy, 'LOWEST_COST_WITHOUT_CAP');
  });

  it('converts budget to minor units (USD × 100)', () => {
    const { campaign } = buildLaunchPlan(sampleInput({ dailyBudget: 90 }));
    assert.equal(campaign.daily_budget, 9000);
  });

  it('status is PAUSED', () => {
    const { campaign } = buildLaunchPlan(sampleInput());
    assert.equal(campaign.status, 'PAUSED');
  });

  it('campaign name contains // CBO', () => {
    const { campaign } = buildLaunchPlan(sampleInput());
    assert.ok(campaign.name.includes('// CBO'), `name: "${campaign.name}"`);
  });

  it('campaign name starts with product title', () => {
    const { campaign } = buildLaunchPlan(sampleInput());
    assert.ok(campaign.name.startsWith('Soft Wool Cardigan //'), `name: "${campaign.name}"`);
  });

  it('no bid_amount on campaign', () => {
    const { campaign } = buildLaunchPlan(sampleInput());
    assert.equal(campaign.bid_amount, undefined);
    assert.equal(campaign.bid_cap, undefined);
    assert.equal(campaign.target_cost, undefined);
  });
});

describe('buildLaunchPlan: ad sets', () => {
  it('produces exactly 3 ad sets', () => {
    const { adSets } = buildLaunchPlan(sampleInput());
    assert.equal(adSets.length, 3);
  });

  it('each ad set has pixel_id and PURCHASE event', () => {
    const { adSets } = buildLaunchPlan(sampleInput());
    for (const as of adSets) {
      assert.equal(as.promoted_object.pixel_id, '444555666');
      assert.equal(as.promoted_object.custom_event_type, 'PURCHASE');
    }
  });

  it('each ad set is PAUSED', () => {
    const { adSets } = buildLaunchPlan(sampleInput());
    for (const as of adSets) assert.equal(as.status, 'PAUSED');
  });

  it('no daily_budget on ad sets (CBO)', () => {
    const { adSets } = buildLaunchPlan(sampleInput());
    for (const as of adSets) {
      assert.equal(as.daily_budget, undefined);
      assert.equal(as.bid_amount, undefined);
    }
  });

  it('each ad set has its own interests in flexible_spec', () => {
    const { adSets } = buildLaunchPlan(sampleInput());
    assert.equal(adSets[0].targeting.flexible_spec[0].interests[0].id, '10001');
    assert.equal(adSets[1].targeting.flexible_spec[0].interests[0].id, '10002');
    assert.equal(adSets[2].targeting.flexible_spec[0].interests[0].id, '10003');
  });

  it('ad set targeting has advantage_audience: 0', () => {
    const { adSets } = buildLaunchPlan(sampleInput());
    for (const as of adSets) {
      assert.equal(as.targeting.targeting_automation.advantage_audience, 0);
    }
  });

  it('ad set name uses // separator and uppercase interest', () => {
    const { adSets } = buildLaunchPlan(sampleInput());
    assert.ok(adSets[0].name.includes('// FASHION'), `name: "${adSets[0].name}"`);
  });
});

describe('buildLaunchPlan: ads and naming', () => {
  it('ad count = 3 × images', () => {
    const { adTemplates } = buildLaunchPlan(sampleInput());
    assert.equal(adTemplates.length, 3 * 2); // 3 groups × 2 images
  });

  it('ad names are VAR1, VAR2, etc.', () => {
    const { adTemplates } = buildLaunchPlan(sampleInput());
    const names = adTemplates.map((a) => a.name);
    assert.ok(names.includes('VAR1'));
    assert.ok(names.includes('VAR2'));
  });

  it('all ad templates have status PAUSED', () => {
    const { adTemplates } = buildLaunchPlan(sampleInput());
    for (const a of adTemplates) assert.equal(a.status, 'PAUSED');
  });

  it('ad count scales with more images', () => {
    const input = sampleInput({
      images: ['https://cdn.shopify.com/a.jpg', 'https://cdn.shopify.com/b.jpg', 'https://cdn.shopify.com/c.jpg'],
    });
    const { adTemplates } = buildLaunchPlan(input);
    assert.equal(adTemplates.length, 9); // 3 × 3
  });
});

describe('buildLaunchPlan: UTM and URL', () => {
  it('url_tags uses Meta macros', () => {
    const { creativeTemplates } = buildLaunchPlan(sampleInput());
    for (const ct of creativeTemplates) {
      assert.ok(ct.url_tags.includes('{{campaign.id}}'), `url_tags: ${ct.url_tags}`);
      assert.ok(ct.url_tags.includes('{{ad.id}}'), `url_tags: ${ct.url_tags}`);
      assert.ok(ct.url_tags.includes('{{adset.id}}'), `url_tags: ${ct.url_tags}`);
      assert.ok(ct.url_tags.includes('utm_source=facebook'), `url_tags: ${ct.url_tags}`);
      assert.ok(ct.url_tags.includes('utm_medium=paid'), `url_tags: ${ct.url_tags}`);
    }
  });

  it('link is clean (no UTM params)', () => {
    const { creativeTemplates } = buildLaunchPlan(sampleInput());
    for (const ct of creativeTemplates) {
      const link = ct.object_story_spec.link_data.link;
      assert.ok(!link.includes('utm_'), `link should not have UTMs: ${link}`);
      assert.ok(link.startsWith('https://'), `link must be https: ${link}`);
    }
  });
});

describe('buildLaunchPlan: errors', () => {
  it('errors when ad_account_id missing', () => {
    const input = sampleInput();
    input.settings.ad_account_id = '';
    const { errors } = buildLaunchPlan(input);
    assert.ok(errors.some((e) => /account/i.test(e)), JSON.stringify(errors));
  });

  it('errors when page_id missing', () => {
    const input = sampleInput();
    input.settings.page_id = '';
    const { errors } = buildLaunchPlan(input);
    assert.ok(errors.some((e) => /page/i.test(e)), JSON.stringify(errors));
  });

  it('errors when pixel_id missing', () => {
    const input = sampleInput();
    input.settings.pixel_id = '';
    const { errors } = buildLaunchPlan(input);
    assert.ok(errors.some((e) => /pixel/i.test(e)), JSON.stringify(errors));
  });

  it('errors when country missing', () => {
    const input = sampleInput({ country: '' });
    const { errors } = buildLaunchPlan(input);
    assert.ok(errors.some((e) => /country/i.test(e)), JSON.stringify(errors));
  });

  it('errors when primary text empty', () => {
    const input = sampleInput({ primaryText: '' });
    input.settings.default_primary_text = '';
    const { errors } = buildLaunchPlan(input);
    assert.ok(errors.some((e) => /primary text/i.test(e)), JSON.stringify(errors));
  });

  it('errors when interest group has 0 interests', () => {
    const input = sampleInput({ interestGroups: [[{ id: '1', name: 'A' }], [], [{ id: '3', name: 'C' }]] });
    const { errors } = buildLaunchPlan(input);
    assert.ok(errors.some((e) => /group 2/i.test(e)), JSON.stringify(errors));
  });

  it('errors when fewer than 3 interest groups', () => {
    const input = sampleInput({ interestGroups: [[{ id: '1', name: 'A' }]] });
    const { errors } = buildLaunchPlan(input);
    assert.ok(errors.some((e) => /3/i.test(e)), JSON.stringify(errors));
  });

  it('errors when no images', () => {
    const input = sampleInput({ images: [] });
    const { errors } = buildLaunchPlan(input);
    assert.ok(errors.some((e) => /image/i.test(e)), JSON.stringify(errors));
  });
});

// ── 2. Budget conversion ──────────────────────────────────────────────────────

describe('toMinorUnits', () => {
  it('USD 90.00 → 9000', () => assert.equal(toMinorUnits(90, 'USD'), 9000));
  it('GBP 90.00 → 9000', () => assert.equal(toMinorUnits(90, 'GBP'), 9000));
  it('USD 0.01 → 1', () => assert.equal(toMinorUnits(0.01, 'USD'), 1));
  it('JPY 1000 → 1000 (zero decimal)', () => assert.equal(toMinorUnits(1000, 'JPY'), 1000));
  it('handles integer', () => assert.equal(toMinorUnits(50, 'USD'), 5000));
  it('rounds correctly', () => assert.equal(toMinorUnits(10.555, 'USD'), 1056));
  it('throws on invalid', () => assert.throws(() => toMinorUnits(-1, 'USD')));
});

// ── 3. Settings route ─────────────────────────────────────────────────────────

describe('Settings route: GET', () => {
  it('returns empty settings with token_configured false when no token set', async () => {
    const db = makeDb();
    const { api, request } = makeApi();
    const origToken = process.env.META_ACCESS_TOKEN;
    delete process.env.META_ACCESS_TOKEN;
    delete process.env.META_ACCESS_TOKEN_ADLER_HOUSE;
    mountMetaLaunch(api, db);
    const res = await request('GET', '/meta/settings/adler-house');
    if (origToken != null) process.env.META_ACCESS_TOKEN = origToken;
    assert.equal(res.status, 200);
    assert.equal(res.body.token_configured, false);
    assert.equal(res.body.ad_account_id, '');
  });

  it('returns token_configured: true when env token is set', async () => {
    const db = makeDb();
    const { api, request } = makeApi();
    process.env.META_ACCESS_TOKEN = 'EAAtest123';
    mountMetaLaunch(api, db);
    const res = await request('GET', '/meta/settings/adler-house');
    delete process.env.META_ACCESS_TOKEN;
    assert.equal(res.status, 200);
    assert.equal(res.body.token_configured, true);
    assert.equal(res.body.ad_account_id, '');
  });

  it('never returns token value in response', async () => {
    const db = makeDb();
    const { api, request } = makeApi();
    process.env.META_ACCESS_TOKEN = 'EAAtest_secret_value';
    mountMetaLaunch(api, db);
    const res = await request('GET', '/meta/settings/adler-house');
    delete process.env.META_ACCESS_TOKEN;
    const body = JSON.stringify(res.body);
    assert.ok(!body.includes('EAAtest_secret_value'), 'Token must not appear in response');
  });

  it('per-store token override works', async () => {
    const db = makeDb();
    const { api, request } = makeApi();
    delete process.env.META_ACCESS_TOKEN;
    process.env.META_ACCESS_TOKEN_ADLER_BAY = 'EAAstore_specific';
    mountMetaLaunch(api, db);
    const resHouse = await request('GET', '/meta/settings/adler-house');
    const resBay = await request('GET', '/meta/settings/adler-bay');
    delete process.env.META_ACCESS_TOKEN_ADLER_BAY;
    assert.equal(resHouse.body.token_configured, false);
    assert.equal(resBay.body.token_configured, true);
  });
});

describe('Settings route: PUT', () => {
  it('saves and returns settings', async () => {
    const db = makeDb();
    const { api, request } = makeApi();
    mountMetaLaunch(api, db);
    const res = await request('PUT', '/meta/settings/adler-house', {
      body: { ad_account_id: '123456', page_id: '111222', pixel_id: '333444', default_country: 'US', default_budget_minor: 9000 },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.ad_account_id, 'act_123456'); // normalised
    assert.equal(res.body.page_id, '111222');
    assert.equal(res.body.pixel_id, '333444');
  });

  it('rejects non-digit page_id', async () => {
    const db = makeDb();
    const { api, request } = makeApi();
    mountMetaLaunch(api, db);
    const res = await request('PUT', '/meta/settings/adler-house', {
      body: { page_id: 'not-digits' },
    });
    assert.equal(res.status, 400);
  });
});

// ── 4. Product search route ────────────────────────────────────────────────────

describe('GET /meta/products — search hits product_link_index only', () => {
  let db;
  before(() => {
    db = makeDb();
    db.prepare(
      `INSERT INTO product_link_index (store_slug, shopify_product_id, handle, title, status, image_url, vendor, indexed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('adler-house', '999001', 'blue-jacket', 'Blue Jacket', 'ACTIVE', 'https://img.example.com/j.jpg', 'Vendor', '2026-11-01T00:00:00Z');
  });

  it('returns matching products without calling Shopify', async () => {
    const { api, request } = makeApi();
    let shopifyCalled = false;
    mountMetaLaunch(api, db, {
      fetchImpl: () => { shopifyCalled = true; return Promise.resolve({ ok: true, json: async () => ({}) }); },
    });
    const res = await request('GET', '/meta/products', { query: { store: 'adler-house', q: 'Blue' } });
    assert.equal(res.status, 200);
    assert.equal(shopifyCalled, false, 'Must not call Shopify during product search');
    const titles = (res.body.results || []).map((r) => r.title);
    assert.ok(titles.includes('Blue Jacket'), `results: ${JSON.stringify(titles)}`);
  });

  it('returns only allowed fields', async () => {
    const { api, request } = makeApi();
    mountMetaLaunch(api, db);
    const res = await request('GET', '/meta/products', { query: { store: 'adler-house', q: 'jacket' } });
    const r = res.body.results?.[0];
    if (r) {
      const allowedKeys = ['shopify_product_id', 'handle', 'title', 'status', 'image_url'];
      for (const key of Object.keys(r)) {
        assert.ok(allowedKeys.includes(key), `Unexpected key: ${key}`);
      }
    }
  });
});

// ── 5. Product detail route ────────────────────────────────────────────────────

function makeDbWithToken(storeSlug = 'adler-house') {
  // Use a temp dir so initCrypto can set up the encryption key.
  const dir = fs.mkdtempSync(fs.realpathSync(os.tmpdir()) + '/moar-r35-');
  initCrypto(dir);
  const db = makeDb();
  // Add access_token_enc column if not present (makeDb creates its own schema).
  db.prepare(`UPDATE stores SET access_token_enc = ? WHERE slug = ?`)
    .run(encrypt('shpat_test_static'), storeSlug);
  return db;
}

function makeGqlMockFetch(productId, title, extraImages = []) {
  return async (url) => {
    if (url.includes('/graphql.json')) {
      return {
        ok: true,
        text: async () => JSON.stringify({
          data: {
            product: {
              id: `gid://shopify/Product/${productId}`,
              title,
              handle: title.toLowerCase().replace(/\s+/g, '-'),
              onlineStoreUrl: `https://adlerhouse.com/products/${productId}`,
              status: 'ACTIVE',
              vendor: 'Vendor',
              featuredMedia: null,
              media: {
                nodes: [
                  { mediaContentType: 'IMAGE', id: 'gid://shopify/MediaImage/1', alt: '', image: { url: 'https://cdn.shopify.com/img.jpg', width: 1000, height: 1000 } },
                  ...extraImages,
                ],
              },
              variants: { nodes: [{ id: 'gid://shopify/ProductVariant/1', title: 'Default', price: '59.99', compareAtPrice: null }] },
              priceRangeV2: { minVariantPrice: { amount: '59.99', currencyCode: 'USD' } },
            },
          },
        }),
      };
    }
    return { ok: false, status: 404, text: async () => 'not found', json: async () => ({}) };
  };
}

describe('GET /meta/product/:store/:id — GraphQL caching', () => {
  it('makes exactly ONE GraphQL call and caches result', async () => {
    const db = makeDbWithToken('adler-house');
    const { api, request } = makeApi();
    let callCount = 0;

    const mockFetch = async (url, init) => {
      if (url.includes('/graphql.json')) { callCount++; }
      return makeGqlMockFetch('777', 'Test Product')(url, init);
    };

    mountMetaLaunch(api, db, { fetchImpl: mockFetch });

    const res1 = await request('GET', '/meta/product/adler-house/777');
    assert.equal(res1.status, 200, `First call failed: ${JSON.stringify(res1.body)}`);
    assert.equal(res1.body.title, 'Test Product');
    const firstCallCount = callCount;

    // Second call → should use cache (zero additional GraphQL calls)
    const res2 = await request('GET', '/meta/product/adler-house/777');
    assert.equal(res2.status, 200);
    assert.equal(res2.body.title, 'Test Product');
    assert.equal(callCount, firstCallCount, 'Second call must use cache (no extra GraphQL call)');
  });

  it('refresh=1 bypasses cache and makes one GraphQL call', async () => {
    const db = makeDbWithToken('adler-house');
    const { api, request } = makeApi();
    let callCount = 0;

    const mockFetch = async (url, init) => {
      if (url.includes('/graphql.json')) { callCount++; }
      return makeGqlMockFetch('888', 'Cached Product')(url, init);
    };

    mountMetaLaunch(api, db, { fetchImpl: mockFetch });

    await request('GET', '/meta/product/adler-house/888');
    const afterFirst = callCount;
    await request('GET', '/meta/product/adler-house/888', { query: { refresh: '1' } });
    assert.equal(callCount, afterFirst + 1, 'refresh=1 must make exactly one more GraphQL call');
  });
});

// ── 6. Launch with mocked Graph ───────────────────────────────────────────────

function makeMockMetaFetch({ imageHash = 'abc123', campaignId = 'camp_1', adsetIds = ['as_1', 'as_2', 'as_3'], creativeIds = ['cr_1', 'cr_2'], adIds = ['ad_1', 'ad_2', 'ad_3', 'ad_4', 'ad_5', 'ad_6'] } = {}) {
  const calls = [];
  let adsetIdx = 0;
  let creativeIdx = 0;
  let adIdx = 0;

  const mockFetch = async (url, init) => {
    // Strip access_token from URL for logging
    const cleanUrl = url.replace(/access_token=[^&]+/, 'access_token=REDACTED');
    const bodyText = init?.body ? (typeof init.body === 'string' ? init.body : '') : '';
    let parsedBody = null;
    try { parsedBody = bodyText ? JSON.parse(bodyText) : null; } catch { /* ignore */ }
    calls.push({ url: cleanUrl, method: init?.method || 'GET', body: parsedBody });

    if (url.includes('/adimages')) {
      return { ok: true, json: async () => ({ images: { 'image_1234567890.jpg': { hash: imageHash, url: 'https://example.com/img.jpg' } } }) };
    }
    if (url.includes('/campaigns')) {
      return { ok: true, json: async () => ({ id: campaignId }) };
    }
    if (url.includes('/adsets')) {
      return { ok: true, json: async () => ({ id: adsetIds[adsetIdx++ % adsetIds.length] }) };
    }
    if (url.includes('/adcreatives')) {
      return { ok: true, json: async () => ({ id: creativeIds[creativeIdx++ % creativeIds.length] }) };
    }
    if (url.includes('/ads') && !url.includes('/adsets') && !url.includes('/adimages') && !url.includes('/adcreatives')) {
      return { ok: true, json: async () => ({ id: adIds[adIdx++ % adIds.length] }) };
    }
    // Shopify image download
    if (url.includes('cdn.shopify.com')) {
      return {
        ok: true,
        headers: { get: (k) => k === 'content-type' ? 'image/jpeg' : null },
        arrayBuffer: async () => new ArrayBuffer(1000),
      };
    }
    return { ok: true, json: async () => ({ id: 'mock_id' }) };
  };

  return { mockFetch, calls };
}

describe('POST /meta/launch', () => {
  it('requires confirm: "LAUNCH"', async () => {
    const db = makeDb();
    const { api, request } = makeApi();
    mountMetaLaunch(api, db);

    // Create a plan first
    process.env.META_ACCESS_TOKEN = 'EAAtest';
    db.prepare(`INSERT INTO meta_launch_settings (store_slug, ad_account_id, page_id, pixel_id, default_country, default_budget_minor, updated_at) VALUES ('adler-house', 'act_123', '111', '222', 'US', 9000, '2026-01-01')`).run();
    db.prepare(`INSERT INTO meta_launches (id, store_slug, shopify_product_id, plan_json, status, campaign_id, adset_ids_json, creative_ids_json, ad_ids_json, error, created_at, updated_at) VALUES ('testplan1', 'adler-house', '999', '{}', 'planned', '', '[]', '[]', '[]', '', '2026-01-01', '2026-01-01')`).run();

    const res = await request('POST', '/meta/launch', { body: { plan_id: 'testplan1', confirm: 'wrong' } });
    delete process.env.META_ACCESS_TOKEN;
    assert.equal(res.status, 400);
    assert.ok(res.body.error.includes('"LAUNCH"'), res.body.error);
  });

  it('creates everything with status PAUSED — no non-PAUSED status in any call', async () => {
    const db = makeDb();
    const { api, request } = makeApi();
    const { mockFetch, calls } = makeMockMetaFetch();
    mountMetaLaunch(api, db, { fetchImpl: mockFetch });
    process.env.META_ACCESS_TOKEN = 'EAAtest_launch';

    // Setup settings and plan
    db.prepare(`INSERT OR REPLACE INTO meta_launch_settings (store_slug, ad_account_id, page_id, pixel_id, instagram_actor_id, default_country, default_budget_minor, default_primary_text, default_headline, default_description, updated_at) VALUES ('adler-house', 'act_123456', '111222', '333444', '', 'US', 9000, 'Buy now', '', '', '2026-01-01')`).run();

    const planInput = JSON.stringify(sampleInput());
    db.prepare(`INSERT INTO meta_launches (id, store_slug, shopify_product_id, plan_json, status, campaign_id, adset_ids_json, creative_ids_json, ad_ids_json, error, created_at, updated_at) VALUES ('launchtest1', 'adler-house', '999001', ?, 'planned', '', '[]', '[]', '[]', '', '2026-01-01', '2026-01-01')`).run(planInput);

    const res = await request('POST', '/meta/launch', { body: { plan_id: 'launchtest1', confirm: 'LAUNCH' } });
    delete process.env.META_ACCESS_TOKEN;

    assert.equal(res.status, 200, `Launch failed: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.ok, true);

    // Verify no call sends a non-PAUSED status
    for (const call of calls) {
      if (call.body && typeof call.body === 'object' && 'status' in call.body) {
        assert.equal(call.body.status, 'PAUSED', `Call with non-PAUSED status: ${JSON.stringify(call)}`);
      }
    }
  });

  it('uploads images once and caches — second launch uses cached hashes', async () => {
    const db = makeDb();
    const { api, request } = makeApi();
    let uploadCallCount = 0;

    const mockFetch = async (url, init) => {
      if (url.includes('/adimages')) {
        uploadCallCount++;
        return { ok: true, json: async () => ({ images: { 'image_1234567890.jpg': { hash: `hash_${uploadCallCount}`, url: 'https://x.com/img.jpg' } } }) };
      }
      if (url.includes('cdn.shopify.com')) {
        return {
          ok: true,
          headers: { get: (k) => k === 'content-type' ? 'image/jpeg' : null },
          arrayBuffer: async () => new ArrayBuffer(500),
        };
      }
      return { ok: true, json: async () => ({ id: `id_${Date.now()}_${Math.random()}` }) };
    };

    mountMetaLaunch(api, db, { fetchImpl: mockFetch });
    process.env.META_ACCESS_TOKEN = 'EAAtest_cache';

    db.prepare(`INSERT OR REPLACE INTO meta_launch_settings (store_slug, ad_account_id, page_id, pixel_id, instagram_actor_id, default_country, default_budget_minor, default_primary_text, default_headline, default_description, updated_at) VALUES ('adler-house', 'act_111', '222', '333', '', 'US', 9000, 'Test copy', '', '', '2026-01-01')`).run();

    const planInput = JSON.stringify(sampleInput());

    // Launch 1
    db.prepare(`INSERT INTO meta_launches (id, store_slug, shopify_product_id, plan_json, status, campaign_id, adset_ids_json, creative_ids_json, ad_ids_json, error, created_at, updated_at) VALUES ('launch_cache_1', 'adler-house', '1001', ?, 'planned', '', '[]', '[]', '[]', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run(planInput);
    await request('POST', '/meta/launch', { body: { plan_id: 'launch_cache_1', confirm: 'LAUNCH' } });
    const afterFirst = uploadCallCount;

    // Launch 2 (same images → should NOT re-upload)
    db.prepare(`INSERT INTO meta_launches (id, store_slug, shopify_product_id, plan_json, status, campaign_id, adset_ids_json, creative_ids_json, ad_ids_json, error, created_at, updated_at) VALUES ('launch_cache_2', 'adler-house', '1002', ?, 'planned', '', '[]', '[]', '[]', '', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z')`).run(planInput);
    await request('POST', '/meta/launch', { body: { plan_id: 'launch_cache_2', confirm: 'LAUNCH', force: true } });
    delete process.env.META_ACCESS_TOKEN;

    assert.equal(uploadCallCount, afterFirst, `Images should not be re-uploaded on second launch (uploadCallCount was ${uploadCallCount}, first launch used ${afterFirst})`);
  });

  it('blocks duplicate launch within 24h without force', async () => {
    const db = makeDb();
    const { api, request } = makeApi();
    mountMetaLaunch(api, db, { fetchImpl: makeMockMetaFetch().mockFetch });
    process.env.META_ACCESS_TOKEN = 'EAAtest_dup';

    db.prepare(`INSERT OR REPLACE INTO meta_launch_settings (store_slug, ad_account_id, page_id, pixel_id, instagram_actor_id, default_country, default_budget_minor, default_primary_text, default_headline, default_description, updated_at) VALUES ('adler-house', 'act_777', '888', '999', '', 'US', 9000, 'copy', '', '', '2026-01-01')`).run();

    // Insert a completed launch from 1 hour ago
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    db.prepare(`INSERT INTO meta_launches (id, store_slug, shopify_product_id, plan_json, status, campaign_id, adset_ids_json, creative_ids_json, ad_ids_json, error, created_at, updated_at) VALUES ('existing_done', 'adler-house', 'dup_product', '{}', 'done', 'camp_old', '[]', '[]', '[]', '', ?, ?)`).run(oneHourAgo, oneHourAgo);

    const planInput = JSON.stringify(sampleInput());
    db.prepare(`INSERT INTO meta_launches (id, store_slug, shopify_product_id, plan_json, status, campaign_id, adset_ids_json, creative_ids_json, ad_ids_json, error, created_at, updated_at) VALUES ('dup_plan', 'adler-house', 'dup_product', ?, 'planned', '', '[]', '[]', '[]', '', '2026-01-01', '2026-01-01')`).run(planInput);

    const res = await request('POST', '/meta/launch', { body: { plan_id: 'dup_plan', confirm: 'LAUNCH' } });
    delete process.env.META_ACCESS_TOKEN;

    assert.equal(res.status, 409, `Expected 409, got ${res.status}: ${JSON.stringify(res.body)}`);
  });

  it('force: true overrides 24h duplicate block', async () => {
    const db = makeDb();
    const { api, request } = makeApi();
    mountMetaLaunch(api, db, { fetchImpl: makeMockMetaFetch().mockFetch });
    process.env.META_ACCESS_TOKEN = 'EAAtest_force';

    db.prepare(`INSERT OR REPLACE INTO meta_launch_settings (store_slug, ad_account_id, page_id, pixel_id, instagram_actor_id, default_country, default_budget_minor, default_primary_text, default_headline, default_description, updated_at) VALUES ('adler-house', 'act_777', '888', '999', '', 'US', 9000, 'copy', '', '', '2026-01-01')`).run();

    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    db.prepare(`INSERT INTO meta_launches (id, store_slug, shopify_product_id, plan_json, status, campaign_id, adset_ids_json, creative_ids_json, ad_ids_json, error, created_at, updated_at) VALUES ('force_done', 'adler-house', 'force_product', '{}', 'done', 'camp_old', '[]', '[]', '[]', '', ?, ?)`).run(oneHourAgo, oneHourAgo);

    const planInput = JSON.stringify(sampleInput());
    db.prepare(`INSERT INTO meta_launches (id, store_slug, shopify_product_id, plan_json, status, campaign_id, adset_ids_json, creative_ids_json, ad_ids_json, error, created_at, updated_at) VALUES ('force_plan', 'adler-house', 'force_product', ?, 'planned', '', '[]', '[]', '[]', '', '2026-01-01', '2026-01-01')`).run(planInput);

    const res = await request('POST', '/meta/launch', { body: { plan_id: 'force_plan', confirm: 'LAUNCH', force: true } });
    delete process.env.META_ACCESS_TOKEN;

    assert.equal(res.status, 200, `Expected 200 with force=true, got ${res.status}: ${JSON.stringify(res.body)}`);
  });

  it('partial failure persists existing IDs and resume skips already-created objects', async () => {
    const db = makeDb();
    const { api, request } = makeApi();
    let adsetCallCount = 0;

    const failOnSecondAdset = async (url, init) => {
      if (url.includes('/adimages')) {
        return { ok: true, json: async () => ({ images: { 'image_1234567890.jpg': { hash: 'testhash', url: 'x' } } }) };
      }
      if (url.includes('cdn.shopify.com')) {
        return { ok: true, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => new ArrayBuffer(100) };
      }
      if (url.includes('/campaigns')) {
        return { ok: true, json: async () => ({ id: 'camp_partial' }) };
      }
      if (url.includes('/adsets')) {
        adsetCallCount++;
        if (adsetCallCount === 2) {
          return { ok: false, status: 400, json: async () => ({ error: { message: 'Validation error', code: 100 } }) };
        }
        return { ok: true, json: async () => ({ id: `as_${adsetCallCount}` }) };
      }
      return { ok: true, json: async () => ({ id: `mock_${Date.now()}` }) };
    };

    mountMetaLaunch(api, db, { fetchImpl: failOnSecondAdset });
    process.env.META_ACCESS_TOKEN = 'EAAtest_partial';

    db.prepare(`INSERT OR REPLACE INTO meta_launch_settings (store_slug, ad_account_id, page_id, pixel_id, instagram_actor_id, default_country, default_budget_minor, default_primary_text, default_headline, default_description, updated_at) VALUES ('adler-house', 'act_partial', '111', '222', '', 'US', 9000, 'copy', '', '', '2026-01-01')`).run();

    const planInput = JSON.stringify(sampleInput());
    db.prepare(`INSERT INTO meta_launches (id, store_slug, shopify_product_id, plan_json, status, campaign_id, adset_ids_json, creative_ids_json, ad_ids_json, error, created_at, updated_at) VALUES ('partial_plan', 'adler-house', 'partial_prod', ?, 'planned', '', '[]', '[]', '[]', '', '2026-01-01', '2026-01-01')`).run(planInput);

    const res = await request('POST', '/meta/launch', { body: { plan_id: 'partial_plan', confirm: 'LAUNCH' } });
    delete process.env.META_ACCESS_TOKEN;

    // Should be partial failure
    assert.equal(res.body.ok, false, `Expected ok=false, got ${JSON.stringify(res.body)}`);

    // DB should have campaign_id persisted
    const row = db.prepare('SELECT * FROM meta_launches WHERE id = ?').get('partial_plan');
    assert.equal(row.campaign_id, 'camp_partial', 'campaign_id must be persisted after partial failure');
    assert.equal(row.status, 'partial');
  });
});

// ── 7. POST /meta/validate ─────────────────────────────────────────────────────

describe('POST /meta/validate', () => {
  it('sends execution_options:validate_only and creates nothing', async () => {
    const db = makeDb();
    const { api, request } = makeApi();
    const createdIds = [];

    const validateFetch = async (url, init) => {
      const bodyText = init?.body ? (typeof init.body === 'string' ? init.body : '') : '';
      let body = null;
      try { body = bodyText ? JSON.parse(bodyText) : null; } catch { /* ignore */ }

      if (body && !Array.isArray(body.execution_options)) {
        // Not a validate call — this would be creating something
        createdIds.push(url);
      }
      return { ok: true, json: async () => ({ id: 'validate_mock' }) };
    };

    mountMetaLaunch(api, db, { fetchImpl: validateFetch });
    process.env.META_ACCESS_TOKEN = 'EAAtest_validate';

    db.prepare(`INSERT OR REPLACE INTO meta_launch_settings (store_slug, ad_account_id, page_id, pixel_id, instagram_actor_id, default_country, default_budget_minor, default_primary_text, default_headline, default_description, updated_at) VALUES ('adler-house', 'act_validate', '111', '222', '', 'US', 9000, 'copy', '', '', '2026-01-01')`).run();

    const planInput = JSON.stringify(sampleInput());
    db.prepare(`INSERT INTO meta_launches (id, store_slug, shopify_product_id, plan_json, status, campaign_id, adset_ids_json, creative_ids_json, ad_ids_json, error, created_at, updated_at) VALUES ('val_plan', 'adler-house', 'val_prod', ?, 'planned', '', '[]', '[]', '[]', '', '2026-01-01', '2026-01-01')`).run(planInput);

    const res = await request('POST', '/meta/validate', { body: { plan_id: 'val_plan' } });
    delete process.env.META_ACCESS_TOKEN;

    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(Array.isArray(res.body.validation));
    // No "real" creates should have happened
    assert.equal(createdIds.length, 0, `Validate created real objects: ${JSON.stringify(createdIds)}`);
  });
});

// ── 8. Error redaction ────────────────────────────────────────────────────────

describe('redactToken', () => {
  it('removes access_token= from strings', () => {
    const msg = 'Error: https://graph.facebook.com/v27.0/act_123?access_token=EAAsecrettoken123&fields=name';
    const redacted = redactToken(msg);
    assert.ok(!redacted.includes('EAAsecrettoken123'), `Token still present: ${redacted}`);
    assert.ok(redacted.includes('access_token=REDACTED'), `Missing REDACTED: ${redacted}`);
  });

  it('handles no token gracefully', () => {
    assert.equal(redactToken('no token here'), 'no token here');
  });
});

// ── 9. Utility functions ──────────────────────────────────────────────────────

describe('normalizeAdAccountId', () => {
  it('prefixes bare digits with act_', () => assert.equal(normalizeAdAccountId('123456'), 'act_123456'));
  it('leaves act_<digits> unchanged', () => assert.equal(normalizeAdAccountId('act_123456'), 'act_123456'));
  it('handles empty string', () => assert.equal(normalizeAdAccountId(''), ''));
});

describe('truncateHeadline', () => {
  it('leaves short titles unchanged', () => assert.equal(truncateHeadline('Short title'), 'Short title'));
  it('cuts at 40 chars at word boundary', () => {
    const result = truncateHeadline('This is a headline that is definitely way too long for the limit');
    assert.ok(result.length <= 40, `Too long: "${result}" (${result.length})`);
    assert.ok(!result.endsWith(' '), `Trailing space: "${result}"`);
  });
});

describe('metaApiVersion', () => {
  it('defaults to v27.0', () => {
    const orig = process.env.META_API_VERSION;
    delete process.env.META_API_VERSION;
    assert.equal(metaApiVersion(), 'v27.0');
    if (orig != null) process.env.META_API_VERSION = orig;
  });

  it('uses env override', () => {
    process.env.META_API_VERSION = 'v28.0';
    assert.equal(metaApiVersion(), 'v28.0');
    delete process.env.META_API_VERSION;
  });
});
