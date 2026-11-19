// Push queue: build batch, run health check, push to GMC, record history, undo.

import { randomBytes } from 'node:crypto';
import { merchantExecute, buildUpsertArgs } from './merchant.js';

const HARD_MAX_CAP = 100;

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

/**
 * Enqueue a label change for one item.
 * Idempotent: replaces any existing queued entry for the same store/item/field.
 */
export function enqueue(db, store, item_id, field, old_value, new_value, source = 'auto') {
  // Remove any existing queued entry for this item+field (we'll replace with the latest intent)
  db.prepare(
    `DELETE FROM push_queue WHERE store = ? AND item_id = ? AND field = ? AND status = 'queued'`,
  ).run(store, item_id, field);

  if (old_value === new_value) return; // nothing changed

  db.prepare(
    `INSERT INTO push_queue (store, item_id, field, old_value, new_value, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(store, item_id, field, old_value, new_value, source, now());
}

/**
 * Dequeue all queued entries for an item (e.g. when manually overriding).
 */
export function dequeue(db, store, item_id, field = null) {
  if (field) {
    db.prepare(
      `DELETE FROM push_queue WHERE store = ? AND item_id = ? AND field = ? AND status = 'queued'`,
    ).run(store, item_id, field);
  } else {
    db.prepare(
      `DELETE FROM push_queue WHERE store = ? AND item_id = ? AND status = 'queued'`,
    ).run(store, item_id);
  }
}

/**
 * Build a batch: group queued items (manual first, then auto) up to daily_cap distinct items.
 * Returns Map<item_id, Array<push_queue_row>>.
 */
export function buildBatch(db, store, cap) {
  const effectiveCap = Math.min(cap, HARD_MAX_CAP);
  // manual ('m') > auto ('a') lexicographically — so ORDER BY source DESC puts manual first
  const rows = db.prepare(
    `SELECT * FROM push_queue WHERE store = ? AND status = 'queued'
     ORDER BY source DESC, created_at ASC`,
  ).all(store);

  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.item_id)) {
      if (groups.size >= effectiveCap) continue; // cap by distinct items
      groups.set(row.item_id, []);
    }
    groups.get(row.item_id).push(row);
  }
  return groups;
}

/**
 * Run the daily health check before pushing.
 * Saves a gmc_health snapshot; auto-pauses on new issues or rising disapprovals.
 * Fix 7: use GOOGLE_MERCHANT_LIST_ACCOUNT_ISSUES (real slug).
 */
export async function preflightHealthCheck(db, store, account) {
  let freshHealth = { account_issues: [], disapproved_count: 0, total_count: 0 };

  try {
    const data = await merchantExecute(
      'GOOGLE_MERCHANT_LIST_ACCOUNT_ISSUES',
      { parent_account_name: `accounts/${account.merchant_id}` },
      account,
    );
    freshHealth.account_issues = data?.accountIssues ?? data?.account_issues ?? [];
  } catch (err) {
    return {
      ok: false,
      reason: `Health check failed: ${err.message}`,
      health: freshHealth,
    };
  }

  // Count disapprovals from LIST_PRODUCTS item issues.
  // If this errors, FAIL the health check — we cannot assess disapprovals safely.
  try {
    let cursor;
    let disapproved = 0;
    let total = 0;
    do {
      const args = { parent_account_name: `accounts/${account.merchant_id}` };
      if (cursor) args.cursor = cursor;
      const data = await merchantExecute('GOOGLE_MERCHANT_LIST_PRODUCTS', args, account);
      const resources = data?.resources || data?.products || [];
      for (const p of resources) {
        total++;
        const issues = p.issues ?? p.itemIssues ?? [];
        if (issues.some((i) => /disapproved/i.test(i.resolution ?? i.servability ?? i.severity ?? ''))) {
          disapproved++;
        }
      }
      cursor = data?.nextPageToken ?? data?.next_page_token ?? data?.cursor ?? null;
    } while (cursor);
    freshHealth.disapproved_count = disapproved;
    freshHealth.total_count = total;
  } catch (err) {
    return {
      ok: false,
      reason: `LIST_PRODUCTS failed — cannot assess disapprovals: ${err.message}`,
      health: freshHealth,
    };
  }

  // Record the snapshot
  db.prepare(
    `INSERT INTO gmc_health (store, checked_at, account_issues, disapproved_count, total_count)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    store,
    now(),
    JSON.stringify(freshHealth.account_issues),
    freshHealth.disapproved_count,
    freshHealth.total_count,
  );

  // Check for account-level issues
  if (freshHealth.account_issues.length > 0) {
    return {
      ok: false,
      reason: `GMC account has ${freshHealth.account_issues.length} issue(s). Resolve before pushing.`,
      health: freshHealth,
    };
  }

  // Check disapprovals vs previous snapshot
  const prev = db.prepare(
    `SELECT disapproved_count FROM gmc_health WHERE store = ? ORDER BY checked_at DESC LIMIT 1 OFFSET 1`,
  ).get(store);

  if (prev) {
    const rise = freshHealth.disapproved_count - prev.disapproved_count;
    // Relative rise: > 10% compared to LAST count (not total)
    const relativeRise = prev.disapproved_count > 0
      ? rise / prev.disapproved_count
      : (rise > 0 ? 1 : 0);

    if (rise > 5 || relativeRise > 0.1) {
      return {
        ok: false,
        reason: `Disapproval RISE: ${prev.disapproved_count} → ${freshHealth.disapproved_count} (+${rise}, +${Math.round(relativeRise * 100)}% relative). Auto-paused.`,
        health: freshHealth,
      };
    }
  }

  return { ok: true, reason: null, health: freshHealth };
}

/**
 * Fix 3 — rollout cap: day 1=1, day 2=10, then daily_cap.
 * Returns { effectiveCap, updatedSettings } where updatedSettings contains fields to write back.
 */
function getRolloutCap(settings) {
  const today = new Date().toISOString().slice(0, 10);
  let rollout_day = settings.rollout_day ?? 0;
  let first_push_date = settings.first_push_date ?? '';
  let last_push_date = settings.last_push_date ?? '';
  let effectiveCap;
  const updates = {};

  if (!first_push_date) {
    // Day 1: first ever push
    first_push_date = today;
    rollout_day = 1;
    updates.first_push_date = first_push_date;
    updates.rollout_day = rollout_day;
    effectiveCap = 1;
  } else if (rollout_day === 1 && today > first_push_date) {
    // Day 2: date advanced since day 1
    rollout_day = 2;
    updates.rollout_day = rollout_day;
    effectiveCap = 10;
  } else if (rollout_day >= 2) {
    // Check if at least 2 days have passed since first push
    const daysSinceFirst = (new Date(today).getTime() - new Date(first_push_date).getTime()) / 86400000;
    if (daysSinceFirst >= 2 && rollout_day === 2) {
      rollout_day = 3;
      updates.rollout_day = rollout_day;
    }
    effectiveCap = rollout_day >= 3 ? (settings.daily_cap ?? 50) : 10;
  } else {
    // Still day 1 (same date)
    effectiveCap = 1;
  }

  // Track last_push_date for counting already-pushed today
  if (last_push_date !== today) {
    updates.last_push_date = today;
  }

  return { effectiveCap, updates, rollout_day, first_push_date };
}

/**
 * Push a batch of queued items to Merchant Center via Composio.
 * Fix 2: new merchantExecute signature { supplementalDsId, occupiedSlots }.
 * Fix 3: rollout cap.
 * Fix 7: pause on any push failure.
 */
export async function pushBatch(db, store, settings, account) {
  if (settings.paused) {
    throw new Error('Labelizer is paused. Resume in settings before pushing.');
  }
  if (!settings.supplemental_ds_id) {
    throw new Error('No supplemental data source ID. Create the data source first.');
  }

  const preflight = parseJson(settings.preflight, {});
  if (!preflight.scan_reviewed) {
    throw new Error('Phase 0 scan has not been reviewed. Review and confirm before pushing.');
  }

  const health = await preflightHealthCheck(db, store, account);
  if (!health.ok) {
    db.prepare(`UPDATE label_settings SET paused = 1, updated_at = ? WHERE store = ?`).run(now(), store);
    throw new Error(health.reason);
  }

  // Ramp cap: day1=1, day2=10, then daily_cap (hard max 100)
  const { effectiveCap, updates, rollout_day, first_push_date } = getRolloutCap(settings);
  // Subtract items already pushed today from the cap
  const alreadyPushed = todayPushCount(db, store);
  const capToUse = Math.max(0, effectiveCap - alreadyPushed);

  // Apply rollout updates immediately
  if (Object.keys(updates).length) {
    const fields = Object.entries(updates).map(([k]) => `${k} = ?`).join(', ');
    db.prepare(`UPDATE label_settings SET ${fields}, updated_at = ? WHERE store = ?`)
      .run(...Object.values(updates), now(), store);
  }

  const batch = buildBatch(db, store, capToUse);
  if (!batch.size) return { pushed: 0, failed: 0, skipped: 0, batch_id: null, rollout_day, first_push_date };

  const batch_id = `lb_${randomBytes(6).toString('hex')}`;
  const slotMap = parseJson(settings.slot_map, {});
  // Occupied slots from the Phase 0 scan report
  const occupiedSlots = preflight.scan?.occupied_slots ?? [];

  let pushed = 0, failed = 0, skipped = 0;
  let anyFailed = false;

  for (const [item_id, rows] of batch) {
    const itemRow = db.prepare(
      `SELECT il.*, pl.season AS parent_season
       FROM item_labels il
       LEFT JOIN parent_labels pl ON il.store = pl.store AND il.product_id = pl.product_id
       WHERE il.store = ? AND il.item_id = ?`,
    ).get(store, item_id);

    if (!itemRow) {
      for (const row of rows) {
        db.prepare(`UPDATE push_queue SET status = 'failed', batch_id = ? WHERE id = ?`).run(batch_id, row.id);
      }
      failed++;
      anyFailed = true;
      continue;
    }

    // Fix 2: build args in new shape (labelsBySlot -> body.productAttributes)
    const labelsBySlot = buildLabelsBySlot(itemRow, slotMap);
    const args = buildUpsertArgs({
      offerId: item_id,
      feedLabel: settings.feed_label || '',
      contentLanguage: settings.content_language || '',
      labelsBySlot,
      dataSource: settings.supplemental_ds_id,
      parentAccountName: account.merchant_id ? `accounts/${account.merchant_id}` : '',
    });

    try {
      await merchantExecute(
        'GOOGLE_MERCHANT_UPSERT_PRODUCT_INPUT',
        args,
        account,
        { supplementalDsId: settings.supplemental_ds_id, occupiedSlots },
      );

      const stamp = now();
      db.prepare(
        `UPDATE item_labels SET pushed_at = ?, updated_at = ? WHERE store = ? AND item_id = ?`,
      ).run(stamp, stamp, store, item_id);

      for (const row of rows) {
        db.prepare(`UPDATE push_queue SET status = 'pushed', batch_id = ? WHERE id = ?`).run(batch_id, row.id);
        db.prepare(
          `INSERT INTO label_changes (store, batch_id, item_id, field, old_value, new_value, source, pushed_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(store, batch_id, item_id, row.field, row.old_value, row.new_value, row.source, stamp, stamp);
      }
      pushed++;
    } catch (err) {
      for (const row of rows) {
        db.prepare(`UPDATE push_queue SET status = 'failed', batch_id = ? WHERE id = ?`).run(batch_id, row.id);
      }
      failed++;
      anyFailed = true;
    }
  }

  // Fix 7: pause on any push failure
  if (anyFailed) {
    db.prepare(`UPDATE label_settings SET paused = 1, updated_at = ? WHERE store = ?`).run(now(), store);
  }

  return { pushed, failed, skipped, batch_id, rollout_day, first_push_date };
}

/**
 * Build a labelsBySlot map from an item_labels row using the slot map.
 * Returns { slotNumber: value } for use with buildUpsertArgs.
 */
function buildLabelsBySlot(itemRow, slotMap) {
  const labelsBySlot = {};
  const season = itemRow.season_override ?? itemRow.parent_season ?? 'Evergreen';
  const perf = itemRow.perf_label ?? '';

  if (slotMap.season != null && slotMap.season !== 2) {
    labelsBySlot[slotMap.season] = season;
  }
  if (slotMap.performance != null && slotMap.performance !== 2) {
    labelsBySlot[slotMap.performance] = perf;
  }
  return labelsBySlot;
}

/**
 * Fix 4 — Undo: full label re-send with all mapped slots, update tables, keep history on failure.
 */
export async function undoBatch(db, store, batchId, settings, account) {
  const changes = db.prepare(
    `SELECT * FROM label_changes WHERE store = ? AND batch_id = ? ORDER BY id ASC`,
  ).all(store, batchId);

  if (!changes.length) throw new Error('Batch not found or already undone.');

  const slotMap = parseJson(settings.slot_map, {});
  let undone = 0, failed = 0;
  let anySuccess = false;

  // Group changes by item_id and collect old values per field
  const byItem = new Map();
  for (const c of changes) {
    if (!byItem.has(c.item_id)) byItem.set(c.item_id, {});
    byItem.get(c.item_id)[c.field] = c.old_value;
  }

  for (const [item_id, fieldOlds] of byItem) {
    // Fix 4: build FULL label upsert with ALL mapped slots using old values
    // Start from current item state, then override with old values
    const itemRow = db.prepare(
      `SELECT il.*, pl.season AS parent_season
       FROM item_labels il
       LEFT JOIN parent_labels pl ON il.store = pl.store AND il.product_id = pl.product_id
       WHERE il.store = ? AND il.item_id = ?`,
    ).get(store, item_id);

    // Build labelsBySlot: use old values for changed fields, current for others
    const labelsBySlot = {};
    const currentSeason = fieldOlds.season ?? (itemRow?.season_override ?? itemRow?.parent_season ?? 'Evergreen');
    const currentPerf = fieldOlds.performance ?? (itemRow?.perf_label ?? '');

    if (slotMap.season != null && slotMap.season !== 2) {
      labelsBySlot[slotMap.season] = currentSeason;
    }
    if (slotMap.performance != null && slotMap.performance !== 2) {
      labelsBySlot[slotMap.performance] = currentPerf;
    }

    const args = buildUpsertArgs({
      offerId: item_id,
      feedLabel: settings.feed_label || '',
      contentLanguage: settings.content_language || '',
      labelsBySlot,
      dataSource: settings.supplemental_ds_id,
      parentAccountName: account.merchant_id ? `accounts/${account.merchant_id}` : '',
    });

    try {
      await merchantExecute(
        'GOOGLE_MERCHANT_UPSERT_PRODUCT_INPUT',
        args,
        account,
        { supplementalDsId: settings.supplemental_ds_id, occupiedSlots: [] },
      );

      // Fix 4: update item_labels and parent_labels to reflect old values
      const stamp = now();
      if (itemRow) {
        if (fieldOlds.season != null) {
          db.prepare(
            `UPDATE item_labels SET season_override = ?, updated_at = ? WHERE store = ? AND item_id = ?`,
          ).run(fieldOlds.season === '' ? null : fieldOlds.season, stamp, store, item_id);
        }
        if (fieldOlds.performance != null) {
          db.prepare(
            `UPDATE item_labels SET perf_label = ?, updated_at = ? WHERE store = ? AND item_id = ?`,
          ).run(fieldOlds.performance, stamp, store, item_id);
          // Update parent perf_label_agg if needed
          if (itemRow.product_id) {
            const siblingPerfs = db.prepare(
              `SELECT perf_label FROM item_labels WHERE store = ? AND product_id = ?`,
            ).all(store, itemRow.product_id).map((r) => r.perf_label).filter(Boolean);
            const agg = siblingPerfs.length ? siblingPerfs[0] : '';
            db.prepare(
              `UPDATE parent_labels SET perf_label_agg = ?, updated_at = ? WHERE store = ? AND product_id = ?`,
            ).run(agg, stamp, store, itemRow.product_id);
          }
        }
      }

      undone++;
      anySuccess = true;
    } catch {
      failed++;
    }
  }

  // Fix 4: only delete from label_changes if at least partial success
  if (anySuccess) {
    db.prepare(`DELETE FROM label_changes WHERE store = ? AND batch_id = ?`).run(store, batchId);
  }

  return { undone, failed };
}

/**
 * Get today's push count for the store.
 * Counts DISTINCT item_ids from label_changes where pushed_at >= today (UTC).
 * Any item that was pushed today counts, regardless of later status (verified/failed).
 */
export function todayPushCount(db, store) {
  const today = new Date().toISOString().slice(0, 10);
  const row = db.prepare(
    `SELECT COUNT(DISTINCT item_id) AS n FROM label_changes
     WHERE store = ? AND pushed_at >= ?`,
  ).get(store, today);
  return row?.n ?? 0;
}

/**
 * List recent batches (groups of changes by batch_id).
 */
export function listBatches(db, store, limit = 50) {
  const rows = db.prepare(
    `SELECT batch_id, MIN(created_at) AS pushed_at, COUNT(*) AS change_count,
            COUNT(DISTINCT item_id) AS item_count
     FROM label_changes WHERE store = ? AND batch_id != ''
     GROUP BY batch_id ORDER BY pushed_at DESC LIMIT ?`,
  ).all(store, limit);
  return rows;
}
