import { createHash, randomBytes } from 'node:crypto';
import { getCandidate, listStores, putCandidate } from '../db.js';
import { classifyListing } from '../spy/signals.js';
import { quoteOffer } from '../pricing.js';
import { buildProductPayload, pushDraftProduct } from '../shopify.js';
import { adaptIntakeBody, normalizeIntakeUrl, variantMapFromScraped, variantStockFromScraped } from './normalize.js';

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

function present(row) {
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
    stages,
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
  return row ? present(row) : null;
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
      jobs.push({ ...present(existing), deduped: true });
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

function schedule(db, id) {
  setImmediate(() => {
    runIntakeJob(db, id).catch(() => {});
  });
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

async function readSource(payload, fetchImpl) {
  if (payload.scraped) return { scraped: payload.scraped, tokens: 0, fetched: false };
  if (payload.kind === 'shopify') {
    const response = await fetchImpl(`${payload.normalized_url}.js`, { signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error(`Product page returned ${response.status}.`);
    const data = await response.json();
    const product = data.product || data;
    const scraped = {
      title: product.title || '',
      price: product.variants?.[0]?.price ?? null,
      currency: '',
      images: (product.images || []).map((image) => (typeof image === 'string' ? image : image.src)).filter(Boolean),
      variants: (product.variants || []).map((variant) => ({
        name: variant.title || variant.name || '',
        sku: variant.sku || '',
        stock: variant.available === false ? 0 : null,
        price: variant.price ?? null,
      })),
      size_table: null,
      size_chart_image_url: '',
      category_hint: product.product_type || '',
    };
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
    payload.cleaning = 'rules';

    mark(db, id, { stage: 'pricing', payload_json: JSON.stringify(payload), stage_ms_json: JSON.stringify(times) });
    started = Date.now();
    const currency = String(read.scraped.currency || '').toUpperCase();
    const cost = (currency === 'CNY' || (currency === '' && payload.kind === '1688')) ? Number(read.scraped.price) : null;
    const quote = Number.isFinite(cost) && cost > 0 ? quoteOffer(cost, store) : null;
    times.pricing = Date.now() - started;
    payload.quote = quote;

    mark(db, id, { stage: 'images', payload_json: JSON.stringify(payload), stage_ms_json: JSON.stringify(times) });
    started = Date.now();
    payload.images = { ran: false, reason: store.generate_images ? 'No image key in this run. Generation was not called.' : 'Image generation is off for this shop.' };
    times.images = Date.now() - started;

    mark(db, id, { stage: 'ready_for_review', payload_json: JSON.stringify(payload), stage_ms_json: JSON.stringify(times), tokens_used: tokens });
    started = Date.now();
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
      notes: `Intake ${payload.kind}. Cleaning used rules only.`,
      category: listing.department === 'home' ? 'Home' : 'Apparel',
      competitor_url: payload.kind === 'shopify' ? row.url : '',
      competitor_price: currency && currency !== 'CNY' ? Number(read.scraped.price) || null : null,
      category_path: listing.category_path || '',
      week_tag: '',
      generate_images: false,
      background_key: '',
      variant_stock: stock,
    });
    if (read.scraped.size_table) {
      db.prepare('UPDATE candidates SET size_table_json = ? WHERE id = ?').run(JSON.stringify(read.scraped.size_table), candidate.id);
    }
    times.ready_for_review = Date.now() - started;
    let stage = 'ready_for_review';
    let error = '';
    let finished = null;
    if (store.auto_approve) {
      const publishStarted = Date.now();
      mark(db, id, { stage: 'publishing', candidate_id: candidate.id, stage_ms_json: JSON.stringify(times) });
      try {
        if (!store.shopify_domain || !store.access_token) {
          throw new Error('Approved, but Shopify is not connected. Publish was not called.');
        }
        const saved = getCandidate(db, candidate.id);
        const retail = quote?.price ?? (Number(read.scraped.price) || 0);
        const draft = buildProductPayload({
          candidate: saved,
          store,
          brand: { names: [store.name], variant_sort: '' },
          copy: {
            chosen_title: read.scraped.title || 'Intake',
            description_html: '',
            brand_name: store.name,
            category: listing.department || 'Apparel',
            tags: [],
          },
          pricing: { retail, compare_at: quote?.compare_at || null },
        });
        const pushed = await pushDraftProduct(store, draft);
        payload.shopify_product_id = pushed.product_id;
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
      title: read.scraped.title || row.title,
      image_url: read.scraped.images?.[0] || '',
      tokens_used: tokens,
      stage_ms_json: JSON.stringify(times),
      payload_json: JSON.stringify(payload),
      finished_at: finished,
    });
    return getIntakeJob(db, id);
  } catch (error) {
    mark(db, id, { stage: 'failed', error: error.message || 'Intake failed.', finished_at: nowIso() });
    return getIntakeJob(db, id);
  } finally {
    running.delete(id);
  }
}

export function listIntake(db, { filter = 'all', actorId = '' } = {}) {
  const all = rows(db, 'SELECT * FROM intake_jobs ORDER BY updated_at DESC LIMIT 300').map(present);
  const today = nowIso().slice(0, 10);
  const grouped = {
    in_progress: all.filter((job) => ['queued', 'reading', 'cleaning', 'pricing', 'images', 'publishing'].includes(job.stage)),
    needs_you: all.filter((job) => job.stage === 'ready_for_review' || job.stage === 'failed'),
    done_today: all.filter((job) => job.stage === 'done' && String(job.finished_at || '').slice(0, 10) === today),
  };
  let jobs = all;
  if (filter === 'mine') jobs = all.filter((job) => job.actor_id === actorId);
  if (filter === 'failed') jobs = all.filter((job) => job.stage === 'failed');
  return { jobs, grouped, needs_you: grouped.needs_you.length };
}

export async function retryIntake(db, ids) {
  const out = [];
  for (const id of ids) {
    const row = one(db, 'SELECT * FROM intake_jobs WHERE id = ?', id);
    if (!row) continue;
    mark(db, id, { stage: 'queued', error: '', finished_at: null });
    out.push(await runIntakeJob(db, id));
  }
  return { jobs: out };
}

export function approveIntake(db, ids) {
  const out = [];
  for (const id of ids) {
    const row = one(db, 'SELECT * FROM intake_jobs WHERE id = ?', id);
    if (!row || !row.candidate_id) continue;
    db.prepare(`UPDATE candidates SET status = 'approved', updated_at = ? WHERE id = ? AND status = 'candidate'`).run(nowIso(), row.candidate_id);
    mark(db, id, { stage: 'done', error: '', finished_at: nowIso() });
    out.push(getIntakeJob(db, id));
  }
  return { jobs: out };
}

export function queueSummary(db) {
  const needs = one(db, `SELECT COUNT(*) AS n FROM intake_jobs WHERE stage IN ('ready_for_review', 'failed')`).n;
  return { needs_you: needs };
}
