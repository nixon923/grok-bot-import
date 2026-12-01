// Phase 0 discovery: read-only checks across Composio, Google Ads, and Shopify.
// Runs all checks and returns a structured report. Caches to tracking_discovery_cache.
// No uploads, no writes to Google Ads.
import { getStore } from '../db.js';
import { searchGaql, composioTransport } from '../ads/composio.js';
import { explainGoogleAdsError } from '../ads/googleAdsArgs.js';
import { makeGraphql, makeGraphqlWithErrors } from '../ads/shopify.js';
import { analyzeProtectedAccess, describeProtectedAccess, PROTECTED_ACCESS_QUERY, PROTECTED_ACCESS_QUERY_NO_CUSTOMER } from './protectedAccess.js';
import { listGoogleAdsTools, ALLOW_LIST } from './composio.js';
import { parseClickIds, isOnlineStoreOrder } from './capture.js';
import { REQUIRED_SCOPES } from './webhooks.js';

function item(id, label, state, detail = '') {
  return { id, label, state, detail };
}

// GAQL: list all non-removed conversion actions.
const CONVERSION_ACTIONS_GAQL =
  'SELECT conversion_action.id, conversion_action.name, conversion_action.category, '
  + 'conversion_action.primary_for_goal, conversion_action.counting_type, '
  + 'conversion_action.status, conversion_action.type '
  + "FROM conversion_action WHERE conversion_action.status != 'REMOVED'";

// GAQL: Google-attributed conversions for the server-side action.
// Note: segments.date DURING LAST_7_DAYS is NOT supported on conversion_action resource.
const GOOGLE_ATTRIBUTED_GAQL =
  "SELECT metrics.conversions, metrics.conversions_value "
  + "FROM conversion_action "
  + "WHERE conversion_action.name = 'Purchase (Server)'";

// Order sample query — uses corrected Admin GraphQL field set (no landingSite, noteAttributes, financialStatus, channelInformation).
const ORDER_SAMPLE_QUERY = `
query OrderJourneySample($cursor: String, $filter: String!) {
  orders(first: 50, after: $cursor, query: $filter) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      processedAt
      test
      cancelledAt
      displayFinancialStatus
      currencyCode
      taxesIncluded
      customerAcceptsMarketing
      sourceName
      app { name }
      currentSubtotalPriceSet { shopMoney { amount currencyCode } }
      customAttributes { key value }
      customerJourneySummary {
        firstVisit { landingPage occurredAt utmParameters { source medium campaign } }
        lastVisit { landingPage occurredAt utmParameters { source medium campaign } }
      }
    }
  }
}`;

// Same query without customerJourneySummary (fallback when scope denied).
const ORDER_SAMPLE_NO_JOURNEY_QUERY = `
query OrderSampleNoJourney($cursor: String, $filter: String!) {
  orders(first: 50, after: $cursor, query: $filter) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      processedAt
      test
      cancelledAt
      displayFinancialStatus
      currencyCode
      taxesIncluded
      customerAcceptsMarketing
      sourceName
      app { name }
      currentSubtotalPriceSet { shopMoney { amount currencyCode } }
      customAttributes { key value }
    }
  }
}`;

async function checkComposioTools(account, fetchImpl) {
  const keySet = Boolean((process.env.COMPOSIO_API_KEY || '').trim());
  if (!keySet) {
    return item('composio_tools', 'Composio tools list', 'fail', 'COMPOSIO_API_KEY is not set on the server.');
  }

  // When transport is MCP, the REST tools list uses different auth — skip it and return ok.
  if (composioTransport() === 'mcp') {
    return {
      id: 'composio_tools',
      label: 'Composio Google Ads tools',
      state: 'ok',
      detail: `MCP transport — tool check skipped (REST list uses different auth)${account?.composio_googleads_account ? ' · account: ' + account.composio_googleads_account : ''}`,
    };
  }

  const { tools, error } = await listGoogleAdsTools(fetchImpl);

  if (error) {
    return item('composio_tools', 'Composio tools list', 'warn',
      `Could not list tools (${error}). Allowed slugs will be verified during first upload attempt.`);
  }

  const uploadFound = tools.some((t) => t === 'GOOGLEADS_UPLOAD_CLICK_CONVERSIONS');
  const adjustFound = tools.some((t) => t === 'GOOGLEADS_UPLOAD_CONVERSION_ADJUSTMENTS');
  const mutateFound = tools.some((t) => t === 'GOOGLEADS_MUTATE_CONVERSION_ACTIONS');
  const dataManagerFound = tools.some((t) => t === 'GOOGLEADS_INGEST_CONVERSION_EVENTS');
  const googleadsCount = tools.filter((t) => t.startsWith('GOOGLEADS_')).length;

  const parts = [`${googleadsCount} GOOGLEADS tools found`];

  let uploadPathDetail;
  if (uploadFound) {
    uploadPathDetail = 'click upload path available';
  } else if (dataManagerFound) {
    uploadPathDetail = 'Data Manager path available (Enhanced Conversions)';
  } else {
    uploadPathDetail = '⚠ no upload path found in this Composio connection — contact Composio support; click upload may be an allow-listed integration';
  }
  parts.push(uploadPathDetail);

  if (!adjustFound) parts.push('⚠ GOOGLEADS_UPLOAD_CONVERSION_ADJUSTMENTS not listed — refund adjustments will fall back to direct API (needs developer token)');
  if (!mutateFound) parts.push('ℹ GOOGLEADS_MUTATE_CONVERSION_ACTIONS not listed — conversion action creation may be unavailable via Composio');

  return {
    id: 'composio_tools',
    label: 'Composio Google Ads tools',
    state: uploadFound ? 'ok' : (dataManagerFound ? 'warn' : 'warn'),
    detail: parts.join(' · '),
    upload_tool: 'GOOGLEADS_UPLOAD_CLICK_CONVERSIONS',
    upload_tool_found: uploadFound,
    data_manager_found: dataManagerFound,
    adjust_tool: 'GOOGLEADS_UPLOAD_CONVERSION_ADJUSTMENTS',
    adjust_tool_found: adjustFound,
    mutate_tool_found: mutateFound,
    all_tools: tools,
  };
}

async function checkConversionActions(account, fetchImpl) {
  if (!account?.customer_id) {
    return item('conversion_actions', 'Conversion actions', 'warn', 'No Google Ads customer ID configured for this store.');
  }
  try {
    const rows = await searchGaql(CONVERSION_ACTIONS_GAQL, account, fetchImpl);
    const actions = rows.map((row) => {
      const ca = row?.conversionAction || row?.conversion_action || {};
      return {
        id: String(ca.id || ca?.resourceName?.split('/').pop() || ''),
        name: ca.name || '',
        category: ca.category || '',
        primary: Boolean(ca.primaryForGoal ?? ca.primary_for_goal),
        counting: ca.countingType || ca.counting_type || '',
        type: ca.type || '',
        status: ca.status || '',
      };
    }).filter((a) => a.name);

    const primary = actions.find((a) => a.primary && a.category === 'PURCHASE');
    const allPurchase = actions.filter((a) => a.category === 'PURCHASE');

    return {
      id: 'conversion_actions',
      label: 'Conversion actions',
      state: allPurchase.length ? 'ok' : 'warn',
      detail: actions.length
        ? `${actions.length} actions · ${allPurchase.length} Purchase · primary: ${primary?.name || '(none set)'}`
        : 'No active conversion actions found.',
      actions,
      primary_purchase: primary || null,
    };
  } catch (err) {
    return failCheck('conversion_actions', 'Conversion actions', err, account?.customer_id);
  }
}

async function probeProtectedAccess(db, store, fetchImpl) {
  const graphql = makeGraphqlWithErrors(db, store, { fetchImpl });
  let result = await graphql(PROTECTED_ACCESS_QUERY);
  const firstText = (result.errors || []).map((e) => e?.message || '').join(' ');
  if (/read_customers/i.test(firstText)) {
    result = await graphql(PROTECTED_ACCESS_QUERY_NO_CUSTOMER);
  }
  return analyzeProtectedAccess(result, { fallbackScopes: store?.shopify_scopes || '' });
}

async function checkShopifyScopes(store, { db, fetchImpl } = {}) {
  const stored = String(store?.shopify_scopes || '').split(/[,\s]+/).filter(Boolean);

  function hasStored(scope) {
    const set = new Set(stored);
    if (set.has(scope)) return true;
    if (scope.startsWith('read_') && set.has(`write_${scope.slice(5)}`)) return true;
    return false;
  }

  let analysis = null;
  if (db && store?.shopify_domain) {
    try {
      analysis = await probeProtectedAccess(db, store, fetchImpl);
    } catch (err) {
      analysis = {
        access_ok: false,
        query_worked: false,
        granted: stored,
        has_read_orders: hasStored('read_orders'),
        has_read_customers: hasStored('read_customers'),
        needs_read_customers: false,
        orders_sampled: 0,
        error: String(err?.message || err),
      };
    }
  }

  const granted = analysis?.granted?.length ? analysis.granted : stored;
  const missing = REQUIRED_SCOPES.filter((s) => {
    const set = new Set(granted);
    if (set.has(s)) return false;
    if (s.startsWith('read_') && set.has(`write_${s.slice(5)}`)) return false;
    return true;
  });

  const described = analysis
    ? describeProtectedAccess(analysis)
    : { state: stored.length ? 'warn' : 'warn', detail: 'Click Run check to test customer data access on Shopify.' };

  const scopeBit = missing.length ? `Missing: ${missing.join(', ')}.` : 'Orders permission is in place.';
  const state = missing.length ? 'warn' : described.state;
  const hasProtected = Boolean(analysis?.access_ok) && missing.length === 0;

  return {
    id: 'shopify_scopes',
    label: 'Shopify API scopes',
    state,
    detail: `${scopeBit} ${described.detail}`,
    granted,
    missing,
    has_protected_customer_data: hasProtected,
    access: analysis
      ? {
          orders_sampled: analysis.orders_sampled,
          email_visible: analysis.email_visible,
          phone_visible: analysis.phone_visible,
          address_visible: analysis.address_visible,
          journey_returned: analysis.journey_returned,
          needs_read_customers: analysis.needs_read_customers,
          has_read_customers: analysis.has_read_customers,
        }
      : undefined,
  };
}

async function checkOrderJourney(db, store, withJourney = true, fetchImpl) {
  if (!store?.shopify_domain) {
    return item('order_journey', 'Order journey sample', 'warn', 'Shopify domain not configured for this store.');
  }

  const graphql = makeGraphql(db, store, { fetchImpl });
  const thirtyDaysAgo = new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10);
  const filter = `created_at:>='${thirtyDaysAgo}' financial_status:paid`;
  const query = withJourney ? ORDER_SAMPLE_QUERY : ORDER_SAMPLE_NO_JOURNEY_QUERY;

  const stats = {
    sampled: 0, online_store: 0, with_click_id: 0,
    sources: { journey: 0, cart_attr: 0, landing_site: 0 },
    journey_scope_error: false,
  };

  try {
    let cursor = null;
    let pages = 0;
    for (;;) {
      if (pages >= 2) break; // cap at 100 orders for discovery
      pages += 1;
      const data = await graphql(query, { cursor, filter });
      const page = data.orders || { nodes: [], pageInfo: {} };

      for (const order of page.nodes || []) {
        stats.sampled += 1;
        if (!isOnlineStoreOrder(order)) continue;
        stats.online_store += 1;

        // Try click ID extraction
        const { click_id, click_source } = captureClickIds(order);
        if (click_id) {
          stats.with_click_id += 1;
          if (click_source === 'journey') stats.sources.journey += 1;
          else if (click_source === 'cart_attr') stats.sources.cart_attr += 1;
          else if (click_source === 'landing_site') stats.sources.landing_site += 1;
        }
      }

      if (!page.pageInfo?.hasNextPage) break;
      cursor = page.pageInfo.endCursor;
    }
  } catch (err) {
    const msg = String(err?.message || err);
    if (/customerJourneySummary|ACCESS_DENIED|PERMISSION_DENIED|protected_customer/i.test(msg) && withJourney) {
      // Retry without journey field
      return checkOrderJourney(db, store, false, fetchImpl).then((result) => ({
        ...result,
        journey_scope_error: true,
        detail: `${result.detail} · ⚠ customerJourneySummary requires protected_customer_data scope (currently unavailable)`,
      }));
    }
    return item('order_journey', 'Order journey sample', 'warn', `Shopify query failed: ${msg.slice(0, 200)}`);
  }

  const pct = stats.online_store ? ((stats.with_click_id / stats.online_store) * 100).toFixed(1) : '0.0';
  const sourceBreakdown = Object.entries(stats.sources)
    .filter(([, n]) => n)
    .map(([s, n]) => `${s}: ${n}`)
    .join(', ');

  return {
    id: 'order_journey',
    label: 'Order journey sample (last 30d)',
    state: stats.online_store ? (Number(pct) >= 20 ? 'ok' : 'warn') : 'warn',
    detail: stats.online_store
      ? `${stats.sampled} sampled · ${stats.online_store} Online Store · ${stats.with_click_id} with click ID (${pct}%)${sourceBreakdown ? ` · ${sourceBreakdown}` : ''}`
      : 'No paid Online Store orders in the last 30 days.',
    ...stats,
    pct_click_id: parseFloat(pct),
    journey_scope_error: stats.journey_scope_error || !withJourney,
  };
}

// Thin wrapper that only uses the parts of captureFromOrder needed here.
function captureClickIds(order) {
  // journey
  for (const visit of [order?.customerJourneySummary?.firstVisit, order?.customerJourneySummary?.lastVisit]) {
    if (!visit) continue;
    const hit = parseClickIds(visit.landingPage);
    if (hit) return { click_id: hit.id, click_source: 'journey' };
  }
  // customAttributes (key/value shape)
  const attrs = order?.customAttributes || order?.noteAttributes || [];
  for (const type of ['gclid', 'gbraid', 'wbraid']) {
    const attr = attrs.find((a) => (a.key || a.name) === `_${type}`);
    if (attr?.value?.trim()) return { click_id: attr.value.trim(), click_source: 'cart_attr' };
  }
  // landing_site legacy
  const hit = parseClickIds(order?.landingSite);
  if (hit) return { click_id: hit.id, click_source: 'landing_site' };
  return { click_id: '', click_source: '' };
}

// Per-store account check: uses the tab's slug, not hardcoded adler-bay.
function checkAdsAccount(db, slug) {
  const account = db.prepare('SELECT customer_id, composio_googleads_account, login_customer_id FROM ads_accounts WHERE store_slug = ? AND channel = ?').get(slug, 'google');
  const configured = Boolean(account?.customer_id?.trim());
  const storeName = slug.split('-').map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
  const loginBit = account?.login_customer_id ? ' · manager: ' + account.login_customer_id : '';
  return {
    id: 'ads_account',
    label: `Google Ads account for ${storeName}`,
    state: configured ? 'ok' : 'warn',
    detail: configured
      ? `Customer ID: ${account.customer_id}${account.composio_googleads_account ? ' · Composio: ' + account.composio_googleads_account : ''}${loginBit}`
      : 'Not set — use "Detect accounts" to find your Google Ads customer ID.',
    customer_id: account?.customer_id || '',
    composio_googleads_account: account?.composio_googleads_account || '',
    login_customer_id: account?.login_customer_id || '',
    configured,
  };
}

// Map GAQL error codes to plain user-friendly messages.
function mapGaqlError(msg, customerId) {
  return explainGoogleAdsError(msg, { customerId }).message;
}

function failCheck(id, label, err, customerId, state = 'fail') {
  const explained = explainGoogleAdsError(err, { customerId });
  const row = item(id, label, state, explained.message);
  if (explained.raw && explained.raw !== explained.message) row.raw_detail = explained.raw;
  return row;
}

// Check Google-attributed conversions for the server-side action.
export async function checkGoogleAttributed(account, conversionActionsResult, fetchImpl) {
  if (!account?.customer_id) {
    return item('google_attributed', 'Google-attributed conversions (last 7d)', 'warn', 'No Google Ads customer ID — enter a customer ID first.');
  }

  // If no Purchase (Server) action exists yet, skip the GAQL query.
  const actions = conversionActionsResult?.actions || [];
  const serverAction = actions.find(a => a.name === 'Purchase (Server)');
  if (!serverAction) {
    return {
      id: 'google_attributed',
      label: 'Google-attributed conversions (last 7d)',
      state: 'warn',
      detail: 'Not created yet — create the Purchase (Server) conversion action first.',
      conversions: 0,
    };
  }

  try {
    const rows = await searchGaql(GOOGLE_ATTRIBUTED_GAQL, account, fetchImpl);
    const total = rows.reduce((sum, row) => {
      const m = row?.metrics || row?.Metrics || {};
      return sum + parseFloat(m.conversions || m.Conversions || 0);
    }, 0);
    return {
      id: 'google_attributed',
      label: 'Google-attributed conversions (last 7d)',
      state: total > 0 ? 'ok' : 'warn',
      detail: total > 0
        ? `${total} conversions attributed in the last 7 days`
        : '0 (action exists but no data yet)',
      conversions: total,
    };
  } catch (err) {
    return failCheck('google_attributed', 'Google-attributed conversions (last 7d)', err, account?.customer_id, 'warn');
  }
}

// Run all Phase 0 checks for one store.
export async function runDiscovery(db, slug, { fetchImpl } = {}) {
  const doFetch = fetchImpl || fetch;
  const store = getStore(db, slug);
  const account = db.prepare('SELECT * FROM ads_accounts WHERE store_slug = ? AND channel = ?').get(slug, 'google') || null;

  const checks = [];
  const transport = composioTransport();

  // 1. Composio tools
  checks.push(await checkComposioTools(account, doFetch));

  // 2. Google Ads conversion actions (GAQL read)
  const conversionActionsCheck = await checkConversionActions(account, doFetch);
  checks.push(conversionActionsCheck);

  // 3. Shopify scopes
  if (store) {
    checks.push(await checkShopifyScopes(store, { db, fetchImpl: doFetch }));
  } else {
    checks.push(item('shopify_scopes', 'Shopify API scopes', 'warn', `Store "${slug}" not found in database.`));
  }

  // 4. Order journey sample
  if (store) {
    checks.push(await checkOrderJourney(db, store, true, doFetch));
  } else {
    checks.push(item('order_journey', 'Order journey sample', 'warn', `Store "${slug}" not found.`));
  }

  // 5. Per-store Google Ads account check (uses tab's slug, not hardcoded adler-bay)
  checks.push(checkAdsAccount(db, slug));

  // 6. Google-attributed conversions
  checks.push(await checkGoogleAttributed(account, conversionActionsCheck, doFetch));

  const report = {
    slug,
    ran_at: new Date().toISOString(),
    transport,
    checks,
    summary: {
      ok: checks.filter((c) => c.state === 'ok').length,
      warn: checks.filter((c) => c.state === 'warn').length,
      fail: checks.filter((c) => c.state === 'fail').length,
    },
  };

  // Cache it.
  db.prepare(
    `INSERT OR REPLACE INTO tracking_discovery_cache (store_slug, report_json, ran_at, error) VALUES (?, ?, ?, '')`,
  ).run(slug, JSON.stringify(report), report.ran_at);

  return report;
}

// Return cached report or null.
export function getCachedDiscovery(db, slug) {
  const row = db.prepare('SELECT report_json, ran_at, error FROM tracking_discovery_cache WHERE store_slug = ?').get(slug);
  if (!row || !row.report_json) return null;
  try {
    return JSON.parse(row.report_json);
  } catch {
    return null;
  }
}
