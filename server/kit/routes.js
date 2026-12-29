// Store Kit API — mounted under /api (admin-authed).
//
// Approval:  brands, facts, pages (Claude writes), audit, appeal pack
// Studio:    photos for a connected Shopify store (Kie), product picker (Lookup index)
// Library:   snippets
// Prompts:   every page and photo prompt, editable, reset to default
import { buildAppeal } from './appeal.js';
import { auditBrand } from './audit.js';
import { COUNTRIES } from './countries.js';
import { canonicalFacts, dealingWithBlock, missingFacts, PAYMENT_METHODS } from './facts.js';
import { deleteImage, imageMock, imagesReady, listImages, requestImages, resumeImages, retryImage } from './images.js';
import {
  CAMPAIGN_SECTION, IMAGE_KINDS, IMAGE_PLACEHOLDERS, IMAGE_PRESETS, PAGE_PLACEHOLDERS, SEASONS, SECTIONS,
  listPrompts, savePrompt,
} from './prompts.js';
import { createBrand, deleteBrand, getBrand, listBrands, listDocs, requireBrand, updateBrand, upsertDoc } from './repo.js';
import { ensureKitSchema } from './schema.js';
import { listStudioStores, studioStore } from './stores.js';
import { CATEGORIES, createSnippet, deleteSnippet, listSnippets, tokenValues, TOKENS, updateSnippet } from './snippets.js';
import { cancelTask, cleanHtml, requestReviews, requestWrite, reviewsKey, setWriterMode, writerStatus } from './writer.js';

function route(fn) {
  return (req, res) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .catch((error) => res.status(error.status || 400).json({ error: error.message || 'Something went wrong.' }));
  };
}

function brandState(db, brand) {
  const docs = listDocs(db, brand.id);
  const audit = auditBrand(brand, docs);
  return {
    brand,
    facts_lines: canonicalFacts(brand),
    dealing_with: dealingWithBlock(brand),
    missing: missingFacts(brand.facts),
    docs,
    audit,
    appeal: buildAppeal(brand, { docs, audit }),
    tokens: tokenValues(brand),
    writer: writerStatus(db),
  };
}

export function listStoreProducts(db, { store, q = '', limit = 60 }) {
  try {
    const like = `%${String(q).trim().toLowerCase()}%`;
    return db.prepare(`SELECT shopify_product_id AS id, title, image_url, handle, status FROM product_link_index
      WHERE store_slug = ? AND image_url != '' AND (? = '%%' OR LOWER(title) LIKE ?)
      ORDER BY CASE status WHEN 'ACTIVE' THEN 0 ELSE 1 END, shopify_updated_at DESC LIMIT ?`)
      .all(store, like, like, Math.min(200, Math.max(1, Number(limit) || 60)))
      .map((r) => ({ ...r }));
  } catch {
    return [];
  }
}

export function mountKit(api, db) {
  ensureKitSchema(db);
  resumeImages(db);

  // ── Static config for the desk ─────────────────────────────────────────────
  api.get('/kit/config', route((_req, res) => {
    res.json({
      countries: Object.entries(COUNTRIES).map(([code, c]) => ({ code, name: c.name, flag: c.flag, currency: c.currency })),
      sections: SECTIONS.map(({ key, title, hint }) => ({ key, title, hint })),
      campaign: { key: CAMPAIGN_SECTION.key, title: CAMPAIGN_SECTION.title },
      seasons: SEASONS,
      payments: PAYMENT_METHODS,
      image_kinds: IMAGE_KINDS,
      presets: IMAGE_PRESETS.map(({ id, kind, name, ref, aspect, product, person }) => ({ id, kind, name, ref, aspect, product, person })),
      placeholders: { page: PAGE_PLACEHOLDERS, image: IMAGE_PLACEHOLDERS },
      snippet_categories: CATEGORIES,
      tokens: TOKENS,
      stores: listStudioStores(db),
      images_ready: imagesReady(db),
      images_mock: imageMock(),
      writer: writerStatus(db),
    });
  }));

  // ── Brands ─────────────────────────────────────────────────────────────────
  api.get('/kit/brands', route((_req, res) => {
    res.json({ brands: listBrands(db).map((b) => ({ id: b.id, name: b.name, countries: b.countries, store_slug: b.store_slug, domain: b.facts.domain })) });
  }));

  api.post('/kit/brands', route((req, res) => {
    const brand = createBrand(db, req.body || {});
    res.status(201).json(brandState(db, brand));
  }));

  api.get('/kit/brands/:id', route((req, res) => {
    res.json(brandState(db, requireBrand(db, req.params.id)));
  }));

  api.patch('/kit/brands/:id', route((req, res) => {
    const brand = updateBrand(db, req.params.id, req.body || {});
    res.json(brandState(db, brand));
  }));

  api.delete('/kit/brands/:id', route((req, res) => {
    deleteBrand(db, req.params.id);
    res.json({ ok: true });
  }));

  // ── Pages ──────────────────────────────────────────────────────────────────
  api.post('/kit/brands/:id/write', route((req, res) => {
    const { keys, note, extra } = req.body || {};
    const task = requestWrite(db, req.params.id, keys, { params: { note }, extra });
    res.json({ task, ...brandState(db, requireBrand(db, req.params.id)) });
  }));

  // Sample reviews: design placeholders for one product.
  api.post('/kit/brands/:id/reviews', route((req, res) => {
    const { product, count, note } = req.body || {};
    const task = requestReviews(db, req.params.id, { product, count, note });
    res.json({ task, key: reviewsKey(product), ...brandState(db, requireBrand(db, req.params.id)) });
  }));

  api.put('/kit/brands/:id/docs/:key', route((req, res) => {
    const brand = requireBrand(db, req.params.id);
    const html = cleanHtml(req.body?.html);
    upsertDoc(db, brand.id, req.params.key, { html, status: html ? 'written' : 'empty', source: 'manual', task_id: '', error: '' });
    res.json(brandState(db, brand));
  }));

  api.post('/kit/tasks/:id/cancel', route((req, res) => {
    const task = cancelTask(db, req.params.id);
    if (!task) return res.status(404).json({ error: 'Nothing to cancel.' });
    res.json({ task, ...brandState(db, requireBrand(db, task.brand_id)) });
  }));

  api.put('/kit/writer', route((req, res) => {
    res.json(setWriterMode(db, req.body?.mode));
  }));

  // ── Prompts ────────────────────────────────────────────────────────────────
  api.get('/kit/prompts', route((_req, res) => res.json({ prompts: listPrompts(db) })));

  api.put('/kit/prompts/:id', route((req, res) => {
    res.json(savePrompt(db, req.params.id, req.body?.body));
  }));

  // ── Studio ─────────────────────────────────────────────────────────────────
  api.get('/kit/stores', route((_req, res) => res.json({ stores: listStudioStores(db) })));

  api.get('/kit/stores/:slug/images', route((req, res) => {
    const store = studioStore(db, req.params.slug);
    res.json({ store, images: listImages(db, store.slug, { kind: req.query.kind ? String(req.query.kind) : undefined }) });
  }));

  api.post('/kit/stores/:slug/images', route((req, res) => {
    res.json(requestImages(db, req.params.slug, req.body || {}));
  }));

  api.post('/kit/images/:id/retry', route((req, res) => res.json(retryImage(db, req.params.id))));

  api.delete('/kit/images/:id', route((req, res) => {
    if (!deleteImage(db, req.params.id)) return res.status(404).json({ error: 'Image not found.' });
    res.json({ ok: true });
  }));

  api.get('/kit/products', route((req, res) => {
    const brand = req.query.brand ? getBrand(db, String(req.query.brand)) : null;
    const store = String(req.query.store || brand?.store_slug || '');
    if (!store) return res.json({ store: '', products: [] });
    res.json({ store, products: listStoreProducts(db, { store, q: req.query.q || '', limit: req.query.limit }) });
  }));

  // ── Library ────────────────────────────────────────────────────────────────
  api.get('/kit/snippets', route((_req, res) => res.json({ snippets: listSnippets(db) })));
  api.post('/kit/snippets', route((req, res) => res.status(201).json(createSnippet(db, req.body || {}))));
  api.put('/kit/snippets/:id', route((req, res) => res.json(updateSnippet(db, req.params.id, req.body || {}))));
  api.delete('/kit/snippets/:id', route((req, res) => {
    if (!deleteSnippet(db, req.params.id)) return res.status(404).json({ error: 'Snippet not found.' });
    res.json({ ok: true });
  }));
}
