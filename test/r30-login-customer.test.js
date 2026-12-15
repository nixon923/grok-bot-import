import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { adsToolArgs, explainGoogleAdsError, digits } from '../server/ads/googleAdsArgs.js';
import { listAccessibleAccounts, parseAccessibleCustomerIds } from '../server/ads/detectAccounts.js';
import { searchGaql, execute } from '../server/ads/composio.js';
import { executeTracking, buildConversionPayload, ALLOW_LIST } from '../server/tracking/composio.js';
import { composioGoogleAdsAccount, defaultComposioGoogleAdsAccount } from '../server/ads/composioMcp.js';
import { ensureAdsSchema } from '../server/ads/schema.js';
import { DatabaseSync } from 'node:sqlite';

process.env.NODE_ENV = 'test';

describe('adsToolArgs', () => {
  it('adds login_customer_id only when a manager ID is set', () => {
    const withLogin = adsToolArgs(
      { query: 'SELECT 1', customer_id: '556-375-0550' },
      { login_customer_id: '123-456-7890' },
    );
    assert.equal(withLogin.customer_id, '5563750550');
    assert.equal(withLogin.login_customer_id, '1234567890');

    const house = adsToolArgs(
      { query: 'SELECT 1', customer_id: '5957841942' },
      { composio_googleads_account: 'googleads_coft-refall' },
    );
    assert.equal(house.customer_id, '5957841942');
    assert.equal('login_customer_id' in house, false);
  });

  it('digits strips dashes', () => {
    assert.equal(digits('556-375-0550'), '5563750550');
  });
});

describe('explainGoogleAdsError', () => {
  it('maps login-customer-id 403 to one plain-English line and keeps raw', () => {
    const raw = "USER_PERMISSION_DENIED: If you're accessing a client customer, the manager's customer id must be set in the login-customer-id header";
    const explained = explainGoogleAdsError(raw, { customerId: '5563750550' });
    assert.match(explained.message, /can't be opened with the current Google login/i);
    assert.match(explained.message, /Detect accounts/);
    assert.match(explained.message, /5563750550/);
    assert.equal(explained.raw, raw);
  });

  it('maps a generic permission denial without leaking the raw by default', () => {
    const raw = 'USER_PERMISSION_DENIED: The caller does not have permission';
    const explained = explainGoogleAdsError(raw, { customerId: '5957841942' });
    assert.match(explained.message, /can't open Ads account 5957841942/);
    assert.equal(explained.raw, raw);
  });
});

describe('parseAccessibleCustomerIds', () => {
  it('parses resource_names and resourceNames', () => {
    assert.deepEqual(
      parseAccessibleCustomerIds({ resource_names: ['customers/1111111111', 'customers/2222222222'] }),
      ['1111111111', '2222222222'],
    );
    assert.deepEqual(
      parseAccessibleCustomerIds({ resourceNames: ['customers/3333333333'] }),
      ['3333333333'],
    );
  });
});

describe('listAccessibleAccounts', () => {
  it('auto-fills login_customer_id when a customer is only reachable via a manager', async () => {
    const listed = await listAccessibleAccounts({
      composioAccount: 'googleads_chest-damped',
      executeTool: async (slug, args, opts) => {
        assert.equal(slug, 'GOOGLEADS_LIST_ACCESSIBLE_CUSTOMERS');
        assert.equal(opts.googleadsAccount, 'googleads_chest-damped');
        return { resource_names: ['customers/1111111111'] };
      },
      search: async (query, account) => {
        assert.match(query, /customer_client/);
        assert.equal(account.customer_id, '1111111111');
        assert.equal(account.login_customer_id, '1111111111');
        return [
          { customer_client: { id: '1111111111', descriptive_name: 'MCC', manager: true } },
          { customerClient: { id: '5563750550', descriptiveName: 'Adler Bay', manager: false } },
        ];
      },
    });
    assert.deepEqual(listed.customer_ids, ['1111111111', '5563750550']);
    const bay = listed.accounts.find((a) => a.customer_id === '5563750550');
    assert.equal(bay.name, 'Adler Bay');
    assert.equal(bay.is_manager, false);
    assert.equal(bay.login_customer_id, '1111111111');
    const mcc = listed.accounts.find((a) => a.customer_id === '1111111111');
    assert.equal(mcc.login_customer_id, '');
    assert.equal(mcc.is_manager, true);
  });

  it('keeps a directly accessible account when the client list fails', async () => {
    const listed = await listAccessibleAccounts({
      composioAccount: 'googleads_coft-refall',
      executeTool: async () => ({ resource_names: ['customers/5957841942'] }),
      search: async () => { throw new Error('not a manager'); },
    });
    assert.deepEqual(listed.customer_ids, ['5957841942']);
    assert.equal(listed.accounts[0].login_customer_id, '');
  });
});

describe('searchGaql REST forwards login_customer_id', () => {
  it('includes login_customer_id in the tool arguments when set', async () => {
    process.env.COMPOSIO_API_KEY = 'ak_test_r30';
    process.env.COMPOSIO_TRANSPORT = 'rest';
    let captured;
    const fetchImpl = async (_url, init) => {
      captured = JSON.parse(init.body);
      return {
        ok: true,
        json: async () => ({ successful: true, data: { results: [] } }),
      };
    };
    await searchGaql('SELECT 1', {
      customer_id: '5563750550',
      login_customer_id: '1111111111',
      composio_googleads_account: 'googleads_chest-damped',
    }, fetchImpl, { transport: 'rest' });
    assert.equal(captured.account, 'googleads_chest-damped');
    assert.equal(captured.arguments.customer_id, '5563750550');
    assert.equal(captured.arguments.login_customer_id, '1111111111');
    delete process.env.COMPOSIO_TRANSPORT;
  });

  it('omits login_customer_id for a direct Adler House style account', async () => {
    process.env.COMPOSIO_API_KEY = 'ak_test_r30';
    let captured;
    const fetchImpl = async (_url, init) => {
      captured = JSON.parse(init.body);
      return { ok: true, json: async () => ({ successful: true, data: { results: [] } }) };
    };
    await execute('GOOGLEADS_SEARCH_STREAM_GAQL', { query: 'SELECT 1', customer_id: '5957841942' }, {
      composio_googleads_account: 'googleads_coft-refall',
    }, fetchImpl);
    assert.equal(captured.account, 'googleads_coft-refall');
    assert.equal(captured.arguments.customer_id, '5957841942');
    assert.equal('login_customer_id' in captured.arguments, false);
  });
});

describe('executeTracking forwards login_customer_id', () => {
  it('adds login_customer_id to an upload payload when the store has a manager ID', async () => {
    process.env.COMPOSIO_API_KEY = 'ak_test_r30';
    process.env.COMPOSIO_TRANSPORT = 'rest';
    let captured;
    const fetchImpl = async (_url, init) => {
      captured = JSON.parse(init.body);
      return { ok: true, json: async () => ({ successful: true, data: { results: [] } }) };
    };
    const payload = buildConversionPayload({
      conversion_time: '2026-11-30 12:00:00+00:00',
      value: 10,
      currency: 'GBP',
      order_id: '1001',
      click_id_type: 'gclid',
      click_id: 'abc',
      user_data_hash_json: '{}',
      consent_ad_user_data: 'UNSPECIFIED',
      consent_ad_personalization: 'UNSPECIFIED',
    }, { ads_customer_id: '5563750550', conversion_action_id: '99' }, true);
    assert.ok(ALLOW_LIST.has('GOOGLEADS_UPLOAD_CLICK_CONVERSIONS'));
    await executeTracking('GOOGLEADS_UPLOAD_CLICK_CONVERSIONS', payload, {
      ads_customer_id: '5563750550',
      login_customer_id: '1111111111',
      composio_googleads_account: 'googleads_chest-damped',
    }, fetchImpl);
    assert.equal(captured.account, 'googleads_chest-damped');
    assert.equal(captured.arguments.login_customer_id, '1111111111');
    assert.equal(captured.arguments.customer_id, '5563750550');
    delete process.env.COMPOSIO_TRANSPORT;
  });
});

describe('UI and workbench wiring', () => {
  it('Tracking page shows a Start here checklist and store names, not raw slugs', () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, '../src/tracking/TrackingPage.jsx'), 'utf8');
    assert.match(src, /Start here: set up \{storeLabel\(store\)\}/);
    // R85: store names come from /api/stores, not a hardcoded Adler list.
    assert.match(src, /\/api\/stores/);
    assert.match(src, /login_customer_id/);
    assert.match(src, /raw_detail/);
    assert.match(src, /via manager/);
    assert.doesNotMatch(src, /detectedIds/);
  });

  it('workbench GAQL passes login_customer_id when set', () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, '../server/ads/composioMcp.js'), 'utf8');
    assert.match(src, /if P\.get\("login_customer_id"\):/);
    assert.match(src, /args\["login_customer_id"\] = P\["login_customer_id"\]/);
    assert.match(src, /function pullAccountParams/);
  });
});

describe('per-store Composio Google Ads defaults', () => {
  it('Adler Bay defaults to chest-damped and Adler House to coft-refall', () => {
    assert.equal(defaultComposioGoogleAdsAccount('adler-bay'), 'googleads_chest-damped');
    assert.equal(defaultComposioGoogleAdsAccount('adler-house'), 'googleads_coft-refall');
    // R86: no runtime slug defaults. A store with nothing saved is blocked (''), never Adler House.
    assert.equal(composioGoogleAdsAccount('', 'adler-bay'), '');
    assert.equal(composioGoogleAdsAccount(null, 'adler-house'), '');
    assert.equal(composioGoogleAdsAccount('googleads_coft-refall', 'adler-bay'), 'googleads_coft-refall');
  });

  it('ensureAdsSchema backfills an empty Adler Bay composio login to chest-damped', () => {
    const db = new DatabaseSync(':memory:');
    ensureAdsSchema(db);
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO ads_accounts (store_slug, channel, customer_id, composio_googleads_account, login_customer_id, created_at, updated_at) VALUES ('adler-bay', 'google', '5563750550', '', '', ?, ?)`)
      .run(now, now);
    ensureAdsSchema(db);
    const bay = db.prepare(`SELECT composio_googleads_account FROM ads_accounts WHERE store_slug = 'adler-bay'`).get();
    assert.equal(bay.composio_googleads_account, 'googleads_chest-damped');
    const house = db.prepare(`SELECT composio_googleads_account, customer_id FROM ads_accounts WHERE store_slug = 'adler-house'`).get();
    assert.equal(house.customer_id, '5957841942');
    assert.ok(!house.composio_googleads_account || house.composio_googleads_account === 'googleads_coft-refall' || house.composio_googleads_account === '');
  });
});
