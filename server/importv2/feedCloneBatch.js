/**
 * R48: Bulk clone own-store feed products to other stores.
 *
 * resolveCloneSource  — find 1688 supplier link + cost for a spy product
 * checkAlreadyThere   — dedupe check for a (source, dest_store) pair
 * planCloneBatch      — synchronous plan (no network): decide queue/skip/capped
 * runCloneBatch       — async execution: build scraped, create jobs, enqueue
 */

import { randomBytes } from 'node:crypto';
import { buildSpyV2Import } from '../spy/v2Import.js';
import { createImportGroup, applyGeneratedVariantThumbs } from './pipeline.js';
import { translateScrapedForStore } from './locale.js';
import { enqueueImportJob } from './jobQueue.js';
import { normalize1688Url, extractOfferId, is1688Value } from '../lookup/sync.js';
import { convertToStoreCurrency } from '../spy/fx.js';
import { charmPrice, effectiveEnding } from '../pricing.js';
import { applySpyShoeSizeOption } from '../spy/shoeNormalize.js';
import { listStores } from '../db.js';
import { applyGalleryToJob, loadSourceGallerySnapshot, applySnapshotToPayload } from './sharedGallery.js';
import { dataDirectory } from '../media.js';

function stamp() { return new Date().toISOString(); }
function newId() { return `fcl_${randomBytes(6).toString('hex')}`; }
function newBatchId() { return `fcb_${randomBytes(6).toString('hex')}`; }

// Vancouver-day window (UTC-8 fixed offset), same as picks/repo.js
function todayVancouver(now = new Date()) {
  const vanNow = new Date(now.getTime() + (-8 * 60) * 60000);
  return vanNow.toISOString().slice(0, 10);
}

// ── Schema ───────────────────────────────────────────────────────────────────

export function ensureFeedCloneSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS feed_clone_log (
      id                    TEXT PRIMARY KEY,
      batch_id              TEXT NOT NULL,
      source_store          TEXT NOT NULL DEFAULT '',
      source_spy_product_id INTEGER NOT NULL,
      dest_store            TEXT NOT NULL DEFAULT '',
      status                TEXT NOT NULL DEFAULT 'pending',
      reason                TEXT NOT NULL DEFAULT '',
      needs_1688            INTEGER NOT NULL DEFAULT 0,
      job_id                TEXT NOT NULL DEFAULT '',
      group_id              TEXT NOT NULL DEFAULT '',
      created_at            TEXT NOT NULL,
      updated_at            TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_fcl_batch      ON feed_clone_log(batch_id);
    CREATE INDEX IF NOT EXISTS idx_fcl_src_dest   ON feed_clone_log(source_spy_product_id, dest_store);
  `);
}

// ── resolveCloneSource ───────────────────────────────────────────────────────

/**
 * Resolve 1688 supplier link + cost for a spy product.
 * Returns { spy, own_slug, handle, supplier_url, offer_id, via, cost_cny, source_job_id }
 * supplier_url: '' when no 1688 link found (needs_1688).
 */
export function resolveCloneSource(db, spyProductId) {
  const spy = db.prepare(`
    SELECT p.*, s.own_slug, s.currency AS spy_currency
    FROM spy_products p
    JOIN spy_stores s ON s.id = p.store_id
    WHERE p.id = ? AND s.cohort = 'own'
  `).get(Number(spyProductId));
  if (!spy) throw new Error(`spy product ${spyProductId} not found or not own-store`);

  const own_slug = spy.own_slug || '';
  const handle = spy.handle || '';

  // 1. product_link_index row for (own_slug, handle) with a 1688 supplier_url/offer_id
  const pli = db.prepare(`
    SELECT * FROM product_link_index WHERE store_slug = ? AND handle = ? LIMIT 1
  `).get(own_slug, handle);

  if (pli) {
    const url = is1688Value(pli.supplier_url) ? normalize1688Url(pli.supplier_url) : '';
    const oid = url ? (pli.offer_id || extractOfferId(pli.supplier_url)) : (is1688Value(pli.offer_id) ? extractOfferId(pli.offer_id) : '');
    if (url || oid) {
      const finalUrl = url || (oid ? normalize1688Url(oid) : '');
      const finalOid = oid || extractOfferId(finalUrl);

      // Look for cost in import_registry
      let cost_cny = null;
      let source_job_id = null;
      if (pli.shopify_product_id) {
        const reg = db.prepare(`
          SELECT * FROM import_registry WHERE store_slug = ? AND shopify_product_id = ? LIMIT 1
        `).get(own_slug, pli.shopify_product_id);
        if (reg) {
          // Try to find an old intake_jobs row for cost
          const jobRow = db.prepare(`
            SELECT id, payload_json FROM intake_jobs
            WHERE store_slug = ? AND shopify_product_id = ?
            ORDER BY updated_at DESC LIMIT 1
          `).get(own_slug, pli.shopify_product_id);
          if (jobRow) {
            source_job_id = jobRow.id;
            try {
              const p = JSON.parse(jobRow.payload_json || '{}');
              if (p.cost_cny > 0) cost_cny = p.cost_cny;
            } catch {}
          }
        }
      }

      return { spy, own_slug, handle, supplier_url: finalUrl, offer_id: finalOid, via: 'link_index', cost_cny, source_job_id };
    }

    // pli exists but no 1688 link — check import_registry for source_url
    if (pli.shopify_product_id) {
      const reg = db.prepare(`
        SELECT * FROM import_registry WHERE store_slug = ? AND shopify_product_id = ? LIMIT 1
      `).get(own_slug, pli.shopify_product_id);
      if (reg && is1688Value(reg.source_url)) {
        const url2 = normalize1688Url(reg.source_url);
        const oid2 = reg.offer_id || extractOfferId(reg.source_url);

        // Also look for intake_jobs for cost
        let cost_cny = null;
        let source_job_id = null;
        const jobRow = db.prepare(`
          SELECT id, payload_json FROM intake_jobs
          WHERE store_slug = ? AND shopify_product_id = ?
          ORDER BY updated_at DESC LIMIT 1
        `).get(own_slug, pli.shopify_product_id);
        if (jobRow) {
          source_job_id = jobRow.id;
          try {
            const p = JSON.parse(jobRow.payload_json || '{}');
            if (p.cost_cny > 0) cost_cny = p.cost_cny;
          } catch {}
        }

        return { spy, own_slug, handle, supplier_url: url2, offer_id: oid2, via: 'registry', cost_cny, source_job_id };
      }

      // 3. intake_jobs row in source store whose shopify_product_id matches
      const jobRow = db.prepare(`
        SELECT id, payload_json FROM intake_jobs
        WHERE store_slug = ? AND shopify_product_id = ?
        ORDER BY updated_at DESC LIMIT 1
      `).get(own_slug, pli.shopify_product_id);
      if (jobRow) {
        try {
          const p = JSON.parse(jobRow.payload_json || '{}');
          const jobUrl = p.supplier_url || p.url;
          if (is1688Value(jobUrl)) {
            return {
              spy, own_slug, handle,
              supplier_url: normalize1688Url(jobUrl),
              offer_id: extractOfferId(jobUrl),
              via: 'job',
              cost_cny: p.cost_cny > 0 ? p.cost_cny : null,
              source_job_id: jobRow.id,
            };
          }
        } catch {}
      }
    }
  }

  // Nothing found
  return { spy, own_slug, handle, supplier_url: '', offer_id: '', via: null, cost_cny: null, source_job_id: null };
}

// ── checkAlreadyThere ────────────────────────────────────────────────────────

/**
 * Returns { exists: bool, reason: string }
 */
export function checkAlreadyThere(db, { dest_store, source }) {
  const { spy, offer_id, handle } = source;
  const spyProductId = spy.id;

  // 1. feed_clone_log row for (source_spy_product_id, dest_store) with status queued, or pending < 10 min
  const logRow = db.prepare(`
    SELECT status, created_at FROM feed_clone_log
    WHERE source_spy_product_id = ? AND dest_store = ?
    ORDER BY created_at DESC LIMIT 1
  `).get(spyProductId, dest_store);

  if (logRow) {
    if (logRow.status === 'queued') {
      return { exists: true, reason: 'already queued' };
    }
    if (logRow.status === 'pending') {
      const age = Date.now() - Date.parse(logRow.created_at);
      if (age < 10 * 60 * 1000) {
        return { exists: true, reason: 'queuing in progress' };
      }
    }
  }

  // 2. 1688 offer_id already in dest store (import_registry / product_link_index)
  if (offer_id) {
    const urlKey = `offer:${offer_id}`;
    const inReg = db.prepare(`
      SELECT 1 FROM import_registry WHERE store_slug = ? AND (url_key = ? OR offer_id = ?) LIMIT 1
    `).get(dest_store, urlKey, offer_id);
    if (inReg) return { exists: true, reason: 'already imported (registry)' };

    const inPLI = db.prepare(`
      SELECT 1 FROM product_link_index WHERE store_slug = ? AND offer_id = ? LIMIT 1
    `).get(dest_store, offer_id);
    if (inPLI) return { exists: true, reason: 'already in store (link index)' };

    const inJob = db.prepare(`
      SELECT 1 FROM intake_jobs WHERE store_slug = ? AND url_key = ? AND lane != 'failed' LIMIT 1
    `).get(dest_store, urlKey);
    if (inJob) return { exists: true, reason: 'job already exists' };

    // Check spy SKU url_key (offer:<spySku>)
    const spyRow = db.prepare(`
      SELECT p.handle FROM spy_products p
      JOIN spy_stores s ON s.id = p.store_id
      WHERE p.id = ?
    `).get(spyProductId);
    if (spyRow?.handle) {
      const domain = db.prepare(`SELECT domain FROM spy_stores WHERE id = ?`).get(spy.store_id)?.domain || '';
      const domainClean = domain.replace(/^www\./, '');
      const spySku = `spy:${domainClean}:${spyRow.handle}`;
      const inJobSpy = db.prepare(`
        SELECT 1 FROM intake_jobs WHERE store_slug = ? AND url_key = ? AND lane != 'failed' LIMIT 1
      `).get(dest_store, `offer:${spySku}`);
      if (inJobSpy) return { exists: true, reason: 'job already exists (spy sku)' };
    }
  }

  // 3. product_link_index in dest_store has the same handle
  if (handle) {
    const inPLIHandle = db.prepare(`
      SELECT 1 FROM product_link_index WHERE store_slug = ? AND handle = ? LIMIT 1
    `).get(dest_store, handle);
    if (inPLIHandle) return { exists: true, reason: 'same handle in dest store' };
  }

  // 4. dest store's own feed has a product with same familyKey
  const ownStore = db.prepare(`
    SELECT id FROM spy_stores WHERE own_slug = ? AND cohort = 'own' LIMIT 1
  `).get(dest_store);
  if (ownStore) {
    // Check title signature
    if (spy.title_signature) {
      const titleMatch = db.prepare(`
        SELECT 1 FROM spy_products
        WHERE store_id = ? AND title_signature = ? LIMIT 1
      `).get(ownStore.id, spy.title_signature);
      if (titleMatch) return { exists: true, reason: 'similar product already in dest feed' };
    }
    // Check image filename
    if (spy.image_filename && spy.image_filename.length >= 6) {
      const imgMatch = db.prepare(`
        SELECT 1 FROM spy_products
        WHERE store_id = ? AND image_filename = ? LIMIT 1
      `).get(ownStore.id, spy.image_filename);
      if (imgMatch) return { exists: true, reason: 'same image in dest feed' };
    }
  }

  return { exists: false, reason: '' };
}

// ── planCloneBatch ───────────────────────────────────────────────────────────

/**
 * Plan a clone batch synchronously (no network).
 * Returns { batch_id, rows[], queued, skipped, capped, needs_1688 }
 * Also inserts pending log rows for planned queue items.
 */
export function planCloneBatch(db, { source_ids, dest_stores, now = new Date() }) {
  ensureFeedCloneSchema(db);

  const allStores = listStores(db);
  const storeMap = new Map(allStores.map((s) => [s.slug, s]));

  const todayVan = todayVancouver(now);
  const dayStartUtc = `${todayVan}T08:00:00.000Z`;
  const dayEndUtc = new Date(new Date(dayStartUtc).getTime() + 86400000).toISOString().slice(0, 19) + '.000Z';

  // Per-store cap: pick_items accepted today + clone log rows queued/pending today
  const capMap = new Map();
  function capFor(slug) {
    if (!capMap.has(slug)) {
      const store = storeMap.get(slug);
      if (!store) return null;
      const cap = store.daily_import_cap ?? 30;
      const usedPicks = db.prepare(`
        SELECT COUNT(*) AS n FROM pick_items
        WHERE store_slug = ? AND status = 'accepted' AND accepted_at >= ? AND accepted_at < ?
      `).get(slug, dayStartUtc, dayEndUtc)?.n ?? 0;
      const usedClones = db.prepare(`
        SELECT COUNT(*) AS n FROM feed_clone_log
        WHERE dest_store = ? AND status IN ('queued','pending') AND created_at >= ? AND created_at < ?
      `).get(slug, dayStartUtc, dayEndUtc)?.n ?? 0;
      capMap.set(slug, { cap, used: usedPicks + usedClones });
    }
    return capMap.get(slug);
  }

  const batch_id = newBatchId();
  const rows = [];
  let queued = 0, skipped = 0, capped = 0, needs_1688 = 0;
  const st = stamp();

  for (const spyProductId of source_ids) {
    let source;
    try {
      source = resolveCloneSource(db, spyProductId);
    } catch (err) {
      for (const dest of dest_stores) {
        const row = { id: newId(), batch_id, source_store: '', source_spy_product_id: spyProductId, dest_store: dest, status: 'skipped', reason: String(err.message).slice(0, 200), needs_1688: 0, job_id: '', group_id: '', created_at: st, updated_at: st };
        rows.push(row);
        skipped++;
      }
      continue;
    }

    for (const dest of dest_stores) {
      // Same store as source
      if (dest === source.own_slug) {
        const row = { id: newId(), batch_id, source_store: source.own_slug, source_spy_product_id: spyProductId, dest_store: dest, status: 'skipped', reason: 'same store as source', needs_1688: 0, job_id: '', group_id: '', created_at: st, updated_at: st };
        rows.push(row);
        skipped++;
        continue;
      }

      // Unknown dest store
      if (!storeMap.has(dest)) {
        const row = { id: newId(), batch_id, source_store: source.own_slug, source_spy_product_id: spyProductId, dest_store: dest, status: 'skipped', reason: 'unknown store', needs_1688: 0, job_id: '', group_id: '', created_at: st, updated_at: st };
        rows.push(row);
        skipped++;
        continue;
      }

      // Already there
      const { exists, reason: alreadyReason } = checkAlreadyThere(db, { dest_store: dest, source });
      if (exists) {
        const row = { id: newId(), batch_id, source_store: source.own_slug, source_spy_product_id: spyProductId, dest_store: dest, status: 'skipped', reason: alreadyReason, needs_1688: 0, job_id: '', group_id: '', created_at: st, updated_at: st };
        rows.push(row);
        skipped++;
        continue;
      }

      // Cap check
      const info = capFor(dest);
      if (!info || info.used >= info.cap) {
        const row = { id: newId(), batch_id, source_store: source.own_slug, source_spy_product_id: spyProductId, dest_store: dest, status: 'capped', reason: 'daily cap reached', needs_1688: 0, job_id: '', group_id: '', created_at: st, updated_at: st };
        rows.push(row);
        capped++;
        continue;
      }

      // Queue it
      const n1688 = source.supplier_url ? 0 : 1;
      if (n1688) needs_1688++;
      const row = { id: newId(), batch_id, source_store: source.own_slug, source_spy_product_id: spyProductId, dest_store: dest, status: 'pending', reason: '', needs_1688: n1688, job_id: '', group_id: '', created_at: st, updated_at: st };
      rows.push(row);
      queued++;

      // Count against cap so subsequent products see the updated count
      info.used++;
    }
  }

  // Insert pending rows into the log (manual transaction — Node SQLite has no .transaction())
  const insert = db.prepare(`
    INSERT INTO feed_clone_log (id, batch_id, source_store, source_spy_product_id, dest_store, status, reason, needs_1688, job_id, group_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      insert.run(r.id, r.batch_id, r.source_store, r.source_spy_product_id, r.dest_store, r.status, r.reason, r.needs_1688, r.job_id, r.group_id, r.created_at, r.updated_at);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return { batch_id, rows, queued, skipped, capped, needs_1688 };
}

// ── runCloneBatch ─────────────────────────────────────────────────────────────

/**
 * Execute a planned batch asynchronously.
 * Max 2 products in flight at once (sequential within product, parallel across products).
 */
export async function runCloneBatch(db, batch_id, {
  fetchImpl = fetch,
  enqueue = enqueueImportJob,
  isMock = false,
} = {}) {
  const logRows = db.prepare(`
    SELECT * FROM feed_clone_log
    WHERE batch_id = ? AND status = 'pending'
    ORDER BY source_spy_product_id, dest_store
  `).all(batch_id);

  if (!logRows.length) return;

  // Group by source_spy_product_id
  const byProduct = new Map();
  for (const row of logRows) {
    if (!byProduct.has(row.source_spy_product_id)) byProduct.set(row.source_spy_product_id, []);
    byProduct.get(row.source_spy_product_id).push(row);
  }

  function updateLog(id, patch) {
    const fields = Object.keys(patch).map((k) => `${k} = ?`).join(', ');
    db.prepare(`UPDATE feed_clone_log SET ${fields}, updated_at = ? WHERE id = ?`)
      .run(...Object.values(patch), stamp(), id);
  }

  async function processProduct(spyProductId, destRows) {
    let source;
    try {
      source = resolveCloneSource(db, spyProductId);
    } catch (err) {
      for (const row of destRows) {
        updateLog(row.id, { status: 'failed', reason: String(err.message).slice(0, 200) });
      }
      return;
    }

    const supplierUrl = source.supplier_url || null;
    const firstDest = destRows[0].dest_store;

    // Build scraped once using firstDest
    let firstParams;
    try {
      const { params } = await buildSpyV2Import(db, spyProductId, firstDest, {
        supplierUrl,
        fetchImpl,
      });
      firstParams = params;

      // Inject cost from resolved source
      if (source.cost_cny > 0) {
        firstParams.scraped.cost_cny = source.cost_cny;
      }
      if (supplierUrl) {
        firstParams.scraped.supplier_url = supplierUrl;
      }
      if (source.offer_id) {
        firstParams.scraped.supplier_offer_id = source.offer_id;
      }
    } catch (err) {
      for (const row of destRows) {
        updateLog(row.id, { status: 'failed', reason: String(err.message).slice(0, 200) });
      }
      return;
    }

    const allStores = listStores(db);
    const sourceStoreObj = allStores.find((s) => s.slug === source.own_slug) || { currency: 'USD', market: 'US' };

    let sharedGroupId = null;

    for (const logRow of destRows) {
      const dest = logRow.dest_store;
      const destStore = allStores.find((s) => s.slug === dest);
      if (!destStore) {
        updateLog(logRow.id, { status: 'failed', reason: 'dest store not found' });
        continue;
      }

      try {
        // Build a per-store scraped copy
        const scraped = { ...firstParams.scraped };
        const fromCur = sourceStoreObj.currency || 'USD';
        const rawPrice = Number(scraped.competitor_price || scraped.price || 0);

        if (rawPrice > 0) {
          const converted = convertToStoreCurrency(rawPrice, fromCur, destStore);
          if (converted != null) {
            scraped.converted_price = charmPrice(converted, effectiveEnding(destStore));
            scraped.competitor_price_converted = scraped.converted_price;
          }
        }
        scraped.currency = destStore.currency || 'USD';

        // Shoe size options per store
        if (Array.isArray(scraped.shopifyOptions)) {
          scraped.shopifyOptions = applySpyShoeSizeOption(
            scraped.shopifyOptions,
            firstParams.tags || [],
            destStore,
            { competitor_currency: fromCur },
          );
        }

        // Cross-market shoe chart
        if (destStore.market !== sourceStoreObj.market) {
          scraped.spy_use_store_shoe_chart = true;
        }

        // R93: option labels + values into the destination store's language
        translateScrapedForStore(scraped, db, destStore);

        const params = {
          ...firstParams,
          stores: [dest],
          scraped,
        };

        if (sharedGroupId) {
          params.existing_group_id = sharedGroupId;
        }

        const result = createImportGroup(db, params);
        if (!sharedGroupId) sharedGroupId = result.group_id;

        // Find the job for this dest store
        const job = result.jobs.find((j) => j.store_slug === dest);
        if (!job) {
          updateLog(logRow.id, { status: 'skipped', reason: 'deduped by createImportGroup' });
          continue;
        }
        if (job.deduped && job.busy) {
          updateLog(logRow.id, { status: 'skipped', reason: 'job busy (pushing)' });
          continue;
        }
        if (job.deduped) {
          updateLog(logRow.id, { status: 'skipped', reason: 'deduped' });
          continue;
        }

        // R53: apply existing snapshot / source gallery so the new job inherits gallery + colour thumbs.
        try {
          const resolvedDataDir = dataDirectory();
          // Try source_galleries snapshot for this offer (may have been written by a previous store's job).
          const fakeRef = { url: source.supplier_url || '', url_key: source.offer_id ? `offer:${source.offer_id}` : '', payload_json: '{}' };
          const snapshot = loadSourceGallerySnapshot(db, fakeRef);
          if (snapshot && (snapshot.gallery?.length || snapshot.generated_images?.length)) {
            const destRow = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(job.id);
            if (destRow) {
              let dstPayload = {};
              try { dstPayload = JSON.parse(destRow.payload_json || '{}'); } catch {}
              applySnapshotToPayload(dstPayload, snapshot, job.id, resolvedDataDir);
              if (Array.isArray(snapshot.generated_images) && snapshot.generated_images.length) {
                applyGeneratedVariantThumbs(dstPayload, snapshot.generated_images);
                dstPayload.generated_images = snapshot.generated_images;
              }
              db.prepare('UPDATE intake_jobs SET payload_json = ?, updated_at = ? WHERE id = ?')
                .run(JSON.stringify(dstPayload), new Date().toISOString(), job.id);
            }
          } else if (source.source_job_id) {
            // No snapshot: apply directly from the source intake job if available.
            applyGalleryToJob(db, source.source_job_id, job.id, resolvedDataDir);
          }
        } catch { /* non-critical — gallery missing is better than a failed enqueue */ }

        updateLog(logRow.id, { status: 'queued', job_id: job.id, group_id: result.group_id });
        enqueue(db, job.id, { mock: isMock });
      } catch (err) {
        const msg = String(err.message || '').slice(0, 200);
        updateLog(logRow.id, { status: 'failed', reason: msg });
      }
    }
  }

  // Run up to 2 products concurrently
  const products = [...byProduct.entries()];
  const CONCURRENCY = 2;
  let idx = 0;
  async function next() {
    while (idx < products.length) {
      const [spyId, destRows] = products[idx++];
      await processProduct(spyId, destRows);
    }
  }
  const workers = Array.from({ length: CONCURRENCY }, () => next());
  await Promise.all(workers);
}

// ── Batch status ─────────────────────────────────────────────────────────────

export function getBatchStatus(db, batch_id) {
  const rows = db.prepare(`SELECT * FROM feed_clone_log WHERE batch_id = ? ORDER BY source_spy_product_id, dest_store`).all(batch_id);
  const counts = { queued: 0, skipped: 0, capped: 0, failed: 0, pending: 0, needs_1688: 0 };
  for (const r of rows) {
    if (counts[r.status] != null) counts[r.status]++;
    if (r.needs_1688) counts.needs_1688++;
  }
  return { batch_id, rows, ...counts };
}
