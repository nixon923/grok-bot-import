/**
 * Round 3: learned renames, locked photo shape, review re-crop without a model call.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import express from 'express';
import sharp from 'sharp';
import { openDatabase } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import { createImportV2Router } from '../server/importv2/routes.js';
import { _test as pipelineTest } from '../server/importv2/pipeline.js';
import { applyLearnedRenames, learnedHeroPreference, recordLearnedDefault } from '../server/importv2/learnedDefaults.js';
import { orderAndCap } from '../server/importv2/imagePipeline2.js';
import { findBorderSeam, frameStats, measureDarkBox, smartCrop, trimForeignEdge } from '../server/importv2/imageCrop.js';

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-s3r3-'));
  const db = openDatabase({ dataDir: dir });
  ensureImportV2Schema(db);
  return { db, dir };
}

describe('learned defaults', () => {
  it('applies a variant rename and a repeated on-model hero preference', () => {
    const rows = [
      { kind: 'variant_rename', key: 'Glossy Black', value: 'Patent Black', count: 1 },
      { kind: 'photo_swap', key: 'hero', value: 'prefer on_model hero', count: 2 },
    ];
    const applied = applyLearnedRenames(['Glossy Black', 'Matte Black'], rows);
    assert.deepEqual(applied.colours, ['Patent Black', 'Matte Black']);
    assert.equal(applied.renames['Glossy Black'], 'Patent Black');
    assert.equal(applied.chips[0].label, 'learned');
    assert.equal(learnedHeroPreference(rows), 'on_model');
    assert.equal(learnedHeroPreference([{ ...rows[1], count: 1 }]), null);

    const images = [
      { id: 'clean', type: 'product_clean', view: 'front', hero_score: 9, full_product_visible: true },
      { id: 'worn', type: 'on_model', view: 'front', hero_score: 4, full_product_visible: true },
    ];
    const preferred = orderAndCap(images, new Map(), ['Patent Black'], { heroPreference: 'on_model' });
    assert.equal(preferred.gallery[0].id, 'worn');
    const plain = orderAndCap(images, new Map(), ['Patent Black']);
    assert.equal(plain.gallery[0].id, 'clean');
  });
});

describe('locked photo shape', () => {
  let db;
  let dir;
  before(() => { ({ db, dir } = freshDb()); });
  after(() => { try { db.close(); } catch {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

  it('a locked plugin shape beats a learned default', () => {
    recordLearnedDefault(db, {
      storeSlug: 'adler-house', category: 'shoes', kind: 'shape', key: 'default', value: '1:1',
    });
    recordLearnedDefault(db, {
      storeSlug: 'adler-house', category: 'shoes', kind: 'shape', key: 'default', value: '1:1',
    });
    const locked = pipelineTest.resolveShape(
      { settings: { shape: '2:3', shape_locked: true } },
      { category: 'shoes' },
      { store_slug: 'adler-house', default_aspect: '4:5' },
      db,
    );
    assert.equal(locked, '2:3');
    const learned = pipelineTest.resolveShape(
      { settings: { shape: '4:5', shape_locked: false } },
      { category: 'shoes' },
      { store_slug: 'adler-house', default_aspect: '4:5' },
      db,
    );
    assert.equal(learned, '1:1');
  });
});

describe('review card image actions', () => {
  let db;
  let dir;
  let server;
  let base;
  before(async () => {
    ({ db, dir } = freshDb());
    const app = express();
    app.use(express.json());
    app.use('/api', createImportV2Router(db, { dataDir: dir }));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    try { db.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  it('records shape then recrop_all; rename, hero and drop without a model', async () => {
    const file = path.join(dir, 'shoe.jpg');
    const buf = await sharp({
      create: { width: 900, height: 900, channels: 3, background: { r: 240, g: 240, b: 240 } },
    }).composite([{
      input: await sharp({ create: { width: 420, height: 280, channels: 3, background: { r: 20, g: 20, b: 20 } } }).jpeg().toBuffer(),
      top: 300, left: 240,
    }]).jpeg().toBuffer();
    fs.writeFileSync(file, buf);

    const payload = {
      stage1: { category: 'shoes' },
      _cleanedColours: ['Glossy Black', 'Matte Black'],
      image_pipeline: {
        shape: '4:5',
        gallery: [
          { id: 'a', type: 'product_clean', view: 'front', file, product_box: [0.2, 0.25, 0.55, 0.4] },
          { id: 'b', type: 'on_model', view: 'front', file, product_box: [0.2, 0.25, 0.55, 0.4] },
        ],
        dropped: [],
      },
    };
    db.prepare(`
      INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
      VALUES ('ij_s3r3', 'https://example.com/offer/1', 'k1', 'adler-house', 'plugin', 'processed', 'g1', 'ready', ?, datetime('now'), datetime('now'))
    `).run(JSON.stringify(payload));

    const shapeRes = await fetch(`${base}/api/v2/jobs/ij_s3r3/images`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'shape', shape: '1:1' }),
    });
    assert.equal(shapeRes.status, 200);
  const recropRes = await fetch(`${base}/api/v2/jobs/ij_s3r3/images`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'recrop_all' }),
    });
    assert.equal(recropRes.status, 200);
    const meta = await sharp(file).metadata();
    assert.equal(meta.width, 1080);
    assert.equal(meta.height, 1080);

    const heroRes = await fetch(`${base}/api/v2/jobs/ij_s3r3/images`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'hero', imageId: 'b' }),
    });
    assert.equal(heroRes.status, 200);
    const dropRes = await fetch(`${base}/api/v2/jobs/ij_s3r3/images`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'drop', imageId: 'a' }),
    });
    assert.equal(dropRes.status, 200);
    const renameRes = await fetch(`${base}/api/v2/jobs/ij_s3r3/images`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'rename_variant', before: 'Glossy Black', after: 'Patent Black' }),
    });
    assert.equal(renameRes.status, 200);

    const rows = db.prepare(`SELECT kind, key, value FROM learned_defaults WHERE store_slug='adler-house'`).all();
    assert.ok(rows.some((r) => r.kind === 'shape' && r.value === '1:1'));
    assert.ok(rows.some((r) => r.kind === 'photo_swap' && r.key === 'hero' && /on_model/.test(r.value)));
    assert.ok(rows.some((r) => r.kind === 'photo_drop_reason'));
    assert.ok(rows.some((r) => r.kind === 'variant_rename' && r.key === 'Glossy Black' && r.value === 'Patent Black'));

    const saved = JSON.parse(db.prepare(`SELECT payload_json FROM intake_jobs WHERE id='ij_s3r3'`).get().payload_json);
    assert.ok(saved.learned_chips.some((c) => c.label === 'learned' && c.to === 'Patent Black'));
    assert.equal(saved.image_pipeline.shape, '1:1');
  });
});

describe('panel crop guards', () => {
  it('rejects a second-image strip in the outer 8% and trims it off a panel', async () => {
    const shoe = await sharp({
      create: { width: 280, height: 360, channels: 3, background: { r: 15, g: 15, b: 15 } },
    }).png().toBuffer();
    const noise = Buffer.alloc(40 * 600 * 3);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 17) % 255;
    const noisy = await sharp(noise, { raw: { width: 40, height: 600, channels: 3 } }).png().toBuffer();
    const buf = await sharp({
      create: { width: 640, height: 600, channels: 3, background: { r: 245, g: 245, b: 245 } },
    }).composite([
      { input: shoe, left: 160, top: 120 },
      { input: noisy, left: 600, top: 0 },
    ]).jpeg().toBuffer();

    const grey = await sharp(buf).greyscale().raw().toBuffer({ resolveWithObject: true });
    const seam = findBorderSeam(grey.data, grey.info.width, grey.info.height);
    assert.equal(seam?.side, 'right');

    const trimmed = await trimForeignEdge(buf, sharp);
    const meta = await sharp(trimmed).metadata();
    assert.ok(meta.width < 610, `strip should be cut, width ${meta.width}`);
    const after = await frameStats(trimmed, sharp);
    assert.equal(after.seam, null);
  });

  it('drops a backdrop card when the shoe cannot fill 60% without exceeding 1.6×', async () => {
    const shoe = await sharp({
      create: { width: 180, height: 120, channels: 3, background: { r: 20, g: 20, b: 20 } },
    }).png().toBuffer();
    const card = await sharp({
      create: { width: 700, height: 480, channels: 3, background: { r: 250, g: 250, b: 250 } },
    }).composite([{ input: shoe, left: 260, top: 180 }]).png().toBuffer();
    const buf = await sharp({
      create: { width: 800, height: 560, channels: 3, background: { r: 232, g: 226, b: 214 } },
    }).composite([{ input: card, left: 50, top: 40 }]).jpeg().toBuffer();

    const dark = await measureDarkBox(buf, sharp);
    assert.ok(dark);
    assert.ok(Math.max(dark[2], dark[3]) < 0.4, 'the card is not the product');
    const { dropped } = await smartCrop(buf, sharp, {
      productBox: dark,
      type: 'product_clean',
      background: 'clean_white',
      targetWidth: 1080,
      targetHeight: 1080,
      fill: 0.68,
    });
    assert.equal(dropped, 'low_res_after_crop');
  });
});

describe('plugin photo shape', () => {
  it('sends settings.shape and shape_locked', () => {
    const code = fs.readFileSync(path.join('extension-brandr', 'agentPayload.js'), 'utf8');
    const context = {};
    context.global = context;
    vm.createContext(context);
    vm.runInContext(code, context);
    const payload = context.AgentPayload.buildV2DockPayload(
      { title: 'Loafer', images: [] },
      'https://detail.1688.com/offer/733419122555.html',
      '1688',
      { stores: ['adler-house'], shape: '1:1', shapeLocked: true },
    );
    assert.equal(payload.settings.shape, '1:1');
    assert.equal(payload.settings.shape_locked, true);
    const auto = context.AgentPayload.buildV2DockPayload(
      { title: 'Loafer', images: [] },
      'https://detail.1688.com/offer/733419122555.html',
      '1688',
      { stores: ['adler-house'] },
    );
    assert.equal(auto.settings.shape_locked, false);
  });
});
