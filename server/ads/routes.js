import { adsMockEnabled } from './mock.js';
import { queryProducts } from './query.js';
import { syncStore, runningRun, getAccount } from './sync.js';

export function mountAds(api, db) {
  api.get('/ads/accounts', (_req, res) => {
    const rows = db.prepare('SELECT * FROM ads_accounts ORDER BY store_slug').all();
    res.json({
      composio_key_set: Boolean((process.env.COMPOSIO_API_KEY || '').trim()),
      mock: adsMockEnabled(),
      accounts: rows.map(publicAccount),
    });
  });

  api.put('/ads/accounts/:store', (req, res) => {
    const slug = req.params.store;
    const existing = getAccount(db, slug);
    const body = req.body || {};
    const digits = (value) => String(value ?? '').replace(/\s|-/g, '');
    for (const field of ['customer_id', 'login_customer_id']) {
      if (body[field] != null && digits(body[field]) && !/^\d+$/.test(digits(body[field]))) {
        return res.status(400).json({ error: `${field} must be digits only.` });
      }
    }
    const now = new Date().toISOString();
    const next = {
      customer_id: body.customer_id != null ? digits(body.customer_id) : existing?.customer_id || '',
      composio_connected_account_id: body.composio_connected_account_id ?? existing?.composio_connected_account_id ?? '',
      composio_user_id: body.composio_user_id ?? existing?.composio_user_id ?? '',
      login_customer_id: body.login_customer_id != null ? digits(body.login_customer_id) : existing?.login_customer_id || '',
      exclude_label_index: clampInt(body.exclude_label_index, 0, 4, existing?.exclude_label_index ?? 4),
      exclude_label_value: String(body.exclude_label_value ?? existing?.exclude_label_value ?? 'exclude') || 'exclude',
      roas_red_below: toNum(body.roas_red_below, existing?.roas_red_below ?? 1.5),
      roas_green_from: toNum(body.roas_green_from, existing?.roas_green_from ?? 3),
      enabled: body.enabled != null ? (body.enabled ? 1 : 0) : existing?.enabled ?? 1,
    };
    if (existing) {
      db.prepare(
        `UPDATE ads_accounts SET customer_id = ?, composio_connected_account_id = ?, composio_user_id = ?, login_customer_id = ?,
         exclude_label_index = ?, exclude_label_value = ?, roas_red_below = ?, roas_green_from = ?, enabled = ?, updated_at = ?
         WHERE store_slug = ? AND channel = 'google'`,
      ).run(
        next.customer_id, next.composio_connected_account_id, next.composio_user_id, next.login_customer_id,
        next.exclude_label_index, next.exclude_label_value, next.roas_red_below, next.roas_green_from, next.enabled, now, slug,
      );
    } else {
      db.prepare(
        `INSERT INTO ads_accounts (store_slug, channel, customer_id, composio_connected_account_id, composio_user_id, login_customer_id,
         exclude_label_index, exclude_label_value, roas_red_below, roas_green_from, enabled, created_at, updated_at)
         VALUES (?, 'google', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        slug, next.customer_id, next.composio_connected_account_id, next.composio_user_id, next.login_customer_id,
        next.exclude_label_index, next.exclude_label_value, next.roas_red_below, next.roas_green_from, next.enabled, now, now,
      );
    }
    res.json({ account: publicAccount(getAccount(db, slug)) });
  });

  api.post('/ads/sync/:store', (req, res) => {
    const slug = req.params.store;
    const account = getAccount(db, slug);
    if (!account || !account.enabled || !account.customer_id) {
      return res.status(400).json({ error: 'Connect Google Ads in Ads settings first.' });
    }
    const running = runningRun(db, slug);
    if (running && running.status === 'running') return res.json({ run: running });
    const body = req.body || {};
    const options = {
      days: clampInt(body.days, 1, 30, undefined),
      backfill: Boolean(body.backfill),
      kind: body.backfill ? 'backfill' : 'manual',
    };
    // Respond right away; the client polls GET /ads/sync/:store.
    syncStore(db, slug, options).catch(() => {});
    const run = db.prepare(`SELECT * FROM ads_sync_runs WHERE store_slug = ? ORDER BY id DESC LIMIT 1`).get(slug);
    res.json({ run });
  });

  api.get('/ads/sync/:store', (req, res) => {
    const slug = req.params.store;
    const runs = db.prepare('SELECT * FROM ads_sync_runs WHERE store_slug = ? ORDER BY id DESC LIMIT 10').all(slug);
    res.json({ runs, running: runs.some((run) => run.status === 'running') });
  });

  api.get('/ads/products', (req, res) => {
    const store = String(req.query.store || 'adler-house');
    const result = queryProducts(db, {
      store,
      from: str(req.query.from),
      to: str(req.query.to),
      q: str(req.query.q),
      preset: str(req.query.preset),
      filters: str(req.query.filters),
      sort: str(req.query.sort),
      dir: str(req.query.dir),
      offset: req.query.offset,
      limit: req.query.limit,
    });
    result.mock = adsMockEnabled();
    res.json(result);
  });
}

function str(value) {
  return value == null ? '' : String(value);
}

function toNum(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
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
