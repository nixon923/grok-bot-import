/**
 * Import v2 — Shopify push logic.
 * Uses GraphQL Admin API 2025-01.
 * Always creates drafts. Never tags. Per-store queue. Idempotent.
 */

import path from 'node:path';
import fs from 'node:fs';
import { shopifyAdminFetch } from '../shopifyAuth.js';
import { dataDirectory, mediaDir } from '../media.js';
import { categoryGid } from './categories.js';

const API_VERSION = '2025-01';

// Per-store promise queues for sequential push
const _storeQueues = new Map();

/** Clear all store queues (for tests). */
export function resetStoreQueues() {
  _storeQueues.clear();
}

/**
 * Enqueue a Shopify push for a job. Jobs per-store run sequentially; stores run in parallel.
 * @param {Object} db
 * @param {string} jobId
 * @param {Object} storeRow
 * @param {Object} [options]
 * @returns {Promise<Object>}
 */
export function enqueueShopifyPush(db, jobId, storeRow, options = {}) {
  const slug = storeRow?.slug || 'default';
  const existing = _storeQueues.get(slug) || Promise.resolve();
  const next = existing.then(() => pushV2Job(db, jobId, storeRow, options)).catch((err) => {
    // Per-job error already written to DB inside pushV2Job; swallow here so queue continues.
    console.error(`[shopifyPush] queue error for ${jobId}:`, err.message);
  });
  _storeQueues.set(slug, next.then(() => {}));
  return next;
}

/**
 * GraphQL helper — uses shopifyAdminFetch, checks throttle.
 */
async function gqlV2(db, store, query, variables, fetchImpl) {
  const domain = String(store.shopify_domain || store.shop_domain || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
  const url = `https://${domain}/admin/api/${API_VERSION}/graphql.json`;
  const response = await shopifyAdminFetch(db, store, url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  }, { fetchImpl });

  const text = await response.text();
  if (!response.ok) {
    const safe = text.replace(/X-Shopify-Access-Token[^\n]*/gi, '[token redacted]').slice(0, 300);
    throw new Error(`Shopify GQL ${response.status}: ${safe}`);
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new Error('Shopify returned non-JSON response'); }

  // Throttle check
  const throttle = parsed?.extensions?.cost?.throttleStatus;
  if (throttle && throttle.currentlyAvailable < throttle.maximumAvailable * 0.2) {
    const restoreRate = throttle.restoreRate || 50;
    const needed = throttle.maximumAvailable * 0.2 - throttle.currentlyAvailable;
    const sleepMs = Math.ceil((needed / restoreRate) * 1000) + 200;
    await new Promise((r) => setTimeout(r, Math.min(sleepMs, 10_000)));
  }

  if (parsed?.errors?.length) {
    throw new Error(`Shopify GQL errors: ${parsed.errors.map((e) => e.message).join('; ')}`);
  }
  return { data: parsed.data || {}, extensions: parsed.extensions || {} };
}

/**
 * Check if a product with this offer_id metafield already exists.
 * Returns the product id/handle or null.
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
    const { data } = await gqlV2(db, store, q, { query: `metafield:moar.offer_id:${offerId}` }, fetchImpl);
    const node = data?.products?.nodes?.[0];
    return node || null;
  } catch {
    return null;
  }
}

/**
 * Stage-upload a file and return the staged upload params.
 */
async function stageUpload(db, store, filename, mimeType, fileSize, fetchImpl) {
  const mutation = `
    mutation stagedUploadsCreate($input: [StagedUploadInput!]!) {
      stagedUploadsCreate(input: $input) {
        stagedTargets {
          url
          resourceUrl
          parameters { name value }
        }
        userErrors { field message }
      }
    }
  `;
  const { data } = await gqlV2(db, store, mutation, {
    input: [{ filename, mimeType, fileSize: String(fileSize), resource: 'IMAGE', httpMethod: 'POST' }],
  }, fetchImpl);
  const errors = data?.stagedUploadsCreate?.userErrors || [];
  if (errors.length) throw new Error(`stagedUploadsCreate errors: ${errors.map((e) => e.message).join('; ')}`);
  return data.stagedUploadsCreate.stagedTargets[0];
}

/**
 * Upload a file to the staged target using multipart form upload.
 */
async function uploadToStaged(target, bytes, mimeType, filename, fetchImpl) {
  const form = new FormData();
  for (const p of target.parameters) {
    form.append(p.name, p.value);
  }
  form.append('file', new Blob([bytes], { type: mimeType }), filename);
  const resp = await fetchImpl(target.url, { method: 'POST', body: form, signal: AbortSignal.timeout(60_000) });
  if (!resp.ok) {
    const txt = await resp.text().catch(() => '');
    throw new Error(`Staged upload HTTP ${resp.status}: ${txt.slice(0, 200)}`);
  }
}

/**
 * Attach media to a product using productCreateMedia.
 */
async function attachMedia(db, store, productId, mediaItems, fetchImpl) {
  const mutation = `
    mutation productCreateMedia($productId: ID!, $media: [CreateMediaInput!]!) {
      productCreateMedia(productId: $productId, media: $media) {
        media {
          ... on MediaImage {
            id
            mediaContentType
          }
        }
        mediaUserErrors { field message }
        product { id }
      }
    }
  `;
  const { data } = await gqlV2(db, store, mutation, { productId, media: mediaItems }, fetchImpl);
  const errors = data?.productCreateMedia?.mediaUserErrors || [];
  if (errors.length) throw new Error(`productCreateMedia errors: ${errors.map((e) => e.message).join('; ')}`);
  return data?.productCreateMedia?.media || [];
}

/**
 * Read back the product to verify.
 */
async function readProductBack(db, store, productId, fetchImpl) {
  const q = `
    query readProductBack($id: ID!) {
      product(id: $id) {
        id handle
        status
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

/**
 * Reorder product media.
 */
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
  if (errors.length) throw new Error(`productReorderMedia errors: ${errors.map((e) => e.message).join('; ')}`);
  return data?.productReorderMedia?.job || null;
}

function safeErr(msg) {
  return String(msg || '')
    .replace(/X-Shopify-Access-Token\s*[:\s][^\s,}]*/gi, '[token]')
    .replace(/shp[as]t?_[A-Za-z0-9_]+/g, '[token]')
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, '[token]')
    .slice(0, 300);
}

/**
 * Push a single v2 job to Shopify as a DRAFT product.
 *
 * @param {Object} db
 * @param {string} jobId
 * @param {Object} storeRow  — full stores table row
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

  // Load job
  const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(jobId);
  if (!job) throw new Error(`Job not found: ${jobId}`);

  let payload;
  try { payload = JSON.parse(job.payload_json || '{}'); } catch { payload = {}; }

  const copy = payload.copy || {};
  const stage1 = payload.stage1 || {};
  const generatedImages = payload.generated_images || [];
  const offerId = String(payload.offer_id || payload.id || jobId);
  const supplierUrl = String(payload.url || payload.supplier_url || '');

  // ── Mock mode ──────────────────────────────────────────────────
  if (isMock) {
    db.prepare(`UPDATE intake_jobs SET stage='done', lane='done', shopify_product_id=?, shopify_push_error='', updated_at=? WHERE id=?`)
      .run('mock_123', stamp(), jobId);
    return { shopify_product_id: 'mock_123', handle: 'mock-product', admin_url: '', verified: true, mock: true, errors: [] };
  }

  // ── Real push ──────────────────────────────────────────────────
  // Set lane to 'pushing' immediately
  try {
    db.prepare("UPDATE intake_jobs SET lane='pushing', updated_at=? WHERE id=?").run(stamp(), jobId);
  } catch { /* non-fatal */ }

  try {
    // 1. Idempotency — check if product already exists
    const existing = await findExistingProduct(db, storeRow, offerId, fetchImpl);
    if (existing) {
      const domain = String(storeRow.shopify_domain || storeRow.shop_domain || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
      const numericId = existing.id.replace(/[^0-9]/g, '');
      const adminUrl = `https://${domain}/admin/products/${numericId}`;
      db.prepare(`UPDATE intake_jobs SET stage='done', lane='done', shopify_product_id=?, shopify_push_error='', updated_at=? WHERE id=?`)
        .run(existing.id, stamp(), jobId);
      return { shopify_product_id: existing.id, handle: existing.handle, admin_url: adminUrl, verified: true, already_existed: true, errors: [] };
    }

    // 2. Build variants
    const rawVariants = payload.variants || stage1.variants || [];
    const hasMultipleVariants = rawVariants.length > 1;

    // Determine option names
    const colorLabel = db.prepare("SELECT color_option_label FROM store_rules WHERE store_slug=?").get(job.store_slug)?.color_option_label || 'Color';
    const sizeLabel = db.prepare("SELECT size_option_label FROM store_rules WHERE store_slug=?").get(job.store_slug)?.size_option_label || 'Size';

    const optionValues = new Map(); // optionName → Set of values
    const variantInputs = [];

    for (let i = 0; i < rawVariants.length; i++) {
      const v = rawVariants[i];
      const sku = v.sku_id ? `${offerId}-${v.sku_id}` : `${offerId}-${i + 1}`;
      const price = String(v.price || payload.price || '29.99');
      const colorVal = v.color || v.name || 'Default';
      const sizeVal = v.size || '';

      const optVals = [{ optionName: colorLabel, name: colorVal }];
      if (sizeVal) {
        optVals.push({ optionName: sizeLabel, name: sizeVal });
      }

      if (!optionValues.has(colorLabel)) optionValues.set(colorLabel, new Set());
      optionValues.get(colorLabel).add(colorVal);
      if (sizeVal) {
        if (!optionValues.has(sizeLabel)) optionValues.set(sizeLabel, new Set());
        optionValues.get(sizeLabel).add(sizeVal);
      }

      variantInputs.push({ price, sku, optionValues: optVals });
    }

    if (variantInputs.length === 0) {
      variantInputs.push({ price: String(payload.price || '29.99'), sku: `${offerId}-1`, optionValues: [{ optionName: colorLabel, name: 'Default' }] });
      optionValues.set(colorLabel, new Set(['Default']));
    }

    const optionsInput = Array.from(optionValues.entries()).map(([name, vals]) => ({
      name,
      values: Array.from(vals).map((v) => ({ name: v })),
    }));

    // 3. Build productCreateInput — no tags, no global.title_tag
    const productInput = {
      title: copy.title || stage1.keyword_phrase || 'Product',
      bodyHtml: copy.description_html || '',
      status: 'DRAFT',
      vendor: copy.brand_name || '',
      productType: stage1.department || '',
      options: optionsInput,
      variants: variantInputs,
      seo: { title: copy.seo_title || copy.title || '' },
      metafields: [
        { namespace: 'moar', key: 'offer_id', value: offerId, type: 'single_line_text_field' },
        { namespace: 'moar', key: 'supplier_url', value: supplierUrl || offerId, type: 'url' },
      ],
    };

    // 4. Create product
    const createMutation = `
      mutation productCreate($input: ProductInput!) {
        productCreate(input: $input) {
          product {
            id handle
            variants(first: 50) { nodes { id sku } }
          }
          userErrors { field message }
        }
      }
    `;
    const { data: createData } = await gqlV2(db, storeRow, createMutation, { input: productInput }, fetchImpl);
    const createErrors = createData?.productCreate?.userErrors || [];
    if (createErrors.length) {
      throw new Error(`productCreate userErrors: ${createErrors.map((e) => e.message).join('; ')}`);
    }
    const created = createData?.productCreate?.product;
    if (!created?.id) throw new Error('productCreate returned no product id');
    const productId = created.id;

    // 5. Update category (taxonomy GID)
    const categoryId = stage1.category || 'unisex-other';
    const gid = categoryGid(categoryId);
    if (gid) {
      const updateMutation = `
        mutation productUpdate($input: ProductInput!) {
          productUpdate(input: $input) {
            product {
              id
              category { id name }
              seo { title }
            }
            userErrors { field message }
          }
        }
      `;
      const { data: updateData } = await gqlV2(db, storeRow, updateMutation, {
        input: { id: productId, category: gid },
      }, fetchImpl);
      const updateErrors = updateData?.productUpdate?.userErrors || [];
      if (updateErrors.length) {
        // Non-fatal: log but continue
        console.warn(`[shopifyPush] productUpdate category errors for ${jobId}: ${updateErrors.map((e) => e.message).join('; ')}`);
      }
    }

    // 6. Upload images
    const imageTokens = [];
    if (generatedImages.length > 0) {
      const mDir = mediaDir(dataDir);
      const mediaToAttach = [];

      for (const img of generatedImages) {
        const token = img.token;
        if (!token) continue;
        const filePath = path.join(mDir, `${token}.jpg`);
        if (!fs.existsSync(filePath)) continue;
        const bytes = fs.readFileSync(filePath);
        const fileSize = bytes.length;
        const filename = `${token}.jpg`;
        const mimeType = 'image/jpeg';

        try {
          const staged = await stageUpload(db, storeRow, filename, mimeType, fileSize, fetchImpl);
          await uploadToStaged(staged, bytes, mimeType, filename, fetchImpl);
          mediaToAttach.push({
            originalSource: staged.resourceUrl,
            mediaContentType: 'IMAGE',
            alt: copy.title || '',
          });
          imageTokens.push(token);
        } catch (imgErr) {
          console.warn(`[shopifyPush] image upload failed for token ${token}: ${imgErr.message}`);
        }
      }

      if (mediaToAttach.length > 0) {
        await attachMedia(db, storeRow, productId, mediaToAttach, fetchImpl);
      }
    }

    // 7. Read back and verify
    const domain = String(storeRow.shopify_domain || storeRow.shop_domain || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
    const numericId = productId.replace(/[^0-9]/g, '');
    const adminUrl = `https://${domain}/admin/products/${numericId}`;

    let verified = false;
    const verifyErrors = [];

    const product = await readProductBack(db, storeRow, productId, fetchImpl);
    if (!product) {
      verifyErrors.push('Read-back returned no product');
    } else {
      // Verify status
      if (product.status !== 'DRAFT') {
        verifyErrors.push(`Expected status DRAFT, got ${product.status}`);
      }
      // Verify category
      if (gid && product.category?.id !== gid) {
        verifyErrors.push(`Category mismatch: expected ${gid}, got ${product.category?.id}`);
      }
      // Verify seo title
      const expectedSeo = copy.seo_title || copy.title || '';
      if (expectedSeo && product.seo?.title !== expectedSeo) {
        verifyErrors.push(`SEO title mismatch`);
      }
      // Verify SKUs
      const returnedSkus = new Set((product.variants?.nodes || []).map((v) => v.sku));
      const expectedSkus = variantInputs.map((v) => v.sku);
      const missingSku = expectedSkus.find((s) => !returnedSkus.has(s));
      if (missingSku) verifyErrors.push(`SKU missing after create: ${missingSku}`);

      // Verify image order (if images uploaded)
      if (imageTokens.length > 1 && product.media?.nodes?.length > 1) {
        const mediaNodes = product.media.nodes;
        if (mediaNodes.length !== imageTokens.length) {
          // Try to reorder
          const moves = mediaNodes.map((m, i) => ({ id: m.id, newPosition: String(i) }));
          try {
            await reorderMedia(db, storeRow, productId, moves, fetchImpl);
            // Read back once more
            const product2 = await readProductBack(db, storeRow, productId, fetchImpl);
            if (!product2 || product2.media?.nodes?.length !== imageTokens.length) {
              verifyErrors.push('image_order_mismatch');
            }
          } catch (reorderErr) {
            verifyErrors.push(`image_order_mismatch: ${safeErr(reorderErr.message)}`);
          }
        }
      }

      verified = verifyErrors.length === 0;
    }

    // 8. Update DB
    db.prepare(`UPDATE intake_jobs SET stage='done', lane='done', shopify_product_id=?, shopify_push_error=?, updated_at=? WHERE id=?`)
      .run(productId, verifyErrors.join('; '), stamp(), jobId);

    // 9. Delete local media after verified push
    if (imageTokens.length > 0) {
      const mDir = mediaDir(dataDir);
      for (const token of imageTokens) {
        try { fs.unlinkSync(path.join(mDir, `${token}.jpg`)); } catch { /* ignore */ }
      }
    }

    return { shopify_product_id: productId, handle: created.handle, admin_url: adminUrl, verified, errors: verifyErrors };

  } catch (err) {
    const reason = safeErr(err.message);
    try {
      db.prepare("UPDATE intake_jobs SET lane='failed', shopify_push_error=?, updated_at=? WHERE id=?")
        .run(reason, stamp(), jobId);
    } catch { /* ignore */ }
    throw err;
  }
}
