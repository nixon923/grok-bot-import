import { adsMockEnabled } from './mock.js';

export function mountAds(api, db) {
  api.get('/ads/accounts', (_req, res) => {
    const rows = db.prepare('SELECT * FROM ads_accounts ORDER BY store_slug').all();
    res.json({
      composio_key_set: Boolean((process.env.COMPOSIO_API_KEY || '').trim()),
      mock: adsMockEnabled(),
      accounts: rows.map(publicAccount),
    });
  });
}

function publicAccount(row) {
  return {
    store_slug: row.store_slug,
    channel: row.channel,
    customer_id: row.customer_id,
    composio_connected_account_id: row.composio_connected_account_id,
    composio_user_id: row.composio_user_id,
    login_customer_id: row.login_customer_id,
    ads_currency: row.ads_currency,
    ads_time_zone: row.ads_time_zone,
    exclude_label_index: row.exclude_label_index,
    exclude_label_value: row.exclude_label_value,
    roas_red_below: row.roas_red_below,
    roas_green_from: row.roas_green_from,
    enabled: Boolean(row.enabled),
    last_synced_at: row.last_synced_at,
    last_synced_through: row.last_synced_through,
    last_error: row.last_error,
  };
}
