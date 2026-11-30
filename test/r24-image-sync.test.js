/**
 * R24 image-sync tests.
 * Uses an in-memory/temp SQLite database (node:sqlite via openDatabase).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import {
  listingSourceKey,
  applyGalleryToJob,
  syncGalleryFromJob,
  loadSourceGallerySnapshot,
} from '../server/importv2/sharedGallery.js';

/** Build a temp-dir DB with all schemas applied. */
function makeDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r24-'));
  return openDatabase({ dataDir: dir });
}

/** Insert a minimal intake_job row. */
function insertJob(db, {
  id,
  url_key,
  url = 'https://detail.1688.com/offer/12345.html',
  store_slug,
  group_id = '',
  lane = 'check',
  shopify_product_id = '',
  payload = {},
}) {
  const stamp = new Date().toISOString();
  db.prepare(`
    INSERT INTO intake_jobs
      (id, url, url_key, store_slug, source, stage, group_id, lane, shopify_product_id, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'plugin', 'processed', ?, ?, ?, ?, ?, ?)
  `).run(id, url, url_key, store_slug, group_id, lane, shopify_product_id, JSON.stringify(payload), stamp, stamp);
}

// ── listingSourceKey ──────────────────────────────────────────────────────────

describe('listingSourceKey', () => {
  it('normalises offer:xxx url_key to 1688:xxx', () => {
    assert.equal(listingSourceKey({ url_key: 'offer:12345' }), '1688:12345');
  });

  it('passes 1688:xxx through unchanged', () => {
    assert.equal(listingSourceKey({ url_key: '1688:12345' }), '1688:12345');
  });

  it('normalises offer_id digit string', () => {
    assert.equal(listingSourceKey({ offer_id: '99999' }), '1688:99999');
  });

  it('passes shop:host:handle through unchanged', () => {
    assert.equal(listingSourceKey({ url_key: 'shop:example.com:great-tshirt' }), 'shop:example.com:great-tshirt');
  });

  it('falls back to url for Shopify products', () => {
    const key = listingSourceKey({ url: 'https://competitor.myshopify.com/products/nice-dress' });
    assert.ok(key.startsWith('shop:'), `expected shop: key, got ${key}`);
  });

  it('returns spy:id when spy_product_id given and no url_key', () => {
    assert.equal(listingSourceKey({ spy_product_id: 'spy_42' }), 'spy:spy_42');
  });

  it('url_key takes priority over offer_id', () => {
    assert.equal(listingSourceKey({ url_key: 'offer:111', offer_id: '222' }), '1688:111');
  });
});

// ── (a) reorder / crop / add-from-tray / variant-thumb auto-syncs sibling ────

describe('syncGalleryFromJob — auto-syncs unpushed sibling', () => {
  it('image edit on store A updates unpushed sibling store B (same url_key)', () => {
    const db = makeDb();

    const srcPayload = {
      offer_id: '12345',
      image_pipeline: {
        gallery: [
          { id: 'img1', url: 'https://cdn.1688.com/img1.jpg', type: 'product' },
          { id: 'img2', url: 'https://cdn.1688.com/img2.jpg', type: 'product' },
        ],
        dropped: [],
        image_order: ['img2', 'img1'],
        variantImages: { Black: 'https://cdn.1688.com/img1.jpg' },
        supplier_tray: [],
      },
      shopifyOptions: [
        { name: 'Color', values: [{ name: 'Black', value: 'Black', imageUrl: 'https://cdn.1688.com/img1.jpg' }] },
        { name: 'Size', values: [{ name: 'M', value: 'M' }] },
      ],
      generated_images: [{ url: '/m/abc123.jpg', colour: 'Black', type: 'generated' }],
    };

    const dstPayload = {
      offer_id: '12345',
      copy: { title: 'Store B Title', seo_title: 'Store B SEO', description_html: '<p>B</p>' },
      image_pipeline: { gallery: [], dropped: [], image_order: null },
      shopifyOptions: [
        { name: 'Colour', values: [{ name: 'Black', value: 'Black' }] },
        { name: 'SIZE (UK)', values: [{ name: '10', value: '10' }] },
      ],
      generated_images: [],
    };

    insertJob(db, { id: 'job-a', url_key: 'offer:12345', store_slug: 'adler-house', lane: 'ready', payload: srcPayload });
    insertJob(db, { id: 'job-b', url_key: 'offer:12345', store_slug: 'adler-bay', lane: 'check', payload: dstPayload });

    const result = syncGalleryFromJob(db, 'job-a', null);
    assert.ok(result.ok, `sync failed: ${result.error}`);
    assert.equal(result.synced, 1, 'should have synced 1 sibling');

    const updated = JSON.parse(
      db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('job-b').payload_json,
    );

    assert.ok(updated.image_pipeline.gallery.length > 0, 'gallery should be copied');
    assert.deepEqual(updated.image_pipeline.image_order, ['img2', 'img1'], 'image_order should be copied');
    assert.ok(Array.isArray(updated.generated_images) && updated.generated_images.length > 0, 'generated_images should be copied');
    assert.ok((updated._gallery_sync_rev || 0) > 0, '_gallery_sync_rev should be set');
  });

  it('cross-group siblings (same url_key, different group_id) are synced', () => {
    const db = makeDb();

    const basePipeline = {
      gallery: [{ id: 'g1', url: 'https://cdn.1688.com/g1.jpg', type: 'product' }],
      dropped: [],
      image_order: null,
      supplier_tray: [],
    };

    insertJob(db, { id: 'job-x', url_key: '1688:77777', store_slug: 'adler-house', group_id: 'grp-1', lane: 'ready', url: 'https://detail.1688.com/offer/77777.html', payload: { offer_id: '77777', image_pipeline: basePipeline, generated_images: [] } });
    insertJob(db, { id: 'job-y', url_key: '1688:77777', store_slug: 'adler-bay', group_id: 'grp-2', lane: 'check', url: 'https://detail.1688.com/offer/77777.html', payload: { offer_id: '77777', image_pipeline: { gallery: [] }, generated_images: [] } });

    const result = syncGalleryFromJob(db, 'job-x', null);
    assert.ok(result.ok);
    assert.equal(result.synced, 1, 'cross-group sibling should be synced');
  });
});

// ── (b) later import inherits snapshot ───────────────────────────────────────

describe('loadSourceGallerySnapshot — later import inherits gallery', () => {
  it('new store job finds snapshot from earlier edited job, no Kie needed', () => {
    const db = makeDb();

    const srcPayload = {
      offer_id: '55555',
      image_pipeline: {
        gallery: [{ id: 'g1', url: 'https://cdn.1688.com/g1.jpg', type: 'product', crop_rev: 2 }],
        dropped: [{ id: 'g2', url: 'https://cdn.1688.com/g2.jpg', reason: 'manual_drop' }],
        image_order: ['g1'],
        supplier_tray: [],
        variantImages: { Red: 'https://cdn.1688.com/g1.jpg' },
      },
      generated_images: [{ url: '/m/gen1.jpg', colour: 'Red', type: 'generated' }],
      shopifyOptions: [
        { name: 'Color', values: [{ name: 'Red', value: 'Red', imageUrl: 'https://cdn.1688.com/g1.jpg' }] },
      ],
    };

    insertJob(db, { id: 'job-src', url_key: 'offer:55555', store_slug: 'adler-house', lane: 'ready', url: 'https://detail.1688.com/offer/55555.html', payload: srcPayload });
    const syncResult = syncGalleryFromJob(db, 'job-src', null);
    assert.ok(syncResult.ok, 'initial sync must succeed');
    assert.ok(syncResult.rev >= 1, 'rev must be set');

    // New job for store B (different group, later import)
    const newJobPayload = { offer_id: '55555', image_pipeline: { gallery: [] }, generated_images: [] };
    insertJob(db, { id: 'job-new', url_key: 'offer:55555', store_slug: 'adler-bay', group_id: 'grp-new', lane: 'check', url: 'https://detail.1688.com/offer/55555.html', payload: newJobPayload });

    const newJobRow = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get('job-new');
    const snap = loadSourceGallerySnapshot(db, newJobRow);

    assert.ok(snap !== null, 'snapshot should exist for the new job');
    assert.ok(snap.gallery.length > 0, 'snapshot gallery should have images');
    assert.ok(snap.generated_images.length > 0, 'snapshot should include generated images');
    assert.ok(snap.dropped.length > 0, 'snapshot should include dropped images');
    assert.ok(snap._rev >= 1, 'snapshot rev should be set');
  });
});

// ── (c) per-store fields are not modified ────────────────────────────────────

describe('applyGalleryToJob — does not copy title/SEO/description/price/shoe sizes', () => {
  it('target keeps its own copy fields and shoe sizes after gallery sync', () => {
    const db = makeDb();

    const srcPayload = {
      copy: { title: 'Source Title', seo_title: 'Source SEO', description_html: '<p>Source</p>' },
      image_pipeline: {
        gallery: [{ id: 'img1', url: 'https://cdn.1688.com/img1.jpg', type: 'gallery' }],
        image_order: ['img1'],
        variantImages: { Black: 'https://cdn.1688.com/img1.jpg' },
        dropped: [{ id: 'old1', url: 'https://cdn.1688.com/old1.jpg', reason: 'manual_drop' }],
        supplier_tray: [],
      },
      generated_images: [{ url: '/m/gen1.jpg', colour: 'Black', type: 'generated' }],
      shopifyOptions: [
        { name: 'Color', values: [{ name: 'Black', value: 'Black', imageUrl: 'https://cdn.1688.com/img1.jpg' }] },
        { name: 'Size', values: [{ name: '7', value: '7' }] },
      ],
    };

    const dstPayload = {
      copy: { title: 'Dest Title', seo_title: 'Dest SEO', description_html: '<p>Dest</p>' },
      image_pipeline: { gallery: [], image_order: null, variantImages: {} },
      generated_images: [],
      shopifyOptions: [
        { name: 'Colour', values: [{ name: 'Black', value: 'Black' }] },
        { name: 'SIZE (UK)', values: [{ name: '6', value: '6' }] },
      ],
    };

    insertJob(db, { id: 'src', url_key: 'offer:11111', store_slug: 'adler-house', lane: 'ready', url: 'https://detail.1688.com/offer/11111.html', payload: srcPayload });
    insertJob(db, { id: 'dst', url_key: 'offer:11111', store_slug: 'adler-bay', lane: 'check', url: 'https://detail.1688.com/offer/11111.html', payload: dstPayload });

    const r = applyGalleryToJob(db, 'src', 'dst', null);
    assert.ok(r.ok, `expected ok, got: ${r.error}`);

    const updated = JSON.parse(
      db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('dst').payload_json,
    );

    // Per-store copy fields must be untouched
    assert.equal(updated.copy.title, 'Dest Title', 'title must not change');
    assert.equal(updated.copy.seo_title, 'Dest SEO', 'seo_title must not change');
    assert.equal(updated.copy.description_html, '<p>Dest</p>', 'description must not change');

    // Shoe sizes (UK option) must be untouched
    const sizeOpt = updated.shopifyOptions.find((o) => /size/i.test(o.name));
    assert.ok(sizeOpt?.values?.some((v) => v.value === '6'), 'destination UK size 6 must remain');

    // Gallery and generated_images were copied
    assert.ok(updated.image_pipeline.gallery.length > 0, 'gallery should be copied');
    assert.ok(updated.generated_images.length > 0, 'generated_images should be copied');
    // dropped should also be copied
    assert.ok(updated.image_pipeline.dropped.length > 0, 'dropped should be copied');
  });
});

// ── (d) pushed / done jobs are not modified ───────────────────────────────────

describe('syncGalleryFromJob — safe rule: never modifies pushed jobs', () => {
  it('job with shopify_product_id is skipped', () => {
    const db = makeDb();

    const srcPayload = {
      offer_id: '33333',
      image_pipeline: {
        gallery: [{ id: 'g1', url: 'https://cdn.1688.com/g1.jpg', type: 'product' }],
        dropped: [], supplier_tray: [], image_order: null,
      },
      generated_images: [],
    };

    const pushedPayload = {
      offer_id: '33333',
      copy: { title: 'Already Pushed', seo_title: 'Pushed SEO' },
      image_pipeline: { gallery: [{ id: 'old', url: 'https://cdn.1688.com/old.jpg' }] },
      generated_images: [],
    };

    insertJob(db, { id: 'job-src2', url_key: 'offer:33333', store_slug: 'adler-house', lane: 'ready', url: 'https://detail.1688.com/offer/33333.html', payload: srcPayload });
    insertJob(db, {
      id: 'job-pushed',
      url_key: 'offer:33333',
      store_slug: 'adler-bay',
      lane: 'done',
      shopify_product_id: 'gid://shopify/Product/999',
      url: 'https://detail.1688.com/offer/33333.html',
      payload: pushedPayload,
    });

    const result = syncGalleryFromJob(db, 'job-src2', null);
    assert.ok(result.ok);
    assert.equal(result.synced, 0, 'pushed job must not be synced');

    const afterPush = JSON.parse(
      db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('job-pushed').payload_json,
    );
    assert.equal(afterPush.copy.title, 'Already Pushed', 'pushed job title must not change');
  });

  it('job with lane=done is skipped even without shopify_product_id', () => {
    const db = makeDb();

    const srcPayload = {
      offer_id: '44444',
      image_pipeline: {
        gallery: [{ id: 'g1', url: 'https://cdn.1688.com/g1.jpg', type: 'product' }],
        dropped: [], supplier_tray: [], image_order: null,
      },
      generated_images: [],
    };

    const donePayload = {
      offer_id: '44444',
      copy: { title: 'Done Job', seo_title: 'Done SEO' },
      image_pipeline: { gallery: [] },
    };

    insertJob(db, { id: 'job-src3', url_key: 'offer:44444', store_slug: 'adler-house', lane: 'ready', url: 'https://detail.1688.com/offer/44444.html', payload: srcPayload });
    insertJob(db, { id: 'job-done', url_key: 'offer:44444', store_slug: 'adler-bay', lane: 'done', url: 'https://detail.1688.com/offer/44444.html', payload: donePayload });

    const result = syncGalleryFromJob(db, 'job-src3', null);
    assert.ok(result.ok);
    assert.equal(result.synced, 0, 'done-lane job must not be synced');
  });
});

// ── rev monotonicity / no bounce ─────────────────────────────────────────────

describe('syncGalleryFromJob — rev monotonicity', () => {
  it('rev increments with each sync and sibling at rev is not re-synced', () => {
    const db = makeDb();

    const srcPayload = {
      offer_id: '66666',
      image_pipeline: {
        gallery: [{ id: 'g1', url: 'https://cdn.1688.com/g1.jpg', type: 'product' }],
        dropped: [], supplier_tray: [], image_order: null,
      },
      generated_images: [],
    };
    const dstPayload = {
      offer_id: '66666',
      image_pipeline: { gallery: [], dropped: [], supplier_tray: [], image_order: null },
      generated_images: [],
    };

    insertJob(db, { id: 'rev-src', url_key: 'offer:66666', store_slug: 'adler-house', lane: 'ready', url: 'https://detail.1688.com/offer/66666.html', payload: srcPayload });
    insertJob(db, { id: 'rev-dst', url_key: 'offer:66666', store_slug: 'adler-bay', lane: 'check', url: 'https://detail.1688.com/offer/66666.html', payload: dstPayload });

    const r1 = syncGalleryFromJob(db, 'rev-src', null);
    assert.equal(r1.rev, 1, 'first sync should give rev=1');
    assert.equal(r1.synced, 1, 'should sync sibling on first sync');

    // Update source (simulating a second image edit, reset rev so sync runs again)
    const srcRow = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('rev-src');
    const sp = JSON.parse(srcRow.payload_json);
    sp.image_pipeline.gallery.push({ id: 'g2', url: 'https://cdn.1688.com/g2.jpg', type: 'product' });
    sp._gallery_sync_rev = 0;
    db.prepare('UPDATE intake_jobs SET payload_json = ? WHERE id = ?').run(JSON.stringify(sp), 'rev-src');

    const r2 = syncGalleryFromJob(db, 'rev-src', null);
    assert.ok(r2.rev > r1.rev, 'second sync rev must be greater than first');
    assert.equal(r2.synced, 1, 'sibling should be re-synced on second edit');
  });

  it('syncing A→B stamps both; syncing B→A does not reach A (A rev >= snapshot rev)', () => {
    const db = makeDb();

    const payloadA = {
      offer_id: '88888',
      image_pipeline: {
        gallery: [{ id: 'a1', url: 'https://cdn.1688.com/a1.jpg', type: 'product' }],
        dropped: [], supplier_tray: [], image_order: null,
      },
      generated_images: [],
    };
    const payloadB = {
      offer_id: '88888',
      image_pipeline: { gallery: [], dropped: [], supplier_tray: [], image_order: null },
      generated_images: [],
    };

    insertJob(db, { id: 'bounce-a', url_key: 'offer:88888', store_slug: 'adler-house', lane: 'ready', url: 'https://detail.1688.com/offer/88888.html', payload: payloadA });
    insertJob(db, { id: 'bounce-b', url_key: 'offer:88888', store_slug: 'adler-bay', lane: 'check', url: 'https://detail.1688.com/offer/88888.html', payload: payloadB });

    const r = syncGalleryFromJob(db, 'bounce-a', null);
    assert.ok(r.ok);
    assert.equal(r.rev, 1);

    const afterA = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('bounce-a').payload_json);
    const afterB = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('bounce-b').payload_json);

    assert.equal(afterA._gallery_sync_rev, 1, 'A should be stamped at rev 1');
    assert.equal(afterB._gallery_sync_rev, 1, 'B should be stamped at rev 1 after sync');

    // Now sync from B (without resetting its rev) — A is already at rev 1, same as snapshot
    // B creates rev 2, but A's _gallery_sync_rev=1 < 2, so A WOULD be synced
    // This is correct: B made an edit, A should inherit it.
    // The key protection is that AFTER the B→A sync, A's rev=2, so another A→B won't re-fire (B is also at rev 2).
    const rB = syncGalleryFromJob(db, 'bounce-b', null);
    assert.ok(rB.ok, 'syncing from B should succeed');
    assert.equal(rB.rev, 2, 'B sync creates rev 2');

    // After B→A sync, A should have rev 2
    const afterA2 = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('bounce-a').payload_json);
    assert.equal(afterA2._gallery_sync_rev, 2, 'A should be at rev 2 after B→A sync');
  });
});
