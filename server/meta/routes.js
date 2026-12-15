/**
 * Meta Launch routes — mounted under /api (admin-authed).
 *
 * GET  /meta/settings/:store       — settings + token_configured
 * PUT  /meta/settings/:store       — save settings (IDs + copy defaults)
 * GET  /meta/products               — search product_link_index
 * GET  /meta/product/:store/:id     — Shopify GraphQL product detail
 * GET  /meta/interests              — Meta targeting search (cached)
 * POST /meta/plan                   — build plan (dry-run, no network)
 * POST /meta/validate               — validate with Meta (validate_only)
 * POST /meta/launch                 — execute launch
 * POST /meta/launch/:id/resume      — resume a partial launch
 * GET  /meta/launch/:id             — get launch status
 */

import { randomBytes } from 'node:crypto';
import { getStore } from '../db.js';
import { searchProducts } from '../lookup/search.js';
import { shopifyAdminFetch } from '../shopifyAuth.js';
import { SHOPIFY_API_VERSION } from '../shopifyVersion.js';
import { buildLaunchPlan, normalizeAdAccountId } from './plan.js';

// ── Token helpers (env only — never stored in DB or returned to browser) ────────

/** Slug "adler-bay" → env key "META_ACCESS_TOKEN_ADLER_BAY" */
// R86: the global META_ACCESS_TOKEN is a fallback only for stores that used it before
// (the Adlers), or a store that opts in with META_GLOBAL_TOKEN_STORES=slug,slug.
export const GLOBAL_TOKEN_STORES = ['adler-house', 'adler-bay'];
export function globalTokenAllowed(storeSlug) {
  const slug = String(storeSlug || '');
  if (GLOBAL_TOKEN_STORES.includes(slug)) return true;
  return (process.env.META_GLOBAL_TOKEN_STORES || '').split(',').map((s) => s.trim()).filter(Boolean).includes(slug);
}
export function getToken(storeSlug) {
  const key = String(storeSlug || '').toUpperCase().replace(/-/g, '_');
  const own = (process.env[`META_ACCESS_TOKEN_${key}`] || '').trim();
  if (own) return own;
  return globalTokenAllowed(storeSlug) ? (process.env.META_ACCESS_TOKEN || '').trim() : '';
}

export function metaApiVersion() {
  return (process.env.META_API_VERSION || 'v27.0').trim();
}

/** Strip access_token=... from error messages so it never leaks into logs/responses. */
export function redactToken(text) {
  return String(text || '').replace(/access_token=[^&\s"']+/gi, 'access_token=REDACTED');
}

// ── Meta Graph API client ──────────────────────────────────────────────────────

const RETRY_CODES = new Set([1, 2, 4, 17, 32, 341, 613]);

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseUsagePct(header) {
  if (!header) return 0;
  try {
    // x-app-usage: {"call_count":10,"total_cputime":8,"total_time":10}
    // x-business-use-case-usage: {"<id>":[{"type":"...","call_count":10,...}]}
    const obj = JSON.parse(header);
    if (typeof obj.call_count === 'number') return Math.max(obj.call_count, obj.total_cputime || 0, obj.total_time || 0);
    // business-use-case-usage
    const vals = Object.values(obj).flat();
    return Math.max(0, ...vals.map((v) => Math.max(v.call_count || 0, v.total_cputime || 0, v.total_time || 0)));
  } catch {
    return 0;
  }
}

/**
 * Make a Meta Graph API call with retries.
 * @param {string} path e.g. "/act_123/campaigns"
 * @param {object} [options]
 * @param {string} [options.method] default "POST"
 * @param {object|null} [options.body] JSON body for POST/PUT
 * @param {object} [options.params] extra query string params (excluding access_token)
 * @param {string} token
 * @param {Function} [fetchImpl] injectable for tests
 */
export async function metaFetch(path, { method = 'POST', body = null, params = {} } = {}, token, fetchImpl = fetch) {
  const ver = metaApiVersion();
  const qs = new URLSearchParams({ ...params, access_token: token });
  const url = `https://graph.facebook.com/${ver}${path}?${qs}`;

  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      await sleep(Math.min(1000 * (2 ** (attempt - 1)), 8000));
    }

    let response;
    try {
      const init = {
        method,
        signal: AbortSignal.timeout(30000),
      };
      if (body != null) {
        init.headers = { 'Content-Type': 'application/json' };
        init.body = JSON.stringify(body);
      }
      response = await fetchImpl(url, init);
    } catch (err) {
      if (attempt < 2) continue;
      throw new Error(redactToken(err.message));
    }

    // Respect rate limit headers (headers may be absent in test mocks)
    const appUsage = parseUsagePct(response.headers?.get?.('x-app-usage'));
    const bizUsage = parseUsagePct(response.headers?.get?.('x-business-use-case-usage'));
    if (appUsage > 90 || bizUsage > 90) {
      await sleep(60_000);
    }

    let result;
    try {
      result = await response.json();
    } catch {
      if (!response.ok) throw new Error(redactToken(`Meta API HTTP ${response.status}`));
      return {};
    }

    if (!response.ok) {
      const code = result?.error?.code;
      const msg = result?.error?.message || `HTTP ${response.status}`;
      if ((RETRY_CODES.has(code) || response.status >= 500) && attempt < 2) continue;
      const err = new Error(redactToken(msg));
      err.metaCode = code;
      err.metaStatus = response.status;
      err.metaResult = result;
      throw err;
    }

    return result;
  }
  throw new Error('Meta API: max retries exceeded');
}

// ── Concurrency helper ────────────────────────────────────────────────────────

/** Run an array of async task factories with a concurrency limit. */
export async function runConcurrent(tasks, concurrency = 4) {
  const results = new Array(tasks.length).fill(undefined);
  let idx = 0;
  async function worker() {
    while (idx < tasks.length) {
      const i = idx++;
      results[i] = await tasks[i](); // throws on error; caller handles
    }
  }
  const pool = Array.from({ length: Math.min(concurrency, tasks.length) }, worker);
  await Promise.all(pool);
  return results;
}

// ── In-memory caches ──────────────────────────────────────────────────────────

const productCache = new Map(); // key "store:id" → { product, expires }
const interestCache = new Map(); // key: query → { results, expires }
const PRODUCT_TTL = 10 * 60 * 1000;
const INTEREST_TTL = 60 * 60 * 1000;

// ── Shopify GraphQL helper ─────────────────────────────────────────────────────

async function shopifyGql(db, store, query, variables = {}, fetchImpl = fetch) {
  const domain = String(store.shopify_domain || '').replace(/^https?:\/\//, '');
  const response = await shopifyAdminFetch(
    db, store,
    `https://${domain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(30000),
    },
    { fetchImpl },
  );
  const text = await response.text();
  if (!response.ok) throw new Error(`Shopify GraphQL HTTP ${response.status}: ${text.slice(0, 200)}`);
  let body;
  try { body = JSON.parse(text); } catch { throw new Error('Shopify GraphQL returned non-JSON'); }
  if (body.errors?.length) throw new Error(`GraphQL error: ${body.errors[0].message}`);
  return body.data || {};
}

// ── Image upload ──────────────────────────────────────────────────────────────

/**
 * Download an image server-side and upload to the Meta ad account.
 * Returns the image_hash. Caches per (ad_account_id, image_url).
 */
async function uploadImageToMeta(db, adAccountId, imageUrl, token, fetchImpl = fetch) {
  // Check cache first
  const cached = db.prepare(
    'SELECT image_hash FROM meta_image_cache WHERE ad_account_id = ? AND image_url = ?',
  ).get(adAccountId, imageUrl);
  if (cached?.image_hash) return cached.image_hash;

  // Download image (timeout 20s, max 10 MB, must be image/*)
  let imageBytes;
  try {
    const imgResp = await fetchImpl(imageUrl, {
      signal: AbortSignal.timeout(20_000),
    });
    if (!imgResp.ok) throw new Error(`Image download failed: HTTP ${imgResp.status}`);
    const contentType = imgResp.headers.get('content-type') || '';
    if (!contentType.startsWith('image/')) throw new Error(`Expected image/*, got ${contentType}`);
    const buf = await imgResp.arrayBuffer();
    if (buf.byteLength > 10 * 1024 * 1024) throw new Error('Image exceeds 10 MB limit');
    imageBytes = Buffer.from(buf);
  } catch (err) {
    throw new Error(`Image download error for ${imageUrl}: ${err.message}`);
  }

  // Upload to Meta via /adimages (multipart form; bytes → base64 JSON)
  const bytes = imageBytes.toString('base64');
  const filename = `image_${Date.now()}.jpg`;

  // Meta /adimages accepts: POST with bytes (base64) as JSON field or multipart.
  // Using the JSON bytes approach: POST /<account>/adimages with { bytes: "<base64>" }
  const result = await metaFetch(
    `/${adAccountId}/adimages`,
    { method: 'POST', body: { bytes, filename } },
    token,
    fetchImpl,
  );

  // Response: { images: { filename: { hash: "...", url: "..." } } }
  const imageEntry = result?.images?.[filename] || Object.values(result?.images || {})[0];
  if (!imageEntry?.hash) {
    throw new Error(`Meta adimages upload did not return a hash: ${JSON.stringify(result).slice(0, 200)}`);
  }

  // Cache
  db.prepare(
    `INSERT INTO meta_image_cache (ad_account_id, image_url, image_hash, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(ad_account_id, image_url) DO UPDATE SET image_hash = excluded.image_hash`,
  ).run(adAccountId, imageUrl, imageEntry.hash, new Date().toISOString());

  return imageEntry.hash;
}

// ── Settings helpers ──────────────────────────────────────────────────────────

function readSettings(db, storeSlug) {
  return db.prepare('SELECT * FROM meta_launch_settings WHERE store_slug = ?').get(storeSlug) || null;
}

function upsertSettings(db, storeSlug, patch) {
  const existing = readSettings(db, storeSlug);
  const now = new Date().toISOString();
  if (existing) {
    const fields = Object.keys(patch).map((k) => `${k} = ?`).join(', ');
    db.prepare(`UPDATE meta_launch_settings SET ${fields}, updated_at = ? WHERE store_slug = ?`)
      .run(...Object.values(patch), now, storeSlug);
  } else {
    db.prepare(
      `INSERT INTO meta_launch_settings
        (store_slug, ad_account_id, page_id, pixel_id, instagram_actor_id,
         default_country, default_budget_minor, default_primary_text,
         default_headline, default_description, updated_at)
       VALUES (?, '', '', '', '', '', 9000, '', '', '', ?)`,
    ).run(storeSlug, now);
    if (Object.keys(patch).length) {
      const fields = Object.keys(patch).map((k) => `${k} = ?`).join(', ');
      db.prepare(`UPDATE meta_launch_settings SET ${fields}, updated_at = ? WHERE store_slug = ?`)
        .run(...Object.values(patch), now, storeSlug);
    }
  }
}

function publicSettings(row, storeSlug) {
  if (!row) {
    return {
      store_slug: storeSlug,
      ad_account_id: '',
      page_id: '',
      pixel_id: '',
      instagram_actor_id: '',
      default_country: '',
      default_budget_minor: 9000,
      default_primary_text: '',
      default_headline: '',
      default_description: '',
      token_configured: Boolean(getToken(storeSlug)),
    };
  }
  return {
    store_slug: row.store_slug,
    ad_account_id: row.ad_account_id || '',
    page_id: row.page_id || '',
    pixel_id: row.pixel_id || '',
    instagram_actor_id: row.instagram_actor_id || '',
    default_country: row.default_country || '',
    default_budget_minor: row.default_budget_minor ?? 9000,
    default_primary_text: row.default_primary_text || '',
    default_headline: row.default_headline || '',
    default_description: row.default_description || '',
    token_configured: Boolean(getToken(row.store_slug)),
  };
}

// ── Launch helpers ─────────────────────────────────────────────────────────────

function persistLaunchPatch(db, launchId, patch) {
  const now = new Date().toISOString();
  const fields = Object.keys(patch).map((k) => `${k} = ?`).join(', ');
  db.prepare(`UPDATE meta_launches SET ${fields}, updated_at = ? WHERE id = ?`)
    .run(...Object.values(patch), now, launchId);
}

function readLaunch(db, launchId) {
  return db.prepare('SELECT * FROM meta_launches WHERE id = ?').get(launchId) || null;
}

/** Execute the full launch (or resume) sequence. */
async function executeLaunch(db, launchId, plan, settings, token, fetchImpl = fetch) {
  const launch = readLaunch(db, launchId);
  if (!launch) throw new Error('Launch record not found.');

  const adAccountId = normalizeAdAccountId(settings.ad_account_id);
  const { campaign, adSets, images, creativeTemplates, adTemplates } = plan;

  persistLaunchPatch(db, launchId, { status: 'running' });

  const progress = [];

  try {
    // ── 1. Upload images (parallel, concurrency 4) ───────────────────────────
    const imageHashes = new Array(images.length);
    await runConcurrent(
      images.map((url, i) => async () => {
        imageHashes[i] = await uploadImageToMeta(db, adAccountId, url, token, fetchImpl);
      }),
      4,
    );
    progress.push({ step: 'images', status: 'done', count: images.length });

    // ── 2. Create campaign (or reuse from resume) ────────────────────────────
    let campaignId = launch.campaign_id || '';
    if (!campaignId) {
      const result = await metaFetch(`/${adAccountId}/campaigns`, { body: campaign }, token, fetchImpl);
      campaignId = result.id;
      persistLaunchPatch(db, launchId, { campaign_id: campaignId });
    }
    progress.push({ step: 'campaign', status: 'done', id: campaignId });

    // ── 3. Create 3 ad sets in parallel (or reuse) ────────────────────────────
    const existingAdSetIds = JSON.parse(launch.adset_ids_json || '[]');
    const adSetIds = new Array(3);
    await runConcurrent(
      adSets.map((adSet, i) => async () => {
        if (existingAdSetIds[i]) {
          adSetIds[i] = existingAdSetIds[i];
          return;
        }
        const payload = { ...adSet, campaign_id: campaignId };
        const result = await metaFetch(`/${adAccountId}/adsets`, { body: payload }, token, fetchImpl);
        adSetIds[i] = result.id;
        const updated = [...adSetIds];
        persistLaunchPatch(db, launchId, { adset_ids_json: JSON.stringify(updated) });
      }),
      3,
    );
    persistLaunchPatch(db, launchId, { adset_ids_json: JSON.stringify(adSetIds) });
    progress.push({ step: 'adsets', status: 'done', ids: adSetIds });

    // ── 4. Create creatives in parallel (concurrency 4) ─────────────────────
    const existingCreativeIds = JSON.parse(launch.creative_ids_json || '[]');
    const creativeIds = new Array(creativeTemplates.length);
    await runConcurrent(
      creativeTemplates.map((template, i) => async () => {
        if (existingCreativeIds[i]) {
          creativeIds[i] = existingCreativeIds[i];
          return;
        }
        // Build the final payload: substitute image_hash and strip internal keys.
        const { _imageUrl, _imageIndex, ...creativePayload } = template;
        const ld = creativePayload.object_story_spec.link_data;
        creativePayload.object_story_spec.link_data = { ...ld, image_hash: imageHashes[_imageIndex] };

        const result = await metaFetch(`/${adAccountId}/adcreatives`, { body: creativePayload }, token, fetchImpl);
        creativeIds[i] = result.id;
        const updated = [...creativeIds];
        persistLaunchPatch(db, launchId, { creative_ids_json: JSON.stringify(updated) });
      }),
      4,
    );
    persistLaunchPatch(db, launchId, { creative_ids_json: JSON.stringify(creativeIds) });
    progress.push({ step: 'creatives', status: 'done', ids: creativeIds });

    // ── 5. Create ads in parallel (concurrency 4) ────────────────────────────
    const existingAdIds = JSON.parse(launch.ad_ids_json || '[]');
    const adIds = new Array(adTemplates.length);
    await runConcurrent(
      adTemplates.map((tmpl, i) => async () => {
        if (existingAdIds[i]) {
          adIds[i] = existingAdIds[i];
          return;
        }
        const adPayload = {
          name: tmpl.name,
          adset_id: adSetIds[tmpl.adSetIndex],
          creative: { creative_id: creativeIds[tmpl.imageIndex] },
          status: 'PAUSED',
        };
        const result = await metaFetch(`/${adAccountId}/ads`, { body: adPayload }, token, fetchImpl);
        adIds[i] = result.id;
        const updated = [...adIds];
        persistLaunchPatch(db, launchId, { ad_ids_json: JSON.stringify(updated) });
      }),
      4,
    );
    persistLaunchPatch(db, launchId, { ad_ids_json: JSON.stringify(adIds), status: 'done' });
    progress.push({ step: 'ads', status: 'done', ids: adIds, count: adIds.length });

    return {
      ok: true,
      launch_id: launchId,
      campaign_id: campaignId,
      adset_ids: adSetIds,
      creative_ids: creativeIds,
      ad_ids: adIds,
      progress,
    };
  } catch (err) {
    const errorMsg = redactToken(err.message);
    persistLaunchPatch(db, launchId, { status: 'partial', error: errorMsg });
    return {
      ok: false,
      launch_id: launchId,
      error: errorMsg,
      progress,
    };
  }
}

// ── Route factory ─────────────────────────────────────────────────────────────

function asyncRoute(fn) {
  // Return the promise so test mocks can await the full async handler.
  // Express ignores return values from route handlers, so this is safe.
  return (req, res, next) => {
    try { return Promise.resolve(fn(req, res, next)).catch(next); } catch (e) { next(e); }
  };
}

export function mountMetaLaunch(api, db, { fetchImpl = fetch } = {}) {

  // ── GET /meta/settings/:store ──────────────────────────────────────────────
  api.get('/meta/settings/:store', (req, res) => {
    try {
      const row = readSettings(db, req.params.store);
      res.json(publicSettings(row, req.params.store));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── PUT /meta/settings/:store ──────────────────────────────────────────────
  api.put('/meta/settings/:store', (req, res) => {
    try {
      const slug = req.params.store;
      const body = req.body || {};

      // Validate and normalise digit-only fields
      const digitFields = { page_id: body.page_id, pixel_id: body.pixel_id };
      for (const [field, value] of Object.entries(digitFields)) {
        if (value != null && value !== '' && !/^\d+$/.test(String(value).trim())) {
          return res.status(400).json({ error: `${field} must be digits only.` });
        }
      }

      let adAccountId = body.ad_account_id != null ? String(body.ad_account_id).trim() : undefined;
      if (adAccountId !== undefined && adAccountId !== '') {
        adAccountId = normalizeAdAccountId(adAccountId);
        if (!/^act_\d+$/.test(adAccountId)) {
          return res.status(400).json({ error: 'ad_account_id must be digits or act_<digits>.' });
        }
      }

      const patch = {};
      if (adAccountId !== undefined) patch.ad_account_id = adAccountId;
      if (body.page_id != null) patch.page_id = String(body.page_id).trim();
      if (body.pixel_id != null) patch.pixel_id = String(body.pixel_id).trim();
      if (body.instagram_actor_id != null) patch.instagram_actor_id = String(body.instagram_actor_id).trim();
      if (body.default_country != null) patch.default_country = String(body.default_country).trim().toUpperCase().slice(0, 2);
      if (body.default_budget_minor != null) patch.default_budget_minor = Math.max(100, Number(body.default_budget_minor) || 9000);
      if (body.default_primary_text != null) patch.default_primary_text = String(body.default_primary_text).slice(0, 2000);
      if (body.default_headline != null) patch.default_headline = String(body.default_headline).slice(0, 255);
      if (body.default_description != null) patch.default_description = String(body.default_description).slice(0, 2000);

      upsertSettings(db, slug, patch);
      res.json(publicSettings(readSettings(db, slug), slug));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── GET /meta/products ──────────────────────────────────────────────────────
  api.get('/meta/products', (req, res) => {
    try {
      const q = String(req.query.q || '').slice(0, 300);
      const store = String(req.query.store || '');

      // Empty query → 20 most recently updated ACTIVE; with query → search, include DRAFT
      const status = q ? '' : 'ACTIVE';
      const results = searchProducts(db, { q, store, status, limit: 20 });

      res.json({
        results: results.map((r) => ({
          shopify_product_id: r.shopify_product_id,
          handle: r.handle,
          title: r.title,
          status: r.status,
          image_url: r.image_url,
        })),
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── GET /meta/product/:store/:id ────────────────────────────────────────────
  api.get('/meta/product/:store/:id', asyncRoute(async (req, res) => {
    const storeSlug = req.params.store;
    const productId = req.params.id;
    const refresh = req.query.refresh === '1';
    const cacheKey = `${storeSlug}:${productId}`;

    // Evict cache if refresh or expired
    if (!refresh) {
      const cached = productCache.get(cacheKey);
      if (cached && cached.expires > Date.now()) {
        return res.json(cached.product);
      }
    }

    // Prune cache if over limit
    if (productCache.size >= 200) {
      const oldest = [...productCache.entries()].sort((a, b) => a[1].expires - b[1].expires)[0];
      if (oldest) productCache.delete(oldest[0]);
    }

    const store = getStore(db, storeSlug);
    if (!store) return res.status(404).json({ error: `Store "${storeSlug}" not found.` });

    const gid = `gid://shopify/Product/${productId}`;
    const query = `
      query ($id: ID!) {
        product(id: $id) {
          id title handle onlineStoreUrl status vendor
          featuredMedia { mediaContentType ... on MediaImage { image { url width height } } }
          media(first: 20) {
            nodes {
              mediaContentType
              ... on MediaImage {
                id
                alt
                image { url width height }
              }
            }
          }
          variants(first: 50) {
            nodes { id title price compareAtPrice }
          }
          priceRangeV2 {
            minVariantPrice { amount currencyCode }
          }
        }
      }
    `;

    const data = await shopifyGql(db, store, query, { id: gid }, fetchImpl);
    const p = data.product;
    if (!p) return res.status(404).json({ error: 'Product not found.' });

    // Build product page URL
    let productUrl = '';
    if (p.onlineStoreUrl && String(p.onlineStoreUrl).startsWith('https://')) {
      productUrl = p.onlineStoreUrl;
    } else if (store.feed_domain) {
      const domain = String(store.feed_domain).replace(/^https?:\/\//, '').replace(/\/$/, '');
      productUrl = `https://${domain}/products/${p.handle}`;
    } else {
      const domain = String(store.shopify_domain).replace(/^https?:\/\//, '').replace(/\/$/, '');
      productUrl = `https://${domain}/products/${p.handle}`;
    }

    // Extract images from media
    const images = (p.media?.nodes || [])
      .filter((m) => m.mediaContentType === 'IMAGE' && m.image?.url)
      .map((m) => ({
        id: m.id || '',
        alt: m.alt || '',
        url: m.image.url,
        width: m.image.width || 0,
        height: m.image.height || 0,
        // Append Shopify CDN width param for thumbnail
        thumb: `${m.image.url}${m.image.url.includes('?') ? '&' : '?'}width=300`,
      }));

    const currency = p.priceRangeV2?.minVariantPrice?.currencyCode || 'USD';
    const minPrice = p.priceRangeV2?.minVariantPrice?.amount || '0';

    const product = {
      shopify_product_id: productId,
      title: p.title,
      handle: p.handle,
      status: p.status,
      vendor: p.vendor,
      url: productUrl,
      currency,
      price: minPrice,
      images,
      variants: (p.variants?.nodes || []).map((v) => ({
        id: v.id,
        title: v.title,
        price: v.price,
        compareAtPrice: v.compareAtPrice,
      })),
    };

    productCache.set(cacheKey, { product, expires: Date.now() + PRODUCT_TTL });
    res.json(product);
  }));

  // ── GET /meta/interests ──────────────────────────────────────────────────────
  api.get('/meta/interests', asyncRoute(async (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 200);
    const store = String(req.query.store || '');
    if (q.length < 2) return res.json({ results: [] });

    const cacheKey = q.toLowerCase();
    const cached = interestCache.get(cacheKey);
    if (cached && cached.expires > Date.now()) return res.json({ results: cached.results });

    const token = getToken(store);
    if (!token) return res.status(400).json({ error: 'Meta token not configured for this store.' });

    const result = await metaFetch(
      '/search',
      { method: 'GET', params: { type: 'adinterest', q, limit: '15', locale: 'en_US' } },
      token,
      fetchImpl,
    );

    const results = (result?.data || []).map((item) => ({
      id: item.id,
      name: item.name,
      audience_size_lower_bound: item.audience_size_lower_bound || 0,
      audience_size_upper_bound: item.audience_size_upper_bound || 0,
      path: item.path || [],
    }));

    interestCache.set(cacheKey, { results, expires: Date.now() + INTEREST_TTL });
    res.json({ results });
  }));

  // ── POST /meta/plan ──────────────────────────────────────────────────────────
  api.post('/meta/plan', asyncRoute(async (req, res) => {
    const body = req.body || {};
    const store = String(body.store || '');
    if (!store) return res.status(400).json({ error: 'store is required.' });

    const settings = publicSettings(readSettings(db, store), store);
    // Remove token_configured from settings before passing to buildLaunchPlan
    const { token_configured: _, ...settingsForPlan } = settings;

    const input = {
      settings: settingsForPlan,
      product: body.product || {},
      images: Array.isArray(body.image_urls) ? body.image_urls : [],
      interestGroups: Array.isArray(body.interest_groups) ? body.interest_groups : [],
      primaryText: String(body.primary_text || '').trim() || settingsForPlan.default_primary_text,
      headline: String(body.headline || '').trim(),
      description: String(body.description || '').trim(),
      dailyBudget: Number(body.daily_budget) || (settingsForPlan.default_budget_minor / 100),
      country: String(body.country || settingsForPlan.default_country || '').trim().toUpperCase(),
      gender: String(body.gender || 'all'),
    };

    const plan = buildLaunchPlan(input);

    if (plan.errors.length) {
      return res.status(400).json({ errors: plan.errors, warnings: plan.warnings });
    }

    // Store plan inputs in meta_launches for later execution
    const launchId = randomBytes(8).toString('hex');
    const now = new Date().toISOString();
    const shopifyProductId = String(body.product?.shopify_product_id || '');
    db.prepare(
      `INSERT INTO meta_launches
         (id, store_slug, shopify_product_id, plan_json, status, campaign_id,
          adset_ids_json, creative_ids_json, ad_ids_json, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'planned', '', '[]', '[]', '[]', '', ?, ?)`,
    ).run(launchId, store, shopifyProductId, JSON.stringify(input), now, now);

    res.json({
      plan_id: launchId,
      summary: plan.summary,
      campaign: plan.campaign,
      ad_sets: plan.adSets,
      ad_count: plan.adTemplates.length,
      image_count: plan.images.length,
      warnings: plan.warnings,
    });
  }));

  // ── POST /meta/validate ──────────────────────────────────────────────────────
  api.post('/meta/validate', asyncRoute(async (req, res) => {
    const body = req.body || {};
    const planId = String(body.plan_id || '');
    if (!planId) return res.status(400).json({ error: 'plan_id is required.' });

    const launch = readLaunch(db, planId);
    if (!launch) return res.status(404).json({ error: 'Plan not found.' });

    const input = JSON.parse(launch.plan_json);
    const settings = publicSettings(readSettings(db, launch.store_slug), launch.store_slug);
    const { token_configured: _, ...settingsForPlan } = settings;
    input.settings = settingsForPlan;

    const plan = buildLaunchPlan(input);
    if (plan.errors.length) return res.status(400).json({ errors: plan.errors });

    const token = getToken(launch.store_slug);
    if (!token) return res.status(400).json({ error: 'Meta token not configured.' });

    const adAccountId = normalizeAdAccountId(settings.ad_account_id);
    const validationResults = [];

    // Validate campaign
    try {
      await metaFetch(
        `/${adAccountId}/campaigns`,
        { body: { ...plan.campaign, execution_options: ['validate_only'] } },
        token,
        fetchImpl,
      );
      validationResults.push({ object: 'campaign', ok: true });
    } catch (err) {
      validationResults.push({ object: 'campaign', ok: false, error: err.message });
    }

    // Validate first ad set
    if (plan.adSets.length) {
      try {
        await metaFetch(
          `/${adAccountId}/adsets`,
          {
            body: {
              ...plan.adSets[0],
              campaign_id: 'validate_only',
              execution_options: ['validate_only'],
            },
          },
          token,
          fetchImpl,
        );
        validationResults.push({ object: 'adset_0', ok: true });
      } catch (err) {
        validationResults.push({ object: 'adset_0', ok: false, error: err.message });
      }
    }

    res.json({ validation: validationResults });
  }));

  // ── POST /meta/launch ────────────────────────────────────────────────────────
  api.post('/meta/launch', asyncRoute(async (req, res) => {
    const body = req.body || {};
    const planId = String(body.plan_id || '');
    const confirm = String(body.confirm || '');
    const force = Boolean(body.force);

    if (!planId) return res.status(400).json({ error: 'plan_id is required.' });
    if (confirm !== 'LAUNCH') return res.status(400).json({ error: 'confirm must be "LAUNCH".' });

    const launch = readLaunch(db, planId);
    if (!launch) return res.status(404).json({ error: 'Plan not found.' });
    if (launch.status === 'running') return res.status(409).json({ error: 'Launch already running.' });
    if (launch.status === 'done') return res.status(409).json({ error: 'Launch already completed.' });

    // Block duplicate launch of same product+store within 24h (unless force)
    if (!force) {
      const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const dupe = db.prepare(
        `SELECT id FROM meta_launches
         WHERE store_slug = ? AND shopify_product_id = ? AND status IN ('done','running')
           AND created_at > ? AND id != ?`,
      ).get(launch.store_slug, launch.shopify_product_id, cutoff, planId);
      if (dupe) {
        return res.status(409).json({
          error: 'A launch for this product was already completed within the last 24 hours. Pass force: true to override.',
          existing_launch_id: dupe.id,
        });
      }
    }

    const input = JSON.parse(launch.plan_json);
    const settings = publicSettings(readSettings(db, launch.store_slug), launch.store_slug);
    const { token_configured: _, ...settingsForPlan } = settings;
    input.settings = settingsForPlan;

    const plan = buildLaunchPlan(input);
    if (plan.errors.length) return res.status(400).json({ errors: plan.errors });

    const token = getToken(launch.store_slug);
    if (!token) return res.status(400).json({ error: 'Meta token not configured for this store.' });

    const result = await executeLaunch(db, planId, plan, settings, token, fetchImpl);

    if (result.ok) {
      const adAccountId = normalizeAdAccountId(settings.ad_account_id).replace('act_', '');
      result.ads_manager_url = `https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${adAccountId}&selected_campaign_ids=${result.campaign_id}`;
    }

    res.status(result.ok ? 200 : 500).json(result);
  }));

  // ── POST /meta/launch/:id/resume ─────────────────────────────────────────────
  api.post('/meta/launch/:id/resume', asyncRoute(async (req, res) => {
    const launchId = req.params.id;
    const launch = readLaunch(db, launchId);
    if (!launch) return res.status(404).json({ error: 'Launch not found.' });
    if (launch.status === 'done') return res.status(409).json({ error: 'Launch already completed.' });
    if (launch.status === 'running') return res.status(409).json({ error: 'Launch already running.' });

    const input = JSON.parse(launch.plan_json);
    const settings = publicSettings(readSettings(db, launch.store_slug), launch.store_slug);
    const { token_configured: _, ...settingsForPlan } = settings;
    input.settings = settingsForPlan;

    const plan = buildLaunchPlan(input);
    if (plan.errors.length) return res.status(400).json({ errors: plan.errors });

    const token = getToken(launch.store_slug);
    if (!token) return res.status(400).json({ error: 'Meta token not configured.' });

    const result = await executeLaunch(db, launchId, plan, settings, token, fetchImpl);

    if (result.ok) {
      const adAccountId = normalizeAdAccountId(settings.ad_account_id).replace('act_', '');
      result.ads_manager_url = `https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${adAccountId}&selected_campaign_ids=${result.campaign_id}`;
    }

    res.status(result.ok ? 200 : 500).json(result);
  }));

  // ── GET /meta/launch/:id ─────────────────────────────────────────────────────
  api.get('/meta/launch/:id', (req, res) => {
    try {
      const launch = readLaunch(db, req.params.id);
      if (!launch) return res.status(404).json({ error: 'Launch not found.' });
      res.json({
        id: launch.id,
        store_slug: launch.store_slug,
        shopify_product_id: launch.shopify_product_id,
        status: launch.status,
        campaign_id: launch.campaign_id,
        adset_ids: JSON.parse(launch.adset_ids_json || '[]'),
        creative_ids: JSON.parse(launch.creative_ids_json || '[]'),
        ad_ids: JSON.parse(launch.ad_ids_json || '[]'),
        error: launch.error,
        created_at: launch.created_at,
        updated_at: launch.updated_at,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
}
