/**
 * Import v2 — Unified pipeline.
 *
 * One source product → one import_group → N intake_jobs (one per store).
 * Images are prepared once (shared). Copy is generated once per store.
 * Price is per store currency. Confidence + lanes assigned per job.
 */

import { randomBytes } from 'node:crypto';
import { computeConfidence, assignLane, generateDoubts } from './confidence.js';
import { stubV2Copy } from './copyV2.js';
import { productSku, variantSku, v2Metafields } from './locale.js';

function randomId() {
  return randomBytes(6).toString('hex');
}

function now() {
  return new Date().toISOString();
}

/**
 * Create an import group and fan out to multiple stores.
 * This is the entry point for POST /api/v2/import.
 *
 * @param {Object} db — SQLite database
 * @param {Object} params
 * @param {string} params.url — source URL
 * @param {string} params.offer_id — 1688 offer ID
 * @param {string} params.source — 'plugin'|'finds'|'picks'|'spy'|'bot'
 * @param {string[]} params.stores — store slugs to import to
 * @param {Object} params.settings — { image_mode, aspect, variants, tags, keywords, ... }
 * @param {Object} params.scraped — scraped product data (title, images, variants, cost, etc.)
 * @returns {{ group_id: string, jobs: Object[] }}
 */
export function createImportGroup(db, params) {
  const {
    url = '',
    offer_id = '',
    source = 'plugin',
    stores = [],
    settings = {},
    scraped = {},
  } = params;

  if (!stores.length) throw new Error('At least one store is required.');

  const groupId = `ig_${randomId()}`;
  const stamp = now();

  // Create the import group
  db.prepare(`
    INSERT INTO import_groups (id, source, source_url, offer_id, settings_json, images_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, '[]', ?, ?)
  `).run(groupId, source, url, offer_id, JSON.stringify(settings), stamp, stamp);

  // Create one intake_job per store
  const jobs = [];
  for (const storeSlug of stores) {
    const jobId = `ij_${randomId()}`;
    const urlKey = canonicalUrlKey(url, offer_id);

    // Check for duplicates (same url_key + store)
    const existing = db.prepare(
      'SELECT id FROM intake_jobs WHERE url_key = ? AND store_slug = ?'
    ).get(urlKey, storeSlug);

    if (existing) {
      jobs.push({ id: existing.id, store_slug: storeSlug, deduped: true });
      continue;
    }

    db.prepare(`
      INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'queued', ?, '', ?, ?, ?)
    `).run(
      jobId, url, urlKey, storeSlug, source, groupId,
      JSON.stringify(scraped), stamp, stamp,
    );

    jobs.push({ id: jobId, store_slug: storeSlug, deduped: false });
  }

  return { group_id: groupId, jobs };
}

/**
 * Canonical URL key for deduplication.
 */
function canonicalUrlKey(url, offerId) {
  if (offerId) return `offer:${offerId}`;
  // Strip query params for dedup
  try {
    const parsed = new URL(url);
    return parsed.origin + parsed.pathname;
  } catch {
    return url || `unknown:${randomId()}`;
  }
}

/**
 * Process a single intake job through the v2 pipeline.
 * Called after the group is created, typically by the job runner.
 *
 * @param {Object} db
 * @param {string} jobId — intake_jobs.id
 * @param {Object} options
 * @param {Function|null} options.generateCopy — copy function (null = use mock)
 * @param {Object|null} options.visionResult — pre-computed vision result (or mock)
 * @param {Object|null} options.imageResult — pre-computed image pipeline result
 * @param {boolean} options.mock — use mock mode
 * @returns {Object} — { job_id, lane, confidence, flags }
 */
export function processV2Job(db, jobId, options = {}) {
  const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(jobId);
  if (!job) throw new Error(`Job not found: ${jobId}`);

  const storeSlug = job.store_slug;
  const storeRules = db.prepare('SELECT * FROM store_rules WHERE store_slug = ?').get(storeSlug);
  const readyThreshold = storeRules?.ready_threshold || 0.85;

  // Parse the scraped payload
  let payload;
  try {
    payload = JSON.parse(job.payload_json || '{}');
  } catch {
    payload = {};
  }

  // Get the group for shared images
  let group = null;
  if (job.group_id) {
    group = db.prepare('SELECT * FROM import_groups WHERE id = ?').get(job.group_id);
  }

  // Build context for confidence
  const isApparel = isApparelCategory(payload.category || payload.tags);
  const hasCost = Number(payload.cost_cny || payload.price_cny || 0) > 0;
  const hasSizeChart = Boolean(payload.size_chart || payload.size_chart_paste);
  const variants = extractVariantColours(payload.variants);

  // Image flags (from pre-computed result or empty)
  const imageFlags = options.imageResult?.flags || [];
  const variantImageMismatch = imageFlags.some((f) => f.code === 'variant_no_image');

  // Copy result (mock or real)
  let copyResult;
  if (options.mock || process.env.IMPORT_V2_MOCK === '1') {
    const store = db.prepare('SELECT * FROM stores WHERE slug = ?').get(storeSlug);
    copyResult = stubV2Copy({
      product: {
        keyword_phrase: payload.title_en || payload.title || '',
        keyword_title: payload.title_en || payload.title || '',
        category: payload.category || '',
        gender: payload.gender || '',
        variants: payload.variants || [],
      },
      store: store || { name: storeSlug, market: 'US' },
      brandName: payload.brand_name || 'Elara',
    });
  } else if (options.copyResult) {
    copyResult = options.copyResult;
  } else {
    // Real copy would be called here — for now fallback to stub
    const store = db.prepare('SELECT * FROM stores WHERE slug = ?').get(storeSlug);
    copyResult = stubV2Copy({
      product: {
        keyword_phrase: payload.title_en || payload.title || '',
        keyword_title: payload.title_en || payload.title || '',
        category: payload.category || '',
        gender: payload.gender || '',
        variants: payload.variants || [],
      },
      store: store || { name: storeSlug, market: 'US' },
      brandName: payload.brand_name || 'Elara',
    });
  }

  // Compute confidence
  const modelConfidence = copyResult.confidence || 0.7;
  const { confidence, penalties } = computeConfidence(modelConfidence, {
    hasCost,
    hasSizeChart,
    isApparel,
    keywordOverlapWeak: false, // TODO: copyRank.scoreCopy integration
    variantImageMismatch,
    priceOutsideBand: false, // TODO: price band check
  });

  // Merge flags
  const allFlags = [
    ...imageFlags,
    ...(hasCost ? [] : [{ type: 'hard', code: 'missing_cost', message: 'No supplier cost' }]),
    ...(isApparel && !hasSizeChart ? [{ type: 'soft', code: 'no_size_chart_apparel', message: 'No size chart for apparel' }] : []),
  ];

  // Assign lane
  const lane = assignLane(confidence, allFlags, readyThreshold);

  // Generate doubts for hard flags
  const doubts = generateDoubts(allFlags, {
    costCny: payload.cost_cny || payload.price_cny,
    variants,
  });

  // Store doubts
  const stamp = now();
  for (const doubt of doubts) {
    db.prepare(`
      INSERT INTO import_doubts (id, intake_job_id, store_slug, kind, question, options_json, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'open', ?)
    `).run(`id_${randomId()}`, jobId, storeSlug, doubt.kind, doubt.question, JSON.stringify(doubt.options), stamp);
  }

  // Update the intake job
  db.prepare(`
    UPDATE intake_jobs
    SET lane = ?, confidence = ?, flags_json = ?, stage = 'processed',
        payload_json = ?, updated_at = ?
    WHERE id = ?
  `).run(
    lane,
    confidence,
    JSON.stringify(allFlags),
    JSON.stringify({ ...payload, copy: copyResult, images: options.imageResult || null }),
    stamp,
    jobId,
  );

  // Update the group with shared images if available
  if (group && options.imageResult) {
    db.prepare('UPDATE import_groups SET images_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(options.imageResult.gallery || []), stamp, group.id);
  }

  return {
    job_id: jobId,
    group_id: job.group_id,
    store_slug: storeSlug,
    lane,
    confidence,
    flags: allFlags,
    penalties,
    doubts,
    copy: copyResult,
  };
}

/**
 * Check if a category indicates apparel/shoes.
 */
function isApparelCategory(categoryOrTags) {
  if (!categoryOrTags) return false;
  if (Array.isArray(categoryOrTags)) {
    const tags = categoryOrTags.map((t) => String(t).toLowerCase());
    return tags.some((t) => ['clothing', 'shoes', 'apparel', 'dress', 'jacket', 'pants', 'tops', 'bottoms', 'outerwear', 'skirts', 'swimwear'].includes(t));
  }
  const cat = String(categoryOrTags).toLowerCase();
  return /cloth|shoe|apparel|dress|jacket|pant|top|bottom|outerwear|skirt|swim|boot|heel|sandal|sneaker|loafer|flat/i.test(cat);
}

/**
 * Extract colour names from variants.
 */
function extractVariantColours(variants) {
  if (!Array.isArray(variants)) return [];
  const colours = new Set();
  for (const v of variants) {
    const name = v.name || v.color || '';
    const parts = String(name).split(/\s*\/\s*/);
    if (parts.length > 1) {
      colours.add(parts[0].trim());
    } else if (v.color) {
      colours.add(v.color);
    }
  }
  return [...colours];
}

/**
 * List import jobs with optional filters.
 */
export function listV2Jobs(db, { store, lane, limit = 50, offset = 0 } = {}) {
  const where = ["group_id != ''"];
  const params = [];

  if (store) {
    where.push('store_slug = ?');
    params.push(store);
  }
  if (lane) {
    where.push('lane = ?');
    params.push(lane);
  }

  params.push(limit, offset);
  const sql = `SELECT * FROM intake_jobs WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ? OFFSET ?`;
  return db.prepare(sql).all(...params).map((r) => ({ ...r }));
}

/**
 * Count jobs by lane, optionally filtered by store.
 */
export function laneCountsV2(db, store) {
  const where = ["group_id != ''"];
  const params = [];
  if (store) {
    where.push('store_slug = ?');
    params.push(store);
  }
  const sql = `SELECT lane, COUNT(*) as count FROM intake_jobs WHERE ${where.join(' AND ')} GROUP BY lane`;
  const rows = db.prepare(sql).all(...params);
  const counts = { ready: 0, check: 0, doubt: 0, failed: 0, done: 0, '': 0 };
  for (const row of rows) {
    counts[row.lane] = row.count;
  }
  return counts;
}
