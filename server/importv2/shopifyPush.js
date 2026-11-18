/**
 * Import v2 — Shopify push logic.
 * Uses GraphQL Admin API 2025-01.
 * Always creates DRAFT products. Never sends tags. Per-store queue. Idempotent.
 */

import path from 'node:path';
import fs from 'node:fs';
import { shopifyAdminFetch } from '../shopifyAuth.js';
import { dataDirectory, mediaDir } from '../media.js';
import { categoryGid } from './categories.js';

const API_VERSION = '2025-01';

// Per-store promise queues for sequential push (stores run in parallel)
const _storeQueues = new Map();

/** Clear all store queues (for tests). */
export function resetStoreQueues() {
  _storeQueues.clear();
}

/**
 * Enqueue a Shopify push for a job.
 * Jobs for the same store run sequentially; different stores run in parallel.
 */
export function enqueueShopifyPush(db, jobId, storeRow, options = {}) {
  const slug = storeRow?.slug || 'default';
  const existing = _storeQueues.get(slug) ?? Promise.resolve();
  const next = existing.then(
    () => pushV2Job(db, jobId, storeRow, options),
    () => pushV2Job(db, jobId, storeRow, options),
  );
  _storeQueues.set(slug, next.catch(() => {}));
  return next;
}

// ── Utilities ────────────────────────────────────────────────────────────────

function normalizeDomain(store) {
  return String(store.shopify_domain || store.shop_domain || '')
    .replace(/^https?:\/\//, '').replace(/\/$/, '');
}

function redactTokens(s) {
  return String(s || '')
    .replace(/X-Shopify-Access-Token[^\n]*/gi, '[token]')
    .replace(/shp[as]t?_[A-Za-z0-9_]{6,}/g, '[token]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{10,}/gi, '[token]');
}

function safeErr(msg) {
  return redactTokens(String(msg || '')).slice(0, 300);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isRealUrl(s) {
  return /^https?:\/\/.{4,}/.test(String(s || ''));
}

// ── GraphQL helper ────────────────────────────────────────────────────────────

/**
 * Execute a GraphQL mutation/query against the 2025-01 Admin API.
 * Automatically throttles when the cost bucket drops below 20%.
 * Returns { data, extensions } or throws.
 */
async function gqlV2(db, store, query, variables, fetchImpl) {
  const domain = normalizeDomain(store);
  const url = `https://${domain}/admin/api/${API_VERSION}/graphql.json`;
  const response = await shopifyAdminFetch(db, store, url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  }, { fetchImpl });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Shopify GQL ${response.status}: ${redactTokens(text).slice(0, 300)}`);
  }

  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new Error('Shopify returned non-JSON'); }

  // Throttle: sleep if bucket < 20%
  const throttle = parsed?.extensions?.cost?.throttleStatus;
  if (throttle) {
    const pct = throttle.currentlyAvailable / (throttle.maximumAvailable || 1);
    if (pct < 0.2) {
      const restoreRate = throttle.restoreRate || 50;
      const needed = (0.2 - pct) * throttle.maximumAvailable;
      await sleep(Math.min(Math.ceil((needed / restoreRate) * 1000) + 200, 10_000));
    }
  }

  if (parsed?.errors?.length) {
    throw new Error(`Shopify GQL errors: ${parsed.errors.map((e) => e.message).join('; ')}`);
  }
  return { data: parsed.data || {}, extensions: parsed.extensions || {} };
}

// ── Variant parsing ───────────────────────────────────────────────────────────

/**
 * Parse variants from stage1.variants (preferred, structured) or payload.variants
 * (fallback, may be "Black / S" style strings).
 */
function parseVariants(payload, stage1) {
  // Prefer stage1.variants — they come from Understand and already have color/size split
  const src = (Array.isArray(stage1?.variants) && stage1.variants.length > 0)
    ? stage1.variants
    : (Array.isArray(payload?.variants) ? payload.variants : []);

  return src.map((v, i) => {
    let color = String(v.color || '').trim();
    let size = String(v.size || '').trim();

    // Fallback: parse "Black / S" or "Black/S" from name field
    if (!color && !size && v.name) {
      const parts = String(v.name).split(/\s*\/\s*/);
      color = parts[0]?.trim() || '';
      size = parts[1]?.trim() || '';
    }

    const sku_id = String(v.sku_id || v.supplier_sku_id || v.variant_id || '').trim();
    const price = v.price != null ? String(v.price) : null;

    return { color: color || 'Default', size, sku_id, price };
  });
}

// ── productSet input builder ──────────────────────────────────────────────────

/**
 * Build the ProductSetInput for creating a v2 product.
 * No tags. Uses descriptionHtml (not bodyHtml). Includes seo.title and category.
 * supplier_url metafield only added when value is a valid HTTP URL.
 */
function buildProductSetInput(payload, stage1, copy, offerId, colorLabel, sizeLabel) {
  const variants = parseVariants(payload, stage1);

  // Collect unique option values
  const colorValues = [...new Set(variants.map((v) => v.color).filter(Boolean))];
  const sizeValues = [...new Set(variants.map((v) => v.size).filter(Boolean))];

  const productOptions = [];
  const hasMultipleColors = colorValues.length > 1;
  const hasDefaultOnly = colorValues.length === 1 && colorValues[0] === 'Default' && !sizeValues.length;

  if (!hasDefaultOnly) {
    if (colorValues.length) {
      productOptions.push({ name: colorLabel, values: colorValues.map((n) => ({ name: n })) });
    }
    if (sizeValues.length) {
      productOptions.push({ name: sizeLabel, values: sizeValues.map((n) => ({ name: n })) });
    }
  }

  // Build variant inputs
  const basePrice = String(copy.price || payload.price || '29.99');
  const variantInputs = variants.length
    ? variants.map((v, i) => {
        const sku = v.sku_id ? `${offerId}-${v.sku_id}` : `${offerId}-${i + 1}`;
        const price = v.price ?? basePrice;
        const optionValues = [];
        if (productOptions.some((o) => o.name === colorLabel)) {
          optionValues.push({ optionName: colorLabel, name: v.color });
        }
        if (productOptions.some((o) => o.name === sizeLabel) && v.size) {
          optionValues.push({ optionName: sizeLabel, name: v.size });
        }
        return { price: String(price), sku, ...(optionValues.length ? { optionValues } : {}) };
      })
    : [{ price: basePrice, sku: `${offerId}-1` }];

  // Metafields — no tags, no global.title_tag, no global.description_tag
  const metafields = [
    { namespace: 'moar', key: 'offer_id', value: offerId, type: 'single_line_text_field' },
  ];
  const supplierUrl = String(payload.url || payload.supplier_url || '');
  if (isRealUrl(supplierUrl)) {
    metafields.push({ namespace: 'moar', key: 'supplier_url', value: supplierUrl, type: 'url' });
  }

  // Taxonomy category GID
  const categoryId = stage1?.category || 'unisex-other';
  const gid = categoryGid(categoryId);

  const input = {
    title: copy.title || stage1?.keyword_phrase || 'Product',
    descriptionHtml: copy.description_html || '',
    status: 'DRAFT',
    vendor: copy.brand_name || '',
    productType: stage1?.department || '',
    seo: { title: copy.seo_title || copy.title || '' },
    metafields,
    ...(gid ? { category: gid } : {}),
    ...(productOptions.length ? { productOptions } : {}),
    variants: variantInputs,
  };

  return { input, gid, variantInputs };
}

// ── Idempotency ───────────────────────────────────────────────────────────────

/**
 * Check if a product with this offer_id metafield already exists on the store.
 * Also accepts fallback search by SKU prefix.
 * Returns { id, handle } or null.
 */
async function findExistingProduct(db, store, offerId, fetchImpl) {
  const q = `
    query checkOfferExists($query: String!) {
      products(first: 1, query: $query) {
        nodes { id handle }
      }
    }
  `;
  try {
    const { data } = await gqlV2(db, store, q, {
      query: `metafield:moar.offer_id:${offerId}`,
    }, fetchImpl);
    const node = data?.products?.nodes?.[0];
    if (node) return node;
  } catch { /* ignore — fall through to SKU check */ }

  // Fallback: search by SKU starting with offer id
  try {
    const { data: data2 } = await gqlV2(db, store, q, {
      query: `sku:${offerId}-*`,
    }, fetchImpl);
    return data2?.products?.nodes?.[0] || null;
  } catch {
    return null;
  }
}

// ── Image upload ──────────────────────────────────────────────────────────────

/**
 * Stage-upload image files and return { resourceUrl, token }[] in order.
 * On error per image, skips that image (logs warning) rather than failing the whole push.
 */
async function uploadImages(db, store, images, dataDir, fetchImpl) {
  const mDir = mediaDir(dataDir);
  const uploaded = [];

  for (const img of images) {
    const token = img.token;
    if (!token) continue;
    const filePath = path.join(mDir, `${token}.jpg`);
    if (!fs.existsSync(filePath)) continue;

    let bytes;
    try { bytes = fs.readFileSync(filePath); } catch { continue; }

    try {
      const stageMut = `
        mutation stagedUploadsCreate($input: [StagedUploadInput!]!) {
          stagedUploadsCreate(input: $input) {
            stagedTargets { url resourceUrl parameters { name value } }
            userErrors { field message }
          }
        }
      `;
      const { data: stageData } = await gqlV2(db, store, stageMut, {
        input: [{
          filename: `${token}.jpg`,
          mimeType: 'image/jpeg',
          fileSize: String(bytes.length),
          resource: 'IMAGE',
          httpMethod: 'POST',
        }],
      }, fetchImpl);
      const stageErrors = stageData?.stagedUploadsCreate?.userErrors || [];
      if (stageErrors.length) throw new Error(stageErrors[0].message);

      const target = stageData?.stagedUploadsCreate?.stagedTargets?.[0];
      if (!target) throw new Error('No staged target returned');

      const form = new FormData();
      for (const p of target.parameters) form.append(p.name, p.value);
      form.append('file', new Blob([bytes], { type: 'image/jpeg' }), `${token}.jpg`);
      const uploadResp = await fetchImpl(target.url, {
        method: 'POST', body: form, signal: AbortSignal.timeout(60_000),
      });
      if (!uploadResp.ok) {
        const txt = await uploadResp.text().catch(() => '');
        throw new Error(`S3 upload HTTP ${uploadResp.status}: ${txt.slice(0, 200)}`);
      }

      uploaded.push({ resourceUrl: target.resourceUrl, token });
    } catch (imgErr) {
      console.warn(`[shopifyPush] image upload skipped for token ${token}: ${imgErr.message}`);
    }
  }
  return uploaded;
}

/**
 * Attach media to a product via productCreateMedia. Returns media nodes in order.
 */
async function attachMedia(db, store, productId, mediaItems, fetchImpl) {
  const mutation = `
    mutation productCreateMedia($productId: ID!, $media: [CreateMediaInput!]!) {
      productCreateMedia(productId: $productId, media: $media) {
        media { ... on MediaImage { id } }
        mediaUserErrors { field message }
      }
    }
  `;
  const { data } = await gqlV2(db, store, mutation, { productId, media: mediaItems }, fetchImpl);
  const errors = data?.productCreateMedia?.mediaUserErrors || [];
  if (errors.length) throw new Error(`productCreateMedia: ${errors[0].message}`);
  return (data?.productCreateMedia?.media || []).map((m) => m?.id).filter(Boolean);
}

// ── Read-back and verify ──────────────────────────────────────────────────────

async function readProductBack(db, store, productId, fetchImpl) {
  const q = `
    query readProductBack($id: ID!) {
      product(id: $id) {
        id handle status
        category { id name }
        seo { title }
        variants(first: 50) { nodes { id sku } }
        media(first: 30) { nodes { id mediaContentType } }
      }
    }
  `;
  const { data } = await gqlV2(db, store, q, { id: productId }, fetchImpl);
  return data?.product || null;
}

async function reorderMedia(db, store, productId, moves, fetchImpl) {
  const mutation = `
    mutation productReorderMedia($id: ID!, $moves: [MoveInput!]!) {
      productReorderMedia(id: $id, moves: $moves) {
        job { id }
        mediaUserErrors { message }
      }
    }
  `;
  const { data } = await gqlV2(db, store, mutation, { id: productId, moves }, fetchImpl);
  const errors = data?.productReorderMedia?.mediaUserErrors || [];
  if (errors.length) throw new Error(`productReorderMedia: ${errors[0].message}`);
}

/**
 * Verify a product against expected values. If image order is wrong, attempt reorder once.
 * Returns { verified, verifyErrors, mediaTokensToDelete }.
 * Does NOT delete tokens — caller must do that only on verified===true.
 */
async function verifyProduct(db, store, productId, { gid, copy, variantInputs, uploadedMedia }, fetchImpl) {
  const verifyErrors = [];

  const product = await readProductBack(db, store, productId, fetchImpl);
  if (!product) {
    return { verified: false, verifyErrors: ['Read-back returned no product'], mediaTokensToDelete: [] };
  }

  // Status must be DRAFT
  if (product.status !== 'DRAFT') {
    verifyErrors.push(`Status is ${product.status}, expected DRAFT`);
  }

  // Category
  if (gid && product.category?.id !== gid) {
    verifyErrors.push(`Category mismatch: expected ${gid}, got ${product.category?.id || 'none'}`);
  }

  // SEO title
  const expectedSeo = String(copy.seo_title || copy.title || '');
  if (expectedSeo && product.seo?.title !== expectedSeo) {
    verifyErrors.push(`SEO title mismatch: expected "${expectedSeo}", got "${product.seo?.title || ''}"`);
  }

  // SKUs — every expected SKU must be present
  const returnedSkus = new Set((product.variants?.nodes || []).map((v) => v.sku));
  for (const v of variantInputs) {
    if (v.sku && !returnedSkus.has(v.sku)) {
      verifyErrors.push(`SKU missing: ${v.sku}`);
    }
  }

  // Image order: compare actual returned media IDs against expected IDs (from attach step)
  const mediaTokensToDelete = uploadedMedia.map((u) => u.token);
  const expectedMediaIds = uploadedMedia.map((u) => u.mediaId).filter(Boolean);

  if (expectedMediaIds.length > 1) {
    const returnedMediaIds = (product.media?.nodes || []).map((m) => m.id);
    const orderMatches = expectedMediaIds.every((id, i) => returnedMediaIds[i] === id);
    if (!orderMatches) {
      // Attempt reorder
      const moves = expectedMediaIds.map((id, i) => ({ id, newPosition: String(i) }));
      try {
        await reorderMedia(db, store, productId, moves, fetchImpl);
        // Read back again to confirm
        const product2 = await readProductBack(db, store, productId, fetchImpl);
        const afterReorder = (product2?.media?.nodes || []).map((m) => m.id);
        const stillWrong = expectedMediaIds.some((id, i) => afterReorder[i] !== id);
        if (stillWrong) verifyErrors.push('image_order_mismatch (reorder attempted, still wrong)');
      } catch (reorderErr) {
        verifyErrors.push(`image_order_mismatch: ${safeErr(reorderErr.message)}`);
      }
    }
  }

  return {
    verified: verifyErrors.length === 0,
    verifyErrors,
    mediaTokensToDelete,
  };
}

// ── Media cleanup ─────────────────────────────────────────────────────────────

function deleteMediaTokens(dataDir, tokens) {
  const mDir = mediaDir(dataDir);
  for (const token of tokens) {
    if (!token) continue;
    try { fs.unlinkSync(path.join(mDir, `${token}.jpg`)); } catch { /* ignore */ }
  }
}

// ── Retry verify ─────────────────────────────────────────────────────────────

/**
 * Re-verify an existing product (called when job.shopify_product_id is already set).
 * Tries to fix SEO/category mismatches then re-verifies.
 * Never creates a new product.
 */
async function retryVerify(db, job, storeRow, { payload, copy, stage1, offerId, dataDir, fetchImpl, stamp }) {
  const productId = job.shopify_product_id;
  const jobId = job.id;

  // Try to load the product
  let product = await readProductBack(db, storeRow, productId, fetchImpl).catch(() => null);

  if (!product) {
    // Product might have been deleted — search by metafield/SKU
    const foundByMeta = await findExistingProduct(db, storeRow, offerId, fetchImpl);
    if (foundByMeta && foundByMeta.id !== productId) {
      // Different product found — accept it
      const domain = normalizeDomain(storeRow);
      db.prepare(`UPDATE intake_jobs SET stage='done', lane='done', shopify_product_id=?, shopify_push_error='', updated_at=? WHERE id=?`)
        .run(foundByMeta.id, stamp(), jobId);
      return { shopify_product_id: foundByMeta.id, handle: foundByMeta.handle, admin_url: `https://${domain}/admin/products/${foundByMeta.id.replace(/[^0-9]/g, '')}`, verified: true, already_existed: true, errors: [] };
    }
    // Not found anywhere: clear the product id so the next attempt creates fresh
    db.prepare("UPDATE intake_jobs SET shopify_product_id='', lane='failed', shopify_push_error=?, updated_at=? WHERE id=?")
      .run('Previously pushed product not found on Shopify — ready for fresh push', stamp(), jobId);
    throw new Error('Previously pushed product not found. Cleared product ID for fresh retry.');
  }

  // Product found — try to fix known issues
  const storeRules = db.prepare('SELECT color_option_label, size_option_label FROM store_rules WHERE store_slug=?').get(job.store_slug) || {};
  const colorLabel = storeRules.color_option_label || 'Color';
  const sizeLabel = storeRules.size_option_label || 'Size';
  const { variantInputs, gid } = buildProductSetInput(payload, stage1, copy, offerId, colorLabel, sizeLabel);

  const expectedSeo = String(copy.seo_title || copy.title || '');
  const needsSeoFix = expectedSeo && product.seo?.title !== expectedSeo;
  const needsCategoryFix = gid && product.category?.id !== gid;

  if (needsSeoFix || needsCategoryFix) {
    const updateMut = `
      mutation productUpdate($input: ProductInput!) {
        productUpdate(input: $input) {
          product { id category { id } seo { title } }
          userErrors { field message }
        }
      }
    `;
    const updateInput = { id: productId };
    if (needsCategoryFix) updateInput.category = gid;
    if (needsSeoFix) updateInput.seo = { title: expectedSeo };
    try {
      await gqlV2(db, storeRow, updateMut, { input: updateInput }, fetchImpl);
    } catch { /* non-fatal — verify will catch remaining issues */ }
  }

  // Re-verify (no images to re-upload on retry)
  const { verified, verifyErrors } = await verifyProduct(
    db, storeRow, productId, { gid, copy, variantInputs, uploadedMedia: [] }, fetchImpl,
  );

  const domain = normalizeDomain(storeRow);
  const adminUrl = `https://${domain}/admin/products/${productId.replace(/[^0-9]/g, '')}`;

  if (verified) {
    db.prepare(`UPDATE intake_jobs SET stage='done', lane='done', shopify_push_error='', updated_at=? WHERE id=?`)
      .run(stamp(), jobId);
  } else {
    db.prepare(`UPDATE intake_jobs SET lane='failed', shopify_push_error=?, updated_at=? WHERE id=?`)
      .run(verifyErrors.join('; '), stamp(), jobId);
  }

  return { shopify_product_id: productId, handle: product.handle, admin_url: adminUrl, verified, errors: verifyErrors, retried: true };
}

// ── Main push ─────────────────────────────────────────────────────────────────

/**
 * Push a single v2 job to Shopify as a DRAFT product.
 *
 * @param {Object} db
 * @param {string} jobId
 * @param {Object} storeRow  — full stores table row (needs shopify_domain + credentials)
 * @param {Object} [options]
 * @param {Function} [options.fetchImpl]
 * @param {string}  [options.dataDir]
 * @param {boolean} [options.mock]
 * @returns {Promise<{ shopify_product_id, handle, admin_url, verified, errors: [] }>}
 */
export async function pushV2Job(db, jobId, storeRow, options = {}) {
  const isMock = options.mock || process.env.IMPORT_V2_MOCK === '1';
  const fetchImpl = options.fetchImpl || fetch;
  const dataDir = options.dataDir || dataDirectory();
  const stamp = () => new Date().toISOString();

  const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(jobId);
  if (!job) throw new Error(`Job not found: ${jobId}`);

  let payload;
  try { payload = JSON.parse(job.payload_json || '{}'); } catch { payload = {}; }

  const copy = payload.copy || {};
  const stage1 = payload.stage1 || {};
  const generatedImages = payload.generated_images || [];
  const offerId = String(payload.offer_id || payload.id || jobId);

  // ── Mock mode ──────────────────────────────────────────────────────────────
  if (isMock) {
    db.prepare(`UPDATE intake_jobs SET stage='done', lane='done', shopify_product_id=?, shopify_push_error='', updated_at=? WHERE id=?`)
      .run('mock_123', stamp(), jobId);
    return { shopify_product_id: 'mock_123', handle: 'mock-product', admin_url: '', verified: true, mock: true, errors: [] };
  }

  // ── Real push ──────────────────────────────────────────────────────────────
  db.prepare("UPDATE intake_jobs SET lane='pushing', updated_at=? WHERE id=?").run(stamp(), jobId);

  try {
    // Retry path: job already has a product ID from a previous attempt
    if (job.shopify_product_id) {
      return await retryVerify(db, job, storeRow, { payload, copy, stage1, offerId, dataDir, fetchImpl, stamp });
    }

    // 1. Idempotency — check if product already exists on this store
    const existing = await findExistingProduct(db, storeRow, offerId, fetchImpl);
    if (existing) {
      const domain = normalizeDomain(storeRow);
      const numericId = existing.id.replace(/[^0-9]/g, '');
      db.prepare(`UPDATE intake_jobs SET stage='done', lane='done', shopify_product_id=?, shopify_push_error='', updated_at=? WHERE id=?`)
        .run(existing.id, stamp(), jobId);
      return { shopify_product_id: existing.id, handle: existing.handle, admin_url: `https://${domain}/admin/products/${numericId}`, verified: true, already_existed: true, errors: [] };
    }

    // 2. Retrieve store option labels
    const storeRules = db.prepare('SELECT color_option_label, size_option_label FROM store_rules WHERE store_slug=?').get(job.store_slug) || {};
    const colorLabel = storeRules.color_option_label || 'Color';
    const sizeLabel = storeRules.size_option_label || 'Size';

    // 3. Build productSet input (descriptionHtml, status:DRAFT, seo.title, category, no tags)
    const { input: productSetInput, gid, variantInputs } = buildProductSetInput(
      payload, stage1, copy, offerId, colorLabel, sizeLabel,
    );

    // 4. Create product via productSet (single mutation: title + variants + SEO + category)
    const setMutation = `
      mutation productSet($synchronous: Boolean!, $input: ProductSetInput!) {
        productSet(synchronous: $synchronous, input: $input) {
          product {
            id handle
            variants(first: 50) { nodes { id sku } }
          }
          productSetUserErrors { field message code }
        }
      }
    `;
    const { data: setData } = await gqlV2(db, storeRow, setMutation, {
      synchronous: true,
      input: productSetInput,
    }, fetchImpl);

    const setErrors = setData?.productSet?.productSetUserErrors || [];
    if (setErrors.length) {
      throw new Error(`productSet errors: ${setErrors.map((e) => `${e.field}: ${e.message}`).join('; ')}`);
    }
    const created = setData?.productSet?.product;
    if (!created?.id) throw new Error('productSet returned no product id');
    const productId = created.id;

    // 5. Upload images in order and track { mediaId, token } pairs
    const uploadedMedia = [];
    if (generatedImages.length > 0) {
      const uploaded = await uploadImages(db, storeRow, generatedImages, dataDir, fetchImpl);
      if (uploaded.length > 0) {
        const mediaItems = uploaded.map((u) => ({
          originalSource: u.resourceUrl,
          mediaContentType: 'IMAGE',
          alt: copy.title || '',
        }));
        const mediaIds = await attachMedia(db, storeRow, productId, mediaItems, fetchImpl);
        for (let i = 0; i < uploaded.length; i++) {
          uploadedMedia.push({ token: uploaded[i].token, mediaId: mediaIds[i] || null });
        }
      }
    }

    // 6. Read-back verification (category, SEO title, SKUs, image order)
    const { verified, verifyErrors, mediaTokensToDelete } = await verifyProduct(
      db, storeRow, productId, { gid, copy, variantInputs, uploadedMedia }, fetchImpl,
    );

    // 7. Update DB — always mark done (failed verify adds error message)
    db.prepare(`UPDATE intake_jobs SET stage='done', lane='done', shopify_product_id=?, shopify_push_error=?, updated_at=? WHERE id=?`)
      .run(productId, verifyErrors.join('; '), stamp(), jobId);

    // 8. Delete local media ONLY after verified push
    if (verified && mediaTokensToDelete.length > 0) {
      deleteMediaTokens(dataDir, mediaTokensToDelete);
    }

    // If verify failed, also set lane to 'failed' so the UI shows the Retry button
    if (!verified) {
      db.prepare("UPDATE intake_jobs SET lane='failed', updated_at=? WHERE id=?").run(stamp(), jobId);
    }

    const domain = normalizeDomain(storeRow);
    const adminUrl = `https://${domain}/admin/products/${productId.replace(/[^0-9]/g, '')}`;
    return { shopify_product_id: productId, handle: created.handle, admin_url: adminUrl, verified, errors: verifyErrors };

  } catch (err) {
    const reason = safeErr(err.message);
    db.prepare("UPDATE intake_jobs SET lane='failed', shopify_push_error=?, updated_at=? WHERE id=?")
      .run(reason, stamp(), jobId);
    throw err;
  }
}
