/**
 * Clone an own-store feed/spy job into another store (S8).
 */
import { createImportGroup, applyGeneratedVariantThumbs } from './pipeline.js';
import { convertToStoreCurrency } from '../spy/fx.js';
import { applySpyShoeSizeOption } from '../spy/shoeNormalize.js';
import { applyGalleryToJob, loadSourceGallerySnapshot, applySnapshotToPayload } from './sharedGallery.js';
import { dataDirectory } from '../media.js';
import { translateScrapedForStore } from './locale.js';

function findSourceJob(db, sourceStore, sourceProductId) {
  const id = String(sourceProductId || '').trim();
  if (!id) return null;
  return db.prepare(`
    SELECT * FROM intake_jobs
    WHERE store_slug = ?
      AND (id = ? OR shopify_product_id = ? OR title LIKE ?)
    ORDER BY updated_at DESC
    LIMIT 1
  `).get(sourceStore, id, id, `%${id}%`);
}

/**
 * @returns {{ group_id, jobs, source_job_id }}
 */
export function cloneFeedToStore(db, { source_store, source_product_id, dest_store, dataDir: dataDirOpt }) {
  const sourceJob = findSourceJob(db, source_store, source_product_id);
  if (!sourceJob) throw new Error('Source product not found');

  const sourceStore = db.prepare('SELECT * FROM stores WHERE slug = ?').get(source_store);
  const destStore = db.prepare('SELECT * FROM stores WHERE slug = ?').get(dest_store);
  if (!sourceStore || !destStore) throw new Error('Unknown store');

  let payload;
  try { payload = JSON.parse(sourceJob.payload_json || '{}'); } catch { payload = {}; }
  const copy = payload.copy || {};

  const fromCur = sourceStore.currency || 'USD';
  const salePrice = Number(copy.price || copy.sale_price || payload.competitor_price_converted || 0);
  const converted = salePrice > 0 ? convertToStoreCurrency(salePrice, fromCur, destStore) : null;

  let shopifyOptions = payload.shopifyOptions || [];
  shopifyOptions = applySpyShoeSizeOption(shopifyOptions, payload.tags || [], destStore, {
    competitor_currency: fromCur,
  });

  const scraped = {
    ...payload,
    source: 'spy',
    title: copy.title || sourceJob.title || payload.title,
    description_html: copy.description_html || copy.description,
    shopifyOptions,
    competitor_price: salePrice || undefined,
    competitor_currency: fromCur,
    converted_price: converted,
    competitor_price_converted: converted,
    needs_cost: false,
    provisional: false,
    cost_cny: payload.cost_cny,
    variantCombinations: payload.variantCombinations,
    images: payload.images,
    stage1: undefined,
    copy: undefined,
    generated_images: undefined,
    image_pipeline: undefined,
    shopify_product_id: undefined,
  };

  if (destStore.market !== sourceStore.market) {
    scraped.spy_use_store_shoe_chart = true;
  }

  // R93: option labels + values into the destination store's language (colour renames kept for thumbnails).
  translateScrapedForStore(scraped, db, destStore);

  const settings = {
    ...(payload.settings || {}),
    generate: payload.settings?.generate ?? false,
    image_mode: payload.settings?.image_mode || 'supplier',
  };

  const result = createImportGroup(db, {
    url: payload.url || sourceJob.source_url || '',
    offer_id: payload.offer_id || payload.spuCode || '',
    source: 'spy',
    stores: [dest_store],
    settings,
    scraped,
    tags: payload.tags,
    note: payload.note || `Cloned from ${source_store} job ${sourceJob.id}`,
  });

  // R53: carry gallery + colour thumbs from source job into the dest job so Review shows
  // the same photos immediately (no manual "Apply gallery" step needed).
  const destJobRef = result.jobs.find((j) => j.store_slug === dest_store && !j.deduped);
  if (destJobRef) {
    const resolvedDataDir = dataDirOpt || dataDirectory();
    // Prefer a source_galleries snapshot (may include edited gallery/generated thumbs).
    const srcJobMeta = { url: sourceJob.url, url_key: sourceJob.url_key, payload_json: sourceJob.payload_json };
    const snapshot = loadSourceGallerySnapshot(db, srcJobMeta);
    if (snapshot && (snapshot.gallery?.length || snapshot.generated_images?.length)) {
      const destRow = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(destJobRef.id);
      if (destRow) {
        let dstPayload = {};
        try { dstPayload = JSON.parse(destRow.payload_json || '{}'); } catch {}
        applySnapshotToPayload(dstPayload, snapshot, destJobRef.id, resolvedDataDir);
        if (Array.isArray(snapshot.generated_images) && snapshot.generated_images.length) {
          applyGeneratedVariantThumbs(dstPayload, snapshot.generated_images);
          dstPayload.generated_images = snapshot.generated_images;
        }
        db.prepare('UPDATE intake_jobs SET payload_json = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(dstPayload), new Date().toISOString(), destJobRef.id);
      }
    } else {
      // No snapshot: apply image_pipeline directly from source job (images may still be fresh).
      try { applyGalleryToJob(db, sourceJob.id, destJobRef.id, resolvedDataDir); } catch { /* non-critical */ }
    }
  }

  return { ...result, source_job_id: sourceJob.id, spy_prompt: 'spy_listing' };
}

export const _test = { findSourceJob };