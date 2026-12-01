import { setDraft, setExcluded } from './actions.js';
import { toCsv } from './csv.js';
import { adsMockEnabled } from './mock.js';
import { mcpExecuteTool } from './composioMcp.js';
import { BUILTIN_PRESETS } from './presets.js';
import { queryProducts } from './query.js';
import { runSetupCheck } from './setup.js';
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
    const KNOWN_GOOGLEADS_ACCOUNTS = ['googleads_coft-refall', 'googleads_chest-damped'];
    const rawGoogleadsAccount = String(body.composio_googleads_account ?? existing?.composio_googleads_account ?? '').trim();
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
      // Per-store Google Ads Composio account slug (read-only use, no activate/delete/exclude).
      composio_googleads_account: KNOWN_GOOGLEADS_ACCOUNTS.includes(rawGoogleadsAccount) ? rawGoogleadsAccount : (existing?.composio_googleads_account || ''),
    };
    if (existing) {
      db.prepare(
        `UPDATE ads_accounts SET customer_id = ?, composio_connected_account_id = ?, composio_user_id = ?, login_customer_id = ?,
         exclude_label_index = ?, exclude_label_value = ?, roas_red_below = ?, roas_green_from = ?, enabled = ?,
         composio_googleads_account = ?, updated_at = ?
         WHERE store_slug = ? AND channel = 'google'`,
      ).run(
        next.customer_id, next.composio_connected_account_id, next.composio_user_id, next.login_customer_id,
        next.exclude_label_index, next.exclude_label_value, next.roas_red_below, next.roas_green_from, next.enabled,
        next.composio_googleads_account, now, slug,
      );
    } else {
      db.prepare(
        `INSERT INTO ads_accounts (store_slug, channel, customer_id, composio_connected_account_id, composio_user_id, login_customer_id,
         exclude_label_index, exclude_label_value, roas_red_below, roas_green_from, enabled, composio_googleads_account, created_at, updated_at)
         VALUES (?, 'google', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        slug, next.customer_id, next.composio_connected_account_id, next.composio_user_id, next.login_customer_id,
        next.exclude_label_index, next.exclude_label_value, next.roas_red_below, next.roas_green_from, next.enabled,
        next.composio_googleads_account, now, now,
      );
    }
    // Sync customer_id back to tracking_config
    if (next.customer_id) {
      const now3 = new Date().toISOString();
      db.prepare('UPDATE tracking_config SET ads_customer_id = ?, updated_at = ? WHERE store_slug = ?')
        .run(next.customer_id, now3, slug);
    }
    res.json({ account: publicAccount(getAccount(db, slug)) });
  });

  // Read-only setup checklist (§5.1 GAQL reads + the Shopify scope check).
  api.post('/ads/setup-check/:store', async (req, res) => {
    try {
      res.json(await runSetupCheck(db, req.params.store));
    } catch (error) {
      res.status(502).json({ error: error?.message || 'Setup check failed.' });
    }
  });

  // Read-only: list accessible Google Ads customer IDs via the store's Composio connection.
  // The user picks a customer ID from the returned list and saves it via PUT /ads/accounts/:store.
  api.post('/ads/detect-accounts/:store', async (req, res) => {
    const slug = req.params.store;
    const existing = getAccount(db, slug);
    const composioAccount = String(req.body?.composio_googleads_account || existing?.composio_googleads_account || '').trim();
    const key = (process.env.COMPOSIO_API_KEY || '').trim();
    if (!key) return res.status(400).json({ error: 'COMPOSIO_API_KEY is not set on the server.' });
    try {
      const result = await mcpExecuteTool(
        'GOOGLEADS_LIST_ACCESSIBLE_CUSTOMERS',
        {},
        { googleadsAccount: composioAccount || null, thought: 'MOAR read-only: list accessible Google Ads customers' },
      );
      // Composio returns { resource_names: ["customers/1234567890", ...] } or similar.
      const resourceNames = Array.isArray(result?.resource_names) ? result.resource_names
        : Array.isArray(result?.resourceNames) ? result.resourceNames
        : Array.isArray(result) ? result
        : [];
      const customerIds = resourceNames
        .map((name) => String(name).replace(/^customers\//, '').replace(/\D/g, ''))
        .filter((id) => id.length >= 6);
      res.json({ customer_ids: customerIds, composio_googleads_account: composioAccount });
    } catch (err) {
      res.status(502).json({ error: err?.message || 'Could not list accessible accounts.' });
    }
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

  // Pythago-exact CSV of all matched rows (no paging; Unmapped never becomes a row).
  api.get('/ads/export.csv', (req, res) => {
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
      all: true,
    });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="performance-${store}-${result.range.from}_${result.range.to}.csv"`);
    res.send(toCsv(result));
  });

  // Set to Draft. The server only ever writes 'draft'; any body that tries to
  // carry a status of its own is rejected outright.
  api.post('/ads/products/draft', async (req, res) => {
    const body = req.body || {};
    if (hasStatusField(body)) {
      return res.status(400).json({ error: 'This endpoint only sets Draft. Do not send a status.' });
    }
    if (body.confirm !== true) return res.status(400).json({ error: 'Confirm first.' });
    const ids = Array.isArray(body.ids) ? body.ids.filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ error: 'Pick at least one product.' });
    try {
      const results = await setDraft(db, String(body.store || 'adler-house'), ids);
      res.json({ results });
    } catch (error) {
      res.status(502).json({ error: error?.message || 'Draft failed.' });
    }
  });

  // Exclude / include from Google campaigns via the shopping label metafield.
  api.post('/ads/products/exclude', async (req, res) => {
    const body = req.body || {};
    const ids = Array.isArray(body.ids) ? body.ids.filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ error: 'Pick at least one product.' });
    const dryRun = body.dry_run === true;
    // A live write needs an explicit confirm, same as Set to Draft. Preview first.
    if (!dryRun && body.confirm !== true) return res.status(400).json({ error: 'Preview, then confirm.' });
    try {
      const result = await setExcluded(db, String(body.store || 'adler-house'), ids, {
        excluded: body.excluded !== false,
        dryRun,
      });
      res.json(result);
    } catch (error) {
      res.status(502).json({ error: error?.message || 'Exclude failed.' });
    }
  });

  // Filter chips: built-in presets (read-only) followed by user-saved filters, each with a match count.
  api.get('/ads/filters', (req, res) => {
    const store = String(req.query.store || 'adler-house');
    const range = { from: str(req.query.from), to: str(req.query.to) };
    const count = (params) => queryProducts(db, { store, ...range, limit: 1, ...params }).matched;
    const builtins = BUILTIN_PRESETS.map((preset) => ({
      id: preset.id,
      name: preset.label,
      builtin: true,
      filters: preset.filters,
      sort: preset.sort,
      dir: preset.dir,
      count: count({ preset: preset.id }),
    }));
    const saved = db
      .prepare(`SELECT * FROM ads_saved_filters WHERE store_slug IN ('', ?) ORDER BY id`)
      .all(store)
      .map((row) => ({
        id: row.id,
        name: row.name,
        builtin: false,
        filters: parseJson(row.filters_json),
        count: count({ filters: row.filters_json }),
      }));
    res.json({ filters: [...builtins, ...saved] });
  });

  api.post('/ads/filters', (req, res) => {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Name the filter first.' });
    if (BUILTIN_PRESETS.some((preset) => preset.label === name)) {
      return res.status(400).json({ error: 'That name belongs to a built-in preset.' });
    }
    const now = new Date().toISOString();
    const info = db.prepare(
      `INSERT INTO ads_saved_filters (store_slug, name, filters_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
    ).run(String(body.store || ''), name, JSON.stringify(body.filters || {}), now, now);
    const row = db.prepare('SELECT * FROM ads_saved_filters WHERE id = ?').get(info.lastInsertRowid);
    res.json({ filter: { id: row.id, name: row.name, builtin: false, filters: parseJson(row.filters_json) } });
  });

  api.patch('/ads/filters/:id', (req, res) => {
    const row = savedFilter(db, req.params.id, res);
    if (!row) return;
    const body = req.body || {};
    const name = body.name != null ? String(body.name).trim() : row.name;
    if (!name) return res.status(400).json({ error: 'Name the filter first.' });
    const filtersJson = body.filters != null ? JSON.stringify(body.filters) : row.filters_json;
    db.prepare('UPDATE ads_saved_filters SET name = ?, filters_json = ?, updated_at = ? WHERE id = ?')
      .run(name, filtersJson, new Date().toISOString(), row.id);
    res.json({ filter: { id: row.id, name, builtin: false, filters: parseJson(filtersJson) } });
  });

  api.delete('/ads/filters/:id', (req, res) => {
    const row = savedFilter(db, req.params.id, res);
    if (!row) return;
    db.prepare('DELETE FROM ads_saved_filters WHERE id = ?').run(row.id);
    res.json({ ok: true });
  });
}

// Built-ins live in code and have string ids; only numeric ids are saved rows.
function savedFilter(db, id, res) {
  if (BUILTIN_PRESETS.some((preset) => preset.id === id)) {
    res.status(400).json({ error: "Built-in presets can't be changed." });
    return null;
  }
  const row = /^\d+$/.test(String(id)) ? db.prepare('SELECT * FROM ads_saved_filters WHERE id = ?').get(Number(id)) : null;
  if (!row) {
    res.status(404).json({ error: 'No such saved filter.' });
    return null;
  }
  return row;
}

// True when a request body smuggles a status anywhere (top level or nested).
function hasStatusField(value) {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(hasStatusField);
  return Object.entries(value).some(([key, inner]) => key === 'status' || hasStatusField(inner));
}

function parseJson(value) {
  try { return JSON.parse(value || '{}'); } catch { return {}; }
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
    composio_googleads_account: row.composio_googleads_account || '',
    last_synced_at: row.last_synced_at,
    last_synced_through: row.last_synced_through,
    last_error: row.last_error,
  };
}
