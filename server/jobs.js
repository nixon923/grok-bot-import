import { generateCopy } from './copy.js';
import {
  appendJobLog,
  getCandidate,
  getJob,
  getStore,
  listActivePrompts,
  patchJob,
  readBrand,
  readCopyPrompts,
  setCandidateStatus,
} from './db.js';
import { priceFor } from './pricing.js';
import { resolveGemini, resolveModel, resolveVertex } from './settings.js';
import { buildProductPayload, pushDraftProduct } from './shopify.js';

let chain = Promise.resolve();

export function enqueueJob(db, jobId) {
  chain = chain.then(() => runJob(db, jobId)).catch((error) => {
    console.error('Job runner error', jobId, error);
  });
}

export async function runJob(db, jobId) {
  const existing = getJob(db, jobId);
  if (!existing || !['queued', 'running'].includes(existing.status)) return;

  let candidate = getCandidate(db, existing.candidate_id);
  const partial = {};
  const note = (message, level = 'info') => appendJobLog(db, jobId, message, level);

  try {
    if (!candidate) throw new Error('Candidate no longer exists.');
    if (!['approved', 'failed', 'published'].includes(candidate.status)) {
      throw new Error(`Candidate ${candidate.id} is ${candidate.status}. Approve it before generating.`);
    }
    const store = getStore(db, candidate.store_slug);
    if (!store) throw new Error(`Store ${candidate.store_slug} does not exist.`);
    const brand = readBrand(db, store);
    const prompts = listActivePrompts(db, store.slug).filter((prompt) => prompt.kind === 'image');
    const copyPrompts = readCopyPrompts(db);

    patchJob(db, jobId, { status: 'running', error: null });
    setCandidateStatus(db, candidate.id, 'generating');
    candidate = getCandidate(db, candidate.id);

    note(`Loaded ${store.slug} · ${store.name} · market ${store.market} · ${store.language} · ${store.currency}`);
    note(`Brand names: ${(brand.names || []).join(' | ') || store.name}`);
    note('Copy prompts: Listing, SEO title');
    note(prompts.length ? `Image prompts: ${prompts.map((p) => p.name).join(', ')}` : 'Image prompts: none active');

    const pricing = priceFor(candidate, store);
    partial.pricing = pricing;
    note(
      `Landed ${pricing.currency_symbol}${pricing.landed} → retail ${pricing.currency_symbol}${pricing.retail} (${pricing.margin_pct}% margin, VAT ${pricing.vat_pct}%)`,
    );

    const copy = await generateCopy({
      candidate,
      brand,
      store,
      copyPrompts,
      pricing,
      gemini: resolveGemini(db),
      vertex: resolveVertex(db),
      model: resolveModel(db),
      forceStub: false,
    });
    partial.copy = copy;
    if (copy.source === 'stub' && !copy.fallback_reason) {
      note('No Gemini or Vertex key. Used the built-in template for this market.');
    } else if (copy.source === 'stub') {
      note(`Model call failed. Used the built-in template. ${copy.fallback_reason}`, 'warn');
    } else {
      note(`Copy written by ${copy.source} (${resolveModel(db)}).`);
    }

    const imagePrompts = prompts.filter((p) => p.kind === 'image');
    partial.image = {
      source: 'supplier',
      url: candidate.supplier_image_url || '',
      note: candidate.supplier_image_url
        ? 'Supplier photo stays attached. This desk does not call an image model.'
        : 'No supplier image was provided.',
      prompt: imagePrompts.map((p) => p.body).join('\n\n'),
    };
    if (imagePrompts.length) note(`Image prompt loaded: ${imagePrompts.map((p) => p.name).join(', ')}`);
    if (copy.brand_context) note(`Brand context: ${copy.brand_context}`);
    partial.prompts = [
      ...prompts.map((p) => ({ id: p.id, kind: p.kind, name: p.name, store: p.store })),
      { id: 'listing', kind: 'listing', name: 'Listing', store: null },
      { id: 'seo', kind: 'seo', name: 'SEO title', store: null },
    ];

    const payload = buildProductPayload({ candidate, store, brand, copy, pricing });
    partial.shopify_payload = payload.product;
    if (payload.truncated) note('Variant combinations exceeded 100. The draft keeps the first 100.', 'warn');
    if (payload.droppedOptions.length) {
      note(`Shopify allows 3 options. Dropped: ${payload.droppedOptions.join(', ')}.`, 'warn');
    }
    if (payload.imageSkipped) {
      note('Supplier image is not a public http(s) URL, so the Shopify draft will not include it.', 'warn');
    }
    patchJob(db, jobId, { result: partial });

    const pushed = await pushDraftProduct(store, payload);
    partial.shopify = pushed;
    patchJob(db, jobId, {
      status: 'published',
      result: partial,
      shopify_product_id: pushed.product_id,
      error: null,
    });
    setCandidateStatus(db, candidate.id, 'published');
    note(`Shopify draft created: ${pushed.admin_url}`);
    if (pushed.retried_without_metafields) {
      note('Shopify rejected metafields. The draft was created without them.', 'warn');
    }
  } catch (error) {
    const message = safeError(error);
    note(message, 'error');
    patchJob(db, jobId, { status: 'failed', error: message, result: Object.keys(partial).length ? partial : null });
    const current = candidate?.id ? getCandidate(db, candidate.id) : null;
    if (current && current.status !== 'rejected') setCandidateStatus(db, current.id, 'failed');
  }
}

function safeError(error) {
  return String(error?.message || error)
    .replace(/key=[^&\s]+/gi, 'key=REDACTED')
    .replace(/AIza[\w-]*/g, 'REDACTED')
    .slice(0, 700);
}
