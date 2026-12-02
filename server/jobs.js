import { generateCopy } from './copy.js';
import { pickBestCopy } from './copyRank.js';
import {
  appendJobLog,
  getCandidate,
  getJob,
  getStore,
  getVisionCache,
  listActivePrompts,
  patchJob,
  readBrand,
  readCopyPrompts,
  saveCandidateWork,
  saveVisionCache,
  setCandidateStatus,
  takeProductName,
} from './db.js';
import { prepareListingImages } from './imagePipeline.js';
import { bytesForToken } from './media.js';
import { publishPricing } from './pricing.js';
import { createMockClient, createModelClient } from './modelClient.js';
import { resolveGemini, resolveKieModel, resolveModel, resolveVertex } from './settings.js';
import { createKieClient, createMockKie } from './kie.js';
import { ALL_OOS_MESSAGE, buildProductPayload, planVariants, pushDraftProduct } from './shopify.js';
import path from 'node:path';

let chain = Promise.resolve();

export async function prepareCandidate(db, candidateId) {
  const candidate = getCandidate(db, candidateId);
  if (!candidate) return null;
  const store = getStore(db, candidate.store_slug);
  if (!store) return null;
  const notes = [];
  const prepared = await runImages(db, {
    candidate,
    store,
    brandName: '',
    note: (message) => notes.push(message),
  });
  return { candidate: getCandidate(db, candidateId), notes, usage: prepared.usage };
}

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
    const stockPlan = planVariants(candidate, brand, store);
    if (stockPlan.allOos) throw new Error(ALL_OOS_MESSAGE);
    if (stockPlan.skipped) {
      note(`Skipped ${stockPlan.skipped} supplier variant${stockPlan.skipped === 1 ? '' : 's'} that are out of stock.`);
    }
    note(`Tracked inventory ${stockPlan.inventoryQty} on each variant that is in stock at the supplier.`);
    const picked = takeProductName(db, store, brand, candidate);
    note(`Brand names: ${(picked.pool || []).join(' | ') || store.name}`);
    if (picked.name) note(`Product name: ${picked.name}`);
    note('Copy prompts: Listing, SEO title');
    note(prompts.length ? `Image prompts: ${prompts.map((p) => p.name).join(', ')}` : 'Image prompts: none active');

    const pricing = publishPricing(candidate, store);
    partial.pricing = pricing;
    note(
      `Landed ${pricing.currency_symbol}${pricing.landed} → retail ${pricing.currency_symbol}${pricing.retail} (${pricing.cogs_pct}% COGS${pricing.launch ? ', launch' : ''}, VAT ${pricing.vat_pct}%)`,
    );

    const pinned = candidate.copy_options?.pinned ? candidate.copy_options.chosen : null;
    let copy;
    let ranked = null;
    if (pinned?.chosen_title) {
      copy = pinned;
      note('Using the copy the owner pinned.');
    } else {
      const copies = [];
      const alternatives = Math.max(1, Math.min(5, Number(store.copy_candidates) || 3));
      for (let index = 0; index < alternatives; index += 1) {
        const next = await generateCopy({
          candidate,
          brand,
          store,
          copyPrompts,
          pricing,
          gemini: resolveGemini(db),
          vertex: resolveVertex(db),
          model: resolveModel(db),
          forceStub: false,
          brandName: picked.name,
          alternativeIndex: index,
        });
        copies.push(next);
        if (next.source === 'stub') break;
      }
      ranked = pickBestCopy(copies, { candidate, store });
      copy = ranked.chosen?.copy || copies[0];
      if (ranked.runners_up.length) note(`Copy best of ${copies.length}. Score ${ranked.chosen.score}. ${ranked.runners_up.length} runner-up${ranked.runners_up.length === 1 ? '' : 's'} kept.`);
    }
    partial.copy = copy;
    partial.copy_selection = ranked ? {
      score: ranked.chosen.score,
      breakdown: ranked.chosen.breakdown,
      runners_up: ranked.runners_up.map((item) => ({
        score: item.score,
        breakdown: item.breakdown,
        chosen_title: item.copy.chosen_title,
        description_html: item.copy.description_html,
        seo_title: item.copy.seo_title,
        seo_description: item.copy.seo_description,
        brand_name: item.copy.brand_name,
      })),
    } : { pinned: true };
    if (copy.source === 'stub' && !copy.fallback_reason) {
      note('No Gemini or Vertex key. Used the built-in template for this market.');
    } else if (copy.source === 'stub') {
      note(`Model call failed. Used the built-in template. ${copy.fallback_reason}`, 'warn');
    } else {
      note(`Copy written by ${copy.source} (${resolveModel(db)}).`);
    }

    const imagePrompts = prompts.filter((p) => p.kind === 'image');
    const prepared = await runImages(db, {
      candidate,
      store,
      brandName: picked.name,
      note,
    });
    partial.image_plan = {
      requested: Boolean(candidate.generate_images),
      curation: prepared.curation,
      generation: prepared.generation,
      usage: prepared.usage,
    };
    partial.usage = prepared.usage;
    partial.image = {
      source: prepared.files?.some((file) => file.role === 'generated') ? 'generated' : 'supplier',
      url: prepared.files?.[0]?.url || candidate.supplier_image_url || '',
      note: prepared.generation?.reasons?.[0] || prepared.curation?.reason || '',
      prompt: prepared.generation?.prompt || imagePrompts.map((p) => p.body).join('\n\n'),
    };
    if (prepared.usage) {
      note(`Image cost: ${prepared.usage.vision_calls} vision calls, ${prepared.usage.vision_cache_hits} cache hits, ${prepared.usage.image_generations} Kie generations (${prepared.usage.image_credits || 0} credits, $${Number(prepared.usage.image_usd || 0).toFixed(3)}), ${prepared.usage.qa_calls} QA passes, ${prepared.usage.input_tokens + prepared.usage.output_tokens} text tokens.`);
    }
    if (imagePrompts.length) note(`Image prompt loaded: ${imagePrompts.map((p) => p.name).join(', ')}`);
    if (copy.brand_context) note(`Brand context: ${copy.brand_context}`);
    partial.prompts = [
      ...prompts.map((p) => ({ id: p.id, kind: p.kind, name: p.name, store: p.store })),
      ...(prepared.generation?.prompt ? [{
        id: 'library:resolved',
        kind: 'image',
        name: prepared.generation.source || 'resolved prompt',
        store: null,
      }] : []),
      { id: 'listing', kind: 'listing', name: 'Listing', store: null },
      { id: 'seo', kind: 'seo', name: 'SEO title', store: null },
    ];

    if (!pinned && ranked) {
      saveCandidateWork(db, candidate.id, {
        copy_options: {
          pinned: false,
          score: ranked.chosen?.score ?? null,
          breakdown: ranked.chosen?.breakdown ?? null,
          chosen: slimCopy(copy),
          runners_up: partial.copy_selection.runners_up || [],
        },
      });
    }
    // If the candidate carries pick tags (NEW / BEST SELLER), they replace the
    // AI-generated product tags so the Shopify draft has only shelf tags.
    if (Array.isArray(candidate.pick_tags) && candidate.pick_tags.length > 0) {
      copy = { ...copy, tags: candidate.pick_tags };
    }
    const payload = buildProductPayload({ candidate, store, brand, copy, pricing });
    if (prepared.files?.length) {
      delete payload.product.images;
      payload.uploadFiles = prepared.files.map((file) => ({
        bytes: file.bytes,
        mime: file.mime || 'image/jpeg',
        filename: file.filename || `${file.role || 'image'}.jpg`,
        alt: file.role || 'Product',
        role: file.role,
      }));
    }
    partial.shopify_payload = payload.product;
    if (payload.truncated) note('Variant combinations exceeded 100. The draft keeps the first 100.', 'warn');
    if (payload.droppedOptions.length) {
      note(`Shopify allows 3 options. Dropped: ${payload.droppedOptions.join(', ')}.`, 'warn');
    }
    if (!prepared.files?.length && payload.imageSkipped) {
      note('Supplier image is not a public http(s) URL, so the Shopify draft will not include it.', 'warn');
    }
    patchJob(db, jobId, { result: partial });

    const pushed = await pushDraftProduct(store, payload, { db });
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
    if (pushed.inventory_warning) note(pushed.inventory_warning, 'warn');
    if (pushed.image_warning) note(pushed.image_warning, 'warn');
    if (pushed.images_attached) note(`Uploaded ${pushed.images_attached} images to Shopify.`);
  } catch (error) {
    const message = safeError(error);
    note(message, 'error');
    patchJob(db, jobId, { status: 'failed', error: message, result: Object.keys(partial).length ? partial : null });
    const current = candidate?.id ? getCandidate(db, candidate.id) : null;
    if (current && current.status !== 'rejected') setCandidateStatus(db, current.id, 'failed');
  }
}

function slimCopy(copy) {
  return {
    chosen_title: copy.chosen_title,
    description_html: copy.description_html,
    seo_title: copy.seo_title,
    seo_description: copy.seo_description,
    brand_name: copy.brand_name,
    source: copy.source,
  };
}

function dataDir() {
  return process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(process.cwd(), 'data');
}

function modelClient(db) {
  if ((process.env.MOAR_MODEL_MOCK || '').trim() === '1') return createMockClient();
  return createModelClient({
    gemini: resolveGemini(db),
    vertex: resolveVertex(db),
    visionModel: resolveModel(db),
    imageModel: resolveKieModel(db),
  });
}

function kieForJob(db) {
  if ((process.env.MOAR_MODEL_MOCK || '').trim() === '1') return createMockKie();
  return createKieClient({ apiKey: (process.env.KIE_API_KEY || '').trim(), model: resolveKieModel(db) });
}

function tokenFrom(url) {
  const match = String(url || '').match(/\/m\/([a-f0-9]{20,64})/);
  return match ? match[1] : '';
}

async function runImages(db, { candidate, store, brandName, note }) {
  const dir = dataDir();
  if (candidate.curation?.locked && (candidate.curation.kept || []).length) {
    note('Using the image set the owner locked.');
    const files = [];
    if (candidate.generation?.status === 'passed' && candidate.generation.url) {
      const bytes = bytesForToken(dir, tokenFrom(candidate.generation.url));
      if (bytes) files.push({ role: 'generated', filename: 'generated.jpg', mime: 'image/jpeg', bytes, alt: 'Generated' });
    }
    for (const item of candidate.curation.kept) {
      if (item.keep === false || !item.url) continue;
      const bytes = bytesForToken(dir, tokenFrom(item.url));
      if (!bytes) continue;
      files.push({ role: item.role || 'image', filename: `${item.role || 'image'}.jpg`, mime: 'image/jpeg', bytes, alt: item.role || 'Product' });
    }
    return {
      image_status: candidate.image_status,
      curation: candidate.curation,
      generation: candidate.generation,
      files,
      usage: { vision_calls: 0, vision_cache_hits: 0, image_generations: 0, image_credits: 0, image_usd: 0, qa_calls: 0, input_tokens: 0, output_tokens: 0 },
    };
  }
  try {
    const prepared = await prepareListingImages({
      db,
      cache: {
        get: (hash, key) => getVisionCache(db, hash, key),
        set: (hash, key, result) => saveVisionCache(db, hash, key, result),
      },
      candidate,
      store,
      brandName,
      dataDir: dir,
      client: modelClient(db),
      kie: kieForJob(db),
    });
    if (prepared.curation?.status === 'skipped' && prepared.curation.reason) note(prepared.curation.reason, 'warn');
    else if (prepared.curation?.kept) note(`Curated ${prepared.curation.kept.length} images. Dropped ${prepared.curation.dropped.length}.`);
    if (prepared.generation?.status === 'passed') note('Generated image passed vision QA.');
    else if (prepared.generation?.status === 'needs_review') note(`Image needs review. ${(prepared.generation.reasons || []).join(' ')}`, 'warn');
    else if (prepared.generation?.status === 'rip') note('Rip mode: curated supplier images only.');
    saveCandidateWork(db, candidate.id, {
      image_status: prepared.image_status,
      curation: prepared.curation,
      generation: stripGeneration(prepared.generation),
    });
    return prepared;
  } catch (error) {
    note(`Image pipeline stopped. ${error.message}`, 'warn');
    const generation = { status: 'needs_review', reasons: [String(error.message || error)] };
    saveCandidateWork(db, candidate.id, { image_status: 'needs_review', generation });
    return {
      image_status: 'needs_review',
      curation: candidate.curation,
      generation,
      files: [],
      usage: { vision_calls: 0, vision_cache_hits: 0, image_generations: 0, image_credits: 0, image_usd: 0, qa_calls: 0, input_tokens: 0, output_tokens: 0 },
    };
  }
}

function stripGeneration(generation) {
  if (!generation) return null;
  const { image, ...rest } = generation;
  return rest;
}

function safeError(error) {
  return String(error?.message || error)
    .replace(/key=[^&\s]+/gi, 'key=REDACTED')
    .replace(/AIza[\w-]*/g, 'REDACTED')
    .slice(0, 700);
}
