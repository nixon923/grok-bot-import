// Read-only setup check (spec §5.1 + §5.2): GAQL reads through Composio plus the
// Shopify scope check. Returns a checklist; never writes to Google Ads.
import { getStore } from '../db.js';
import { searchGaql, mapPermissionError, composioTransport } from './composio.js';
import { adsMockEnabled, mockFetch } from './mock.js';
import { missingAdsScopes } from './shopify.js';
import { getAccount } from './sync.js';

function item(id, label, state, detail = '') {
  return { id, label, state, detail }; // state: 'ok' | 'warn' | 'fail'
}

export async function runSetupCheck(db, slug, { fetchImpl } = {}) {
  const mock = adsMockEnabled();
  const doFetch = fetchImpl || (mock ? mockFetch : fetch);
  const account = getAccount(db, slug);
  const store = getStore(db, slug) || { slug };
  const checks = [];

  const keySet = Boolean((process.env.COMPOSIO_API_KEY || '').trim());
  checks.push(item('composio_key', 'Composio key on server', keySet || mock ? 'ok' : 'fail',
    mock ? 'mock mode' : keySet ? `set · ${composioTransport() === 'mcp' ? 'Connect MCP' : 'REST'}` : 'COMPOSIO_API_KEY is not set on the server.'));

  if (!account || !account.customer_id) {
    checks.push(item('customer', 'Google Ads account', 'fail', 'Enter the customer ID in Ads settings first.'));
    return { checks, mock };
  }
  checks.push(item('customer_id', 'Customer ID', 'ok', account.customer_id));
  if (!String(account.composio_googleads_account || '').trim()) {
    checks.push(item('connection', 'Google Ads connection', 'fail', 'not_configured: missing Google Ads connection'));
    return { checks, mock };
  }

  // 1. Account basics; store currency and time zone.
  try {
    const rows = await searchGaql('SELECT customer.currency_code, customer.time_zone, customer.descriptive_name FROM customer', account, doFetch);
    const customer = rows[0]?.customer || {};
    const currency = customer.currencyCode || customer.currency_code || '';
    const timeZone = customer.timeZone || customer.time_zone || '';
    const name = customer.descriptiveName || customer.descriptive_name || '';
    if (currency || timeZone) {
      db.prepare('UPDATE ads_accounts SET ads_currency = ?, ads_time_zone = ?, updated_at = ? WHERE store_slug = ? AND channel = ?')
        .run(currency || account.ads_currency, timeZone || account.ads_time_zone, new Date().toISOString(), slug, 'google');
    }
    checks.push(item('account', 'Account reachable', 'ok', [name, currency, timeZone].filter(Boolean).join(' · ')));
  } catch (error) {
    checks.push(item('account', 'Account reachable', 'fail', mapPermissionError(error, account.customer_id)));
    checks.push(...shopifyChecks(store));
    return { checks, mock };
  }

  // 2. Enabled campaigns: PMax vs Standard Shopping.
  let campaigns = [];
  try {
    const rows = await searchGaql(
      "SELECT campaign.id, campaign.name, campaign.advertising_channel_type, campaign.status FROM campaign WHERE campaign.status = 'ENABLED'",
      account, doFetch,
    );
    campaigns = rows.map((row) => row.campaign || {});
    const pmax = campaigns.filter((c) => (c.advertisingChannelType || c.advertising_channel_type) === 'PERFORMANCE_MAX').length;
    const shopping = campaigns.filter((c) => (c.advertisingChannelType || c.advertising_channel_type) === 'SHOPPING').length;
    checks.push(item('campaigns', 'Enabled campaigns', campaigns.length ? 'ok' : 'warn',
      campaigns.length ? `${campaigns.length} enabled · ${pmax} PMax · ${shopping} Shopping` : 'No enabled campaigns found.'));
  } catch (error) {
    checks.push(item('campaigns', 'Enabled campaigns', 'warn', mapPermissionError(error, account.customer_id)));
  }

  // 3. What the exclusion label currently holds (configured index).
  const index = account.exclude_label_index ?? 4;
  const excludeValue = account.exclude_label_value || 'exclude';
  try {
    const rows = await searchGaql(
      `SELECT segments.product_custom_attribute${index}, metrics.impressions FROM shopping_performance_view WHERE segments.date DURING LAST_30_DAYS`,
      account, doFetch,
    );
    const values = new Set();
    for (const row of rows) {
      const value = row?.segments?.[`productCustomAttribute${index}`] ?? row?.segments?.[`product_custom_attribute${index}`] ?? '';
      if (value) values.add(String(value));
    }
    const strangers = [...values].filter((value) => value !== excludeValue && value !== 'include');
    checks.push(item('label', `custom_label_${index} values`, strangers.length ? 'warn' : 'ok',
      strangers.length
        ? `Also holds: ${strangers.slice(0, 5).join(', ')} — it may be used for something else.`
        : values.size ? [...values].join(', ') : 'empty'));
  } catch (error) {
    checks.push(item('label', `custom_label_${index} values`, 'warn', mapPermissionError(error, account.customer_id)));
  }

  // 4. Exclusion rule present? PMax listing-group filters, then Standard Shopping criteria.
  // These two queries are drafted from Google's resource docs; Tony validates them live.
  try {
    let found = 0;
    const pmaxRows = await searchGaql(
      'SELECT asset_group.name, asset_group_listing_group_filter.type, '
      + 'asset_group_listing_group_filter.case_value.product_custom_attribute.index, '
      + 'asset_group_listing_group_filter.case_value.product_custom_attribute.value '
      + "FROM asset_group_listing_group_filter WHERE campaign.status = 'ENABLED'",
      account, doFetch,
    );
    for (const row of pmaxRows) {
      const filter = row.assetGroupListingGroupFilter || row.asset_group_listing_group_filter || {};
      const type = filter.type || '';
      const attr = filter.caseValue?.productCustomAttribute || filter.case_value?.product_custom_attribute || {};
      if (type === 'UNIT_EXCLUDED' && String(attr.value || '') === excludeValue) found += 1;
    }
    const shoppingRows = await searchGaql(
      'SELECT ad_group_criterion.listing_group.type, ad_group_criterion.negative '
      + "FROM ad_group_criterion WHERE ad_group_criterion.negative = TRUE AND campaign.status = 'ENABLED'",
      account, doFetch,
    );
    found += shoppingRows.length;
    const total = campaigns.length || 0;
    checks.push(item('exclusion_rule', 'Exclusion rule', found ? 'ok' : 'warn',
      found ? `found in ${Math.min(found, total || found)} of ${total || found} campaigns` : 'missing — Tony sets it up once (spec §8.2).'));
  } catch (error) {
    checks.push(item('exclusion_rule', 'Exclusion rule', 'warn', mapPermissionError(error, account.customer_id)));
  }

  checks.push(...shopifyChecks(store));
  return { checks, mock };
}

function shopifyChecks(store) {
  if (adsMockEnabled()) return [item('shopify_scope', 'Shopify read_orders scope', 'ok', 'mock mode')];
  const missing = missingAdsScopes(store);
  return [item('shopify_scope', 'Shopify read_orders scope', missing.length ? 'warn' : 'ok',
    missing.length ? 'Shopify needs read_orders for sales numbers.' : 'granted')];
}
