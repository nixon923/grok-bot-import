/**
 * R53 — Bug 1: Background tag does nothing
 *         Bug 2: Thumbnails missing on second listing of the same source
 */
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { seedImageLibrary, getLibraryCategory } from '../server/promptLibrary.js';
import {
  resolvePromptWithFallback,
  pathFallbackChain,
} from '../server/importv2/imageGen.js';
import { scenesHandler } from '../server/importv2/routes.js';
import { planVariantMedia } from '../server/importv2/colourMatch.js';
import {
  applyGalleryToJob,
  loadSourceGallerySnapshot,
  syncGalleryFromJob,
} from '../server/importv2/sharedGallery.js';
import { applyGeneratedVariantThumbs } from '../server/importv2/pipeline.js';

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r53-'));
  const db = openDatabase({ dataDir: dir });
  seedImageLibrary(db);
  return { db, dir };
}

function insertJob(db, { id, url_key = '', url = 'https://detail.1688.com/offer/99.html', store_slug, group_id = '', lane = 'check', payload = {} }) {
  const stamp = new Date().toISOString();
  db.prepare(`
    INSERT INTO intake_jobs
      (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'plugin', 'processed', ?, ?, ?, ?, ?)
  `).run(id, url, url_key, store_slug, group_id, lane, JSON.stringify(payload), stamp, stamp);
}

function insertGroup(db, { id, images_json = '[]', generated_images_json = '[]' }) {
  const stamp = new Date().toISOString();
  db.prepare(`
    INSERT INTO import_groups (id, source, source_url, offer_id, settings_json, images_json, generated_images_json, created_at, updated_at)
    VALUES (?, 'plugin', '', '', '{}', ?, ?, ?, ?)
  `).run(id, images_json, generated_images_json, stamp, stamp);
}

function galleryEntry(jobId, name) {
  return {
    id: name,
    url: `https://cdn.example.com/${name}.jpg`,
    source_url: `https://cdn.example.com/${name}.jpg`,
    pipeline_url: `/m/pipeline/${jobId}/${name}.jpg`,
    filename: `${name}.jpg`,
    type: 'product_clean',
    view: 'product',
    hero_score: 3,
  };
}

function generatedEntry(colour, jobId) {
  return { url: `/m/pipeline/${jobId}/gen-${colour}.jpg`, type: 'generated', colour };
}

// ═════════════════════════════════════════════════════════════════════════════
// BUG 1 — Background tag
// ═════════════════════════════════════════════════════════════════════════════

describe('resolvePromptWithFallback — backgroundName threading', () => {
  it('passes chosen scene name through; prompt contains the scene body', () => {
    const { db } = makeDb();
    const result = resolvePromptWithFallback(db, 'women-dresses', null, '4:5', 'Cafe');
    assert.ok(result?.ok, 'should resolve ok');
    assert.ok(result.prompt.includes('café') || result.prompt.toLowerCase().includes('cafe'),
      `prompt should contain scene body for Cafe scene; got: ${result.prompt.slice(0, 120)}`);
    assert.equal(result.background, 'Cafe');
  });

  it('empty backgroundName keeps first-scene behaviour', () => {
    const { db } = makeDb();
    const result = resolvePromptWithFallback(db, 'women-dresses', null, '4:5', null);
    assert.ok(result?.ok);
    // first scene for WOMEN>CLOTHING is 'Fall Blur'
    assert.equal(result.background, 'Fall Blur');
  });

  it('unknown backgroundName falls back to first scene without throwing', () => {
    const { db } = makeDb();
    let result;
    assert.doesNotThrow(() => {
      result = resolvePromptWithFallback(db, 'women-dresses', null, '4:5', 'NoSuchScene');
    });
    assert.ok(result?.ok, 'should still resolve');
    // falls back to first scene
    assert.equal(result.background, 'Fall Blur');
  });

  it('backgroundName is not hardcoded null — the function signature accepts it', () => {
    // Verifies the fix is in place: calling with explicit name should differ from null.
    const { db } = makeDb();
    const withNull = resolvePromptWithFallback(db, 'women-dresses', null, '4:5', null);
    const withName = resolvePromptWithFallback(db, 'women-dresses', null, '4:5', 'Cafe');
    assert.notEqual(withNull?.background, withName?.background,
      'Different background names should produce different background selections');
  });
});

// ── scenesHandler — parent-path fallback ─────────────────────────────────────

describe('pathFallbackChain', () => {
  it('WOMEN>BOTTOMS → includes WOMEN>CLOTHING', () => {
    const chain = pathFallbackChain('WOMEN>BOTTOMS');
    assert.ok(chain.includes('WOMEN>CLOTHING'),
      `chain for WOMEN>BOTTOMS should include WOMEN>CLOTHING; got ${JSON.stringify(chain)}`);
  });

  it('WOMEN>CLOTHING → only itself (has own scenes)', () => {
    const chain = pathFallbackChain('WOMEN>CLOTHING');
    assert.equal(chain[0], 'WOMEN>CLOTHING');
    // Chain starting from WOMEN>CLOTHING has only WOMEN>CLOTHING
    assert.equal(chain.length, 1);
  });

  it('unknown path returns array with just that path', () => {
    const chain = pathFallbackChain('TOTALLY>UNKNOWN');
    assert.deepEqual(chain, ['TOTALLY>UNKNOWN']);
  });

  it('WOMEN>BAGS>SHOULDER → chain includes WOMEN>CLOTHING as final fallback', () => {
    const chain = pathFallbackChain('WOMEN>BAGS>SHOULDER');
    assert.ok(chain.includes('WOMEN>CLOTHING'),
      `expected WOMEN>CLOTHING in chain; got ${JSON.stringify(chain)}`);
  });
});

describe('scenesHandler — parent-path fallback', () => {
  it('WOMEN>BOTTOMS returns WOMEN>CLOTHING scenes when BOTTOMS has none', () => {
    const { db } = makeDb();
    const handler = scenesHandler(db);
    // WOMEN>BOTTOMS has no backgrounds in seed data → should return WOMEN>CLOTHING backgrounds
    const womensClothingCat = getLibraryCategory(db, 'WOMEN>CLOTHING');
    const expectedNames = womensClothingCat.backgrounds.map((b) => b.name);
    assert.ok(expectedNames.length > 0, 'WOMEN>CLOTHING must have backgrounds in seed');

    let responseJson;
    handler(
      { query: { path: 'WOMEN>BOTTOMS' } },
      { json: (data) => { responseJson = data; } },
    );
    assert.ok(Array.isArray(responseJson?.scenes));
    assert.ok(responseJson.scenes.length > 0,
      'WOMEN>BOTTOMS should return parent scenes from WOMEN>CLOTHING');
    assert.deepEqual(
      responseJson.scenes.map((s) => s.name),
      expectedNames,
      'returned scenes should match WOMEN>CLOTHING backgrounds',
    );
  });

  it('a path with its own scenes returns only its own scenes', () => {
    const { db } = makeDb();
    const handler = scenesHandler(db);
    let responseJson;
    handler(
      { query: { path: 'WOMEN>CLOTHING' } },
      { json: (data) => { responseJson = data; } },
    );
    assert.ok(responseJson.scenes.length > 0);
    // Should be the WOMEN>CLOTHING backgrounds, not any parent's
    const cat = getLibraryCategory(db, 'WOMEN>CLOTHING');
    assert.equal(responseJson.scenes.length, cat.backgrounds.length);
  });

  it('a totally unknown path returns empty scenes array', () => {
    const { db } = makeDb();
    const handler = scenesHandler(db);
    let responseJson;
    handler(
      { query: { path: 'TOTALLY>UNKNOWN' } },
      { json: (data) => { responseJson = data; } },
    );
    assert.deepEqual(responseJson, { scenes: [] });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// BUG 2 — Thumbnails on second listing
// ═════════════════════════════════════════════════════════════════════════════

describe('generated_images_json column exists on import_groups', () => {
  it('SELECT * on import_groups includes generated_images_json', () => {
    const { db } = makeDb();
    const stamp = new Date().toISOString();
    db.prepare(`
      INSERT INTO import_groups (id, source, source_url, offer_id, settings_json, images_json, created_at, updated_at)
      VALUES ('ig_test', 'plugin', '', '', '{}', '[]', ?, ?)
    `).run(stamp, stamp);
    const row = db.prepare('SELECT * FROM import_groups WHERE id = ?').get('ig_test');
    assert.ok('generated_images_json' in row,
      'generated_images_json column should exist on import_groups after migration');
    assert.equal(row.generated_images_json, '[]');
  });
});

describe('applyGeneratedVariantThumbs + group inheritance', () => {
  it('applying generated images onto a payload sets colour imageUrl on shopifyOptions', () => {
    const payload = {
      shopifyOptions: [
        { name: 'Color', values: [
          { name: 'Red', value: 'Red' },
          { name: 'Blue', value: 'Blue' },
        ] },
      ],
      _cleanedColours: ['Red', 'Blue'],
      _colourRenames: {},
    };
    const generated = [
      { url: '/m/abc', type: 'generated', colour: 'Red' },
      { url: '/m/def', type: 'generated', colour: 'Blue' },
    ];
    applyGeneratedVariantThumbs(payload, generated);
    const colourOpt = payload.shopifyOptions[0];
    assert.equal(colourOpt.values.find((v) => v.name === 'Red')?.imageUrl, '/m/abc');
    assert.equal(colourOpt.values.find((v) => v.name === 'Blue')?.imageUrl, '/m/def');
  });
});

describe('syncGalleryFromJob — snapshot written after first processing', () => {
  it('snapshot is written and can be loaded by a later job for the same offer', () => {
    const { db, dir } = makeDb();

    const pipeline = {
      gallery: [galleryEntry('job1', 'img1'), galleryEntry('job1', 'img2')],
      dropped: [],
      supplier_tray: [],
      variantImages: { Red: '/m/pipeline/job1/img1.jpg' },
    };
    const payload = {
      offer_id: '99001',
      shopifyOptions: [
        { name: 'Color', values: [
          { name: 'Red', value: 'Red', imageUrl: '/m/pipeline/job1/img1.jpg' },
        ] },
      ],
      image_pipeline: pipeline,
      generated_images: [generatedEntry('Red', 'job1')],
    };

    insertJob(db, {
      id: 'job1', url_key: 'offer:99001', store_slug: 'adler-house', group_id: 'ig1', payload,
    });

    // Simulate what processV2Job does at the end (R53 fix)
    syncGalleryFromJob(db, 'job1', dir);

    // Later job for same offer in a different group
    const fakeJob2 = { url: '', url_key: 'offer:99001', payload_json: '{}' };
    const snapshot = loadSourceGallerySnapshot(db, fakeJob2);
    assert.ok(snapshot, 'snapshot should exist after syncGalleryFromJob');
    assert.equal(snapshot.gallery.length, 2, 'snapshot should have 2 gallery images');
    assert.ok(Array.isArray(snapshot.generated_images) && snapshot.generated_images.length > 0,
      'snapshot should include generated_images');
  });
});

describe('two jobs in one group — second job inherits colour thumbs from first', () => {
  it('second job gets gallery count, generated_images and colour imageUrl from group row', () => {
    const { db, dir } = makeDb();

    const gallery = [galleryEntry('job_a', 'img1'), galleryEntry('job_a', 'img2')];
    const generated = [
      { url: '/m/gen-red', type: 'generated', colour: 'Red' },
      { url: '/m/gen-blue', type: 'generated', colour: 'Blue' },
    ];

    // Simulate group row written by first job (R53: separate columns)
    insertGroup(db, {
      id: 'ig_duo',
      images_json: JSON.stringify(gallery),
      generated_images_json: JSON.stringify(generated),
    });

    // Second job starts with fresh payload (like after a process restart — no oncePerGroup cache)
    const payload2 = {
      offer_id: '99002',
      shopifyOptions: [
        { name: 'Color', values: [
          { name: 'Red', value: 'Red' },
          { name: 'Blue', value: 'Blue' },
        ] },
      ],
      _cleanedColours: ['Red', 'Blue'],
      _colourRenames: {},
    };
    insertJob(db, {
      id: 'job_b', url_key: 'offer:99002', store_slug: 'adler-bay', group_id: 'ig_duo', payload: payload2,
    });

    // Simulate the pipeline's group read + applyGeneratedVariantThumbs
    const group = db.prepare('SELECT * FROM import_groups WHERE id = ?').get('ig_duo');
    let groupGenerated = [];
    try { groupGenerated = JSON.parse(group.generated_images_json || '[]'); } catch {}
    const rawGroupImages = JSON.parse(group.images_json || '[]');

    // imageResult that the second job would build
    const imageResult = { gallery: rawGroupImages, generated: groupGenerated, flags: [], reused: true };

    // Apply to payload2
    applyGeneratedVariantThumbs(payload2, groupGenerated);
    payload2.generated_images = groupGenerated;
    payload2.image_pipeline = imageResult;

    // Assertions
    assert.equal(payload2.image_pipeline.gallery.length, 2, 'gallery should have 2 images');
    assert.equal(payload2.generated_images.length, 2, 'generated_images should have 2 entries');
    const colourOpt = payload2.shopifyOptions[0];
    assert.equal(
      colourOpt.values.find((v) => v.name === 'Red')?.imageUrl,
      '/m/gen-red',
      'Red colour imageUrl should be set from inherited generated',
    );
    assert.equal(
      colourOpt.values.find((v) => v.name === 'Blue')?.imageUrl,
      '/m/gen-blue',
      'Blue colour imageUrl should be set from inherited generated',
    );
  });

  it('legacy mixed images_json (generated items mixed in) is split correctly', () => {
    const { db } = makeDb();

    const galleryItem = galleryEntry('job_x', 'img1');
    const generatedItem = { url: '/m/gen-red', type: 'generated', colour: 'Red' };
    // Legacy: mixed array stored in images_json
    const mixed = [generatedItem, galleryItem];

    insertGroup(db, { id: 'ig_legacy', images_json: JSON.stringify(mixed) });

    const group = db.prepare('SELECT * FROM import_groups WHERE id = ?').get('ig_legacy');
    let groupGenerated = [];
    try { groupGenerated = JSON.parse(group.generated_images_json || '[]'); } catch {}
    const rawGroupImages = JSON.parse(group.images_json || '[]');

    // Legacy path: split
    let gallery = rawGroupImages;
    if (!groupGenerated.length && rawGroupImages.some((img) => img.type === 'generated')) {
      gallery = rawGroupImages.filter((img) => img.type !== 'generated');
      groupGenerated = rawGroupImages.filter((img) => img.type === 'generated');
    }

    assert.equal(gallery.length, 1, 'gallery should only contain the non-generated item');
    assert.equal(groupGenerated.length, 1, 'generated should contain the generated item');
    assert.equal(gallery[0].id, 'img1');
    assert.equal(groupGenerated[0].colour, 'Red');
  });
});

describe('planVariantMedia — sibling/dest job still plans uploads for each colour', () => {
  it('no skip:true when second job has colour imageUrl set from inherited generated', () => {
    // After inheriting generated images, planVariantMedia should still plan an upload
    // (the colour has an imageUrl pointing at a /m/... URL that needs to be uploaded to Shopify).
    const payload = {
      shopifyOptions: [
        { name: 'Color', values: [
          { name: 'Red', value: 'Red', imageUrl: '/m/gen-red' },
          { name: 'Blue', value: 'Blue', imageUrl: '/m/gen-blue' },
        ] },
      ],
      image_pipeline: {
        variantImages: { Red: '/m/gen-red', Blue: '/m/gen-blue' },
        gallery: [],
      },
      generated_images: [
        { url: '/m/gen-red', type: 'generated', colour: 'Red' },
        { url: '/m/gen-blue', type: 'generated', colour: 'Blue' },
      ],
    };

    const plans = planVariantMedia(payload, []);
    assert.ok(plans.length > 0, 'should produce plans');
    for (const plan of plans) {
      assert.ok(!plan.skip, `plan for ${plan.colour} should not be skip:true`);
      assert.ok(plan.upload, `plan for ${plan.colour} should have upload:true`);
    }
  });
});

describe('applyGalleryToJob — clone dest gets gallery + generated from source', () => {
  it('dest job gets image_pipeline and generated_images from source job', () => {
    const { db, dir } = makeDb();

    const redEntry = galleryEntry('src_job', 'red.jpg');
    const blueEntry = galleryEntry('src_job', 'blue.jpg');

    // Write fake files
    fs.mkdirSync(path.join(dir, 'pipeline-images', 'src_job'), { recursive: true });
    fs.writeFileSync(redEntry.file = path.join(dir, 'pipeline-images', 'src_job', 'red.jpg'), 'red-bytes');
    fs.writeFileSync(blueEntry.file = path.join(dir, 'pipeline-images', 'src_job', 'blue.jpg'), 'blue-bytes');

    const srcPayload = {
      offer_id: '77001',
      shopifyOptions: [
        { name: 'Color', values: [
          { name: 'Red', value: 'Red', imageUrl: '/m/pipeline/src_job/red.jpg' },
        ] },
      ],
      image_pipeline: {
        gallery: [redEntry, blueEntry],
        dropped: [],
        supplier_tray: [],
        variantImages: { Red: '/m/pipeline/src_job/red.jpg' },
      },
      generated_images: [{ url: '/m/gen-red', type: 'generated', colour: 'Red' }],
    };
    insertJob(db, {
      id: 'src_job', url_key: 'offer:77001', store_slug: 'adler-house', payload: srcPayload,
    });

    const dstPayload = {
      offer_id: '77001',
      shopifyOptions: [{ name: 'Color', values: [{ name: 'Red', value: 'Red' }] }],
    };
    insertJob(db, {
      id: 'dst_job', url_key: 'offer:77001', store_slug: 'adler-bay', payload: dstPayload,
    });

    const result = applyGalleryToJob(db, 'src_job', 'dst_job', dir);
    assert.ok(result.ok, 'applyGalleryToJob should return ok');

    const dstRow = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('dst_job');
    const dstFinal = JSON.parse(dstRow.payload_json);

    assert.ok(Array.isArray(dstFinal.image_pipeline?.gallery) && dstFinal.image_pipeline.gallery.length > 0,
      'dest job should have gallery');
    assert.ok(Array.isArray(dstFinal.generated_images) && dstFinal.generated_images.length > 0,
      'dest job should have generated_images');
    // Pipeline URLs should be rewritten to dst_job
    for (const img of dstFinal.image_pipeline.gallery) {
      const url = img.pipeline_url || img.url || '';
      if (url.includes('/m/pipeline/')) {
        assert.ok(url.includes('/m/pipeline/dst_job/'),
          `gallery URL should reference dst_job folder, got: ${url}`);
      }
    }
  });
});
