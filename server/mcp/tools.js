/**
 * R43 MCP tool implementations — pure (db, args) → result functions.
 * No HTTP, no AI, no Shopify publish. All tools are read-only or
 * draft-only: nothing ever publishes or sets a product Active.
 */
import { randomBytes } from 'node:crypto';
import { listShelf, skipPick, acceptPicks } from '../picks/repo.js';
import { familyKey } from '../picks/engine.js';
import { listV2Jobs } from '../importv2/pipeline.js';
import { patchImportItem } from '../importv2/editItem.js';
import { renameOptionValue, removeOptionValue } from '../importv2/variantEdit.js';
import { commitImageOrder } from '../importv2/galleryReorder.js';
import { syncGalleryFromJob } from '../importv2/sharedGallery.js';
import { dataDirectory } from '../media.js';
import { finishJob } from '../importv2/finish.js';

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
    items,
  };
}

// ─── import_from_shelf ─────────────────────────────────────────────────────────
export function importFromShelf(db, { store, ids }) {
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

  const result = acceptPicks(db, pickIds);
  const out = { accepted: result.accepted };
  // Surface R40 daily cap message if acceptPicks exposes it
  if (result.cap_message) out.cap_message = result.cap_message;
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
