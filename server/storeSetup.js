// R86: per-store Setup checklist + Composio Google Ads account list. Read-only; never returns secrets.
import { getStore } from './db.js';
import { MARKETS } from './markets.js';
import { getToken } from './meta/routes.js';
import { resolveMetaSettings } from './tracking/metaCapi.js';
import { googleAdsAccountForStore } from './ads/composioMcp.js';

const item = (key, label, status, detail = '', fix = '') => ({ key, label, status, detail, fix });

function has(db, table) {
  try { return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)); } catch { return false; }
}
function row(db, sql, ...args) {
  try { return db.prepare(sql).get(...args) || null; } catch { return null; }
}

export function buildSetupChecklist(db, slug) {
  const store = getStore(db, slug);
  if (!store) return null;
  const items = [];
  const market = MARKETS[store.market];

  items.push(market && store.currency && store.language
    ? item('store_details', 'Store details', 'ok', `${store.market} · ${store.currency} · ${store.language}`)
    : item('store_details', 'Store details', 'missing', 'Market, currency or language is missing.', 'Settings → Store Settings'));

  const connected = Boolean(store.shopify_domain && ((store.shopify_client_id && store.shopify_client_secret) || store.access_token));
  items.push(connected
    ? item('shopify', 'Shopify connected', 'ok', store.shopify_domain)
    : item('shopify', 'Shopify connected', 'missing', 'Add the Shopify domain and credentials.', 'Store Settings → Shopify'));

  const rules = has(db, 'store_rules') ? row(db, 'SELECT language, size_option_label, color_option_label FROM store_rules WHERE store_slug = ?', slug) : null;
  items.push(rules
    ? item('importer_rules', 'Importer rules', 'ok', `${rules.language} · ${rules.size_option_label} / ${rules.color_option_label}`)
    : item('importer_rules', 'Importer rules', 'missing', 'No store_rules row.', 'Reload, or save the store again'));

  const ads = has(db, 'ads_accounts') ? row(db, `SELECT customer_id, composio_googleads_account FROM ads_accounts WHERE store_slug = ? AND channel = 'google'`, slug) : null;
  const account = ads ? String(ads.composio_googleads_account || '').trim() : '';
  const cfg = has(db, 'tracking_config') ? row(db, 'SELECT * FROM tracking_config WHERE store_slug = ?', slug) : null;
  const customerId = String(ads?.customer_id || cfg?.ads_customer_id || '');
  if (!account) {
    items.push(item('google_ads', 'Google Ads connection', 'missing', 'not_configured: missing Google Ads connection', 'Pick the Composio Google Ads account'));
  } else if (!customerId) {
    items.push(item('google_ads', 'Google Ads connection', 'missing', `${account} · customer ID missing`, 'Detect or enter the customer ID'));
  } else {
    items.push(item('google_ads', 'Google Ads connection', 'ok', `${account} · ${customerId}`));
  }

  const meta = cfg ? resolveMetaSettings(db, slug) : {};
  const trackingGaps = [];
  if (!cfg) trackingGaps.push('no tracking config');
  else {
    if (!cfg.conversion_action_id) trackingGaps.push('conversion action ID');
    if (!cfg.enabled) trackingGaps.push('not enabled');
  }
  const lastPixel = has(db, 'tracking_pixel_events') ? row(db, 'SELECT MAX(received_at) AS t FROM tracking_pixel_events WHERE store_slug = ?', slug)?.t : null;
  const lastWebhook = has(db, 'tracking_webhooks') ? row(db, 'SELECT MAX(received_at) AS t FROM tracking_webhooks WHERE store_slug = ?', slug)?.t : null;
  if (!lastWebhook) trackingGaps.push('no webhook seen yet');
  if (!lastPixel) trackingGaps.push('pixel not seen yet');
  items.push(!trackingGaps.length
    ? item('tracking', 'Tracking', 'ok', cfg.live ? 'live' : 'enabled, not live')
    : item('tracking', 'Tracking', 'missing', trackingGaps.join(' · '), 'Tracking page → Setup'));

  const token = Boolean(getToken(slug));
  const envName = `META_ACCESS_TOKEN_${String(slug).toUpperCase().replace(/-/g, '_')}`;
  const metaGaps = [];
  if (!meta.dataset_id) metaGaps.push('dataset ID missing');
  if (!token) metaGaps.push(`Meta token missing: set ${envName}`);
  items.push(!metaGaps.length ? item('meta', 'Meta', 'ok', 'dataset + token set') : item('meta', 'Meta', 'missing', metaGaps.join(' · '), 'Meta Launch → settings'));

  const pnl = has(db, 'store_pnl_settings') ? row(db, 'SELECT sheet_id FROM store_pnl_settings WHERE store_slug = ?', slug) : null;
  items.push(pnl
    ? item('pnl', 'P&L settings', pnl.sheet_id ? 'ok' : 'optional', pnl.sheet_id ? 'sheet linked' : 'defaults in use; no sheet (sheet write is skipped)')
    : item('pnl', 'P&L settings', 'missing', 'No P&L settings row.', 'Reload, or save the store again'));

  const labels = has(db, 'label_settings') ? row(db, 'SELECT merchant_id FROM label_settings WHERE store = ?', slug) : null;
  items.push(labels
    ? item('labelizer', 'Labelizer settings', 'ok', labels.merchant_id ? 'merchant ID set' : 'defaults')
    : item('labelizer', 'Labelizer settings', 'missing', 'No label_settings row.', 'Reload, or save the store again'));

  const cs = has(db, 'cs_stores') ? row(db, 'SELECT enabled FROM cs_stores WHERE store_slug = ?', slug) : null;
  items.push(cs?.enabled
    ? item('support', 'Customer support store', 'ok', 'enabled')
    : item('support', 'Customer support store', 'optional', 'Not set up.', 'Settings → Support'));

  return { store: slug, items, ready: items.every((i) => i.status !== 'missing') };
}

// Connected Google Ads accounts. Tries Composio read-only; falls back to saved accounts. Never exposes keys.
export async function listGoogleAdsAccounts(db, { fetchImpl = fetch } = {}) {
  const saved = new Map();
  if (has(db, 'ads_accounts')) {
    for (const r of db.prepare(`SELECT store_slug, customer_id, composio_googleads_account AS a FROM ads_accounts WHERE channel = 'google' AND composio_googleads_account != ''`).all()) {
      const entry = saved.get(r.a) || { id: r.a, alias: r.a, status: 'saved', customer_ids: [], stores: [] };
      if (r.customer_id && !entry.customer_ids.includes(r.customer_id)) entry.customer_ids.push(r.customer_id);
      entry.stores.push(r.store_slug);
      saved.set(r.a, entry);
    }
  }
  let source = 'saved';
  const key = (process.env.COMPOSIO_API_KEY || '').trim();
  if (key.startsWith('ak_') && process.env.NODE_ENV !== 'test') {
    try {
      const base = process.env.COMPOSIO_BASE_URL || 'https://backend.composio.dev/api/v3.1';
      const res = await fetchImpl(`${base}/connected_accounts?toolkit_slugs=googleads&limit=100`, { headers: { 'x-api-key': key } });
      if (res.ok) {
        const json = await res.json();
        for (const a of json.items || json.data || []) {
          const alias = String(a.alias || a.word_id || a.id || '').trim();
          if (!alias) continue;
          const entry = saved.get(alias) || { id: alias, alias, status: '', customer_ids: [], stores: [] };
          entry.status = String(a.status || 'ACTIVE').toLowerCase();
          saved.set(alias, entry);
        }
        source = 'composio';
      }
    } catch { /* fall back to saved */ }
  }
  return { source, accounts: [...saved.values()] };
}

export { googleAdsAccountForStore };
