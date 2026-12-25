/**
 * Import v2 API routes.
 * Mounted on the api and bot routers in server/app.js.
 */
import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { createImportGroup, listV2Jobs, laneCountsV2, deleteImportJob } from './pipeline.js';
import { enqueueImportJob, getQueueInfoBatch } from './jobQueue.js';
import { withReviewSwatches } from './colourMatch.js';
import { findTrayEntry, galleryHasTrayImage, traySourceUrl, canFetchTrayUrl } from './supplierTray.js';
import { unwrapProxiedUrl, readSupplierImage, supplierHostAllowed } from './imageProxy.js';
import { patchImportItem } from './editItem.js';
import { commitImageOrder, imageOrderKeys, moveKeyToIndex } from './galleryReorder.js';
import { buildPanelImages } from './panelImages.js';
import { findPipelineImage, galleryEntryFrom, resolveThumbnail } from './pipelineImageRef.js';
import { unreferencedTokens, healGeneratedImages } from './sharedFiles.js';
import { applySizeChartAction } from './sizeChartApi.js';
import { findSiblingReviewJobs, applyGalleryToJob, syncGalleryFromJob } from './sharedGallery.js';
import { loadSharedSizeChart, saveSharedSizeChart } from './sharedSizeChart.js';
import { cloneFeedToStore } from './feedClone.js';
import { generateBrandName } from './brandName.js';
import { listPromptVersions } from '../promptLibrary.js';
import { answerDoubt, learnVariantAlias, recordEditEvent, listLearnRules, toggleLearnRule, deleteLearnRule, listOpenDoubts } from './learn.js';
import { recordLearnedDefault, learnedCategory } from './learnedDefaults.js';
import { loadImageBuffer, mediaTokenFromUrl, planMaxCrop, writeReviewCrop } from './manualCrop.js';
import { addOptionValue, applyVariantDraft, removeOptionValue, removeVariant, setColourVariantImage } from './variantEdit.js';
import { upsertOffers, triageOffers, distributePicksFromTriage, listSupplierOffers, offerCounts } from './catalog.js';
import { enqueueShopifyPush, writePushLog, updatePushLog, isPushActive, pushDeadlineMs } from './shopifyPush.js';
import { readyCheck } from './readyCheck.js';
import { reprocessReuse } from './autoRetry.js';
import { getStore } from '../db.js';
import { regenField, expandTone, chooseVersion, listVersions, shuffleBrand, recordToneChoice } from './regen.js';
import { dataDirectory, mediaDir } from '../media.js';
import fs from 'node:fs';
import { writeFileReplacing } from './fileWrite.js';

/** Run `fn` over `items` with at most `limit` in flight; results keep input order. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
import { getLibraryCategory } from '../promptLibrary.js';
import { pathFallbackChain } from './imageGen.js';
import { isColorOptionName } from './locale.js';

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
  const token = mediaTokenFromUrl(url) || mediaTokenFromUrl(img.source_url);
  return Boolean(token && token === ref);
}

function isGeneratedImage(img) {
  if (!img) return false;
  if (String(img.type || '') === 'generated') return true;
  return Boolean(mediaTokenFromUrl(img.url) || mediaTokenFromUrl(img.source_url));
}

function applyWrittenCrop(img, written, { showCrop } = {}) {
  const original = String(img.source_url || img.url || '').split('?')[0];
  const keepSource = /^https?:\/\//i.test(original) || Boolean(mediaTokenFromUrl(original));
  const next = {
    ...img,
    ...written.image,
    orig_file: img.orig_file || written.image.orig_file || '',
    orig_url: img.orig_url || written.image.orig_url || '',
    id: img.id || mediaTokenFromUrl(img.url) || written.image.filename,
    type: img.type || written.image.type,
    source_url: img.source_url || (keepSource ? original : ''),
  };
  if (showCrop && next.pipeline_url) next.url = next.pipeline_url;
  return next;
}

/**
 * After cropping an image, rewrite any colour thumb or variantImages reference
 * that points at the old URL (bare, no query) to the new pipeline_url.
 * Does NOT touch source_url — that stays the original for future crops.
 */
function rewriteVariantThumbsAfterCrop(payload, oldUrl, newUrl) {
  if (!oldUrl || !newUrl || oldUrl === newUrl) return;
  const bare = String(oldUrl).split('?')[0];
  for (const opt of payload.shopifyOptions || []) {
    if (!isColorOptionName(opt.name || '')) continue;
    for (const val of opt.values || []) {
      if (val.imageUrl && String(val.imageUrl).split('?')[0] === bare) val.imageUrl = newUrl;
    }
  }
  const vi = payload.image_pipeline?.variantImages;
  if (vi && typeof vi === 'object') {
    for (const [k, v] of Object.entries(vi)) {
      if (String(v || '').split('?')[0] === bare) vi[k] = newUrl;
    }
  }
  const gen = Array.isArray(payload.generated_images) ? payload.generated_images : [];
  for (const g of gen) {
    if (g.url && String(g.url).split('?')[0] === bare) g.url = newUrl;
  }
}

/**
 * POST handler shared by the desk (/api/v2/import, admin password) and the
 * BRANDR plugin (/plugin/v1/import, plugin token). Returns the group id at once
 * and processes the jobs in the background.
 */
export function v2ImportHandler(db, { vertex = null, geminiPool = null, kiePool = null, forceSource = null } = {}) {
  return (req, res) => {
    try {
      const { url, offer_id, source, stores, settings, scraped, tags, note } = req.body || {};
      const result = createImportGroup(db, { url, offer_id, source: forceSource || source, stores, settings, scraped, tags, note });
      const isMock = process.env.IMPORT_V2_MOCK === '1';

      const jobsOut = result.jobs.map((job) => ({
        id: job.id,
        store_slug: job.store_slug,
        deduped: job.deduped || false,
      }));
      res.json({ group_id: result.group_id, jobs: jobsOut });

      // Enqueue jobs — the import queue runner handles concurrency and retries
      for (const job of result.jobs) {
        if (job.deduped) continue;
        enqueueImportJob(db, job.id, { mock: isMock });
      }
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  };
}

/** Prompt scenes for a tag path; shared by the desk and the plugin.
 *  Walks the fallback chain (e.g. WOMEN>BOTTOMS → WOMEN>CLOTHING) when the
 *  exact path has no backgrounds, so the pill is never empty for known categories.
 */
export function scenesHandler(db) {
  return (req, res) => {
    const reqPath = String(req.query.path || '').trim();
    const chain = pathFallbackChain(reqPath);
    let scenes = [];
    for (const p of chain) {
      const cat = getLibraryCategory(db, p);
      const bgs = (cat?.backgrounds || []).map((b) => ({ id: b.id, name: b.name }));
      if (bgs.length) { scenes = bgs; break; }
    }
    res.json({ scenes });
  };
}

/**
 * The two retries behind the Retry button, also used by the automatic retry sweeper:
 * reprocess (pipeline failed, reuses the steps that worked) and push (draft only).
 */
export function createRetryHandlers(db, { vertex = null, geminiPool = null, kiePool = null, dataDir = null } = {}) {
  const resolvedDataDir = dataDir || dataDirectory();
  return {
    reprocess(job, reuseWork) {
      const isMock = process.env.IMPORT_V2_MOCK === '1';
      db.prepare("UPDATE intake_jobs SET stage = 'queued', lane = '', flags_json = '[]', updated_at = ? WHERE id = ?").run(new Date().toISOString(), job.id);
      enqueueImportJob(db, job.id, { mock: isMock, ...(reuseWork ? { reuseWork } : {}) });
    },
    retryPush(job, actor = 'auto-retry') {
      if (actor === 'auto-retry' && isPushActive(job.id)) return;
      const storeRow = getStore(db, job.store_slug);
      if (!storeRow) throw new Error('Store not found');
      const isMock = process.env.IMPORT_V2_MOCK === '1';
      db.prepare("UPDATE intake_jobs SET lane = 'pushing', shopify_push_error = '', updated_at = ? WHERE id = ?").run(new Date().toISOString(), job.id);
      writePushLog(db, { jobId: job.id, storeSlug: storeRow.slug, mode: 'draft', actor, status: 'started' });
      enqueueShopifyPush(db, job.id, storeRow, {
        mock: isMock,
        dataDir: resolvedDataDir,
        vertex: isMock ? null : vertex,
        geminiPool: isMock ? null : geminiPool,
        kiePool: isMock ? null : kiePool,
      }).then((r) => {
        updatePushLog(db, { jobId: job.id, status: 'done', shopifyProductId: r?.shopify_product_id || '' });
      }).catch((err) => {
        console.error(`[routes] retry error for ${job.id}:`, err.message);
        updatePushLog(db, { jobId: job.id, status: 'failed', note: (err.message || '').slice(0, 200) });
      });
    },
  };
}

export function createImportV2Router(db, { vertex = null, geminiPool = null, kiePool = null, dataDir = null } = {}) {
  const resolvedDataDir = dataDir || dataDirectory();
  const router = Router();
  const handlers = createRetryHandlers(db, { vertex, geminiPool, kiePool, dataDir: resolvedDataDir });

  // ---- Store Rules ----

  router.get('/v2/store-rules', (_req, res) => {
    const rows = db.prepare('SELECT * FROM store_rules ORDER BY store_slug').all();
    res.json({ rules: rows.map((r) => ({ ...r })) });
  });

  router.get('/v2/store-rules/:slug', (req, res) => {
    const row = db.prepare('SELECT * FROM store_rules WHERE store_slug = ?').get(req.params.slug);
    if (!row) return res.status(404).json({ error: 'Store rules not found' });
    res.json({ rules: { ...row } });
  });

  router.patch('/v2/store-rules/:slug', (req, res) => {
    const { slug } = req.params;
    const existing = db.prepare('SELECT * FROM store_rules WHERE store_slug = ?').get(slug);
    if (!existing) return res.status(404).json({ error: 'Store rules not found' });

    const allowed = [
      'language', 'size_system', 'size_option_label', 'color_option_label',
      'default_aspect', 'ready_threshold', 'picks_per_week', 'lifestyle_count',
      'return_note', 'extra_json', 'default_stock', 'default_channels',
    ];
    const sets = [];
    const params = [];
    for (const key of allowed) {
      if (req.body[key] !== undefined) {
        sets.push(`${key} = ?`);
        params.push(key === 'ready_threshold' ? Number(req.body[key])
          : key === 'picks_per_week' || key === 'lifestyle_count' || key === 'default_stock' ? Math.round(Number(req.body[key]))
          : String(req.body[key]));
      }
    }
    if (!sets.length) return res.json({ rules: { ...existing } });

    sets.push('updated_at = ?');
    params.push(new Date().toISOString());
    params.push(slug);

    db.prepare(`UPDATE store_rules SET ${sets.join(', ')} WHERE store_slug = ?`).run(...params);
    const updated = db.prepare('SELECT * FROM store_rules WHERE store_slug = ?').get(slug);
    res.json({ rules: { ...updated } });
  });

  // ---- Intake status (plugin badge check, no auth required) ----
  router.get('/intake/status', async (req, res) => {
    const { offerId, storeId } = req.query;
    const code = String(offerId || '').trim();
    if (!code) return res.json({ imported: false });
    const { lookupOfferStores } = await import('./importRegistry.js');
    const found = lookupOfferStores(db, code);
    if (!found.length) return res.json({ imported: false });
    const stores = db.prepare('SELECT slug, name FROM stores').all();
    const nameMap = new Map(stores.map((s) => [s.slug, s.name]));
    const result = found.map((row) => ({
      storeId: row.store_slug,
      storeName: nameMap.get(row.store_slug) || row.store_slug,
      pushed: Boolean(row.shopify_product_id) || row.lane === 'done',
      shopifyProductId: row.shopify_product_id || null,
      status: row.lane || (row.shopify_product_id ? 'done' : 'imported'),
    }));
    const slug = String(storeId || '');
    const one = slug ? result.find((r) => r.storeId === slug) : result[0];
    return res.json({
      imported: true,
      pushed: one?.pushed || false,
      shopifyProductId: one?.shopifyProductId || null,
      status: one?.status || 'imported',
      storeName: one?.storeName || '',
      stores: result,
    });
  });

  // ---- Import v2 pipeline ----

  router.post('/v2/import', v2ImportHandler(db, { vertex, geminiPool, kiePool }));

  router.get('/v2/imports', (req, res) => {
    const { store, lane, limit, offset } = req.query;
    const jobs = listV2Jobs(db, {
      store: store || undefined,
      lane: lane || undefined,
      limit: limit ? Number(limit) : 50,
      offset: offset ? Number(offset) : 0,
    });
    const queueMap = getQueueInfoBatch(db, jobs.map((j) => j.id));
    res.json({
      jobs: jobs.map((j) => {
        const q = queueMap.get(j.id);
        const base = withReviewSwatches(j);
        if (!q) return base;
        return { ...base, queue_status: q.status, queue_position: q.position };
      }),
    });
  });

  router.get('/v2/imports/counts', (req, res) => {
    const counts = laneCountsV2(db, req.query.store || undefined);
    res.json({ counts });
  });

  // Single job — used by the Review panel so a save/refresh is not limited to the first 50 of the list.
  router.get('/v2/imports/:id', (req, res) => {
    const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const q = getQueueInfoBatch(db, [job.id]).get(job.id);
    try {
      const payload = JSON.parse(job.payload_json || '{}');
      if (healGeneratedImages(payload, job.id, resolvedDataDir)) {
        const json = JSON.stringify(payload);
        db.prepare('UPDATE intake_jobs SET payload_json=? WHERE id=?').run(json, job.id);
        job.payload_json = json;
      }
    } catch { /* never fail the GET */ }
    const base = withReviewSwatches(job);
    res.json({ job: q ? { ...base, queue_status: q.status, queue_position: q.position } : base });
  });

  router.delete('/v2/imports/:id', (req, res) => {
    const ok = deleteImportJob(db, req.params.id, { dataDir: resolvedDataDir });
    if (!ok) return res.status(404).json({ error: 'Job not found' });
    res.json({ deleted: true });
  });

  router.patch('/v2/items/:id', (req, res) => {
    const result = patchImportItem(db, req.params.id, req.body || {});
    if (result.error) return res.status(result.status || 400).json({ error: result.error });
    res.json({ ok: true, edits: result.edits, payload: result.payload });
  });

  router.post('/v2/imports/bulk-delete', (req, res) => {
    const { ids } = req.body || {};
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids array required' });
    let deleted = 0;
    for (const id of ids) {
      if (deleteImportJob(db, id, { dataDir: resolvedDataDir })) deleted += 1;
    }
    res.json({ deleted });
  });

  router.post('/v2/imports/:id/retry', (req, res) => {
    const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const pipelineError = /sharp is not defined|image_pipeline_failed/i.test(`${job.flags_json || ''} ${job.shopify_push_error || ''}`);
    // R87: same rule as the panel Retry. A push failure (error text or product id) retries only the push;
    // a full reprocess runs only when the pipeline itself failed.
    const pushFailed = !!job.shopify_push_error || !!job.shopify_product_id;
    if (pipelineError || (job.lane === 'failed' && !pushFailed)) {
      req.params.id = job.id;
      return reprocessJob(req, res);
    }
    return retryShopifyPush(req, res);
  });

  router.post('/v2/reprocess/:id', reprocessJob);

  function reprocessJob(req, res) {
    const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.json({ reprocessing: true, id: job.id });
    handlers.reprocess(job, reprocessReuse(job));
  }

  // ---- Review / Approve ----

  router.post('/v2/review/approve', (req, res) => {
    const { ids } = req.body || {};
    if (!Array.isArray(ids) || !ids.length) {
      return res.status(400).json({ error: 'ids array required' });
    }

    const isMock = process.env.IMPORT_V2_MOCK === '1';
    const stamp = new Date().toISOString();
    let approved = 0;
    const pushing = [];

    for (const id of ids) {
      const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(id);
      if (!job || job.lane === 'pushing') continue;

      // Get the store row for Shopify push
      const storeRow = getStore(db, job.store_slug);
      if (!storeRow) {
        db.prepare("UPDATE intake_jobs SET lane='failed', shopify_push_error=?, updated_at=? WHERE id=?").run('Store not found', stamp, id);
        continue;
      }

      // Re-push: when job already has a product_id, store it in history and clear
      // so pushV2Job creates a NEW Shopify draft instead of updating the old one.
      if (job.shopify_product_id) {
        const history = JSON.parse(job.push_history_json || '[]');
        history.push({ product_id: job.shopify_product_id, pushed_at: job.updated_at || stamp });
        db.prepare("UPDATE intake_jobs SET push_history_json=?, shopify_product_id='', shopify_push_error='', updated_at=? WHERE id=?")
          .run(JSON.stringify(history), stamp, id);
      }

      // Set to 'pushing' immediately so UI can show progress
      db.prepare("UPDATE intake_jobs SET lane = 'pushing', updated_at = ? WHERE id = ?").run(stamp, id);
      approved++;
      pushing.push(id);

      // Log the push attempt
      writePushLog(db, { jobId: id, storeSlug: storeRow.slug, mode: 'draft', actor: 'user', status: 'started' });

      // Enqueue Shopify push (runs in background, per-store sequential)
      enqueueShopifyPush(db, id, storeRow, {
        mock: isMock,
        dataDir: resolvedDataDir,
        vertex: isMock ? null : vertex,
        geminiPool: isMock ? null : geminiPool,
        kiePool: isMock ? null : kiePool,
      }).then((r) => {
        updatePushLog(db, { jobId: id, status: 'done', shopifyProductId: r?.shopify_product_id || '' });
      }).catch((err) => {
        // Error already written to DB inside pushV2Job; log here for visibility
        console.error(`[routes] enqueueShopifyPush error for ${id}:`, err.message);
        updatePushLog(db, { jobId: id, status: 'failed', note: (err.message || '').slice(0, 200) });
      });
    }

    res.json({ approved, pushing });
  });

  function retryShopifyPush(req, res) {
    const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const stuckPushing = job.lane === 'pushing' && !isPushActive(job.id)
      && Date.now() - Date.parse(job.updated_at || 0) > pushDeadlineMs();
    if (job.lane !== 'failed' && job.lane !== 'doubt' && !stuckPushing) return res.status(400).json({ error: 'Job must be in failed or doubt state' });

    if (!getStore(db, job.store_slug)) return res.status(404).json({ error: 'Store not found' });
    handlers.retryPush(job, 'user');
    res.json({ retrying: true, id: job.id });
  }

  router.post('/v2/retry/:id', retryShopifyPush);

  // ---- Ready check route ----
  router.get('/v2/ready-check/:id', (req, res) => {
    try {
      const result = readyCheck(db, req.params.id);
      res.json(result);
    } catch (e) {
      res.status(500).json({ error: String(e.message || e) });
    }
  });

  // ---- Regen routes ----

  router.post('/v2/regen/:id/field', async (req, res) => {
    try {
      const { field, hint = '' } = req.body || {};
      if (!['title', 'description', 'seo_title'].includes(field)) {
        return res.status(400).json({ error: 'field must be title, description, or seo_title' });
      }
      const { versionId, body } = await regenField(db, req.params.id, field, hint, { vertex, geminiPool });
      res.json({ version_id: versionId, body, field });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/v2/regen/:id/tone', async (req, res) => {
    try {
      const { tone, hint = '' } = req.body || {};
      if (!tone) return res.status(400).json({ error: 'tone required' });
      const { versionId, body, description_angle } = await expandTone(db, req.params.id, tone, hint, { vertex, geminiPool });
      res.json({ version_id: versionId, body, description_angle });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/v2/regen/:id/choose', (req, res) => {
    try {
      const { version_id, field } = req.body || {};
      if (!version_id || !field) return res.status(400).json({ error: 'version_id and field required' });
      const result = chooseVersion(db, version_id, req.params.id, field);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/v2/versions/:id/:field', (req, res) => {
    try {
      const versions = listVersions(db, req.params.id, req.params.field);
      res.json({ versions });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/v2/versions/prompt/:path', (req, res) => {
    try {
      const versions = listPromptVersions(db, decodeURIComponent(req.params.path || ''));
      res.json({ versions });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/v2/brand-preview', (req, res) => {
    const gender = String(req.query.gender || 'unisex').toLowerCase();
    const brand_name = generateBrandName({ gender });
    res.json({ brand_name });
  });

  router.post('/v2/shuffle-brand/:id', (req, res) => {
    try {
      const result = shuffleBrand(db, req.params.id);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/v2/tone-choice/:id', (req, res) => {
    try {
      const { tone } = req.body || {};
      if (!tone) return res.status(400).json({ error: 'tone required' });
      recordToneChoice(db, req.params.id, tone);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ---- Doubts ----

  router.get('/v2/doubts', (req, res) => {
    const doubts = listOpenDoubts(db, {
      store: req.query.store || undefined,
      job: req.query.job || undefined,
      limit: req.query.limit ? Number(req.query.limit) : 20,
    });
    res.json({ doubts: doubts.map((d) => ({ ...d })) });
  });

  router.post('/v2/doubts/:id/answer', (req, res) => {
    try {
      const { answer, remember = true, answered_by = 'owner' } = req.body || {};
      const { doubt, job_lane } = answerDoubt(db, req.params.id, { answer, remember, answered_by });
      res.json({ doubt: { ...doubt }, job_lane });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ---- Learn rules ----

  router.get('/v2/learn-rules/:store', (req, res) => {
    const rules = listLearnRules(db, req.params.store);
    res.json({ rules: rules.map((r) => ({ ...r })) });
  });

  router.patch('/v2/learn-rules/:id', (req, res) => {
    try {
      const { active } = req.body || {};
      const rule = toggleLearnRule(db, req.params.id, active);
      if (!rule) return res.status(404).json({ error: 'Rule not found' });
      res.json({ rule: { ...rule } });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.delete('/v2/learn-rules/:id', (req, res) => {
    deleteLearnRule(db, req.params.id);
    res.json({ ok: true });
  });

  // ---- Edit events ----

  router.post('/v2/edit-event', (req, res) => {
    try {
      const { intake_job_id, store_slug, field, before, after, edited_by } = req.body || {};
      const id = recordEditEvent(db, { intake_job_id, store_slug, field, before, after, edited_by });
      res.json({ id });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ---- Variant alias learning ----

  router.post('/v2/learn-alias', (req, res) => {
    try {
      const { store_slug, before, after } = req.body || {};
      const id = learnVariantAlias(db, store_slug, before, after);
      res.json({ id });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ---- Catalog (supplier offers) ----

  router.post('/v2/catalog', (req, res) => {
    try {
      const { offers } = req.body || {};
      if (!Array.isArray(offers) || !offers.length) {
        return res.status(400).json({ error: 'offers array required' });
      }
      const result = upsertOffers(db, offers);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/v2/catalog', (req, res) => {
    const { status, limit, offset } = req.query;
    const offers = listSupplierOffers(db, {
      status: status || undefined,
      limit: limit ? Number(limit) : 50,
      offset: offset ? Number(offset) : 0,
    });
    res.json({ offers });
  });

  router.get('/v2/catalog/counts', (_req, res) => {
    res.json({ counts: offerCounts(db) });
  });

  // ---- House rules (teach-by-chat) ----

  router.post('/v2/house-rules', (req, res) => {
    const { store_slug = '*', text, scope = 'copy' } = req.body || {};
    if (!text?.trim()) return res.status(400).json({ error: 'text required' });
    const id = `lr_${randomBytes(6).toString('hex')}`;
    const stamp = new Date().toISOString();
    db.prepare(`INSERT INTO learn_rules (id, store_slug, scope, kind, text, source, created_at) VALUES (?, ?, ?, 'rule', ?, 'chat', ?)`)
      .run(id, store_slug || '*', scope, text.trim(), stamp);
    const rule = db.prepare('SELECT * FROM learn_rules WHERE id=?').get(id);
    res.status(201).json({ rule: { ...rule } });
  });

  // ---- Image regen ----

  router.post('/v2/regen/:id/image', async (req, res) => {
    try {
      const job = db.prepare('SELECT * FROM intake_jobs WHERE id=?').get(req.params.id);
      if (!job) return res.status(404).json({ error: 'Job not found' });

      let payload;
      try { payload = JSON.parse(job.payload_json || '{}'); } catch { payload = {}; }

      const isMock = process.env.IMPORT_V2_MOCK === '1';

      let newUrl;
      let newToken;

      if (isMock) {
        // Write a minimal placeholder JPEG to media directory
        newToken = randomBytes(8).toString('hex');
        const dir = mediaDir(resolvedDataDir);
        try { fs.mkdirSync(dir, { recursive: true }); } catch {}
        // Minimal 1x1 JPEG bytes
        const tiny1x1Jpeg = Buffer.from(
          '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8U' +
          'HRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBg' +
          'NDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIy' +
          'MjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/E' +
          'ABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAA' +
          'AAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJQA/9k=',
          'base64'
        );
        fs.writeFileSync(`${dir}/${newToken}.jpg`, tiny1x1Jpeg);
        newUrl = `/m/${newToken}`;
      } else {
        const { generateV2Images } = await import('./imageGen.js');
        const storeRules = db.prepare('SELECT * FROM store_rules WHERE store_slug=?').get(job.store_slug) || {};
        const result = await generateV2Images({
          db,
          stage1: payload.stage1 || {},
          payload,
          kiePool,
          storeRules,
          storeSlug: job.store_slug,
        });
        if (result.errors.length && !result.urls.length) {
          return res.status(400).json({ error: result.errors[0] });
        }
        newUrl = result.urls[0] || '';
        newToken = newUrl.replace('/m/', '');
      }

      // Replace image in place (same slot), delete old file
      const gallery = payload.images?.gallery || [];
      const newEntry = { id: newToken, url: newUrl };
      const slotIndex = typeof req.body?.slot === 'number' ? req.body.slot : 0;
      const updatedGallery = [...gallery];
      if (slotIndex >= 0 && slotIndex < updatedGallery.length) {
        const old = updatedGallery[slotIndex];
        updatedGallery[slotIndex] = newEntry;
        // Delete old file if it exists
        if (old?.id) {
          const oldPath = `${mediaDir(resolvedDataDir)}/${old.id}.jpg`;
          try { fs.unlinkSync(oldPath); } catch { /* ok */ }
        }
      } else {
        updatedGallery.unshift(newEntry);
      }
      const updatedPayload = {
        ...payload,
        images: { ...(payload.images || {}), gallery: updatedGallery },
      };
      db.prepare('UPDATE intake_jobs SET payload_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(updatedPayload), new Date().toISOString(), job.id);

      res.json({ token: newToken, url: newUrl, mock: isMock });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ---- Image pipeline overrides ----

  router.post('/v2/jobs/:id/images', async (req, res) => {
    try {
      const job = db.prepare('SELECT * FROM intake_jobs WHERE id=?').get(req.params.id);
      if (!job) return res.status(404).json({ error: 'Job not found' });

      let payload;
      try { payload = JSON.parse(job.payload_json || '{}'); } catch { payload = {}; }
      const pipeline = payload.image_pipeline || {};
      const gallery = pipeline.gallery || [];
      const dropped = pipeline.dropped || [];

      const { action, imageId, order } = req.body || {};
      const cropped = [];
      const regenErrors = [];
      let skippedItems = [];
      const learn = (kind, key, value) => {
        try {
          recordLearnedDefault(db, {
            storeSlug: job.store_slug,
            category: learnedCategory(payload.stage1),
            kind, key, value,
          });
        } catch { /* table may not exist yet */ }
      };

      if (action === 'keep' && imageId) {
        // Move from dropped back to the gallery, keeping its file and crop so it still renders.
        const hit = findPipelineImage(payload, String(imageId), { pools: ['dropped'] });
        if (hit) {
          const restored = dropped.splice(hit.index, 1)[0];
          if (!findPipelineImage(payload, restored.id || restored.url, { pools: ['gallery'] })) {
            gallery.push(galleryEntryFrom(restored));
          }
          learn('photo_swap', 'keep', restored.type || restored.id || 'detail');
        }
      } else if (action === 'drop' && imageId) {
        const ref = String(imageId);
        const idx = gallery.findIndex((g) => imageRefHits(g, ref));
        let removed = null;
        if (idx >= 0) {
          removed = gallery.splice(idx, 1)[0];
          dropped.push({ id: removed.id, url: removed.url || '', source_url: removed.source_url || removed.url || '', reason: 'manual_drop' });
          const generatedType = removed.type === 'generated' || isGeneratedImage(removed);
          if (!generatedType) {
            if (!Array.isArray(pipeline.supplier_tray)) pipeline.supplier_tray = [];
            if (!pipeline.supplier_tray.some((t) => t.id === removed.id || imageRefHits(t, ref))) {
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
          learn('photo_drop_reason', removed.type || 'unknown', 'drop');
        }
        const generated = Array.isArray(payload.generated_images) ? payload.generated_images : [];
        const genNext = generated.filter((g) => !imageRefHits(g, ref) && !(removed && (g.url === removed.url || g.id === removed.id)));
        if (genNext.length !== generated.length) payload.generated_images = genNext;
      } else if (action === 'hero' && imageId) {
        // Make it the first image in the saved panel order, which is what the desk shows
        // and what the Shopify push uploads first.
        const panel = buildPanelImages(payload, job.id);
        const hit = findPipelineImage({ image_pipeline: { gallery: panel } }, String(imageId), { pools: ['gallery'] });
        if (hit) {
          const keys = imageOrderKeys(panel);
          const next = moveKeyToIndex(keys, keys[hit.index], 0);
          if (next) {
            pipeline.gallery = gallery;
            commitImageOrder(pipeline, next);
            gallery.splice(0, gallery.length, ...pipeline.gallery);
            learn('photo_swap', 'hero', `prefer ${hit.img.type || 'detail'} hero`);
          }
        } else {
          // Not in the desk list yet (no servable url): move it to the front of the gallery.
          const inGallery = findPipelineImage(payload, String(imageId), { pools: ['gallery'] });
          if (inGallery && inGallery.index > 0) {
            const [item] = gallery.splice(inGallery.index, 1);
            gallery.unshift(item);
            learn('photo_swap', 'hero', `prefer ${item.type || 'detail'} hero`);
          }
        }
      } else if (action === 'rename_variant') {
        const before = String(req.body.before || '').trim();
        const after = String(req.body.after || '').trim();
        if (!before || !after || before === after) {
          return res.status(400).json({ error: 'before and after required' });
        }
        const colours = Array.isArray(payload._cleanedColours) ? payload._cleanedColours : [];
        payload._cleanedColours = colours.map((name) => (name === before ? after : name));
        payload.learned_chips = [
          ...(payload.learned_chips || []).filter((c) => c.from !== before),
          { kind: 'variant_rename', from: before, to: after, label: 'learned' },
        ];
        learn('variant_rename', before, after);
        learnVariantAlias(db, job.store_slug, before, after);
      } else if (action === 'reorder' && Array.isArray(order)) {
        // Panel order (gallery + generated) is saved as image_order; the desk and the
        // Shopify push both read it, so what you drag is what gets pushed.
        pipeline.gallery = gallery;
        commitImageOrder(pipeline, order);
        gallery.splice(0, gallery.length, ...pipeline.gallery);
      } else if (action === 'crop' && imageId) {
        const cropBox = req.body.cropBox;
        if (!cropBox || typeof cropBox.left !== 'number' || typeof cropBox.top !== 'number'
          || typeof cropBox.width !== 'number' || typeof cropBox.height !== 'number') {
          return res.status(400).json({ error: 'cropBox {left, top, width, height} required (fractions 0-1)' });
        }
        if (cropBox.left < 0 || cropBox.top < 0 || cropBox.width <= 0 || cropBox.height <= 0
          || cropBox.left + cropBox.width > 1.001 || cropBox.top + cropBox.height > 1.001) {
          return res.status(400).json({ error: 'cropBox out of bounds' });
        }
        const shape = /^[0-9]+:[0-9]+$/.test(req.body.shape || '') ? req.body.shape : (pipeline.shape || '1:1');
        const ref = String(imageId);
        const generated = Array.isArray(payload.generated_images) ? payload.generated_images : [];
        const tray = Array.isArray(pipeline.supplier_tray) ? pipeline.supplier_tray : [];
        const gIdx = gallery.findIndex((g) => imageRefHits(g, ref));
        const dIdx = gIdx < 0 ? dropped.findIndex((d) => imageRefHits(d, ref)) : -1;
        const tIdx = gIdx < 0 && dIdx < 0 ? tray.findIndex((t) => imageRefHits(t, ref)) : -1;
        const genIdx = generated.findIndex((g) => imageRefHits(g, ref));
        const img = gIdx >= 0 ? gallery[gIdx] : dIdx >= 0 ? dropped[dIdx] : tIdx >= 0 ? tray[tIdx] : genIdx >= 0 ? generated[genIdx] : null;
        if (!img) return res.status(404).json({ error: 'Image not found in pipeline' });
        const generatedShot = genIdx >= 0 || isGeneratedImage(img);
        // Supplier crops stay on 1688 / plugin imports. Generated /m/ files crop on any source.
        if (String(job.source || '') !== 'plugin' && !generatedShot) {
          return res.status(400).json({ error: 'Crop editor is only for 1688 / plugin imports' });
        }
        const written = await writeReviewCrop(job, img, cropBox, shape);
        if (written.error) return res.status(400).json({ error: written.error });
        const next = applyWrittenCrop(img, written, { showCrop: generatedShot || tIdx >= 0 });
        if (gIdx >= 0) gallery[gIdx] = next;
        else if (dIdx >= 0) dropped[dIdx] = next;
        else if (tIdx >= 0) tray[tIdx] = next;
        if (genIdx >= 0) generated[genIdx] = applyWrittenCrop(generated[genIdx], written, { showCrop: true });
        else if (generatedShot && gIdx < 0 && dIdx < 0 && tIdx < 0) {
          payload.generated_images = [next];
        }
        if (genIdx >= 0) payload.generated_images = generated;
        if (tIdx >= 0) pipeline.supplier_tray = tray;
        pipeline.shape = shape;
        const shown = (genIdx >= 0 ? generated[genIdx] : next);
        // Rewrite colour thumb and variantImages references to point at the new crop
        const oldUrl = String(img.url || img.source_url || '').split('?')[0];
        rewriteVariantThumbsAfterCrop(payload, oldUrl, shown.pipeline_url || shown.url);
        cropped.push({ id: shown.id || ref, url: shown.pipeline_url || shown.url, rev: shown.crop_rev });

      } else if (action === 'crop_many') {
        const ids = Array.isArray(req.body.imageIds) ? req.body.imageIds.map(String) : [];
        const shape = /^[0-9]+:[0-9]+$/.test(req.body.shape || '') ? req.body.shape : (pipeline.shape || '1:1');
        if (!ids.length) return res.status(400).json({ error: 'imageIds required' });
        const generated = Array.isArray(payload.generated_images) ? payload.generated_images : [];
        const tray = Array.isArray(pipeline.supplier_tray) ? pipeline.supplier_tray : [];
        let applied = 0;
        // Phase A (parallel): load, plan and write each image's crop. No payload mutation.
        const rendered = new Map(); // resolved image object -> promise (dedupe)
        const phaseA = await mapLimit(ids, 4, async (id) => {
          const gIdx = gallery.findIndex((g) => imageRefHits(g, id));
          const genIdx = generated.findIndex((g) => imageRefHits(g, id));
          const tIdx = tray.findIndex((t) => imageRefHits(t, id));
          const img = gIdx >= 0 ? gallery[gIdx] : genIdx >= 0 ? generated[genIdx] : tIdx >= 0 ? tray[tIdx] : null;
          if (!img) return { id, skip: 'not found' };
          if (!rendered.has(img)) {
            rendered.set(img, (async () => {
              const srcBuf = await loadImageBuffer(img);
              if (!srcBuf) return { skip: 'image missing — use Regenerate' };
              const { box, meta } = await planMaxCrop(srcBuf, shape, img.product_box, true);
              const written = await writeReviewCrop(job, img, box, shape, srcBuf, meta);
              return written.image ? { written } : { skip: written.error || 'crop failed' };
            })());
          }
          const res1 = await rendered.get(img);
          return { id, gIdx, genIdx, tIdx, img, ...res1 };
        });
        // Phase B (sequential, request order): apply the mutations.
        for (const r of phaseA) {
          if (r.skip) { skippedItems.push({ id: r.id, reason: r.skip }); continue; }
          const { id, gIdx, genIdx, tIdx, img, written } = r;
          const showCrop = genIdx >= 0 || isGeneratedImage(img) || tIdx >= 0;
          const next = applyWrittenCrop(img, written, { showCrop });
          if (gIdx >= 0) gallery[gIdx] = applyWrittenCrop(gallery[gIdx], written, { showCrop: false });
          if (genIdx >= 0) generated[genIdx] = applyWrittenCrop(generated[genIdx], written, { showCrop: true });
          if (tIdx >= 0) tray[tIdx] = applyWrittenCrop(tray[tIdx], written, { showCrop: true });
          const shown = genIdx >= 0 ? generated[genIdx] : next;
          // Rewrite colour thumb and variantImages references to point at the new crop
          const oldUrl = String(img.url || img.source_url || '').split('?')[0];
          rewriteVariantThumbsAfterCrop(payload, oldUrl, shown.pipeline_url || shown.url);
          cropped.push({ id: shown.id || id, url: shown.pipeline_url || shown.url, rev: shown.crop_rev });
          applied += 1;
        }
        if (generated.length) payload.generated_images = generated;
        if (tray.length) pipeline.supplier_tray = tray;
        if (!applied) return res.status(400).json({ error: 'No selected images could be cropped', skipped: skippedItems });
        pipeline.shape = shape;

      } else if (action === 'add_option_value' || action === 'remove_option_value' || action === 'remove_variant') {
        let imageUrl = '';
        if (action === 'add_option_value' && req.body.imageId) {
          const found = resolveThumbnail(payload, gallery, String(req.body.imageId), job.id);
          if (!found) return res.status(404).json({ error: 'Image not in pipeline gallery' });
          imageUrl = found.url;
        }
        const result = action === 'add_option_value'
          ? addOptionValue(payload, { option: req.body.option, name: req.body.name, imageUrl })
          : action === 'remove_option_value'
            ? removeOptionValue(payload, { option: req.body.option, value: req.body.value })
            : removeVariant(payload, { label: req.body.label, skuId: req.body.skuId });
        if (result.error) return res.status(400).json({ error: result.error });

      } else if (action === 'replace_variants') {
        const result = applyVariantDraft(payload, req.body.draft || {});
        if (result.error) return res.status(400).json({ error: result.error });

      } else if (action === 'set_variant_image') {
        const colour = String(req.body.colour || '').trim();
        const imageId = String(req.body.imageId || '').trim();
        if (!colour || !imageId) return res.status(400).json({ error: 'colour and imageId required' });
        const found = resolveThumbnail(payload, gallery, imageId, job.id);
        if (!found) return res.status(404).json({ error: 'Image not in pipeline gallery' });
        const pipelineUrl = found.url;
        const painted = setColourVariantImage(payload, { colour, imageUrl: pipelineUrl });
        if (painted.error) return res.status(400).json({ error: painted.error });
      } else if (action === 'shape' && req.body.shape) {
        const newShape = req.body.shape;
        if (!/^[0-9]+:[0-9]+$/.test(newShape)) {
          return res.status(400).json({ error: 'Invalid shape' });
        }
        pipeline.shape = newShape;
        pipeline.shape_reason = `manual:${newShape}`;
        try {
          const storeSlug = job.store_slug || '';
          const category = (payload.stage1?.category || payload.stage1?.department || '').toLowerCase();
          db.prepare(`
            INSERT INTO learned_defaults (store_slug, category, kind, key, value, count, updated_at)
            VALUES (?, ?, 'shape', 'default', ?, 1, datetime('now'))
            ON CONFLICT(store_slug, category, kind, key)
            DO UPDATE SET value=excluded.value, count=count+1, updated_at=datetime('now')
          `).run(storeSlug, category, newShape);
        } catch { /* table may not exist */ }
      } else if (action === 'recrop_all') {
        const shape = pipeline.shape || req.body.shape || '1:1';
        if (!/^[0-9]+:[0-9]+$/.test(shape)) {
          return res.status(400).json({ error: 'Invalid shape' });
        }
        const { aspectToDimensions, smartCrop } = await import('./imageCrop.js');
        const sharp = (await import('sharp')).default;
        const { width: tw, height: th } = aspectToDimensions(shape);

        await mapLimit(gallery, 4, async (img) => {
          if (!img.file && !img.url) return;
          try {
            let buf = null;
            if (img.file && fs.existsSync(img.file)) buf = fs.readFileSync(img.file);
            if (!buf && img.url && /^https?:\/\//.test(img.url)) {
              try {
                const resp = await fetch(img.url, { signal: AbortSignal.timeout(6000), headers: { 'User-Agent': 'Mozilla/5.0' } });
                if (resp.ok) buf = Buffer.from(await resp.arrayBuffer());
              } catch { /* nothing else to try */ }
            }
            if (!buf) return;
            const { buf: croppedBuf } = await smartCrop(buf, sharp, {
              productBox: img.product_box || [0.05, 0.05, 0.9, 0.9],
              type: img.type || 'product_clean',
              targetWidth: tw,
              targetHeight: th,
              coverProduct: true,
            });
            if (croppedBuf && img.file) writeFileReplacing(img.file, croppedBuf);
          } catch (cropErr) {
            console.warn(`[routes] re-crop failed for ${img.id}: ${cropErr.message}`);
          }
        });
        pipeline.shape = shape;
        pipeline.shape_reason = `recrop:${shape}`;
      } else if (action === 'add_from_tray') {
        const imageId = String(req.body.imageId || '').trim();
        const sourceUrlHint = String(req.body.sourceUrl || req.body.source_url || '').trim();
        if (!imageId && !sourceUrlHint) return res.status(400).json({ error: 'imageId required' });
        const tray = Array.isArray(pipeline.supplier_tray) ? pipeline.supplier_tray : [];
        const entry = findTrayEntry(tray, { imageId, sourceUrl: sourceUrlHint });
        if (!entry || !(entry.url || entry.source_url || entry.file)) {
          return res.status(404).json({ error: 'Tray image not found' });
        }
        const entryId = String(entry.id || imageId || '').trim();
        if (galleryHasTrayImage(gallery, entry) || (entryId && gallery.some((g) => g.id === entryId))) {
          pipeline.supplier_tray = tray.filter((t) => t !== entry && t.id !== entryId);
          pipeline.gallery = gallery;
          payload.image_pipeline = pipeline;
          db.prepare('UPDATE intake_jobs SET payload_json = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(payload), new Date().toISOString(), job.id);
          return res.json({ ok: true, gallery, message: 'already_in_gallery' });
        }
        const { dataDirectory } = await import('../media.js');
        const pPath = await import('node:path');
        const pFs = await import('node:fs');
        const outDir = pPath.join(dataDirectory(), 'pipeline-images', String(job.id));
        pFs.mkdirSync(outDir, { recursive: true });

        let srcBuf;
        if (entry.file && pFs.existsSync(entry.file)) {
          try { srcBuf = pFs.readFileSync(entry.file); } catch { /* fall through to fetch */ }
        }
        if (!srcBuf) {
          const fetchUrl = traySourceUrl(entry) || sourceUrlHint;
          if (!canFetchTrayUrl(fetchUrl)) {
            return res.status(400).json({ error: 'No fetchable source URL for tray image' });
          }
          try {
            if (supplierHostAllowed(fetchUrl)) {
              srcBuf = (await readSupplierImage(fetchUrl)).bytes;
            } else if (fetchUrl.startsWith('/m/')) {
              const token = fetchUrl.replace(/^\/m\//, '').split('?')[0];
              const mediaPath = pPath.join(mediaDir(dataDirectory()), token.endsWith('.jpg') ? token : `${token}.jpg`);
              const pipePath = pPath.join(dataDirectory(), 'pipeline-images', String(job.id), pPath.basename(token));
              if (pFs.existsSync(mediaPath)) srcBuf = pFs.readFileSync(mediaPath);
              else if (pFs.existsSync(pipePath)) srcBuf = pFs.readFileSync(pipePath);
              else throw new Error('Local image file missing');
            } else {
              const resp = await fetch(fetchUrl, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'Mozilla/5.0' } });
              if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
              srcBuf = Buffer.from(await resp.arrayBuffer());
            }
          } catch (dlErr) {
            console.warn(`[routes] add_from_tray download failed job=${job.id} id=${entryId} url=${String(fetchUrl).slice(0, 160)}: ${dlErr.message}`);
            return res.status(400).json({ error: `Download failed: ${dlErr.message}` });
          }
        }

        const finalBuf = srcBuf;
        const filename = `${entryId || 'tray'}-tray.jpg`;
        const filePath = pPath.join(outDir, filename);
        writeFileReplacing(filePath, finalBuf);
        const sourceUrl = traySourceUrl(entry) || ((/^https?:\/\//i.test(entry.url)) ? entry.url : '');
        gallery.push({
          id: entryId || filename,
          url: sourceUrl || entry.url,
          source_url: sourceUrl,
          file: filePath,
          filename,
          pipeline_url: `/m/pipeline/${job.id}/${filename}`,
          type: entry.type || 'product_clean',
          view: entry.view || 'na',
          hero_score: entry.quality ?? 3,
          colour: entry.colour || null,
          quality: entry.quality ?? 3,
          product_box: entry.product_box || [0.05, 0.05, 0.9, 0.9],
          source: 'tray',
        });
        pipeline.supplier_tray = tray.filter((t) => t !== entry && t.id !== entryId);
      } else if (action === 'regen_colour_images') {
        // Regenerate the AI photo of each colour from that colour's chosen thumbnail.
        if (!kiePool) return res.status(400).json({ error: 'Kie is not configured.' });
        let only = Array.isArray(req.body.colours) ? req.body.colours.map(String).filter(Boolean) : [];
        // only_missing: regenerate only colours whose token file is gone from disk
        if (req.body.only_missing) {
          const { supplierColourOptions } = await import('./imageGen.js');
          const { mediaTokenFromUrl: mtu } = await import('./manualCrop.js');
          const existing = Array.isArray(payload.generated_images) ? payload.generated_images : [];
          const existingColourSet = new Set(existing.map((g) => String(g.colour || '').trim().toLowerCase()));
          const allColours = supplierColourOptions(payload);
          only = allColours.filter((c) => {
            const gen = existing.find((g) => String(g.colour || '').trim().toLowerCase() === c.trim().toLowerCase());
            if (!gen) return true; // no image at all for this colour
            const token = mtu(gen.url) || mediaTokenFromUrl(gen.url);
            if (!token) return false;
            return !fs.existsSync(`${mediaDir(resolvedDataDir)}/${token}.jpg`);
          });
          if (!only.length) return res.json({ ok: true, gallery, dropped, cropped, skipped: skippedItems, errors: [], payload });
        }
        const { generateV2Images } = await import('./imageGen.js');
        const storeRules = db.prepare('SELECT * FROM store_rules WHERE store_slug=?').get(job.store_slug) || {};
        payload.image_pipeline = pipeline;
        const result = await generateV2Images({
          db, stage1: payload.stage1 || {}, payload, kiePool, storeRules, storeSlug: job.store_slug, onlyColours: only,
        });
        if (!result.images.length) return res.status(400).json({ error: result.errors[0] || 'Nothing was generated', skipped: result.skipped || [] });
        const fresh = result.images.map((i) => ({ ...i, id: String(i.url).replace(/^\/m\//, '') }));
        const replaced = new Set(fresh.map((i) => String(i.colour || '').trim().toLowerCase()));
        const old = Array.isArray(payload.generated_images) ? payload.generated_images : [];
        const dropAll = !only.length;
        const kept = old.filter((g) => !dropAll && !replaced.has(String(g.colour || '').trim().toLowerCase()));
        const gone = old.filter((g) => !kept.includes(g));
        payload.generated_images = [...fresh, ...kept];
        const goneTokens = gone.map((g) => mediaTokenFromUrl(g.url)).filter(Boolean);
        for (const token of unreferencedTokens(db, job.id, goneTokens)) {
          try { fs.unlinkSync(`${mediaDir(resolvedDataDir)}/${token}.jpg`); } catch { /* already gone */ }
        }
        regenErrors.push(...result.errors);
      } else {
        return res.status(400).json({ error: 'Invalid action' });
      }

      pipeline.gallery = gallery;
      pipeline.dropped = dropped;
      payload.image_pipeline = pipeline;

      db.prepare('UPDATE intake_jobs SET payload_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(payload), new Date().toISOString(), job.id);

      // R24: auto-sync gallery edits to all unpushed siblings (same source or group).
      // Covers reorder, crop, crop_many, drop, keep, add_from_tray, set_variant_image,
      // hero, recrop_all, regen_colour_images.  Excludes variant-name / size edits.
      const GALLERY_SYNC_ACTIONS = new Set([
        'reorder', 'crop', 'crop_many', 'drop', 'keep', 'add_from_tray',
        'set_variant_image', 'hero', 'recrop_all', 'regen_colour_images',
      ]);
      // Return this job's payload immediately so the desk can update without a list refetch.
      // Sibling file-copy sync is deferred so a slow adopt on older rows doesn't freeze the editor.
      res.json({ ok: true, gallery, dropped, cropped, skipped: skippedItems, errors: regenErrors, payload });
      if (GALLERY_SYNC_ACTIONS.has(action)) {
        const syncJobId = job.id;
        const syncGroupId = job.group_id;
        setImmediate(() => {
          try {
            syncGalleryFromJob(db, syncJobId, resolvedDataDir);
            if (syncGroupId) {
              const refreshed = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(syncJobId);
              const rp = JSON.parse(refreshed?.payload_json || '{}');
              const genImages = Array.isArray(rp.generated_images) ? rp.generated_images : [];
              const sibGallery = rp.image_pipeline?.gallery || gallery;
              const groupImages = [...genImages, ...sibGallery];
              if (groupImages.length) {
                db.prepare('UPDATE import_groups SET images_json = ?, updated_at = ? WHERE id = ?')
                  .run(JSON.stringify(groupImages), new Date().toISOString(), syncGroupId);
              }
            }
          } catch (syncErr) {
            console.warn('[routes] syncGalleryFromJob failed:', syncErr.message);
          }
        });
      }
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/v2/jobs/:id/size-chart', async (req, res) => {
    const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    let payload;
    try { payload = JSON.parse(job.payload_json || '{}'); } catch { payload = {}; }
    try {
      const isMock = process.env.IMPORT_V2_MOCK === '1';
      const result = await applySizeChartAction(payload, req.body || {}, {
        vertex: isMock ? null : vertex,
        geminiPool: isMock ? null : geminiPool,
        mockHtml: isMock ? (req.body?.html || '<table><tr><td>S</td></tr></table>') : undefined,
      });
      if (result.error) return res.status(result.status || 400).json({ error: result.error });
      const stamp = new Date().toISOString();
      db.prepare('UPDATE intake_jobs SET payload_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(payload), stamp, job.id);

      // Persist to shared chart and sync ai_size_chart_html to unpushed siblings.
      if (payload.ai_size_chart_html) {
        saveSharedSizeChart(db, job, {
          html: payload.ai_size_chart_html,
          imageUrl: payload.size_chart_image_url || payload.sizeChartImageUrl || '',
          shiftApplied: payload.ai_size_chart_shift_applied != null ? payload.ai_size_chart_shift_applied : null,
        });
        try {
          const siblings = findSiblingReviewJobs(db, job.id, job.group_id, job.url_key);
          for (const sib of siblings) {
            const sibRow = db.prepare(
              'SELECT payload_json, shopify_product_id, lane FROM intake_jobs WHERE id = ?',
            ).get(sib.id);
            if (!sibRow || sibRow.shopify_product_id) continue;
            if (sibRow.lane === 'done' || sibRow.lane === 'pushing') continue;
            let sibPayload;
            try { sibPayload = JSON.parse(sibRow.payload_json || '{}'); } catch { continue; }
            sibPayload.ai_size_chart_html = payload.ai_size_chart_html;
            if (payload.ai_size_chart_shift_applied != null) sibPayload.ai_size_chart_shift_applied = payload.ai_size_chart_shift_applied;
            if (payload.size_chart_image_url) sibPayload.size_chart_image_url = payload.size_chart_image_url;
            db.prepare('UPDATE intake_jobs SET payload_json = ?, updated_at = ? WHERE id = ?')
              .run(JSON.stringify(sibPayload), new Date().toISOString(), sib.id);
          }
        } catch { /* non-critical */ }
      }

      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Apply gallery to sibling store jobs (manual fallback; auto-sync via syncGalleryFromJob)
  router.post('/v2/jobs/:id/apply-gallery', async (req, res) => {
    const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });

    // Find siblings by url_key (cross-group) AND group_id
    const siblings = findSiblingReviewJobs(db, job.id, job.group_id, job.url_key);
    if (!siblings.length) return res.json({ ok: true, applied: 0, siblings: [] });

    if (req.body?.dry_run) {
      return res.json({ ok: true, siblings });
    }

    const targetIds = req.body?.targets
      ? (Array.isArray(req.body.targets) ? req.body.targets : [req.body.targets])
      : siblings.map((s) => s.id);

    const results = [];
    const { dataDirectory } = await import('../media.js');
    const dataDir = dataDirectory();
    for (const targetId of targetIds) {
      const r = applyGalleryToJob(db, job.id, String(targetId), dataDir);
      results.push({ id: targetId, ...r });
    }

    const failed = results.filter((r) => r.error);
    res.json({ ok: failed.length === 0, applied: results.filter((r) => r.ok).length, results });
  });

  router.post('/v2/feed/clone', (req, res) => {
    try {
      const { source_store, source_product_id, dest_store } = req.body || {};
      if (!source_store || !source_product_id || !dest_store) {
        return res.status(400).json({ error: 'source_store, source_product_id, and dest_store required' });
      }
      const result = cloneFeedToStore(db, { source_store, source_product_id, dest_store });
      const isMock = process.env.IMPORT_V2_MOCK === '1';
      res.json({ ok: true, group_id: result.group_id, jobs: result.jobs, source_job_id: result.source_job_id });
      for (const job of result.jobs) {
        if (job.deduped) continue;
        enqueueImportJob(db, job.id, { mock: isMock });
      }
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ---- Prompt scenes ----

  router.get('/v2/prompts/scenes', scenesHandler(db));

  // ---- Auto-finish (R44) ----
  router.post('/v2/finish/:id', async (req, res) => {
    try {
      const { finishJob } = await import('./finish.js');
      const result = await finishJob(db, req.params.id, { dataDir: resolvedDataDir });
      if (!result.ok && result.skipped) return res.status(400).json({ error: result.skipped });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/v2/catalog/triage', (req, res) => {
    try {
      // Get new offers to triage
      const newOffers = db.prepare("SELECT * FROM supplier_offers WHERE status = 'new' LIMIT 50").all();
      if (!newOffers.length) return res.json({ triaged: 0, distributed: {} });

      // Get stores with their rules
      const storeRows = db.prepare('SELECT * FROM store_rules').all();
      const stores = storeRows.map((r) => ({ slug: r.store_slug, name: r.store_slug }));
      const storeRules = Object.fromEntries(storeRows.map((r) => [r.store_slug, r]));

      // Triage
      const triaged = triageOffers(newOffers, stores);

      // Distribute picks
      const { distributed } = distributePicksFromTriage(db, triaged, storeRules);

      res.json({ triaged: triaged.length, distributed });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}
