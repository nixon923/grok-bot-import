/**
 * R43 MCP tool implementations — pure (db, args) → result functions.
 * No HTTP, no AI, no Shopify publish. All tools are read-only or
 * draft-only: nothing ever publishes or sets a product Active.
 * R50: ready_check, push_to_shopify (guarded), find_similar, import_items, get_rules.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { listShelf, skipPick, dailyCapInfo } from '../picks/repo.js';
import { importShelfPicks } from '../picks/shelfImport.js';
import { listSpyFinds } from '../spy/repo.js';
import { familyKey } from '../picks/engine.js';
import { titleTokens } from '../spy/signals.js';
import { listV2Jobs } from '../importv2/pipeline.js';
import { patchImportItem } from '../importv2/editItem.js';
import { renameOptionValue, removeOptionValue } from '../importv2/variantEdit.js';
import { commitImageOrder } from '../importv2/galleryReorder.js';
import { syncGalleryFromJob } from '../importv2/sharedGallery.js';
import { dataDirectory } from '../media.js';
import { finishJob } from '../importv2/finish.js';
import { readyCheck } from '../importv2/readyCheck.js';
import { getStore, listStores } from '../db.js';
import { enqueueShopifyPush, activateShopifyProduct, writePushLog, updatePushLog } from '../importv2/shopifyPush.js';
import { convertToStoreCurrency } from '../spy/fx.js';
import { enqueueImportJob } from '../importv2/jobQueue.js';
import { createImportGroup } from '../importv2/pipeline.js';
import { enqueueIntake } from '../intake/run.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function dbRows(db, sql, ...params) {
  return db.prepare(sql).all(...params).map((r) => ({ ...r }));
}

function dbOne(db, sql, ...params) {
  const r = db.prepare(sql).get(...params);
  return r ? { ...r } : null;
}

function imageRefHits(img, ref) {
  if (!img || !ref) return false;
  const id = String(img.id || '');
  const url = String(img.url || '');
  const pipe = String(img.pipeline_url || '');
  const file = String(img.filename || '');
  if (id && id === ref) return true;
  if (file && (file === ref || file.replace(/\.[a-z0-9]+$/i, '') === ref)) return true;
  if (url && (url === ref || url.split('?')[0] === ref || url.includes(ref))) return true;
  if (pipe && (pipe === ref || pipe.includes(ref))) return true;
  return false;
}

// ─── get_shelf ─────────────────────────────────────────────────────────────────
export function getShelf(db, { store, include_off_season = false }) {
  const shelf = listShelf(db, { store: store || undefined, season: include_off_season ? 'all' : 'auto' });
  const items = (shelf.items || []).slice(0, 50).map((item) => ({
    id: item.id,
    ref: item.source === 'spy' ? `spy:${item.source_id}` : item.source === 'find' ? `find:${item.source_id}` : null,
    title: (item.title || '').slice(0, 120),
    tags: item.tags || [],
    badges: item.tags || [],
    price: item.price || '',
    cost: item.cogs != null ? item.cogs : null,
    needs_1688: item.source === 'spy',
    source: item.source,
    season: item.season || '',
    season_source: item.season_source || '',
  }));
  return {
    store: shelf.store,
    open: shelf.open,
    quota: shelf.quota,
    settings: shelf.settings || null,
    items,
  };
}

// ─── import_from_shelf ─────────────────────────────────────────────────────────
export async function importFromShelf(db, { store, ids }, opts = {}) {
  const pickIds = (Array.isArray(ids) ? ids : []).slice(0, 50).map(Number).filter((n) => n > 0);
  if (!pickIds.length) throw new Error('No valid ids.');

  for (const id of pickIds) {
    const row = dbOne(db, 'SELECT store_slug, status FROM pick_items WHERE id = ?', id);
    if (!row) throw new Error(`Pick ${id} not found.`);
    if (row.store_slug !== store) throw new Error(`Pick ${id} belongs to ${row.store_slug}, not ${store}.`);
    if (row.status !== 'open' && row.status !== 'accepted') {
      throw new Error(`Pick ${id} is ${row.status}, not importable.`);
    }
  }

  // R98: Import v2 path (same as Spy Competitors import), not legacy candidates.
  const result = await importShelfPicks(db, pickIds, opts);
  const out = { accepted: result.accepted, results: result.results, failed: result.failed };
  if (result.capMessage) out.cap_message = result.capMessage;
  return out;
}

// ─── dismiss ───────────────────────────────────────────────────────────────────
export function dismissPicks(db, { store, ids }) {
  const pickIds = (Array.isArray(ids) ? ids : []).slice(0, 50).map(Number).filter((n) => n > 0);
  if (!pickIds.length) throw new Error('No valid ids.');

  const dismissed = [];
  for (const id of pickIds) {
    const row = dbOne(db, 'SELECT store_slug, status FROM pick_items WHERE id = ?', id);
    if (!row) throw new Error(`Pick ${id} not found.`);
    if (row.store_slug !== store) throw new Error(`Pick ${id} belongs to ${row.store_slug}, not ${store}.`);
    skipPick(db, id);
    dismissed.push(id);
  }
  return { dismissed };
}

// ─── set_season ────────────────────────────────────────────────────────────────
export function setSeason(db, { ids, season }) {
  const normalizedSeason = String(season || '').toLowerCase();
  if (!['winter', 'summer', 'evergreen'].includes(normalizedSeason)) {
    throw new Error('season must be Winter, Summer, or Evergreen.');
  }
  const pickIds = (Array.isArray(ids) ? ids : []).map(Number).filter((n) => n > 0);
  if (!pickIds.length) throw new Error('No valid ids.');

  let changed = 0;
  const spySourceIds = new Set();
  const findSourceIds = new Set();

  for (const id of pickIds) {
    const row = dbOne(db, 'SELECT id, season, source, source_id FROM pick_items WHERE id = ?', id);
    if (!row) continue;
    db.prepare('UPDATE pick_items SET season = ?, season_source = \'claude\' WHERE id = ?').run(normalizedSeason, id);
    changed++;
    if (row.source === 'spy' && row.source_id) spySourceIds.add(row.source_id);
    if (row.source === 'find' && row.source_id) findSourceIds.add(row.source_id);
  }

  for (const sourceId of spySourceIds) {
    db.prepare('UPDATE spy_products SET class_season = ?, class_season_source = \'claude\' WHERE id = ?').run(normalizedSeason, sourceId);
  }

  for (const sourceId of findSourceIds) {
    db.prepare('UPDATE spy_finds SET season = ? WHERE id = ?').run(normalizedSeason, sourceId);
  }

  return { changed, season: normalizedSeason };
}

// ─── list_drafts ───────────────────────────────────────────────────────────────
export function listDrafts(db, { store, status }) {
  const statusValue = status || 'review';
  const valid = ['review', 'ready', 'in_progress', 'failed', 'all'];
  if (!valid.includes(statusValue)) throw new Error(`status must be one of: ${valid.join(', ')}.`);

  const jobs = listV2Jobs(db, {
    store: store || undefined,
    lane: statusValue,
    limit: 50,
    offset: 0,
  });

  const formatted = jobs.map((job) => {
    let payload = {};
    try { payload = JSON.parse(job.payload_json || '{}'); } catch {}
    const copy = payload.copy || {};

    let openDoubts = 0;
    try {
      openDoubts = db.prepare(
        "SELECT COUNT(*) AS n FROM import_doubts WHERE intake_job_id = ? AND status = 'open'",
      ).get(job.id)?.n || 0;
    } catch { /* table may not exist */ }

    return {
      id: job.id,
      store: job.store_slug,
      title: (copy.title || job.title || '').slice(0, 120),
      lane: job.lane || 'processing',
      confidence: payload.confidence || null,
      open_doubts: openDoubts,
      pushed: Boolean(job.shopify_product_id),
    };
  });

  let awaiting1688 = 0;
  try {
    const q = store
      ? "SELECT COUNT(*) AS n FROM candidates WHERE store_slug = ? AND supplier_url LIKE 'https://pending.sourcing.invalid/%' AND status = 'candidate'"
      : "SELECT COUNT(*) AS n FROM candidates WHERE supplier_url LIKE 'https://pending.sourcing.invalid/%' AND status = 'candidate'";
    awaiting1688 = db.prepare(q).get(...(store ? [store] : []))?.n || 0;
  } catch { /* ok */ }

  return { jobs: formatted, awaiting_1688: awaiting1688 };
}

// ─── get_draft ─────────────────────────────────────────────────────────────────
export function getDraft(db, { id }) {
  const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(id);
  if (!job) throw new Error('Job not found.');

  let payload = {};
  try { payload = JSON.parse(job.payload_json || '{}'); } catch {}
  const copy = payload.copy || {};

  const opts = payload.shopifyOptions || [];
  const variantOptionValues = opts.map((opt) => ({
    name: opt.name,
    values: (opt.values || []).map((v) => String(v.name || v.value || '')).filter(Boolean),
  }));

  const gallery = payload.image_pipeline?.gallery || [];
  const dropped = payload.image_pipeline?.dropped || [];
  const images = [
    ...gallery.map((img, i) => ({
      id: img.id || `gallery-${i}`,
      type: img.type || 'product',
      view: 'gallery',
      kept: true,
      order: i,
    })),
    ...dropped.map((img, i) => ({
      id: img.id || `dropped-${i}`,
      type: img.type || 'product',
      view: 'dropped',
      kept: false,
      order: i,
    })),
  ];

  let openDoubts = [];
  try {
    openDoubts = db.prepare(
      "SELECT id, question, options_json, created_at FROM import_doubts WHERE intake_job_id = ? AND status = 'open' ORDER BY created_at ASC",
    ).all(id).map((d) => ({
      id: d.id,
      question: d.question,
      options: (() => { try { return JSON.parse(d.options_json); } catch { return []; } })(),
      created_at: d.created_at,
    }));
  } catch { /* ok */ }

  let flags = [];
  try { flags = JSON.parse(job.flags_json || '[]'); } catch {}

  return {
    id: job.id,
    store: job.store_slug,
    title: (copy.title || job.title || '').slice(0, 120),
    seo_title: copy.seo_title || '',
    description: (copy.description_html || copy.description || '').slice(0, 1500),
    price: copy.price || copy.sale_price || '',
    compare_at: copy.compare_at || '',
    variant_option_values: variantOptionValues,
    images,
    flags,
    open_doubts: openDoubts,
    pushed: Boolean(job.shopify_product_id),
    lane: job.lane || 'processing',
  };
}

// ─── edit_draft ────────────────────────────────────────────────────────────────
const ALLOWED_PATCH_KEYS = new Set([
  'title', 'seo_title', 'description', 'keywords',
  'variant_renames', 'variant_remove', 'image_order', 'image_remove',
]);
const FORBIDDEN_KEYS = ['price', 'compare_at', 'status', 'tags'];

export function editDraft(db, { id, patch }) {
  const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(id);
  if (!job) throw new Error('Job not found.');
  if (job.shopify_product_id) {
    throw new Error('This product has already been pushed to Shopify and cannot be edited here.');
  }

  for (const key of FORBIDDEN_KEYS) {
    if (key in patch) throw new Error(`Field "${key}" cannot be changed via this tool.`);
  }
  for (const key of Object.keys(patch)) {
    if (!ALLOWED_PATCH_KEYS.has(key)) throw new Error(`Unknown patch field "${key}".`);
  }

  let payload;
  try { payload = JSON.parse(job.payload_json || '{}'); } catch { payload = {}; }

  const actions = [];

  // Copy fields
  const copyFields = {};
  if (patch.title !== undefined) copyFields.title = patch.title;
  if (patch.seo_title !== undefined) copyFields.seo_title = patch.seo_title;
  if (patch.description !== undefined) copyFields.description = patch.description;
  if (patch.keywords !== undefined) copyFields.keywords = patch.keywords;

  if (Object.keys(copyFields).length > 0) {
    const r = patchImportItem(db, id, copyFields);
    if (r.error) throw new Error(r.error);
    actions.push({ type: 'copy', edits: r.edits });
    // Reload payload after patchImportItem wrote it
    const updated = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(id);
    if (updated) {
      try { payload = JSON.parse(updated.payload_json || '{}'); } catch {}
    }
  }

  let imageChanged = false;

  // Variant renames
  if (Array.isArray(patch.variant_renames)) {
    for (const { option, from, to } of patch.variant_renames) {
      const r = renameOptionValue(payload, { option, from, to });
      if (r.error) throw new Error(`variant_rename (${from} → ${to}): ${r.error}`);
      actions.push({ type: 'variant_rename', option, from, to, renamed: r.renamed });
    }
    db.prepare('UPDATE intake_jobs SET payload_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(payload), new Date().toISOString(), id);
  }

  // Variant removals
  if (Array.isArray(patch.variant_remove)) {
    for (const { option, value } of patch.variant_remove) {
      const r = removeOptionValue(payload, { option, value });
      if (r.error) throw new Error(`variant_remove (${value}): ${r.error}`);
      actions.push({ type: 'variant_remove', option, value, removed: r.removed });
    }
    db.prepare('UPDATE intake_jobs SET payload_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(payload), new Date().toISOString(), id);
  }

  // Image reorder
  if (Array.isArray(patch.image_order)) {
    const pipeline = payload.image_pipeline || {};
    payload.image_pipeline = pipeline;
    commitImageOrder(pipeline, patch.image_order);
    actions.push({ type: 'image_order', keys: patch.image_order.length });
    db.prepare('UPDATE intake_jobs SET payload_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(payload), new Date().toISOString(), id);
    imageChanged = true;
  }

  // Image remove (move to supplier tray)
  if (patch.image_remove !== undefined) {
    const imageKey = String(patch.image_remove || '');
    if (imageKey) {
      const pipeline = payload.image_pipeline || {};
      payload.image_pipeline = pipeline;
      const gallery = Array.isArray(pipeline.gallery) ? pipeline.gallery : [];
      const ref = imageKey;
      const idx = gallery.findIndex((g) => imageRefHits(g, ref));
      if (idx >= 0) {
        const removed = gallery.splice(idx, 1)[0];
        if (!Array.isArray(pipeline.dropped)) pipeline.dropped = [];
        pipeline.dropped.push({
          id: removed.id,
          url: removed.url || '',
          source_url: removed.source_url || removed.url || '',
          reason: 'manual_drop',
        });
        // Non-generated images go into the supplier tray so they can be re-added
        const isGenerated = removed.type === 'generated';
        if (!isGenerated) {
          if (!Array.isArray(pipeline.supplier_tray)) pipeline.supplier_tray = [];
          if (!pipeline.supplier_tray.some((t) => t.id === removed.id)) {
            pipeline.supplier_tray.push({
              id: removed.id,
              url: removed.source_url || removed.url || removed.pipeline_url || '',
              source_url: removed.source_url || removed.url || '',
              type: removed.type || 'product',
              file: removed.file || '',
              filename: removed.filename || '',
              reason: 'removed_from_gallery',
            });
          }
        }
        pipeline.gallery = gallery;
        actions.push({ type: 'image_remove', id: imageKey });
      } else {
        actions.push({ type: 'image_remove', id: imageKey, skipped: 'not found in gallery' });
      }
      db.prepare('UPDATE intake_jobs SET payload_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(payload), new Date().toISOString(), id);
      imageChanged = true;
    }
  }

  // Sync gallery to siblings after any image change
  if (imageChanged) {
    try { syncGalleryFromJob(db, id, dataDirectory()); } catch { /* non-critical */ }
  }

  return { ok: true, id, actions };
}

// ─── flag ──────────────────────────────────────────────────────────────────────
export function flagDraft(db, { id, question, options }) {
  const job = db.prepare('SELECT id, store_slug FROM intake_jobs WHERE id = ?').get(id);
  if (!job) throw new Error('Job not found.');

  const q = String(question || '').trim().slice(0, 280);
  if (!q) throw new Error('Question required.');

  const opts = Array.isArray(options) && options.length ? options : ['Yes', 'No', 'Not sure'];

  // Dedup: skip if open doubt with same question already exists
  try {
    const existing = db.prepare(
      "SELECT id FROM import_doubts WHERE intake_job_id = ? AND status = 'open' AND question = ?",
    ).get(job.id, q);
    if (existing) return { ok: true, id: existing.id, duplicate: true };
  } catch { /* table may not exist */ }

  const doubtId = `id_${randomBytes(6).toString('hex')}`;
  const stamp = new Date().toISOString();
  db.prepare(
    "INSERT INTO import_doubts (id, intake_job_id, store_slug, kind, question, options_json, status, created_at) VALUES (?, ?, ?, 'claude_flag', ?, ?, 'open', ?)",
  ).run(doubtId, job.id, job.store_slug, q, JSON.stringify(opts), stamp);

  return { ok: true, id: doubtId };
}

// ─── competitor_gap ────────────────────────────────────────────────────────────
export function competitorGap(db, { store, limit }) {
  if (!store) throw new Error('store is required.');
  const maxLimit = Math.min(50, Math.max(1, Number(limit) || 20));

  // Best-ranked spy products from non-own competitor stores
  const spyRaw = dbRows(db, `
    SELECT p.id, p.title, p.product_url, p.image_url, p.price, p.first_seen_at,
           MIN(r.rank) AS best_rank, COUNT(DISTINCT p.store_id) AS store_count
    FROM spy_products p
    JOIN spy_stores s ON s.id = p.store_id
    JOIN spy_ranks r ON r.product_id = p.id AND r.list = 'best'
    WHERE s.cohort != 'own' AND p.status != 'skipped' AND r.rank IS NOT NULL
    GROUP BY p.id
    ORDER BY best_rank ASC
    LIMIT 2000
  `);

  // Compute family_key per product and de-dup: keep the best-ranked row per family
  const familyMap = new Map(); // fk → best entry
  for (const item of spyRaw) {
    const fk = familyKey({ title: item.title, image_url: item.image_url, source: 'spy', source_id: item.id });
    const prev = familyMap.get(fk);
    if (!prev || item.best_rank < prev.best_rank) {
      familyMap.set(fk, {
        fk,
        spy_id: item.id,
        title: item.title,
        product_url: item.product_url,
        price: item.price,
        first_seen_at: item.first_seen_at,
        best_rank: item.best_rank,
        store_count: item.store_count,
      });
    } else if (prev) {
      prev.store_count = Math.max(prev.store_count, item.store_count);
    }
  }

  // Build catalog keys for the target store (own spy + product_link_index)
  const catalogKeys = new Set();

  const ownSpyRows = dbRows(db, `
    SELECT p.title, p.image_url
    FROM spy_products p JOIN spy_stores s ON s.id = p.store_id
    WHERE s.cohort = 'own' AND s.own_slug = ?
  `, store);
  for (const r of ownSpyRows) {
    catalogKeys.add(familyKey({ title: r.title, image_url: r.image_url, source: 'own', source_id: 0 }));
  }

  const indexRows = dbRows(db, `SELECT title, image_url FROM product_link_index WHERE store_slug = ? AND status != 'skipped'`, store);
  for (const r of indexRows) {
    catalogKeys.add(familyKey({ title: r.title, image_url: r.image_url, source: 'lookup', source_id: 0 }));
  }

  // Open pick_items on this store's shelf
  const shelfFkSet = new Set();
  dbRows(db, `SELECT family_key FROM pick_items WHERE store_slug = ? AND status = 'open'`, store)
    .forEach((r) => shelfFkSet.add(r.family_key));

  // Dismissed + accepted (pick_skips)
  const skippedFkSet = new Set();
  dbRows(db, `SELECT family_key FROM pick_skips WHERE store_slug = ?`, store)
    .forEach((r) => skippedFkSet.add(r.family_key));

  // Accepted pick_items (belt-and-suspenders beyond pick_skips)
  dbRows(db, `SELECT family_key FROM pick_items WHERE store_slug = ? AND status = 'accepted'`, store)
    .forEach((r) => skippedFkSet.add(r.family_key));

  // Sort by best_rank and filter
  const sorted = [...familyMap.values()].sort((a, b) => a.best_rank - b.best_rank);

  const results = [];
  for (const entry of sorted) {
    if (catalogKeys.has(entry.fk)) continue; // Already in store catalog
    if (skippedFkSet.has(entry.fk)) continue; // Dismissed or accepted

    results.push({
      ref: `spy:${entry.spy_id || ''}`,
      title: (entry.title || '').slice(0, 120),
      best_rank: entry.best_rank,
      competitor_stores: entry.store_count,
      competitor_url: entry.product_url || '',
      price: entry.price || '',
      first_seen: entry.first_seen_at || '',
      on_shelf: shelfFkSet.has(entry.fk),
    });

    if (results.length >= maxLimit) break;
  }

  return { store, items: results };
}

// ─── list_unseasoned ────────────────────────────────────────────────────────────
export function listUnseasoned(db, { store, limit = 25 }) {
  if (!store) throw new Error('store is required.');
  const maxLimit = Math.min(50, Math.max(1, Math.round(Number(limit) || 25)));
  const rows = db.prepare(`
    SELECT id, title, tags_json, department, source, product_url, season_source, created_at
    FROM pick_items
    WHERE store_slug = ? AND status = 'open' AND season_source = ''
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `).all(store, maxLimit).map((r) => ({ ...r }));
  const remaining = db.prepare(
    `SELECT COUNT(*) AS n FROM pick_items WHERE store_slug = ? AND status = 'open' AND season_source = ''`,
  ).get(store)?.n || 0;
  const items = rows.map((r) => {
    let tags = [];
    try { tags = JSON.parse(r.tags_json || '[]'); } catch { tags = []; }
    return {
      id: r.id,
      title: (r.title || '').slice(0, 120),
      tags,
      department: r.department || '',
      source: r.source || '',
      product_url: r.product_url || '',
    };
  });
  return { store, items, remaining };
}

// ─── finish_draft ───────────────────────────────────────────────────────────────
export function finishDraft(db, { id }) {
  const job = dbOne(db, 'SELECT id, shopify_product_id, lane FROM intake_jobs WHERE id = ?', id);
  if (!job) throw new Error('Job not found.');
  if (job.shopify_product_id) throw new Error('This product has already been pushed to Shopify.');

  const result = finishJob(db, id, { dataDir: dataDirectory() });
  return {
    changes: (result.changes || []).map((c) => `${c.kind}: ${c.detail || ''}`),
    flags: (result.flags || []).map((f) => ({ kind: f.kind, question: f.question })),
    skipped: result.skipped || null,
  };
}

// ─── ready_check ───────────────────────────────────────────────────────────────
export function mcpReadyCheck(db, { job_id }) {
  if (!job_id) throw new Error('job_id is required.');
  return readyCheck(db, job_id);
}

// ─── push_to_shopify ──────────────────────────────────────────────────────────
/**
 * Push a job to Shopify. active:false (default) = draft, no ready check required.
 * active:true requires MCP_ALLOW_ACTIVE env, readyCheck.ok, and daily_active_cap not reached.
 */
export async function pushToShopify(db, { job_id, active = false }, opts = {}) {
  if (!job_id) throw new Error('job_id is required.');

  // ── Gate 1: job exists, store configured, lane is processable ────────────
  const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(job_id);
  if (!job) throw new Error('Job not found.');

  const store = getStore(db, job.store_slug);
  if (!store) throw new Error('Store not found for this job.');
  const shopifyConfigured = Boolean(store.shopify_domain && (store.access_token || (store.shopify_client_id && store.shopify_client_secret)));
  if (!shopifyConfigured) throw new Error('Store does not have Shopify configured.');

  const allowedLanes = new Set(['review', 'check', 'doubt', 'ready', '']);
  if (!allowedLanes.has(job.lane || '')) {
    throw new Error(`Job lane is "${job.lane || 'unknown'}" — must be review/check/doubt/ready to push.`);
  }

  // ── Gate 2: not already pushed / pushing ─────────────────────────────────
  if (job.shopify_product_id) throw new Error('Job has already been pushed to Shopify.');
  if (job.lane === 'pushing') throw new Error('Job is already being pushed.');

  // ── Draft push (no ready check) ───────────────────────────────────────────
  if (!active) {
    const isMock = process.env.IMPORT_V2_MOCK === '1';
    const stamp = new Date().toISOString();
    db.prepare("UPDATE intake_jobs SET lane = 'pushing', updated_at = ? WHERE id = ?").run(stamp, job_id);
    writePushLog(db, { jobId: job_id, storeSlug: store.slug, mode: 'draft', actor: 'mcp', status: 'started' });

    const pushPromise = enqueueShopifyPush(db, job_id, store, {
      mock: isMock,
      dataDir: dataDirectory(),
      vertex: opts.vertex || null,
      geminiPool: opts.geminiPool || null,
      kiePool: opts.kiePool || null,
    });

    // Wait up to 45s
    let result;
    try {
      const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 45_000));
      result = await Promise.race([pushPromise, timeout]);
    } catch (err) {
      if (err.message === 'timeout') {
        return { job_id, status: 'pushing', actor: 'mcp', note: 'Push is taking longer than 45s — check list_drafts later.' };
      }
      updatePushLog(db, { jobId: job_id, status: 'failed', note: (err.message || '').slice(0, 200) });
      return { job_id, status: 'failed', error: (err.message || '').slice(0, 300), actor: 'mcp' };
    }

    updatePushLog(db, { jobId: job_id, status: 'done', shopifyProductId: result?.shopify_product_id || '' });
    const updatedJob = db.prepare('SELECT shopify_product_id, collections_added_json FROM intake_jobs WHERE id = ?').get(job_id);
    let collections = [];
    try { collections = JSON.parse(updatedJob?.collections_added_json || '[]'); } catch {}
    return {
      job_id,
      status: 'DRAFT',
      shopify_product_id: updatedJob?.shopify_product_id || result?.shopify_product_id || '',
      admin_url: result?.admin_url || '',
      collections: collections.map((c) => c.title || c.id),
      actor: 'mcp',
    };
  }

  // ── Active push gates ──────────────────────────────────────────────────────
  const allowActive = String(process.env.MCP_ALLOW_ACTIVE || '').toLowerCase();
  if (allowActive !== '1' && allowActive !== 'true') {
    throw new Error('Active pushes are disabled; push as a draft or ask Tony to enable them (MCP_ALLOW_ACTIVE=1).');
  }

  // Ready check must pass
  const check = readyCheck(db, job_id);
  if (!check.ok) {
    const msg = check.errors.slice(0, 3).map((e) => `${e.code}: ${e.message}`).join('; ');
    throw new Error(`Ready check failed — ${msg}`);
  }

  // Daily active cap
  const dailyCap = Number(store.daily_active_cap ?? 20);
  const todayVan = (() => {
    const d = new Date(Date.now() + (-8 * 60) * 60000);
    return d.toISOString().slice(0, 10);
  })();
  const dayStartUtc = `${todayVan}T08:00:00.000Z`;
  const dayEndUtc = new Date(new Date(dayStartUtc).getTime() + 86400000).toISOString().slice(0, 19) + '.000Z';
  let activeToday = 0;
  try {
    activeToday = db.prepare(
      "SELECT COUNT(*) AS n FROM push_log WHERE store_slug = ? AND mode = 'active' AND status IN ('started','done') AND created_at >= ? AND created_at < ?"
    ).get(store.slug, dayStartUtc, dayEndUtc)?.n || 0;
  } catch { /* push_log may be empty */ }

  if (dailyCap === 0) throw new Error(`Active pushes are off for ${store.name} (daily_active_cap = 0).`);
  if (activeToday >= dailyCap) throw new Error(`Daily active cap reached for ${store.name} (${activeToday}/${dailyCap}).`);

  // ── Perform active push ───────────────────────────────────────────────────
  const isMock = process.env.IMPORT_V2_MOCK === '1';
  const stamp = new Date().toISOString();
  db.prepare("UPDATE intake_jobs SET lane = 'pushing', updated_at = ? WHERE id = ?").run(stamp, job_id);
  writePushLog(db, { jobId: job_id, storeSlug: store.slug, mode: 'active', actor: 'mcp', status: 'started' });

  let pushResult;
  try {
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 45_000));
    pushResult = await Promise.race([
      enqueueShopifyPush(db, job_id, store, {
        mock: isMock,
        dataDir: dataDirectory(),
        vertex: opts.vertex || null,
        geminiPool: opts.geminiPool || null,
        kiePool: opts.kiePool || null,
      }),
      timeout,
    ]);
  } catch (err) {
    if (err.message === 'timeout') {
      return { job_id, status: 'pushing', actor: 'mcp', note: 'Push is taking longer than 45s.' };
    }
    updatePushLog(db, { jobId: job_id, status: 'failed', note: (err.message || '').slice(0, 200) });
    return { job_id, status: 'failed', error: (err.message || '').slice(0, 300), actor: 'mcp' };
  }

  const productId = pushResult?.shopify_product_id;
  if (!productId) {
    updatePushLog(db, { jobId: job_id, status: 'failed', note: 'No product_id returned' });
    return { job_id, status: 'failed', error: 'Push succeeded but no product ID returned.', actor: 'mcp' };
  }

  // Activate
  const activateResult = await activateShopifyProduct(db, store, productId, opts.fetchImpl || undefined);
  if (!activateResult.ok) {
    // Record soft warning, leave as DRAFT, don't count toward active cap
    updatePushLog(db, { jobId: job_id, status: 'done', shopifyProductId: productId, note: `activation_failed: ${activateResult.error}` });
    return {
      job_id,
      status: 'DRAFT',
      activation_error: activateResult.error,
      shopify_product_id: productId,
      admin_url: pushResult.admin_url || '',
      actor: 'mcp',
    };
  }

  updatePushLog(db, { jobId: job_id, status: 'done', shopifyProductId: productId });
  const updatedJob = db.prepare('SELECT collections_added_json FROM intake_jobs WHERE id = ?').get(job_id);
  let collections = [];
  try { collections = JSON.parse(updatedJob?.collections_added_json || '[]'); } catch {}

  return {
    job_id,
    status: activateResult.status || 'ACTIVE',
    shopify_product_id: productId,
    admin_url: pushResult.admin_url || '',
    collections: collections.map((c) => c.title || c.id),
    actor: 'mcp',
  };
}

// ─── Shared: check if a family is already on a store ─────────────────────────
function checkAlreadyThere(db, storeSlug, fk) {
  // 1. own-store spy products
  const ownSpyRows = dbRows(db, `
    SELECT p.title, p.image_url FROM spy_products p
    JOIN spy_stores s ON s.id = p.store_id
    WHERE s.cohort = 'own' AND s.own_slug = ?
  `, storeSlug);
  for (const r of ownSpyRows) {
    if (familyKey({ title: r.title, image_url: r.image_url, source: 'own', source_id: 0 }) === fk) return true;
  }
  // 2. product_link_index
  const indexRows = dbRows(db, `SELECT title, image_url FROM product_link_index WHERE store_slug = ? AND status != 'skipped'`, storeSlug);
  for (const r of indexRows) {
    if (familyKey({ title: r.title, image_url: r.image_url, source: 'lookup', source_id: 0 }) === fk) return true;
  }
  // 3. pick_items open/accepted
  const pi = dbOne(db, `SELECT id FROM pick_items WHERE store_slug = ? AND family_key = ? AND status IN ('open','accepted') LIMIT 1`, storeSlug, fk);
  return Boolean(pi);
}

// ─── find_similar ──────────────────────────────────────────────────────────────
export function findSimilar(db, { store, product_ref, limit = 12 }) {
  if (!store) throw new Error('store is required.');
  if (!product_ref) throw new Error('product_ref is required (spy:<id> or find:<id>).');
  const maxLimit = Math.min(30, Math.max(1, Number(limit) || 12));

  // ── Resolve seed ──────────────────────────────────────────────────────────
  let seed = null;
  const spyMatch = String(product_ref).match(/^spy:(\d+)$/);
  const findMatch = String(product_ref).match(/^find:(\d+)$/);
  if (spyMatch) {
    const row = dbOne(db, `
      SELECT p.id, p.title, p.image_url, p.price, p.class_department AS department, p.class_season AS season,
             s.currency AS list_currency
      FROM spy_products p JOIN spy_stores s ON s.id = p.store_id
      WHERE p.id = ?`, Number(spyMatch[1]));
    if (!row) throw new Error(`spy_products row ${spyMatch[1]} not found.`);
    seed = { ...row, source: 'spy', source_id: row.id };
  } else if (findMatch) {
    const row = dbOne(db, 'SELECT * FROM spy_finds WHERE id = ?', Number(findMatch[1]));
    if (!row) throw new Error(`spy_finds row ${findMatch[1]} not found.`);
    seed = { ...row, source: 'find', source_id: row.id, price: row.price_cny, list_currency: 'CNY' };
  } else {
    throw new Error('product_ref must be spy:<id> or find:<id>.');
  }

  const seedFk = familyKey({ title: seed.title, image_url: seed.image_url || '', source: seed.source, source_id: seed.source_id });
  const seedTokens = new Set(titleTokens(seed.title || ''));
  const storeRow = getStore(db, store);
  const storeCurrency = storeRow?.currency || 'USD';
  const seedPriceInStore = seed.price > 0 ? convertToStoreCurrency(seed.price, seed.list_currency || storeCurrency, storeRow || { currency: storeCurrency }) || Number(seed.price) : 0;

  // ── Gather skips and already-there ────────────────────────────────────────
  const skippedFks = new Set();
  dbRows(db, 'SELECT family_key FROM pick_skips WHERE store_slug = ?', store).forEach((r) => skippedFks.add(r.family_key));
  dbRows(db, "SELECT family_key FROM pick_items WHERE store_slug = ? AND status = 'accepted'", store).forEach((r) => skippedFks.add(r.family_key));

  // ── Gather candidates: spy_products from non-own + spy_finds ─────────────
  const spyCandidates = dbRows(db, `
    SELECT p.id, p.title, p.image_url, p.price, p.class_department AS department, p.class_season AS season,
           p.status, p.available, s.currency AS list_currency,
           MIN(r.rank) AS best_rank
    FROM spy_products p
    JOIN spy_stores s ON s.id = p.store_id
    LEFT JOIN spy_ranks r ON r.product_id = p.id AND r.list = 'best'
    WHERE s.cohort != 'own' AND p.status != 'skipped' AND p.available = 1
    GROUP BY p.id
    LIMIT 5000
  `).map((r) => ({ ...r, source: 'spy', source_id: r.id }));

  const findCandidates = dbRows(db, "SELECT * FROM spy_finds WHERE status = 'new' LIMIT 2000")
    .map((r) => ({ ...r, source: 'find', source_id: r.id, price: r.price_cny, list_currency: 'CNY', best_rank: null, available: 1 }));

  const all = [...spyCandidates, ...findCandidates];

  // ── Score ─────────────────────────────────────────────────────────────────
  const scored = [];
  for (const c of all) {
    const fk = familyKey({ title: c.title, image_url: c.image_url || '', source: c.source, source_id: c.source_id });
    // Exclude seed family
    if (fk === seedFk) continue;
    // Exclude dismissed/accepted
    if (skippedFks.has(fk)) continue;
    // Exclude already on this store
    if (checkAlreadyThere(db, store, fk)) continue;

    const cTokens = new Set(titleTokens(c.title || ''));
    const union = new Set([...seedTokens, ...cTokens]);
    const intersection = [...seedTokens].filter((t) => cTokens.has(t));
    const jaccard = union.size > 0 ? intersection.length / union.size : 0;

    const sameDept = (c.department || '') === (seed.department || '') ? 0.2 : 0;

    const cPrice = c.price > 0 ? convertToStoreCurrency(c.price, c.list_currency || storeCurrency, storeRow || { currency: storeCurrency }) || Number(c.price) : 0;
    let priceSim = 0;
    if (seedPriceInStore > 0 && cPrice > 0) {
      const diff = Math.abs(cPrice - seedPriceInStore) / seedPriceInStore;
      priceSim = diff <= 0.35 ? 0.1 : 0;
    }

    const rankBonus = c.best_rank && c.best_rank <= 100 ? 0.05 : 0;
    const score = jaccard + sameDept + priceSim + rankBonus;
    if (score <= 0) continue;

    const why = [];
    if (intersection.length >= 3) why.push(`${intersection.length} shared words`);
    else if (intersection.length > 0) why.push(`${intersection.length} shared word${intersection.length > 1 ? 's' : ''}`);
    if (sameDept) why.push('same department');
    if (priceSim) {
      const diffPct = cPrice > 0 && seedPriceInStore > 0 ? Math.round(Math.abs(cPrice - seedPriceInStore) / seedPriceInStore * 100) : 0;
      why.push(`price within ${diffPct}%`);
    }
    if (rankBonus) why.push('best seller');

    scored.push({
      ref: `${c.source}:${c.source_id}`,
      title: (c.title || '').slice(0, 120),
      image_url: c.image_url || '',
      price: cPrice || c.price || '',
      currency: storeCurrency,
      department: c.department || '',
      season: c.season || '',
      best_rank: c.best_rank || null,
      why,
      already_on_shelf: Boolean(dbOne(db, "SELECT id FROM pick_items WHERE store_slug = ? AND family_key = ? AND status = 'open' LIMIT 1", store, fk)),
      score,
      fk,
    });
  }

  scored.sort((a, b) => b.score - a.score);

  return {
    store,
    seed_ref: product_ref,
    items: scored.slice(0, maxLimit).map(({ score: _s, fk: _f, ...item }) => item),
  };
}

// ─── import_items ──────────────────────────────────────────────────────────────
/**
 * Import spy: or find: refs via the existing pipeline.
 * Respects the shared daily import cap (pick_items accepted_at + import_log entries).
 */
export async function importItems(db, { store, refs }, { fetchImpl } = {}) {
  if (!store) throw new Error('store is required.');
  const refList = (Array.isArray(refs) ? refs : []).slice(0, 25).map(String).filter(Boolean);
  if (!refList.length) throw new Error('refs array required (max 25).');

  const storeRow = getStore(db, store);
  if (!storeRow) throw new Error(`Unknown store "${store}".`);

  const isMock = process.env.IMPORT_V2_MOCK === '1';
  const stamp = new Date().toISOString();

  // Daily cap: combine pick_items accepted today + import_log created today
  const todayVan = (() => {
    const d = new Date(Date.now() + (-8 * 60) * 60000);
    return d.toISOString().slice(0, 10);
  })();
  const dayStartUtc = `${todayVan}T08:00:00.000Z`;
  const dayEndUtc = new Date(new Date(dayStartUtc).getTime() + 86400000).toISOString().slice(0, 19) + '.000Z';

  const dailyCap = storeRow.daily_import_cap ?? 30;
  let capUsed = db.prepare(
    "SELECT COUNT(*) AS n FROM pick_items WHERE store_slug = ? AND status = 'accepted' AND accepted_at >= ? AND accepted_at < ?"
  ).get(store, dayStartUtc, dayEndUtc)?.n || 0;

  // Add import_log entries (from chat/MCP imports)
  try {
    capUsed += db.prepare(
      "SELECT COUNT(*) AS n FROM import_log WHERE store_slug = ? AND created_at >= ? AND created_at < ?"
    ).get(store, dayStartUtc, dayEndUtc)?.n || 0;
  } catch { /* table may not exist */ }

  const results = [];

  for (const ref of refList) {
    if (capUsed >= dailyCap) {
      results.push({ ref, status: 'capped', reason: `Daily import cap reached (${capUsed}/${dailyCap}).` });
      continue;
    }

    const spyMatch = ref.match(/^spy:(\d+)$/);
    const findMatch = ref.match(/^find:(\d+)$/);

    if (spyMatch) {
      const spyId = Number(spyMatch[1]);
      const spyRow = dbOne(db, 'SELECT * FROM spy_products WHERE id = ?', spyId);
      if (!spyRow) {
        results.push({ ref, status: 'failed', reason: 'spy_products row not found.' });
        continue;
      }
      const fk = familyKey({ title: spyRow.title, image_url: spyRow.image_url || '', source: 'spy', source_id: spyId });
      if (checkAlreadyThere(db, store, fk)) {
        results.push({ ref, status: 'skipped', reason: 'Product already in store or catalog.' });
        continue;
      }
      // Check dismissed
      const skipped = dbOne(db, 'SELECT family_key FROM pick_skips WHERE store_slug = ? AND family_key = ?', store, fk);
      if (skipped) {
        results.push({ ref, status: 'skipped', reason: 'Family dismissed.' });
        continue;
      }

      try {
        // Use spy v2 import path
        const { buildSpyV2Import } = await import('../spy/v2Import.js');
        const { params } = await buildSpyV2Import(db, spyId, store, { fetchImpl });
        const groupResult = createImportGroup(db, params);
        const jobId = groupResult.jobs?.[0]?.id;
        if (jobId) {
          enqueueImportJob(db, jobId, { mock: isMock });
          // Add to import_log and pick_skips
          try {
            db.prepare('INSERT INTO import_log (store_slug, ref, job_id, actor, created_at) VALUES (?, ?, ?, ?, ?)').run(store, ref, jobId, 'mcp', stamp);
          } catch { /* non-critical */ }
          db.prepare(
            `INSERT INTO pick_skips (store_slug, family_key, source, source_id, skipped_at)
             VALUES (?, ?, 'spy', ?, ?)
             ON CONFLICT(store_slug, family_key) DO UPDATE SET skipped_at = excluded.skipped_at`
          ).run(store, fk, spyId, stamp);
          capUsed++;
          results.push({ ref, status: 'queued', job_id: jobId });
        } else {
          results.push({ ref, status: 'failed', reason: 'Import group returned no job.' });
        }
      } catch (err) {
        results.push({ ref, status: 'failed', reason: String(err.message || err).slice(0, 200) });
      }

    } else if (findMatch) {
      const findId = Number(findMatch[1]);
      const find = db.prepare('SELECT f.*, s.shop_url FROM spy_finds f JOIN spy_suppliers s ON s.id = f.supplier_id WHERE f.id = ?').get(findId);
      if (!find) {
        results.push({ ref, status: 'failed', reason: 'spy_finds row not found.' });
        continue;
      }
      const fk = familyKey({ title: find.title, image_url: find.image_url || '', source: 'find', source_id: findId });
      if (checkAlreadyThere(db, store, fk)) {
        results.push({ ref, status: 'skipped', reason: 'Product already in store.' });
        continue;
      }

      try {
        const { jobs } = enqueueIntake(db, {
          url: find.offer_url,
          source: 'finds',
          store_slug: store,
          scraped: { title: find.title, price: find.price_cny, currency: 'CNY', images: find.image_url ? [find.image_url] : [] },
        }, { kind: 'mcp', id: 'mcp' });

        const jobId = jobs?.[0]?.id;
        // Mark find as imported
        try {
          db.prepare("UPDATE spy_finds SET status = 'imported', updated_at = ? WHERE id = ?").run(stamp, findId);
        } catch { /* non-critical */ }
        if (jobId) {
          try {
            db.prepare('INSERT INTO import_log (store_slug, ref, job_id, actor, created_at) VALUES (?, ?, ?, ?, ?)').run(store, ref, jobId, 'mcp', stamp);
          } catch { /* non-critical */ }
          db.prepare(
            `INSERT INTO pick_skips (store_slug, family_key, source, source_id, skipped_at)
             VALUES (?, ?, 'find', ?, ?)
             ON CONFLICT(store_slug, family_key) DO UPDATE SET skipped_at = excluded.skipped_at`
          ).run(store, fk, findId, stamp);
          capUsed++;
          results.push({ ref, status: 'queued', job_id: jobId });
        } else {
          results.push({ ref, status: 'failed', reason: 'No job created.' });
        }
      } catch (err) {
        results.push({ ref, status: 'failed', reason: String(err.message || err).slice(0, 200) });
      }

    } else {
      results.push({ ref, status: 'failed', reason: 'Ref must be spy:<id> or find:<id>.' });
    }
  }

  return { store, results };
}

// ─── get_rules ─────────────────────────────────────────────────────────────────
export function getRules() {
  const rulesPath = path.resolve(__dirname, '../../docs/CLAUDE_RULES.md');
  try {
    const text = fs.readFileSync(rulesPath, 'utf8');
    if (text.length > 20_000) return text.slice(0, 20_000) + '\n\n[truncated]';
    return text;
  } catch (err) {
    throw new Error(`Could not read CLAUDE_RULES.md: ${err.message}`);
  }
}

// ─── list_finds ───────────────────────────────────────────────────────────────
// Read-only: return 1688 Finds waiting to be promoted.
export function listFinds(db, { since, supplier, limit = 50 } = {}) {
  const query = { status: 'new' };
  const finds = listSpyFinds(db, query)
    .filter((f) => {
      if (since && f.created_at < since) return false;
      if (supplier && !String(f.host || '').includes(supplier) && !String(f.shop_url || '').includes(supplier)) return false;
      return true;
    })
    .slice(0, Math.min(200, Math.max(1, Number(limit) || 50)));
  return { finds: finds.map((f) => ({
    id: f.id,
    title: (f.title || '').slice(0, 120),
    offer_url: f.offer_url || '',
    image_url: f.image_url || '',
    price_cny: f.price_cny ?? null,
    season: f.season || '',
    department: f.department || '',
    supplier: f.host || '',
    created_at: f.created_at || '',
  })) };
}

// Claude-fill shelf tools live in picks/claudeShelf.js — re-exported for the MCP layer
export {
  shelfStatusLogged as shelfStatus,
  listSpyCandidates,
  addToShelf,
  hideFromShelf,
  unhideOnShelf,
  listStoresShelfStatus,
} from '../picks/claudeShelf.js';

// promoteFinds lives in picks/repo.js — re-exported here for MCP layer
export { promoteFinds } from '../picks/repo.js';

export function getDraftWithReady(db, { id }) {
  const base = getDraft(db, { id });
  const job = db.prepare('SELECT shopify_product_id, shopify_push_error FROM intake_jobs WHERE id = ?').get(id);
  // Add ready check summary (non-throwing)
  let ready = null;
  try {
    const rc = readyCheck(db, id);
    ready = {
      ok: rc.ok,
      errors: rc.errors.length,
      warnings: rc.warnings.length,
    };
  } catch { /* non-critical */ }
  return {
    ...base,
    ready,
    shopify_product_id: job?.shopify_product_id || '',
    push_error: job?.shopify_push_error ? (job.shopify_push_error || '').slice(0, 300) : null,
  };
}
