import { computePerfLabel, aggregateVariantStats, applySticky, shouldInherit, effectiveSeason } from './engine.js';
import { defaultStore } from '../storeFeatures.js';
import { merchantExecute } from './merchant.js';
import { SHOPIFY_API_VERSION } from '../shopifyVersion.js';
import { runScan } from './scan.js';
import { enqueue, dequeue, pushBatch, undoBatch, buildBatch, todayPushCount, listBatches } from './queue.js';

function now() {
  return new Date().toISOString();
}

function parseJson(text, fallback) {
  try {
    return JSON.parse(text || '') ?? fallback;
  } catch {
    return fallback;
  }
}

function getSettings(db, store) {
  return db.prepare(`SELECT * FROM label_settings WHERE store = ?`).get(store) ?? null;
}

function getAccount(settings) {
  return {
    merchant_id: settings.merchant_id || '',
    composio_connected_account_id: settings.composio_connected_account_id || '',
    composio_user_id: settings.composio_user_id || '',
  };
}

function publicSettings(row) {
  if (!row) return null;
  const preflight = parseJson(row.preflight, {});
  const PREFLIGHT_KEYS = ['scan_reviewed', 'no_account_warnings', 'has_contact_page', 'has_shipping_page', 'has_returns_page', 'has_privacy_page'];
  const writes_enabled = PREFLIGHT_KEYS.every((k) => Boolean(preflight[k]));
  return {
    store: row.store,
    target_roas: row.target_roas,
    breakeven_roas: row.breakeven_roas,
    aov: row.aov,
    window_days: row.window_days,
    new_days: row.new_days,
    new_impr: row.new_impr,
    zombie_days: row.zombie_days,
    sticky_days: row.sticky_days,
    slot_map: parseJson(row.slot_map, {}),
    supplemental_ds_id: row.supplemental_ds_id,
    primary_ds_id: row.primary_ds_id,
    feed_label: row.feed_label,
    content_language: row.content_language,
    daily_cap: row.daily_cap,
    paused: Boolean(row.paused),
    preflight,
    writes_enabled,
    rollout_day: row.rollout_day ?? 0,
    first_push_date: row.first_push_date ?? '',
    merchant_id: row.merchant_id,
    composio_connected_account_id: row.composio_connected_account_id ? '(set)' : '',
    merchant_configured: Boolean(row.merchant_id && row.composio_connected_account_id),
    updated_at: row.updated_at,
  };
}

function itemFilterClause(store, { q = '', season = '', perf = '', locked = '', overridden = '', pending = '' } = {}) {
  const where = ['il.store = ?', "il.product_id != ''"];
  const params = [store];

  if (q) {
    where.push('(il.item_id LIKE ? OR pl.product_id LIKE ?)');
    params.push(`%${q}%`, `%${q}%`);
  }
  if (season) {
    where.push('(COALESCE(il.season_override, pl.season, ?) = ?)');
    params.push('Evergreen', season);
  }
  if (perf) {
    where.push('il.perf_label = ?');
    params.push(perf);
  }
  if (locked === '1') {
    where.push('(il.perf_locked = 1 OR pl.perf_locked = 1)');
  }
  if (overridden === '1') {
    where.push('il.season_override IS NOT NULL');
  }
  if (pending === '1') {
    where.push(`EXISTS (SELECT 1 FROM push_queue pq WHERE pq.store = il.store AND pq.item_id = il.item_id AND pq.status = 'queued')`);
  }

  return { where, params };
}

// Every product_id matching the filters (no pagination) — used by select-all-filtered.
export function getFilteredProductIds(db, store, opts = {}) {
  const { where, params } = itemFilterClause(store, opts);
  return db.prepare(
    `SELECT DISTINCT il.product_id FROM item_labels il
     LEFT JOIN parent_labels pl ON il.store = pl.store AND il.product_id = pl.product_id
     WHERE ${where.join(' AND ')}
     ORDER BY il.product_id`,
  ).all(...params).map((r) => r.product_id);
}

function getParentsWithVariants(db, store, { page = 1, limit = 50, ...filters } = {}) {
  const { where, params } = itemFilterClause(store, filters);
  const offset = (Math.max(1, page) - 1) * limit;

  // Get distinct product_ids matching filters
  const productIds = db.prepare(
    `SELECT DISTINCT il.product_id FROM item_labels il
     LEFT JOIN parent_labels pl ON il.store = pl.store AND il.product_id = pl.product_id
     WHERE ${where.join(' AND ')}
     ORDER BY il.product_id LIMIT ? OFFSET ?`,
  ).all(...params, limit, offset).map((r) => r.product_id);

  if (!productIds.length) return [];

  // Get parent rows
  const placeholders = productIds.map(() => '?').join(',');
  const parents = db.prepare(
    `SELECT * FROM parent_labels WHERE store = ? AND product_id IN (${placeholders})`,
  ).all(store, ...productIds);

  const parentMap = Object.fromEntries(parents.map((p) => [p.product_id, p]));

  // Get all variants for these products
  const variants = db.prepare(
    `SELECT il.*, pq.status AS queue_status
     FROM item_labels il
     LEFT JOIN (
       SELECT store, item_id, MAX(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS status
       FROM push_queue WHERE store = ? GROUP BY item_id
     ) pq ON il.store = pq.store AND il.item_id = pq.item_id
     WHERE il.store = ? AND il.product_id IN (${placeholders})
     ORDER BY il.variant_id`,
  ).all(store, store, ...productIds);

  // Group variants by product_id
  const variantsByProduct = {};
  for (const v of variants) {
    if (!variantsByProduct[v.product_id]) variantsByProduct[v.product_id] = [];
    variantsByProduct[v.product_id].push(v);
  }

  return productIds.map((pid) => {
    const parent = parentMap[pid] ?? {
      store,
      product_id: pid,
      season: 'Evergreen',
      season_manual: 0,
      perf_label_agg: '',
      perf_locked: 0,
      stats_agg: '{}',
    };
    const pvs = variantsByProduct[pid] ?? [];
    return formatParent(parent, pvs);
  });
}

function formatParent(parent, variants) {
  const statsAgg = parseJson(parent.stats_agg, {});
  return {
    product_id: parent.product_id,
    title: parent.title || '',
    image_url: parent.image_url || '',
    season: parent.season,
    season_manual: Boolean(parent.season_manual),
    perf_label_agg: parent.perf_label_agg,
    perf_locked: Boolean(parent.perf_locked),
    stats_agg: statsAgg,
    updated_at: parent.updated_at,
    variants: variants.map(formatVariant),
  };
}

function formatVariant(v) {
  return {
    item_id: v.item_id,
    product_id: v.product_id,
    variant_id: v.variant_id,
    season_override: v.season_override ?? null,
    perf_label: v.perf_label,
    perf_source: v.perf_source,
    perf_locked: Boolean(v.perf_locked),
    pending: v.queue_status === 1 || Boolean(v.queue_status),
    stats: parseJson(v.stats, {}),
    gmc_labels: parseJson(v.gmc_labels, {}),
    synced_at: v.synced_at,
    pushed_at: v.pushed_at,
    updated_at: v.updated_at,
  };
}

/**
 * Run the performance label engine for one store and update item_labels.
 * Returns a summary of changes (dry_run = true for preview only).
 */
function runEngine(db, store, dry_run = false) {
  const settings = getSettings(db, store);
  if (!settings) return { error: 'Store not found in label_settings.' };

  const params = {
    target_roas: settings.target_roas,
    breakeven_roas: settings.breakeven_roas,
    aov: settings.aov,
    new_days: settings.new_days,
    new_impr: settings.new_impr,
    zombie_days: settings.zombie_days,
    sticky_days: settings.sticky_days,
  };

  const items = db.prepare(`SELECT * FROM item_labels WHERE store = ?`).all(store);
  const stamp = now();
  const changes = [];

  // Group by product_id for parent aggregation
  const byProduct = {};
  for (const item of items) {
    if (!byProduct[item.product_id]) byProduct[item.product_id] = [];
    byProduct[item.product_id].push(item);
  }

  for (const [productId, productItems] of Object.entries(byProduct)) {
    // Compute variant-level labels
    const variantResults = productItems.map((item) => {
      const stats = parseJson(item.stats, {});
      const rawLabel = computePerfLabel(stats, params, item.first_seen_at || item.synced_at || stamp);
      const { label: stickyLabel, downgradeStartedAt } = applySticky(
        item.perf_label,
        rawLabel,
        item.downgrade_started_at || null,
        params.sticky_days,
        stamp,
      );
      return { item, stats, rawLabel, stickyLabel, downgradeStartedAt };
    });

    // Compute parent aggregation
    const agg = aggregateVariantStats(
      variantResults.map((v) => ({
        stats: v.stats,
        firstSeenAt: v.item.first_seen_at || v.item.synced_at || stamp,
      })),
    );
    const parentRawLabel = computePerfLabel(agg.stats, params, agg.firstSeenAt);

    // Apply inheritance and update
    for (const { item, stickyLabel, downgradeStartedAt } of variantResults) {
      if (item.perf_locked) continue; // engine never overwrites locked labels

      const inherited = shouldInherit(stickyLabel, parentRawLabel);
      const finalLabel = inherited ? parentRawLabel : stickyLabel;
      const finalSource = inherited ? 'inherited' : 'own';

      const changed = finalLabel !== item.perf_label;
      if (changed) {
        changes.push({
          item_id: item.item_id,
          product_id: item.product_id,
          old: item.perf_label,
          new: finalLabel,
          source: finalSource,
        });
      }

      if (!dry_run) {
        db.prepare(
          `UPDATE item_labels SET perf_label = ?, perf_source = ?, downgrade_started_at = ?, updated_at = ?
           WHERE store = ? AND item_id = ?`,
        ).run(
          finalLabel,
          finalSource,
          downgradeStartedAt || '',
          stamp,
          store,
          item.item_id,
        );

        if (changed) {
          enqueue(db, store, item.item_id, 'performance', item.perf_label, finalLabel, 'auto');
        }
      }
    }

    // Update parent aggregate label
    if (!dry_run) {
      const parentRow = db.prepare(
        `SELECT * FROM parent_labels WHERE store = ? AND product_id = ?`,
      ).get(store, productId);

      if (parentRow) {
        const parentSticky = applySticky(
          parentRow.perf_label_agg,
          parentRawLabel,
          null,
          params.sticky_days,
          stamp,
        );
        db.prepare(
          `UPDATE parent_labels SET perf_label_agg = ?, stats_agg = ?, updated_at = ?
           WHERE store = ? AND product_id = ?`,
        ).run(
          parentSticky.label,
          JSON.stringify(agg.stats),
          stamp,
          store,
          productId,
        );
      }
    }
  }

  return { changes: changes.length, dry_run, details: dry_run ? changes : [] };
}

export function mountLabelizer(api, db) {
  // ── Settings ──────────────────────────────────────────────────────────────

  api.get('/labelizer/settings', (req, res) => {
    const store = String(req.query.store || defaultStore(db));
    const row = getSettings(db, store);
    res.json({ settings: publicSettings(row) });
  });

  api.put('/labelizer/settings', (req, res) => {
    const store = String(req.query.store || req.body?.store || defaultStore(db));
    const existing = getSettings(db, store);
    if (!existing) return res.status(404).json({ error: 'Store not found.' });

    const b = req.body || {};

    // Fix 1: refuse supplemental_ds_id and primary_ds_id — set by scan and ds/create only
    if ('supplemental_ds_id' in b || 'primary_ds_id' in b) {
      return res.status(400).json({ error: 'supplemental_ds_id and primary_ds_id are set by scan and ds/create only.' });
    }

    const slotMap = b.slot_map != null ? JSON.stringify(b.slot_map) : existing.slot_map;

    // Validate slot_map: never slot 2
    if (b.slot_map) {
      for (const val of Object.values(b.slot_map)) {
        if (val === 2) return res.status(400).json({ error: 'Slot 2 is blocked.' });
      }
    }

    const cap = b.daily_cap != null ? Math.min(Math.max(1, Number(b.daily_cap) || 50), 100) : existing.daily_cap;

    // Fix 7: allow updating preflight check booleans
    let preflight = parseJson(existing.preflight, {});
    if (b.preflight && typeof b.preflight === 'object') {
      const allowedChecks = ['scan_reviewed', 'no_account_warnings', 'has_contact_page', 'has_shipping_page', 'has_returns_page', 'has_privacy_page'];
      for (const key of allowedChecks) {
        if (key in b.preflight) preflight[key] = Boolean(b.preflight[key]);
      }
    }

    db.prepare(
      `UPDATE label_settings SET
         target_roas = ?, breakeven_roas = ?, aov = ?,
         window_days = ?, new_days = ?, new_impr = ?, zombie_days = ?, sticky_days = ?,
         slot_map = ?,
         feed_label = ?, content_language = ?,
         daily_cap = ?, paused = ?,
         preflight = ?,
         merchant_id = ?, composio_connected_account_id = ?, composio_user_id = ?,
         updated_at = ?
       WHERE store = ?`,
    ).run(
      b.target_roas ?? existing.target_roas,
      b.breakeven_roas ?? existing.breakeven_roas,
      b.aov ?? existing.aov,
      b.window_days ?? existing.window_days,
      b.new_days ?? existing.new_days,
      b.new_impr ?? existing.new_impr,
      b.zombie_days ?? existing.zombie_days,
      b.sticky_days ?? existing.sticky_days,
      slotMap,
      b.feed_label ?? existing.feed_label,
      b.content_language ?? existing.content_language,
      cap,
      b.paused != null ? (b.paused ? 1 : 0) : existing.paused,
      JSON.stringify(preflight),
      b.merchant_id ?? existing.merchant_id,
      b.composio_connected_account_id ?? existing.composio_connected_account_id,
      b.composio_user_id ?? existing.composio_user_id,
      now(),
      store,
    );
    res.json({ settings: publicSettings(getSettings(db, store)) });
  });

  // ── Scan (Phase 0) ────────────────────────────────────────────────────────

  api.post('/labelizer/scan', async (req, res) => {
    const store = String(req.body?.store || defaultStore(db));
    const settings = getSettings(db, store);
    if (!settings) return res.status(404).json({ error: 'Store not found.' });
    if (!settings.merchant_id || !settings.composio_connected_account_id) {
      return res.status(400).json({ error: 'Configure merchant_id and composio_connected_account_id first.' });
    }

    try {
      const report = await runScan(getAccount(settings));
      // Store report in preflight (merge with existing, preserve scan_reviewed)
      const prev = parseJson(settings.preflight, {});
      const preflight = { ...prev, scan: report, scan_reviewed: false };
      db.prepare(`UPDATE label_settings SET preflight = ?, updated_at = ? WHERE store = ?`)
        .run(JSON.stringify(preflight), now(), store);

      res.json({ report });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  api.post('/labelizer/scan/confirm', (req, res) => {
    const store = String(req.body?.store || defaultStore(db));
    const settings = getSettings(db, store);
    if (!settings) return res.status(404).json({ error: 'Store not found.' });

    const preflight = parseJson(settings.preflight, {});
    if (!preflight.scan) {
      return res.status(400).json({ error: 'Run scan first.' });
    }
    preflight.scan_reviewed = true;

    // Auto-set primary_ds_id from scan report
    const primaryId = preflight.scan?.primary_source?.id || '';
    const updates = primaryId
      ? `preflight = ?, primary_ds_id = ?, updated_at = ?`
      : `preflight = ?, updated_at = ?`;
    const args = primaryId
      ? [JSON.stringify(preflight), primaryId, now(), store]
      : [JSON.stringify(preflight), now(), store];
    db.prepare(`UPDATE label_settings SET ${updates} WHERE store = ?`).run(...args);

    res.json({ ok: true, settings: publicSettings(getSettings(db, store)) });
  });

  // ── Create supplemental data source (once only) ───────────────────────────

  api.post('/labelizer/ds/create', async (req, res) => {
    const store = String(req.body?.store || defaultStore(db));
    const settings = getSettings(db, store);
    if (!settings) return res.status(404).json({ error: 'Store not found.' });
    if (settings.supplemental_ds_id) {
      return res.status(400).json({
        error: 'Supplemental data source already exists.',
        supplemental_ds_id: settings.supplemental_ds_id,
      });
    }

    // Require explicit confirm: body must contain { confirm_store: '<store slug>' }
    if (req.body?.confirm_store !== store) {
      return res.status(400).json({ error: 'confirm_store must equal the store slug to proceed.' });
    }
    if (!settings.primary_ds_id) {
      return res.status(400).json({ error: 'Set primary_ds_id from the scan report first.' });
    }

    try {
      const data = await merchantExecute(
        'GOOGLE_MERCHANT_CREATE_DATA_SOURCE',
        {
          parent_account_name: `accounts/${settings.merchant_id}`,
          body: {
            displayName: 'MOAR Labels',
            supplementalProductDataSource: {
              feedLabel: settings.feed_label || '',
              contentLanguage: settings.content_language || '',
            },
          },
        },
        getAccount(settings),
      );

      const dsId = String(data?.name ?? data?.id ?? data?.datasource_id ?? '');
      if (!dsId) return res.status(502).json({ error: 'Data source created but ID not returned. Check GMC.' });

      db.prepare(`UPDATE label_settings SET supplemental_ds_id = ?, updated_at = ? WHERE store = ?`)
        .run(dsId, now(), store);

      res.json({ supplemental_ds_id: dsId, settings: publicSettings(getSettings(db, store)) });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // ── Items ─────────────────────────────────────────────────────────────────

  // Select-all-filtered: every product_id matching the current filters, across all pages.
  api.get('/labelizer/items/ids', (req, res) => {
    const store = String(req.query.store || defaultStore(db));
    const product_ids = getFilteredProductIds(db, store, {
      q: req.query.q || '',
      season: req.query.season || '',
      perf: req.query.perf || '',
      locked: req.query.locked || '',
      overridden: req.query.overridden || '',
      pending: req.query.pending || '',
    });
    res.json({ product_ids, total: product_ids.length });
  });

  api.get('/labelizer/items', (req, res) => {
    const store = String(req.query.store || defaultStore(db));
    const opts = {
      q: req.query.q || '',
      season: req.query.season || '',
      perf: req.query.perf || '',
      locked: req.query.locked || '',
      overridden: req.query.overridden || '',
      pending: req.query.pending || '',
      page: Math.max(1, Number(req.query.page) || 1),
      limit: Math.min(100, Math.max(1, Number(req.query.limit) || 50)),
    };
    const parents = getParentsWithVariants(db, store, opts);
    res.json({ parents, page: opts.page, limit: opts.limit });
  });

  // Set season at parent level (all variants inherit unless overridden)
  api.put('/labelizer/season', (req, res) => {
    const { store = defaultStore(db), product_id, season } = req.body || {};
    if (!product_id) return res.status(400).json({ error: 'product_id required.' });
    if (!['Evergreen', 'Summer', 'Winter'].includes(season)) {
      return res.status(400).json({ error: 'season must be Evergreen, Summer, or Winter.' });
    }

    const parentRow = db.prepare(`SELECT * FROM parent_labels WHERE store = ? AND product_id = ?`).get(store, product_id);
    if (!parentRow) return res.status(404).json({ error: 'Product not found.' });

    const oldSeason = parentRow.season;
    db.prepare(
      `UPDATE parent_labels SET season = ?, season_manual = 1, updated_at = ? WHERE store = ? AND product_id = ?`,
    ).run(season, now(), store, product_id);

    // Queue pushes for all variants that don't have their own season_override
    const variants = db.prepare(
      `SELECT item_id, season_override FROM item_labels WHERE store = ? AND product_id = ? AND season_override IS NULL`,
    ).all(store, product_id);

    for (const v of variants) {
      enqueue(db, store, v.item_id, 'season', oldSeason, season, 'manual');
    }

    res.json({ ok: true, queued: variants.length });
  });

  // Set season override on a specific variant
  api.put('/labelizer/season/override', (req, res) => {
    const { store = defaultStore(db), item_id, season } = req.body || {};
    if (!item_id) return res.status(400).json({ error: 'item_id required.' });

    if (season !== null && !['Evergreen', 'Summer', 'Winter'].includes(season)) {
      return res.status(400).json({ error: 'season must be Evergreen, Summer, Winter, or null.' });
    }

    const item = db.prepare(`SELECT * FROM item_labels WHERE store = ? AND item_id = ?`).get(store, item_id);
    if (!item) return res.status(404).json({ error: 'Item not found.' });

    const parent = db.prepare(`SELECT season FROM parent_labels WHERE store = ? AND product_id = ?`).get(store, item.product_id);
    const oldSeason = item.season_override ?? parent?.season ?? 'Evergreen';
    const newSeason = season === null ? (parent?.season ?? 'Evergreen') : season;

    db.prepare(
      `UPDATE item_labels SET season_override = ?, updated_at = ? WHERE store = ? AND item_id = ?`,
    ).run(season ?? null, now(), store, item_id);

    if (oldSeason !== newSeason) {
      enqueue(db, store, item_id, 'season', oldSeason, newSeason, 'manual');
    }

    res.json({ ok: true });
  });

  // Set performance label manually (auto-locks)
  api.put('/labelizer/perf', (req, res) => {
    const { store = defaultStore(db), item_id, label } = req.body || {};
    if (!item_id) return res.status(400).json({ error: 'item_id required.' });

    const validLabels = ['new', 'zombie', 'champion', 'waster', 'potential', 'sleeper'];
    if (!validLabels.includes(label)) {
      return res.status(400).json({ error: `label must be one of: ${validLabels.join(', ')}` });
    }

    const item = db.prepare(`SELECT * FROM item_labels WHERE store = ? AND item_id = ?`).get(store, item_id);
    if (!item) return res.status(404).json({ error: 'Item not found.' });

    const oldLabel = item.perf_label;
    db.prepare(
      `UPDATE item_labels SET perf_label = ?, perf_source = 'manual', perf_locked = 1, downgrade_started_at = '', updated_at = ?
       WHERE store = ? AND item_id = ?`,
    ).run(label, now(), store, item_id);

    if (oldLabel !== label) {
      enqueue(db, store, item_id, 'performance', oldLabel, label, 'manual');
    }

    res.json({ ok: true });
  });

  // Unlock performance label (returns item to auto on next engine run)
  api.post('/labelizer/perf/unlock', (req, res) => {
    const { store = defaultStore(db), item_ids } = req.body || {};
    if (!Array.isArray(item_ids) || !item_ids.length) {
      return res.status(400).json({ error: 'item_ids array required.' });
    }
    const stamp = now();
    for (const item_id of item_ids) {
      db.prepare(
        `UPDATE item_labels SET perf_locked = 0, downgrade_started_at = '', updated_at = ? WHERE store = ? AND item_id = ?`,
      ).run(stamp, store, item_id);
    }
    res.json({ ok: true, unlocked: item_ids.length });
  });

  // Bulk operations
  api.post('/labelizer/bulk', (req, res) => {
    const { store = defaultStore(db), action, item_ids: rawItemIds, product_ids, season, perf_label } = req.body || {};
    const stamp = now();
    // Selections can span pages (select-all-filtered), so item-level actions may
    // send product_ids only; expand them to every variant item_id server-side.
    let item_ids = rawItemIds;
    if (!Array.isArray(item_ids) && Array.isArray(product_ids)) {
      const byProduct = db.prepare(`SELECT item_id FROM item_labels WHERE store = ? AND product_id = ?`);
      item_ids = product_ids.flatMap((pid) => byProduct.all(store, String(pid)).map((r) => r.item_id));
    }

    if (action === 'set_season' && season) {
      if (!['Evergreen', 'Summer', 'Winter'].includes(season)) {
        return res.status(400).json({ error: 'Invalid season.' });
      }
      let count = 0;
      if (Array.isArray(product_ids)) {
        for (const product_id of product_ids) {
          const parent = db.prepare(`SELECT season FROM parent_labels WHERE store = ? AND product_id = ?`).get(store, product_id);
          if (!parent) continue;
          db.prepare(
            `UPDATE parent_labels SET season = ?, season_manual = 1, updated_at = ? WHERE store = ? AND product_id = ?`,
          ).run(season, stamp, store, product_id);
          const variants = db.prepare(
            `SELECT item_id FROM item_labels WHERE store = ? AND product_id = ? AND season_override IS NULL`,
          ).all(store, product_id);
          for (const v of variants) {
            enqueue(db, store, v.item_id, 'season', parent.season, season, 'manual');
            count++;
          }
        }
      }
      return res.json({ ok: true, queued: count });
    }

    if (action === 'set_perf' && perf_label) {
      const validLabels = ['new', 'zombie', 'champion', 'waster', 'potential', 'sleeper'];
      if (!validLabels.includes(perf_label)) {
        return res.status(400).json({ error: 'Invalid perf_label.' });
      }
      let count = 0;
      if (Array.isArray(item_ids)) {
        for (const item_id of item_ids) {
          const item = db.prepare(`SELECT perf_label FROM item_labels WHERE store = ? AND item_id = ?`).get(store, item_id);
          if (!item) continue;
          db.prepare(
            `UPDATE item_labels SET perf_label = ?, perf_source = 'manual', perf_locked = 1, updated_at = ? WHERE store = ? AND item_id = ?`,
          ).run(perf_label, stamp, store, item_id);
          enqueue(db, store, item_id, 'performance', item.perf_label, perf_label, 'manual');
          count++;
        }
      }
      return res.json({ ok: true, queued: count });
    }

    if (action === 'lock') {
      let count = 0;
      if (Array.isArray(item_ids)) {
        for (const item_id of item_ids) {
          db.prepare(`UPDATE item_labels SET perf_locked = 1, updated_at = ? WHERE store = ? AND item_id = ?`).run(stamp, store, item_id);
          count++;
        }
      }
      return res.json({ ok: true, locked: count });
    }

    if (action === 'unlock') {
      let count = 0;
      if (Array.isArray(item_ids)) {
        for (const item_id of item_ids) {
          db.prepare(
            `UPDATE item_labels SET perf_locked = 0, downgrade_started_at = '', updated_at = ? WHERE store = ? AND item_id = ?`,
          ).run(stamp, store, item_id);
          count++;
        }
      }
      return res.json({ ok: true, unlocked: count });
    }

    if (action === 'reset_to_parent') {
      let count = 0;
      if (Array.isArray(item_ids)) {
        for (const item_id of item_ids) {
          const item = db.prepare(`SELECT product_id, season_override FROM item_labels WHERE store = ? AND item_id = ?`).get(store, item_id);
          if (!item || item.season_override == null) continue;
          const parent = db.prepare(`SELECT season FROM parent_labels WHERE store = ? AND product_id = ?`).get(store, item.product_id);
          const newSeason = parent?.season ?? 'Evergreen';
          db.prepare(`UPDATE item_labels SET season_override = NULL, updated_at = ? WHERE store = ? AND item_id = ?`).run(stamp, store, item_id);
          enqueue(db, store, item_id, 'season', item.season_override, newSeason, 'manual');
          count++;
        }
      }
      return res.json({ ok: true, reset: count });
    }

    res.status(400).json({ error: 'Unknown action.' });
  });

  // ── Engine ────────────────────────────────────────────────────────────────

  api.post('/labelizer/engine/run', (req, res) => {
    const store = String(req.body?.store || defaultStore(db));
    const dry_run = Boolean(req.body?.dry_run);
    const result = runEngine(db, store, dry_run);
    if (result.error) return res.status(400).json({ error: result.error });
    res.json(result);
  });

  // ── Queue ─────────────────────────────────────────────────────────────────

  api.get('/labelizer/queue', (req, res) => {
    const store = String(req.query.store || defaultStore(db));
    const settings = getSettings(db, store);
    const queued = db.prepare(
      `SELECT * FROM push_queue WHERE store = ? AND status = 'queued' ORDER BY source DESC, created_at ASC`,
    ).all(store);
    const pushed_today = todayPushCount(db, store);
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const awaiting_verification = db.prepare(
      `SELECT COUNT(DISTINCT item_id) AS n FROM push_queue WHERE store = ? AND status = 'pushed' AND created_at < ?`,
    ).get(store, yesterday + 'T23:59:59Z')?.n ?? 0;
    const pub = settings ? publicSettings(settings) : null;
    res.json({
      queued,
      queued_count: queued.length,
      pushed_today,
      awaiting_verification,
      daily_cap: settings?.daily_cap ?? 50,
      paused: Boolean(settings?.paused),
      writes_enabled: pub ? pub.writes_enabled : false,
    });
  });

  api.post('/labelizer/queue/push', async (req, res) => {
    const store = String(req.body?.store || defaultStore(db));
    const settings = getSettings(db, store);
    if (!settings) return res.status(404).json({ error: 'Store not found.' });

    const pub = publicSettings(settings);
    if (!pub.writes_enabled) {
      return res.status(400).json({ error: 'Preflight checklist incomplete. Complete all checks before pushing.' });
    }

    try {
      const result = await pushBatch(db, store, settings, getAccount(settings));
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  api.post('/labelizer/queue/undo/:batchId', async (req, res) => {
    const store = String(req.body?.store || defaultStore(db));
    const batchId = req.params.batchId;
    const settings = getSettings(db, store);
    if (!settings) return res.status(404).json({ error: 'Store not found.' });

    try {
      const result = await undoBatch(db, store, batchId, settings, getAccount(settings));
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ── History ───────────────────────────────────────────────────────────────

  api.get('/labelizer/history', (req, res) => {
    const store = String(req.query.store || defaultStore(db));
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const batches = listBatches(db, store, limit);
    res.json({ batches });
  });

  api.get('/labelizer/history/:batchId', (req, res) => {
    const store = String(req.query.store || defaultStore(db));
    const changes = db.prepare(
      `SELECT * FROM label_changes WHERE store = ? AND batch_id = ? ORDER BY id ASC`,
    ).all(store, req.params.batchId);
    res.json({ changes });
  });

  // ── Health ────────────────────────────────────────────────────────────────

  api.get('/labelizer/health', (req, res) => {
    const store = String(req.query.store || defaultStore(db));
    const rows = db.prepare(
      `SELECT * FROM gmc_health WHERE store = ? ORDER BY checked_at DESC LIMIT 20`,
    ).all(store);
    res.json({
      snapshots: rows.map((r) => ({
        ...r,
        account_issues: parseJson(r.account_issues, []),
      })),
    });
  });

  // ── Upsert item_labels from Shopify/Ads data ──────────────────────────────
  // Called by ads sync or manual import to seed the item_labels table.

  api.post('/labelizer/items/upsert', (req, res) => {
    const { store = defaultStore(db), items } = req.body || {};
    if (!Array.isArray(items) || !items.length) {
      return res.status(400).json({ error: 'items array required.' });
    }
    const stamp = now();
    let upserted = 0;
    for (const item of items) {
      const { item_id, product_id, variant_id, stats, gmc_labels, synced_at, first_seen_at } = item;
      if (!item_id) continue;
      db.prepare(
        `INSERT INTO item_labels (store, item_id, product_id, variant_id, stats, gmc_labels, first_seen_at, synced_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(store, item_id) DO UPDATE SET
           product_id = excluded.product_id,
           variant_id = excluded.variant_id,
           stats = excluded.stats,
           gmc_labels = excluded.gmc_labels,
           first_seen_at = CASE WHEN excluded.first_seen_at != '' THEN excluded.first_seen_at ELSE item_labels.first_seen_at END,
           synced_at = excluded.synced_at,
           updated_at = excluded.updated_at`,
      ).run(
        store,
        item_id,
        product_id || '',
        variant_id || '',
        JSON.stringify(stats || {}),
        JSON.stringify(gmc_labels || {}),
        first_seen_at || '',
        synced_at || stamp,
        stamp,
      );

      // Ensure parent_labels row exists
      db.prepare(
        `INSERT OR IGNORE INTO parent_labels (store, product_id, updated_at)
         VALUES (?, ?, ?)`,
      ).run(store, product_id || '', stamp);

      upserted++;
    }
    res.json({ upserted });
  });

  // Shopify first_seen_at via Admin GraphQL
  api.post('/labelizer/items/sync-shopify', async (req, res) => {
    const store = String(req.body?.store || defaultStore(db));
    const { getStore: getStoreRow } = await import('../db.js');
    const { shopifyAdminFetch } = await import('../shopifyAuth.js');
    const storeRow = getStoreRow(db, store);
    if (!storeRow || !storeRow.shopify_domain) {
      return res.status(400).json({ error: 'Shopify not connected for this store.' });
    }

    const QUERY = `query ($cursor: String) {
      productVariants(first: 250, after: $cursor) {
        edges { cursor node { id legacyResourceId createdAt product { legacyResourceId title featuredMedia { preview { image { url } } } } } }
        pageInfo { hasNextPage }
      }
    }`;

    try {
      let updated = 0;
      let cursor = null;
      const url = `https://${storeRow.shopify_domain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;
      do {
        const resp = await shopifyAdminFetch(db, storeRow, url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: QUERY, variables: { cursor } }),
        });
        const json = await resp.json().catch(() => ({}));
        const edges = json.data?.productVariants?.edges || [];
        const hasNext = json.data?.productVariants?.pageInfo?.hasNextPage;

        for (const { node, cursor: c } of edges) {
          cursor = c;
          const productId = node.product?.legacyResourceId || '';
          const variantId = node.legacyResourceId || '';
          const createdAt = node.createdAt || '';
          if (!variantId || !createdAt) continue;
          // Match GMC offerId format: shopify_<country>_<product>_<variant> (lowercase)
          const settings_ = getSettings(db, store);
          const feedLabel = (settings_?.feed_label || 'GB').toLowerCase();
          const item_id = `shopify_${feedLabel}_${productId}_${variantId}`;
          // Upsert: create missing rows, update first_seen_at on existing ones
          db.prepare(
            `INSERT INTO item_labels (store, item_id, product_id, variant_id, first_seen_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(store, item_id) DO UPDATE SET
               product_id = excluded.product_id,
               variant_id = excluded.variant_id,
               first_seen_at = CASE WHEN item_labels.first_seen_at = '' OR item_labels.first_seen_at IS NULL
                                THEN excluded.first_seen_at ELSE item_labels.first_seen_at END,
               updated_at = excluded.updated_at`,
          ).run(store, item_id, productId, variantId, createdAt, now());
          // Populate parent_labels title + image_url from Shopify
          const pTitle = node.product?.title || '';
          const pImage = node.product?.featuredMedia?.preview?.image?.url || '';
          db.prepare(
            `INSERT INTO parent_labels (store, product_id, title, image_url, updated_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(store, product_id) DO UPDATE SET
               title = CASE WHEN excluded.title != '' THEN excluded.title ELSE parent_labels.title END,
               image_url = CASE WHEN excluded.image_url != '' THEN excluded.image_url ELSE parent_labels.image_url END,
               updated_at = excluded.updated_at`,
          ).run(store, productId, pTitle, pImage, now());
          updated++;
        }
        if (!hasNext) break;
      } while (cursor);
      res.json({ updated });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // Ads stats fill from ads_daily per item
  api.post('/labelizer/items/sync-ads', (req, res) => {
    const store = String(req.body?.store || defaultStore(db));
    const settings = getSettings(db, store);
    if (!settings) return res.status(404).json({ error: 'Store not found.' });
    const window_days = Number(req.body?.window_days || settings.window_days || 30);
    const since = new Date(Date.now() - window_days * 86400000).toISOString().slice(0, 10);

    try {
      // ads_daily has per-item rows with item_id and conversions_value
      const rows = db.prepare(
        `SELECT item_id, product_id, variant_id, impressions, clicks, cost_micros, conversions, conversions_value, date
         FROM ads_daily WHERE store_slug = ? AND date >= ? AND item_id IS NOT NULL AND item_id != ''`,
      ).all(store, since);

      let updated = 0;
      const byItem = {};
      for (const row of rows) {
        // Normalise to lower case to match GMC offerId case (shopify_gb_...)
        const key = String(row.item_id).trim().toLowerCase();
        if (!key) continue;
        if (!byItem[key]) byItem[key] = { stats: { impr: 0, clicks: 0, cost: 0, conv: 0, value: 0 }, product_id: '', variant_id: '' };
        const entry = byItem[key];
        entry.stats.impr += Number(row.impressions) || 0;
        entry.stats.clicks += Number(row.clicks) || 0;
        entry.stats.cost += (Number(row.cost_micros) || 0) / 1e6;
        entry.stats.conv += Number(row.conversions) || 0;
        entry.stats.value += Number(row.conversions_value) || 0;
        if (!entry.product_id && row.product_id) entry.product_id = String(row.product_id);
        if (!entry.variant_id && row.variant_id) entry.variant_id = String(row.variant_id);
      }

      const upsertItem = db.prepare(
        `INSERT INTO item_labels (store, item_id, product_id, variant_id, stats, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(store, item_id) DO UPDATE SET
           stats = excluded.stats,
           product_id = CASE WHEN excluded.product_id != '' THEN excluded.product_id ELSE item_labels.product_id END,
           variant_id = CASE WHEN excluded.variant_id != '' THEN excluded.variant_id ELSE item_labels.variant_id END,
           updated_at = excluded.updated_at`,
      );
      const ensureParent = db.prepare(`INSERT OR IGNORE INTO parent_labels (store, product_id, updated_at) VALUES (?, ?, ?)`);
      for (const [item_id, entry] of Object.entries(byItem)) {
        const stats = entry.stats;
        stats.roas = stats.cost > 0 ? stats.value / stats.cost : 0;
        // Fall back to the Shopify offerId shape shopify_<country>_<productId>_<variantId>.
        const m = /^shopify_[a-z]{2}_(\d+)_(\d+)$/.exec(item_id);
        const productId = entry.product_id || (m ? m[1] : '');
        const variantId = entry.variant_id || (m ? m[2] : '');
        upsertItem.run(store, item_id, productId, variantId, JSON.stringify(stats), now());
        // Never create a parent row with an empty product id.
        if (productId) ensureParent.run(store, productId, now());
        updated++;
      }
      res.json({ updated });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Fix 8 — Next-day verification
  api.post('/labelizer/verify', async (req, res) => {
    const store = String(req.body?.store || defaultStore(db));
    const settings = getSettings(db, store);
    if (!settings) return res.status(404).json({ error: 'Store not found.' });

    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const pushed = db.prepare(
      `SELECT DISTINCT pq.item_id, pq.batch_id
       FROM push_queue pq
       WHERE pq.store = ? AND pq.status = 'pushed' AND pq.created_at < ?`,
    ).all(store, yesterday + 'T23:59:59Z');

    if (!pushed.length) return res.json({ verified: 0, failed: 0, checked: 0 });

    const slotMap = parseJson(settings.slot_map, {});
    let verified = 0, failed = 0;

    for (const row of pushed) {
      try {
        const feedLabel = settings.feed_label || 'GB';
        const contentLang = settings.content_language || 'en';
        const data = await merchantExecute(
          'GOOGLE_MERCHANT_GET_PRODUCT',
          { product_name: `accounts/${settings.merchant_id}/products/${contentLang}~${feedLabel}~${row.item_id}` },
          getAccount(settings),
        );
        const product = data?.product ?? data;
        const attrs = product?.attributes ?? product?.productAttributes ?? {};

        // Check that custom labels match what we pushed
        const changes = db.prepare(
          `SELECT field, new_value FROM label_changes WHERE store = ? AND item_id = ? AND batch_id = ? ORDER BY id DESC`,
        ).all(store, row.item_id, row.batch_id);

        let matches = true;
        for (const change of changes) {
          if (change.field === 'season' && slotMap.season != null) {
            const gmcVal = attrs[`customLabel${slotMap.season}`] ?? attrs[`custom_label_${slotMap.season}`] ?? '';
            if (gmcVal !== change.new_value) { matches = false; break; }
          }
          if (change.field === 'performance' && slotMap.performance != null) {
            const gmcVal = attrs[`customLabel${slotMap.performance}`] ?? attrs[`custom_label_${slotMap.performance}`] ?? '';
            if (gmcVal !== change.new_value) { matches = false; break; }
          }
        }

        const newStatus = matches ? 'verified' : 'failed';
        db.prepare(`UPDATE push_queue SET status = ? WHERE store = ? AND item_id = ? AND status = 'pushed'`)
          .run(newStatus, store, row.item_id);
        if (matches) verified++; else failed++;
      } catch {
        failed++;
      }
    }

    res.json({ verified, failed, checked: pushed.length });
  });

  // Fix 8 — awaiting_verification count in GET /labelizer/queue
  // (already overridden above; this provides it via settings response)
}
