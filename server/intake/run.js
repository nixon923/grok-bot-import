import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { checkIntakeJson, generateIntakeCopy, intakeCopyPrompt } from '../copy.js';
import { holdForClaude, shouldHoldForClaude } from '../copyQueue.js';
import { pickBestCopy } from '../copyRank.js';
import { getCandidate, listStores, putCandidate, readBrand, readCopyPrompts, saveCandidateWork } from '../db.js';
import { prepareListingImages, supplierImageList } from '../imagePipeline.js';
import { bytesForToken, cropToFile, downscaleForVision } from '../media.js';
import { createKieClient } from '../kie.js';
import { createModelClient } from '../modelClient.js';
import { compareForTier, retierCompare, takeCompareTier } from '../compareTiers.js';
import { provisionalQuote, publishPricing, quoteFromCogs, quoteOffer } from '../pricing.js';
import { getSetting, setSetting } from '../db.js';
import { resolveGemini, resolveModel, resolveVertex } from '../settings.js';
import { buildProductPayload, pushDraftProduct, shopifyConfigured } from '../shopify.js';
import { classifyListing } from '../spy/signals.js';
import { kieWithBackground } from '../backgrounds.js';
import { adaptIntakeBody, normalizeIntakeUrl, scrapedFromShopifyProduct, variantMapFromScraped, variantStockFromScraped } from './normalize.js';

function nowIso() {
  return new Date().toISOString();
}

function rows(db, sql, ...params) {
  return db.prepare(sql).all(...params);
}

function one(db, sql, ...params) {
  return db.prepare(sql).get(...params) || null;
}

export function hashPluginToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

export function mintPluginToken(db, name) {
  const raw = `moar_${randomBytes(18).toString('hex')}`;
  const id = `pt_${randomBytes(6).toString('hex')}`;
  db.prepare('INSERT INTO plugin_tokens (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)').run(
    id,
    String(name || 'Teammate').slice(0, 80),
    hashPluginToken(raw),
    nowIso(),
  );
  return { id, name: String(name || 'Teammate').slice(0, 80), token: raw };
}

export function listPluginTokens(db) {
  return rows(db, 'SELECT id, name, created_at, revoked_at FROM plugin_tokens ORDER BY created_at DESC');
}

export function revokePluginToken(db, id) {
  const info = db.prepare('UPDATE plugin_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(nowIso(), id);
  if (!info.changes) throw new Error('Token not found.');
  return { id, revoked: true };
}

export function actorFromBearer(db, token, botKey) {
  if (botKey && token && token === botKey) return { kind: 'bot', id: 'bot' };
  if (!token) return null;
  const row = one(db, 'SELECT * FROM plugin_tokens WHERE token_hash = ? AND revoked_at IS NULL', hashPluginToken(token));
  if (!row) return null;
  return { kind: 'plugin', id: row.id, name: row.name };
}

const SIZE_RE = /^(xxs|xs|s|m|l|xl|xxl|xxxl|[2-6]xl|one size|os|free( size)?|\d{1,3}(\.\d)?|(eu|uk|us)\s?\d{1,2}(\.\d)?|\d{2}\/\d{2}|w\d{2}(\s?l\d{2})?)$/i;

function looksLikeSize(value) {
  return SIZE_RE.test(String(value || '').trim());
}

// Supplier codes like "MY06-Blue" or "A12 Black" become "Blue" / "Black".
export function cleanOptionLabel(value) {
  const text = String(value || '').trim();
  const stripped = text.replace(/^(?=[A-Za-z]*\d)[A-Za-z0-9]{2,8}[\s_\-#:.]+(?=\S)/, '').trim();
  return stripped || text;
}

function pushUnique(list, value) {
  const text = cleanOptionLabel(value);
  if (text && !list.includes(text)) list.push(text);
}

// Colors, sizes, and fully out-of-stock options from the cleaned listing
// variants first, then the raw supplier variant names ("Black / M").
export function variantFacets(payload = {}) {
  const colors = [];
  const sizes = [];
  for (const item of Array.isArray(payload.colors) ? payload.colors : []) pushUnique(colors, item?.name || item);
  for (const item of Array.isArray(payload.sizes) ? payload.sizes : []) pushUnique(sizes, item);
  // Structured competitor options (Color/Size) are the truth; the model's
  // cleaned names are only used when the source has no structure.
  const structured = (payload.scraped?.variants || []).some((variant) => variant?.options?.Color || variant?.options?.Size);
  const cleaned = !structured && Array.isArray(payload.copy?.variants) ? payload.copy.variants : [];
  for (const item of cleaned) {
    pushUnique(colors, item?.color);
    pushUnique(sizes, item?.size);
  }
  const stock = new Map();
  for (const variant of payload.scraped?.variants || []) {
    const parts = String(variant?.name || '').split('/').map((part) => part.trim()).filter(Boolean);
    let color = variant?.options?.Color || '';
    let size = variant?.options?.Size || '';
    if (color || size) { /* structured */ } else if (parts.length >= 2) [color, size] = parts;
    else if (parts.length === 1) {
      if (looksLikeSize(parts[0])) size = parts[0];
      else color = parts[0];
    }
    if (!cleaned.length) {
      pushUnique(colors, color);
      pushUnique(sizes, size);
    }
    if (size) {
      const entry = stock.get(size) || { any: false };
      if (variant.stock !== 0) entry.any = true;
      stock.set(size, entry);
    }
  }
  const oos = Array.isArray(payload.oos) && payload.oos.length
    ? payload.oos
    : [...stock.entries()].filter(([, entry]) => !entry.any).map(([size]) => size);
  return { colors, sizes, oos };
}

// One size chart shape for the panel: an array of row objects.
export function sizeChartRows(payload = {}) {
  const sources = [payload.size_chart, payload.scraped?.size_table];
  for (const source of sources) {
    const rowsIn = Array.isArray(source) ? source : (Array.isArray(source?.rows) ? source.rows : null);
    if (!rowsIn?.length) continue;
    if (Array.isArray(rowsIn[0])) {
      const [head, ...body] = rowsIn;
      const keys = head.map((cell, index) => String(cell || `col${index + 1}`));
      const out = body.filter((row) => Array.isArray(row)).map((row) => Object.fromEntries(keys.map((key, index) => [key, row[index] ?? ''])));
      if (out.length) return out;
      continue;
    }
    const out = rowsIn.filter((row) => row && typeof row === 'object' && Object.keys(row).length);
    if (out.length) return out;
  }
  return [];
}

function shopifyAdminUrl(payload, domain) {
  if (payload.shopify_admin_url) return payload.shopify_admin_url;
  if (!payload.shopify_product_id || !domain) return '';
  return `https://${domain}/admin/products/${payload.shopify_product_id}`;
}

function shopDomains(db) {
  const map = {};
  for (const store of listStores(db)) map[store.slug] = String(store.shopify_domain || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return map;
}

// Approve only ever creates a Shopify draft. Never call that published.
export function statusLabel(stage, payload = {}) {
  if (stage === 'done' && payload.shopify_product_id) return (payload.shopify_status || 'draft') === 'active' ? 'Live in Shopify' : 'Draft in Shopify';
  const labels = {
    queued: 'Queued',
    reading: 'Reading',
    cleaning: 'Cleaning',
    pricing: 'Pricing',
    images: 'Writing',
    ready_for_review: needsCost(payload.quote) ? 'Needs cost' : 'Ready',
    publishing: 'Sending draft',
    failed: 'Failed',
    skipped: 'Skipped',
    done: 'Draft in Shopify',
  };
  return labels[stage] || stage;
}

function present(row, domains = {}) {
  let stages = {};
  let payload = {};
  try { stages = JSON.parse(row.stage_ms_json || '{}'); } catch { stages = {}; }
  try { payload = JSON.parse(row.payload_json || '{}'); } catch { payload = {}; }
  return {
    id: row.id,
    url: row.url,
    store: row.store_slug,
    source: row.source,
    stage: row.stage,
    title: row.title,
    image_url: row.image_url,
    error: row.error,
    tokens_used: row.tokens_used,
    credits: Number(payload.credits) || 0,
    stages,
    stage_usage: payload.stage_usage || {},
    copy: payload.copy || null,
    quote: payload.quote || null,
    images: payload.images || null,
    generated_images: payload.generated_images || [],
    gallery: payload.scraped?.images || [],
    variant_images: payload.scraped?.variant_images || {},
    variant_generated: payload.variant_generated || {},
    variant_busy: payload.variant_busy || [],
    variant_error: payload.variant_error || '',
    variant_colors: jobColors(payload),
    background: payload.background || '',
    ...variantFacets(payload),
    size_chart: sizeChartRows(payload),
    shopify_product_id: payload.shopify_product_id ? String(payload.shopify_product_id) : '',
    admin_url: shopifyAdminUrl(payload, domains[row.store_slug]),
    shopify_status: payload.shopify_product_id ? (payload.shopify_status || 'draft') : '',
    status_label: statusLabel(row.stage, payload),
    candidate_id: row.candidate_id,
    actor_id: row.actor_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
    finished_at: row.finished_at,
    kind: payload.kind || '',
  };
}

export function getIntakeJob(db, id) {
  const row = one(db, 'SELECT * FROM intake_jobs WHERE id = ?', id);
  return row ? present(row, shopDomains(db)) : null;
}

function assignStores(stores, department) {
  const chosen = new Map();
  const list = stores.filter((store) => {
    const departments = store.pick_departments?.length ? store.pick_departments : ['women', 'men', 'home', 'misc'];
    return !department || departments.includes(department) || department === 'misc';
  });
  const pool = list.length ? list : stores;
  for (const store of [...pool].sort((a, b) => a.slug.localeCompare(b.slug))) {
    if (!chosen.has(store.market)) chosen.set(store.market, store);
  }
  return [...chosen.values()];
}

export function enqueueIntake(db, body, actor = { kind: 'bot', id: 'bot' }, options = {}) {
  const adapted = adaptIntakeBody(body || {});
  const normalized = normalizeIntakeUrl(adapted.url);
  const stores = listStores(db);
  let targets = [];
  if (adapted.store_slug) {
    const store = stores.find((item) => item.slug === adapted.store_slug);
    if (!store) throw new Error(`Unknown shop "${adapted.store_slug}".`);
    targets = [store];
  } else {
    const hint = adapted.scraped?.title || adapted.scraped?.category_hint || '';
    const listing = classifyListing({ title: hint, productType: adapted.scraped?.category_hint || '' });
    targets = assignStores(stores, listing.department);
  }
  if (!targets.length) throw new Error('No shop is available for this product.');
  const jobs = [];
  for (const store of targets) {
    const existing = one(db, 'SELECT * FROM intake_jobs WHERE url_key = ? AND store_slug = ?', normalized.key, store.slug);
    if (existing) {
      jobs.push({ ...present(existing, shopDomains(db)), deduped: true });
      continue;
    }
    const id = `q_${randomBytes(8).toString('hex')}`;
    const stamp = nowIso();
    const payload = { ...adapted, kind: normalized.kind, normalized_url: normalized.url };
    db.prepare(
      `INSERT INTO intake_jobs (
        id, url, url_key, store_slug, source, stage, title, image_url, payload_json, error,
        tokens_used, stage_ms_json, actor_id, candidate_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, '', 0, '{}', ?, '', ?, ?)`,
    ).run(
      id,
      normalized.url,
      normalized.key,
      store.slug,
      adapted.source,
      adapted.scraped?.title || '',
      adapted.scraped?.images?.[0] || '',
      JSON.stringify(payload),
      actor?.id || '',
      stamp,
      stamp,
    );
    jobs.push({ ...getIntakeJob(db, id), deduped: false });
  }
  for (const job of jobs) {
    if (!job.deduped && options.process !== false) schedule(db, job.id);
  }
  return { jobs };
}

const running = new Set();
const waiting = [];
let activeJobs = 0;

export function intakeConcurrency() {
  const n = Number(process.env.INTAKE_CONCURRENCY);
  if (!Number.isFinite(n) || n < 1) return 4;
  return Math.min(16, Math.round(n));
}

function schedule(db, id, options = {}) {
  if (running.has(id) || waiting.some((item) => item.id === id)) return;
  waiting.push({ db, id, options });
  pump();
}

/** Continue an intake job parked for the Claude copy queue (or fall back to Vertex). */
export function resumeIntakeJob(db, id, options = {}) {
  mark(db, id, { stage: 'queued', error: '' });
  schedule(db, id, options);
}

function pump() {
  while (activeJobs < intakeConcurrency() && waiting.length) {
    const next = waiting.shift();
    activeJobs += 1;
    setImmediate(() => {
      runIntakeJob(next.db, next.id, next.options || {})
        .catch(() => {})
        .finally(() => {
          activeJobs -= 1;
          pump();
        });
    });
  }
}

function mark(db, id, patch) {
  const current = one(db, 'SELECT * FROM intake_jobs WHERE id = ?', id);
  if (!current) return;
  db.prepare(
    `UPDATE intake_jobs SET stage = ?, title = ?, image_url = ?, error = ?, tokens_used = ?, stage_ms_json = ?, candidate_id = ?, payload_json = ?, updated_at = ?, finished_at = ? WHERE id = ?`,
  ).run(
    patch.stage ?? current.stage,
    patch.title ?? current.title,
    patch.image_url ?? current.image_url,
    patch.error ?? current.error,
    patch.tokens_used ?? current.tokens_used,
    patch.stage_ms_json ?? current.stage_ms_json,
    patch.candidate_id ?? current.candidate_id,
    patch.payload_json ?? current.payload_json,
    nowIso(),
    patch.finished_at === undefined ? current.finished_at : patch.finished_at,
    id,
  );
}

// /products/<handle>.js prices are integer cents (4999). products.json and
// plugin payloads send decimal strings ("49.99").
export function storefrontPrice(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 100) return Math.round(value) / 100;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// Deterministic pricing for one intake job. No AI.
// CNY cost: landed COGS -> charm price. No cost: competitor price snapped up
// to a charm, marked provisional and Needs cost.
export function intakeQuote(scraped, kind, store) {
  const currency = String(scraped?.currency || '').toUpperCase();
  const isCny = currency === 'CNY' || (currency === '' && kind === '1688');
  const amount = Number(scraped?.price);
  if (isCny) return Number.isFinite(amount) && amount > 0 ? quoteOffer(amount, store) : null;
  return provisionalQuote(amount, store);
}

export function needsCost(quote) {
  return !quote || !(Number(quote.price) > 0) || Boolean(quote.needs_cost);
}

async function readSource(payload, fetchImpl) {
  if (payload.scraped) return { scraped: payload.scraped, tokens: 0, fetched: false };
  if (payload.kind === 'shopify') {
    const response = await fetchImpl(`${payload.normalized_url}.js`, { signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error(`Product page returned ${response.status}.`);
    const data = await response.json();
    const product = data.product || data;
    const scraped = scrapedFromShopifyProduct(product, storefrontPrice);
    return { scraped, tokens: 0, fetched: true };
  }
  throw new Error('No scraped payload, and this URL is not fetched by the desk. Send scraped data from the plugin.');
}

export async function runIntakeJob(db, id, options = {}) {
  if (running.has(id)) return getIntakeJob(db, id);
  running.add(id);
  const fetchImpl = options.fetchImpl || fetch;
  try {
    const row = one(db, 'SELECT * FROM intake_jobs WHERE id = ?', id);
    if (!row) return null;
    const payload = JSON.parse(row.payload_json || '{}');
    const times = {};
    let tokens = 0;
    const store = listStores(db).find((item) => item.slug === row.store_slug);
    if (!store) throw new Error('Shop disappeared.');

    mark(db, id, { stage: 'reading', error: '' });
    let started = Date.now();
    const read = await readSource(payload, fetchImpl);
    times.reading = Date.now() - started;
    payload.scraped = read.scraped;
    tokens += read.tokens;

    mark(db, id, { stage: 'cleaning', title: read.scraped.title || row.title, image_url: read.scraped.images?.[0] || row.image_url, payload_json: JSON.stringify(payload), tokens_used: tokens, stage_ms_json: JSON.stringify(times) });
    started = Date.now();
    const listing = classifyListing({
      title: `${read.scraped.title || ''} ${read.scraped.category_hint || ''}`,
      productType: read.scraped.category_hint || '',
    });
    times.cleaning = Date.now() - started;
    payload.listing = listing;
    payload.cleaning = options.cleaning || 'rules';
    payload.stage_usage = { reading: { ms: times.reading, tokens: 0 }, cleaning: { ms: times.cleaning, tokens: 0 } };

    const currency = String(read.scraped.currency || '').toUpperCase();
    const cost = (currency === 'CNY' || (currency === '' && payload.kind === '1688')) ? Number(read.scraped.price) : null;
    const quote = intakeQuote(read.scraped, payload.kind, store);

    times.pricing = 0;
    payload.quote = quote;
    payload.stage_usage.pricing = { ms: 0, tokens: 0 };
    const stock = variantStockFromScraped(read.scraped).filter((item) => !item.oos && item.qty !== 0);
    const { candidate } = putCandidate(db, {
      store: store.slug,
      supplier_url: row.url,
      supplier_image_url: read.scraped.images?.[0] || '',
      supplier_images: read.scraped.images || [],
      cost_cny: Number.isFinite(cost) ? cost : 0,
      cost_currency: 'CNY',
      keyword_title: (read.scraped.title || 'Intake').slice(0, 300),
      variant_map: variantMapFromScraped(read.scraped),
      size_chart_url: read.scraped.size_chart_image_url || '',
      aspect_ratio: '4:5',
      margin_pct: 55,
      keyword_volume: null,
      trend_score: null,
      notes: `Intake ${payload.kind}.`,
      category: listing.department === 'home' ? 'Home' : 'Apparel',
      competitor_url: payload.kind === 'shopify' ? row.url : '',
      competitor_price: cost == null ? Number(read.scraped.price) || null : null,
      category_path: listing.category_path || '',
      week_tag: '',
      generate_images: Boolean(store.generate_images),
      background_key: store.background_key || '',
      variant_stock: stock,
    });
    if (read.scraped.size_table) {
      db.prepare('UPDATE candidates SET size_table_json = ? WHERE id = ?').run(JSON.stringify(read.scraped.size_table), candidate.id);
    }
    // Claude copy queue: park before copy and photos until a Claude session writes the copy.
    if (!payload.claude_copy && shouldHoldForClaude(db, id, options)) {
      const brief = buildClaudeIntakeBrief(db, { store, scraped: read.scraped, listing });
      holdForClaude(db, { jobId: id, pipeline: 'intake', storeSlug: store.slug, title: read.scraped.title || row.title || '', brief });
      mark(db, id, { stage: 'awaiting_claude', candidate_id: candidate.id, payload_json: JSON.stringify(payload), tokens_used: tokens, stage_ms_json: JSON.stringify(times) });
      return getIntakeJob(db, id);
    }
    mark(db, id, { stage: 'images', candidate_id: candidate.id, payload_json: JSON.stringify(payload), tokens_used: tokens, stage_ms_json: JSON.stringify(times) });
    const startedBoth = Date.now();
    const [copySettled, imageSettled] = await Promise.allSettled([
      writeIntakeCopy(db, { store, scraped: read.scraped, listing, quote, options: payload.claude_copy ? { ...options, generateCopy: async () => ({ ...payload.claude_copy }) } : options }),
      runIntakeImages(db, id, { ...options, candidateId: candidate.id, store }),
    ]);
    const elapsedBoth = Date.now() - startedBoth;
    if (imageSettled.status === 'fulfilled') {
      const images = imageSettled.value;
      times.images = elapsedBoth;
      tokens += images.tokens || 0;
      payload.credits = images.credits || 0;
      payload.generated_images = images.urls || [];
      payload.images = images.summary;
      payload.stage_usage.images = { ms: elapsedBoth, tokens: images.tokens || 0, credits: images.credits || 0, qa: images.summary?.qa || [] };
      if (images.urls?.[0]) payload.image_url = images.urls[0];
    } else {
      payload.images = { ran: false, reason: imageSettled.reason?.message || 'Images failed.', reasons: [] };
    }
    if (copySettled.status === 'rejected') {
      const error = copySettled.reason || new Error('Copy failed.');
      error.stage = error.stage || 'copy';
      throw error;
    }
    const copyResult = copySettled.value;
    times.copy = elapsedBoth;
    tokens += copyResult.tokens;
    payload.copy = copyResult.copy;
    if (copyResult.copy?.category_path) {
      payload.listing = { ...(payload.listing || {}), category_path: copyResult.copy.category_path, source: 'listing' };
    }
    const perceived = Number(copyResult.copy?.perceived_value) || 5;
    if (payload.quote?.price) {
      const assigned = takeCompareTier(db, store.slug, perceived);
      payload.quote = {
        ...payload.quote,
        compare_tier: assigned.tier,
        compare_at: compareForTier(payload.quote.price, assigned.tier),
        perceived_value: perceived,
        compare_week: assigned.week,
      };
    }
    payload.stage_usage.copy = { ms: elapsedBoth, tokens: copyResult.tokens, calls: copyResult.calls || [] };
    saveCandidateWork(db, candidate.id, { copy_options: { pinned: false, chosen: payload.copy } });

    mark(db, id, { stage: 'ready_for_review', image_url: payload.image_url || read.scraped.images?.[0] || '', payload_json: JSON.stringify(payload), stage_ms_json: JSON.stringify(times), tokens_used: tokens });
    started = Date.now();
    let stage = 'ready_for_review';
    let error = '';
    let finished = null;
    if (store.auto_approve && !(Number(payload.quote?.price) > 0)) {
      error = 'Needs cost. Auto-approve skipped because the price is empty.';
    } else if (store.auto_approve) {
      const publishStarted = Date.now();
      mark(db, id, { stage: 'publishing', candidate_id: candidate.id, stage_ms_json: JSON.stringify(times) });
      try {
        if (!shopifyConfigured(store)) {
          throw new Error('Approved, but Shopify is not connected. Publish was not called.');
        }
        const pushed = await publishIntakeDraft(db, { id, store, candidateId: candidate.id, quote: payload.quote, scraped: read.scraped, copy: payload.copy, images: payload.generated_images, push: options.pushDraft });
        payload.shopify_product_id = pushed.product_id;
        payload.shopify_admin_url = pushed.admin_url || '';
        payload.shopify_status = 'draft';
        stage = 'done';
        finished = nowIso();
      } catch (publishError) {
        stage = 'failed';
        error = publishError.message || 'Publish failed.';
      }
      times.publishing = Date.now() - publishStarted;
    }
    mark(db, id, {
      stage,
      error,
      candidate_id: candidate.id,
      title: payload.copy?.title || read.scraped.title || row.title,
      image_url: payload.generated_images?.[0] || read.scraped.images?.[0] || '',
      tokens_used: tokens,
      stage_ms_json: JSON.stringify(times),
      payload_json: JSON.stringify(payload),
      finished_at: finished,
    });
    return getIntakeJob(db, id);
  } catch (error) {
    const copyFailure = error.stage === 'copy';
    const current = one(db, 'SELECT payload_json FROM intake_jobs WHERE id = ?', id);
    let body = {};
    try { body = JSON.parse(current?.payload_json || '{}'); } catch { body = {}; }
    if (copyFailure) {
      body.copy = { source: 'failed', title: '', fallback_reason: error.fallback_reason || error.message };
      body.failed_stage = 'copy';
    }
    mark(db, id, {
      stage: 'failed',
      error: copyFailure ? `Copy failed. ${error.fallback_reason || error.message}` : (error.message || 'Intake failed.'),
      payload_json: JSON.stringify(body),
      finished_at: nowIso(),
    });
    return getIntakeJob(db, id);
  } finally {
    running.delete(id);
  }
}

async function intakeImage(scraped, fetchImpl = fetch) {
  const url = scraped?.images?.[0];
  if (!url || !/^https?:\/\//i.test(url)) return null;
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(12000) });
    if (!response?.ok || !response.arrayBuffer) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    const small = await downscaleForVision(bytes);
    return { bytes: small.bytes, mime: small.mime || 'image/jpeg' };
  } catch {
    return null;
  }
}

export async function regenerateIntakeImage(db, id, { index = 0, variant = '' } = {}, options = {}) {
  const row = one(db, 'SELECT * FROM intake_jobs WHERE id = ?', id);
  if (!row) return null;
  const kie = options.kie === undefined ? createKieClient({ apiKey: (process.env.KIE_API_KEY || '').trim() }) : options.kie;
  if (!kie) throw new Error('KIE_API_KEY is not set. No image was regenerated.');
  const payload = JSON.parse(row.payload_json || '{}');
  const prompt = variant
    ? `Alternate photograph of the ${variant} variant only. Same garment, no text.`
    : (Number(index) === 0
      ? 'Front on-model photograph of this garment. No text.'
      : 'Tight close-up of the fabric, collar, and closure. Not a copy of the front. No text.');
  const image = await kie.generateImage({ prompt, aspect: '4:5' });
  const dir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(process.cwd(), 'data');
  const stored = await cropToFile(dir, image.bytes, { aspect: '4:5', focus: null });
  const urls = Array.isArray(payload.generated_images) ? payload.generated_images.slice() : [];
  urls[Number(index) || 0] = `/m/${stored.token}`;
  payload.generated_images = urls;
  payload.regenerated = { index: Number(index) || 0, variant: variant || '', at: nowIso() };
  mark(db, id, { image_url: urls[0] || row.image_url, payload_json: JSON.stringify(payload) });
  return getIntakeJob(db, id);
}

function usedIntakeBrands(db, storeSlug) {
  return rows(db, 'SELECT payload_json FROM intake_jobs WHERE store_slug = ? ORDER BY created_at DESC LIMIT 80', storeSlug)
    .map((row) => {
      try { return JSON.parse(row.payload_json || '{}').copy?.brand_name || ''; } catch { return ''; }
    })
    .filter(Boolean);
}

function intakeCopyCandidate(scraped, listing) {
  return {
    keyword_title: scraped.title || '',
    category: listing.department === 'home' ? 'Home' : 'Apparel',
    category_path: listing.category_path || '',
    supplier_url: '',
    cost_cny: Number(scraped.price) || 0,
    notes: scraped.category_hint || '',
  };
}

/** Brief for the Claude copy queue: the same prompt Vertex gets for this intake job. */
export function buildClaudeIntakeBrief(db, { store, scraped, listing }) {
  const usedBrands = usedIntakeBrands(db, store.slug);
  const candidate = intakeCopyCandidate(scraped, listing);
  const { prompt, brandNames } = intakeCopyPrompt({ candidate, brand: readBrand(db, store), store, usedBrands });
  return {
    pipeline: 'intake',
    store: { slug: store.slug, name: store.name, market: store.market, language: store.language },
    candidate,
    brand_names: brandNames,
    used_brands: usedBrands.slice(0, 40),
    image_urls: (scraped.images || []).filter((url) => /^https?:\/\//i.test(url)).slice(0, 3),
    listing: { system: prompt.system, user: prompt.user },
    instructions: [
      'Look at the product photos (copy_get_task returns them) and read listing.user.',
      'Write the listing JSON exactly as listing.system describes.',
      'Call copy_submit with { job_id, listing }. Prices are set in code; never write a price.',
    ],
  };
}

/** Validate Claude's copy for a parked intake job and store it so the job reuses it. */
export function acceptClaudeIntakeCopy(db, id, body = {}, brief = {}) {
  const row = one(db, 'SELECT * FROM intake_jobs WHERE id = ?', id);
  if (!row) throw new Error('Import not found.');
  let json = body.listing;
  if (typeof json === 'string') {
    const text = json.replace(/```json|```/gi, '').trim();
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start === -1 || end === -1) throw new Error('listing is not a JSON object.');
    json = JSON.parse(text.slice(start, end + 1));
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('listing is not a JSON object.');
  const { parsed, problems } = checkIntakeJson(json, {
    candidate: brief.candidate || {},
    brandNames: brief.brand_names || [],
    usedBrands: brief.used_brands || [],
  });
  if (problems.length) throw new Error(problems.join(' '));
  const payload = JSON.parse(row.payload_json || '{}');
  payload.claude_copy = { ...parsed, source: 'claude', tokens: 0, calls: [] };
  mark(db, id, { payload_json: JSON.stringify(payload) });
  return { title: parsed.chosen_title || parsed.title || '', warnings: [], resumeOptions: {} };
}

async function writeIntakeCopy(db, { store, scraped, listing, quote, options }) {
  const generate = options.generateCopy || generateIntakeCopy;
  const usedBrands = usedIntakeBrands(db, store.slug);
  const brand = readBrand(db, store);
  const pricing = quote ? { retail: quote.price, currency: store.currency, landed: quote.cogs } : publishPricing({ cost_cny: 0 }, store);
  const copies = [];
  const failures = [];
  const calls = [];
  const alternatives = Math.max(1, Math.min(5, Number(store.intake_copy_n ?? 1)));
  for (let index = 0; index < alternatives; index += 1) {
    const next = await generate({
      candidate: {
        keyword_title: scraped.title || '',
        category: listing.department === 'home' ? 'Home' : 'Apparel',
        category_path: listing.category_path || '',
        supplier_url: '',
        cost_cny: Number(scraped.price) || 0,
        notes: scraped.category_hint || '',
      },
      brand,
      store,
      copyPrompts: readCopyPrompts(db),
      pricing,
      gemini: options.gemini ?? resolveGemini(db),
      vertex: options.vertex ?? resolveVertex(db),
      model: options.model || resolveModel(db),
      usedBrands,
      image: await intakeImage(scraped, options.fetchImpl),
      forceStub: options.forceStub === true,
      brandName: '',
      alternativeIndex: index,
    });
    copies.push(next);
    if (next.calls) calls.push(...next.calls);
    else if (next.tokens) calls.push({ tokens: next.tokens });
    if (next.source === 'stub') {
      const reason = next.fallback_reason || 'Copy model returned no usable listing.';
      console.error('Intake copy alternative failed:', reason);
      failures.push(reason);
    }
  }
  const usable = copies.filter((copy) => copy.source !== 'stub');
  if (!usable.length) {
    const error = new Error(failures[0] || 'Copy failed.');
    error.stage = 'copy';
    error.fallback_reason = failures.join(' | ') || error.message;
    throw error;
  }
  const ranked = pickBestCopy(usable, { candidate: { keyword_title: scraped.title || '' }, store });
  const chosen = ranked.chosen?.copy || usable[0] || {};
  return {
    tokens: copies.reduce((sum, copy) => sum + (Number(copy.tokens) || 0), 0),
    calls,
    copy: {
      title: chosen.chosen_title || '',
      description_html: chosen.description_html || '',
      seo_title: chosen.seo_title || '',
      seo_description: chosen.seo_description || '',
      tags: chosen.tags || [],
      source: chosen.source || '',
      brand_name: chosen.brand_name || '',
      perceived_value: Number(chosen.perceived_value) || 0,
      category_path: chosen.category_path || '',
      keywords: chosen.keywords || [],
      variants: chosen.variants || [],
      size_chart_cm: chosen.size_chart_cm || [],
      confidence: Number(chosen.confidence) || 0,
      fallback_reason: failures.join(' | '),
    },
  };
}

export async function runIntakeImages(db, id, options = {}) {
  const row = one(db, 'SELECT * FROM intake_jobs WHERE id = ?', id);
  if (!row) throw new Error('Queue job not found.');
  const store = options.store || listStores(db).find((item) => item.slug === row.store_slug);
  const candidateId = options.candidateId || row.candidate_id;
  const candidate = candidateId ? getCandidate(db, candidateId) : null;
  if (!store || !candidate) throw new Error('Queue job has no shop or candidate.');
  if (!options.force && !store.generate_images && !candidate.generate_images) {
    return { tokens: 0, credits: 0, urls: [], summary: { ran: false, reason: 'Image generation is off for this shop.' } };
  }
  const rawKie = options.kie === undefined ? createKieClient({ apiKey: (process.env.KIE_API_KEY || '').trim() }) : options.kie;
  const kie = kieWithBackground(rawKie, jobBackground(row, store));
  const client = options.client === undefined ? createModelClient({
    gemini: resolveGemini(db),
    vertex: resolveVertex(db),
    visionModel: resolveModel(db),
  }) : options.client;
  const prepared = await prepareListingImages({
    db,
    // Intake publishes only generated images, so one supplier photo is the
    // reference. No per-photo vision scoring: fewer Vertex calls, no 429 storm.
    candidate: {
      ...candidate,
      supplier_images: supplierImageList(candidate).slice(0, 1),
      generate_images: true,
      background_key: candidate.background_key || store.background_key || '',
    },
    store,
    brandName: store.name,
    dataDir: process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(process.cwd(), 'data'),
    client,
    kie,
    fetchImpl: options.fetchImpl,
  });
  const urls = (prepared.files || []).filter((file) => file.generated).map((file) => file.url).filter(Boolean);
  if (urls.length || prepared.generation) {
    saveCandidateWork(db, candidate.id, { image_status: prepared.image_status, generation: prepared.generation, curation: prepared.curation });
  }
  return {
    tokens: (prepared.usage?.input_tokens || 0) + (prepared.usage?.output_tokens || 0),
    credits: prepared.usage?.image_credits || 0,
    urls,
    summary: {
      ran: (prepared.usage?.image_generations || 0) > 0,
      status: prepared.generation?.status || '',
      reason: prepared.generation?.reasons?.[0] || prepared.curation?.reason || '',
      reasons: prepared.generation?.reasons || [],
      qa: prepared.generation?.qa || [],
    },
  };
}

async function publishIntakeDraft(db, { store, candidateId, quote, scraped, copy, images = [], push }) {
  const saved = getCandidate(db, candidateId);
  const retail = quote?.price ?? (Number(scraped?.price) || 0);
  const draft = buildProductPayload({
    candidate: saved,
    store,
    brand: { names: [copy?.brand_name || store.name], variant_sort: '' },
    copy: {
      chosen_title: copy?.title || scraped?.title || 'Intake',
      description_html: copy?.description_html || '',
      brand_name: copy?.brand_name || store.name,
      category: saved.category || 'Apparel',
      tags: copy?.tags || [],
      seo_title: copy?.seo_title || '',
      seo_description: copy?.seo_description || '',
    },
    pricing: { retail, compare_at: quote?.compare_at || null },
  });
  const dir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(process.cwd(), 'data');
  const uploadFiles = [];
  for (const url of images || []) {
    const match = String(url).match(/\/m\/([a-f0-9]{20,64})/);
    const bytes = match ? bytesForToken(dir, match[1]) : null;
    if (bytes) uploadFiles.push({ bytes, mime: 'image/jpeg', filename: 'generated.jpg', alt: copy?.title || 'Product' });
  }
  if (uploadFiles.length) {
    delete draft.product.images;
    draft.uploadFiles = uploadFiles;
  }
  const send = push || pushDraftProduct;
  return send(store, draft, { db });
}

export function listIntake(db, { filter = 'all', actorId = '' } = {}) {
  const domains = shopDomains(db);
  const all = rows(db, 'SELECT * FROM intake_jobs ORDER BY updated_at DESC LIMIT 300').map((row) => present(row, domains)).filter((job) => job.stage !== 'skipped');
  const today = nowIso().slice(0, 10);
  const grouped = {
    in_progress: all.filter((job) => ['queued', 'reading', 'cleaning', 'pricing', 'awaiting_claude', 'images', 'publishing'].includes(job.stage)),
    needs_you: all.filter((job) => job.stage === 'ready_for_review' || job.stage === 'failed'),
    done_today: all.filter((job) => job.stage === 'done' && String(job.finished_at || '').slice(0, 10) === today),
  };
  let jobs = all;
  if (filter === 'mine') jobs = all.filter((job) => job.actor_id === actorId);
  if (filter === 'failed') jobs = all.filter((job) => job.stage === 'failed');
  return { jobs, grouped, needs_you: grouped.needs_you.length };
}

export async function retryIntake(db, ids, options = {}) {
  const out = [];
  for (const id of ids) {
    const row = one(db, 'SELECT * FROM intake_jobs WHERE id = ?', id);
    if (!row) continue;
    mark(db, id, { stage: 'queued', error: '', finished_at: null });
    out.push(await runIntakeJob(db, id, options));
  }
  return { jobs: out };
}

const COMPARE_TIERS = new Set(['deep', 'mid', 'light', 'none']);

export function setJobCompareTier(db, id, tier) {
  if (!COMPARE_TIERS.has(tier)) throw new Error('Compare tier must be deep, mid, light, or none.');
  const row = one(db, 'SELECT * FROM intake_jobs WHERE id = ?', id);
  if (!row) return null;
  const payload = JSON.parse(row.payload_json || '{}');
  const from = payload.quote?.compare_tier || null;
  if (from !== tier) retierCompare(db, row.store_slug, from, tier);
  payload.quote = {
    ...(payload.quote || {}),
    compare_tier: tier,
    compare_at: compareForTier(payload.quote?.price, tier),
  };
  mark(db, id, { payload_json: JSON.stringify(payload) });
  return getIntakeJob(db, id);
}

export async function approveIntake(db, ids, options = {}) {
  const out = [];
  for (const id of ids) {
    const row = one(db, 'SELECT * FROM intake_jobs WHERE id = ?', id);
    if (!row || !row.candidate_id) continue;
    const store = listStores(db).find((item) => item.slug === row.store_slug);
    const payload = JSON.parse(row.payload_json || '{}');
    if (row.stage === 'done' || row.stage === 'publishing' || payload.shopify_product_id) {
      out.push({ ...getIntakeJob(db, id), blocked: true, blocked_reason: 'Already sent to Shopify.' });
      continue;
    }
    if (!(Number(payload.quote?.price) > 0)) {
      out.push({ ...getIntakeJob(db, id), blocked: true, blocked_reason: 'Needs cost. Enter COGS before approving.' });
      continue;
    }
    mark(db, id, { stage: 'publishing', error: '' });
    try {
      if (!shopifyConfigured(store)) {
        throw new Error('Approved, but Shopify is not connected. Publish was not called.');
      }
      const pushed = await publishIntakeDraft(db, {
        store,
        candidateId: row.candidate_id,
        quote: payload.quote,
        scraped: payload.scraped,
        copy: payload.copy,
        images: payload.generated_images,
        push: options.pushDraft,
      });
      payload.shopify_product_id = pushed.product_id;
      payload.shopify_admin_url = pushed.admin_url || '';
      payload.shopify_status = 'draft';
      db.prepare(`UPDATE candidates SET status = 'published', updated_at = ? WHERE id = ?`).run(nowIso(), row.candidate_id); // candidate status enum; the job label says Draft in Shopify
      mark(db, id, { stage: 'done', error: '', payload_json: JSON.stringify(payload), finished_at: nowIso() });
    } catch (error) {
      mark(db, id, { stage: 'failed', error: error.message || 'Publish failed.', finished_at: nowIso() });
    }
    out.push(getIntakeJob(db, id));
  }
  return { jobs: out };
}

export function skipIntake(db, id) {
  const row = one(db, 'SELECT * FROM intake_jobs WHERE id = ?', id);
  if (!row) return null;
  mark(db, id, { stage: 'skipped', error: '', finished_at: nowIso() });
  return getIntakeJob(db, id);
}

export function deleteIntake(db, id) {
  const info = db.prepare('DELETE FROM intake_jobs WHERE id = ?').run(id);
  if (!info.changes) return null;
  return { id, deleted: true };
}

export function queueSummary(db) {
  const needs = one(db, `SELECT COUNT(*) AS n FROM intake_jobs WHERE stage IN ('ready_for_review', 'failed')`).n;
  return { needs_you: needs };
}

// Enter a landed COGS (shop currency) for a job. Reprices with the same
// deterministic charm rule and keeps or assigns the compare-at tier.
// Competitor price for a job with no supplier cost: from the quote, else
// from the scraped source when it is not a CNY supplier price.
export function competitorPriceOf(payload) {
  const fromQuote = Number(payload?.quote?.competitor_price);
  if (fromQuote > 0) return fromQuote;
  const scraped = payload?.scraped || {};
  const currency = String(scraped.currency || '').toUpperCase();
  if (currency === 'CNY' || (currency === '' && payload?.kind === '1688')) return null;
  const amount = Number(scraped.price);
  return amount > 0 ? amount : null;
}

// Back to the competitor price with Needs cost (keeps the weekly compare tier).
function provisionalFor(db, store, payload) {
  const competitor = competitorPriceOf(payload);
  const base = provisionalQuote(competitor, store);
  if (!base) return null;
  const fresh = repricedQuote(db, store, payload, base);
  return { ...fresh, competitor_price: base.competitor_price, provisional: true, needs_cost: true };
}

export function setJobCost(db, id, cogs) {
  if (cogs === null || cogs === '' || cogs === undefined) {
    const row = one(db, 'SELECT * FROM intake_jobs WHERE id = ?', id);
    if (!row) return null;
    const store = listStores(db).find((item) => item.slug === row.store_slug);
    if (!store) throw new Error('Shop disappeared.');
    const payload = JSON.parse(row.payload_json || '{}');
    const quote = provisionalFor(db, store, payload);
    if (!quote) throw new Error('No competitor price to fall back to.');
    payload.quote = quote;
    mark(db, id, { payload_json: JSON.stringify(payload) });
    return getIntakeJob(db, id);
  }
  const amount = Number(cogs);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000) throw new Error('COGS must be a number above 0.');
  const row = one(db, 'SELECT * FROM intake_jobs WHERE id = ?', id);
  if (!row) return null;
  const store = listStores(db).find((item) => item.slug === row.store_slug);
  if (!store) throw new Error('Shop disappeared.');
  const payload = JSON.parse(row.payload_json || '{}');
  payload.quote = repricedQuote(db, store, payload, quoteFromCogs(amount, store));
  payload.quote.cogs_source = 'manual';
  mark(db, id, { payload_json: JSON.stringify(payload) });
  return getIntakeJob(db, id);
}

function repricedQuote(db, store, payload, fresh) {
  const previous = payload.quote || {};
  let tier = previous.compare_tier || null;
  let week = previous.compare_week || null;
  const perceived = Number(previous.perceived_value || payload.copy?.perceived_value) || 5;
  if (!tier && fresh.price > 0 && payload.copy && payload.copy.source !== 'failed') {
    const assigned = takeCompareTier(db, store.slug, perceived);
    tier = assigned.tier;
    week = assigned.week;
  }
  return {
    ...fresh,
    compare_tier: tier,
    compare_at: tier ? compareForTier(fresh.price, tier) : null,
    perceived_value: perceived,
    compare_week: week,
    competitor_price: previous.competitor_price ?? null,
    provisional: false,
    needs_cost: false,
  };
}

// Re-run current charm pricing on jobs that already have a landed COGS.
export function repriceIntakeJobs(db, ids = null) {
  const list = ids?.length
    ? ids.map((id) => one(db, 'SELECT * FROM intake_jobs WHERE id = ?', id)).filter(Boolean)
    : rows(db, `SELECT * FROM intake_jobs WHERE stage IN ('ready_for_review', 'failed')`);
  const stores = listStores(db);
  const changed = [];
  for (const row of list) {
    if (row.stage === 'done' || row.stage === 'publishing') continue;
    const payload = JSON.parse(row.payload_json || '{}');
    const cogs = Number(payload.quote?.cogs);
    const store = stores.find((item) => item.slug === row.store_slug);
    if (!store || !(cogs > 0)) continue;
    const before = payload.quote?.price ?? null;
    payload.quote = repricedQuote(db, store, payload, quoteFromCogs(cogs, store));
    mark(db, row.id, { payload_json: JSON.stringify(payload) });
    changed.push({ id: row.id, before, after: payload.quote.price, cogs, cogs_pct: payload.quote.actual_cogs_pct });
  }
  return { jobs: changed };
}

// One-time data fixes that run on boot. Safe to call repeatedly.
// Jobs still on a provisional (no cost) price move to the exact competitor price.
export function repriceProvisionalJobs(db) {
  const stores = listStores(db);
  const changed = [];
  for (const row of rows(db, `SELECT * FROM intake_jobs WHERE stage IN ('ready_for_review', 'failed')`)) {
    const payload = JSON.parse(row.payload_json || '{}');
    if (Number(payload.quote?.cogs) > 0) continue;
    const store = stores.find((item) => item.slug === row.store_slug);
    if (!store) continue;
    const quote = provisionalFor(db, store, payload);
    if (!quote) continue;
    const before = payload.quote?.price ?? null;
    payload.quote = quote;
    mark(db, row.id, { payload_json: JSON.stringify(payload) });
    changed.push({ id: row.id, before, after: quote.price });
  }
  return { jobs: changed };
}

export function runIntakeMigrations(db) {
  if (getSetting(db, 'migration_competitor_price_v1') !== 'done') {
    try {
      const result = repriceProvisionalJobs(db);
      if (result.jobs.length) console.log(`Set ${result.jobs.length} provisional jobs to the competitor price.`);
      setSetting(db, 'migration_competitor_price_v1', 'done');
    } catch (error) {
      console.error(`Competitor price migration failed: ${error.message}`);
    }
  }
  if (getSetting(db, 'migration_reprice_charm_v1') !== 'done') {
    try {
      const result = repriceIntakeJobs(db);
      if (result.jobs.length) console.log(`Repriced ${result.jobs.length} queue jobs with charm pricing.`);
      setSetting(db, 'migration_reprice_charm_v1', 'done');
    } catch (error) {
      console.error(`Reprice migration failed: ${error.message}`);
    }
  }
}

function jobPayload(row) {
  try { return JSON.parse(row?.payload_json || '{}'); } catch { return {}; }
}

// Per-product background override, else the shop default.
export function jobBackground(row, store) {
  return jobPayload(row).background || store?.background_key || '';
}

export function setJobBackground(db, ids, key) {
  const value = String(key || '').trim().slice(0, 40);
  const out = [];
  for (const id of ids || []) {
    const row = one(db, 'SELECT * FROM intake_jobs WHERE id = ?', id);
    if (!row) continue;
    const payload = jobPayload(row);
    payload.background = value;
    mark(db, id, { payload_json: JSON.stringify(payload) });
    out.push(getIntakeJob(db, id));
  }
  return out;
}

export function jobColors(payload = {}) {
  const colors = variantFacets(payload).colors;
  for (const color of Object.keys(payload.scraped?.variant_images || {})) pushUnique(colors, color);
  return colors;
}

function variantReference(payload, color) {
  const images = payload.scraped?.variant_images || {};
  const key = Object.keys(images).find((name) => name.toLowerCase() === String(color).toLowerCase());
  return (key && images[key]) || payload.scraped?.images?.[0] || '';
}

// One on-model photo per colour, from that colour's own source photo.
// Only ever runs on a user action (panel button or bulk bar).
export async function generateVariantImages(db, id, { colors = [], background } = {}, options = {}) {
  const row = one(db, 'SELECT * FROM intake_jobs WHERE id = ?', id);
  if (!row) return null;
  const store = listStores(db).find((item) => item.slug === row.store_slug);
  const rawKie = options.kie === undefined ? createKieClient({ apiKey: (process.env.KIE_API_KEY || '').trim() }) : options.kie;
  if (!rawKie) throw new Error('KIE_API_KEY is not set. No image was generated.');
  let payload = jobPayload(row);
  if (background != null) payload.background = String(background).slice(0, 40);
  const all = jobColors(payload);
  const wanted = (colors.length ? colors : all).map(String).filter(Boolean).slice(0, 12);
  const targets = wanted.length ? wanted : [''];
  payload.variant_busy = targets;
  mark(db, id, { payload_json: JSON.stringify(payload) });
  const kie = kieWithBackground(rawKie, payload.background || store?.background_key || '');
  const dir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(process.cwd(), 'data');
  const title = payload.copy?.title || payload.scraped?.title || row.title || 'this garment';
  const results = await Promise.allSettled(targets.map(async (color) => {
    const reference = variantReference(payload, color);
    const prompt = `Front on-model photograph of ${title}${color ? ` in ${color}` : ''}. Keep the garment's exact colour, cut, fabric and details from the reference. Full garment in frame. No text, no logos, no watermark.`;
    const image = await kie.generateImage({ prompt, reference: { url: /^https:\/\//i.test(reference) ? reference : '' }, aspect: '4:5' });
    const stored = await cropToFile(dir, image.bytes, { aspect: '4:5', focus: null });
    return { color, url: `/m/${stored.token}`, credits: Number(image.cost?.credits) || 0 };
  }));
  payload = jobPayload(one(db, 'SELECT * FROM intake_jobs WHERE id = ?', id));
  const generated = payload.variant_generated && typeof payload.variant_generated === 'object' ? payload.variant_generated : {};
  const urls = Array.isArray(payload.generated_images) ? payload.generated_images.slice() : [];
  const errors = [];
  for (const result of results) {
    if (result.status !== 'fulfilled') { errors.push(result.reason?.message || 'Generation failed.'); continue; }
    const { color, url, credits } = result.value;
    const key = color || 'Main';
    generated[key] = [url, ...(generated[key] || [])].slice(0, 6);
    if (!urls.includes(url)) urls.push(url);
    payload.credits = (Number(payload.credits) || 0) + credits;
  }
  payload.variant_generated = generated;
  payload.generated_images = urls;
  payload.variant_busy = [];
  payload.variant_error = errors[0] || '';
  mark(db, id, { image_url: row.image_url || urls[0] || '', payload_json: JSON.stringify(payload) });
  if (errors.length && errors.length === results.length) throw new Error(errors[0]);
  return getIntakeJob(db, id);
}
