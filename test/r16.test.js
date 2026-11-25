/**
 * Round 16: sharp is defined for the image pipeline, legacy variant images
 * are planned for upload, and raw 1688 URLs stay same-origin.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import sharp from 'sharp';
import { openDatabase } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import { createImportV2Router } from '../server/importv2/routes.js';
import { createApp } from '../server/app.js';
import { requeueSharpFailures } from '../server/importv2/pipeline.js';
import { planVariantMedia } from '../server/importv2/colourMatch.js';
import { displayImageUrl, supplierHostAllowed, cropImageSrc } from '../server/importv2/imageProxy.js';

function serverModules(dir) {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) out.push(...serverModules(full));
    else if (name.endsWith('.js') && name !== 'index.js') out.push(full);
  }
  return out;
}

describe('sharp failure is retryable', () => {
  it('loads every server module', async () => {
    const root = path.join(path.dirname(new URL(import.meta.url).pathname), '../server');
    const files = serverModules(root);
    assert.ok(files.length > 10);
    for (const file of files) {
      await import(pathToFileURL(file).href);
    }
  });

  it('requeues a job whose error is sharp is not defined', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE intake_jobs (
      id TEXT, stage TEXT, lane TEXT, flags_json TEXT, shopify_push_error TEXT, updated_at TEXT
    )`);
    db.prepare('INSERT INTO intake_jobs (id, stage, lane, flags_json, shopify_push_error) VALUES (?, ?, ?, ?, ?)')
      .run('ij_sharp', 'processed', 'check', JSON.stringify([{ message: 'sharp is not defined' }]), '');
    assert.deepEqual(requeueSharpFailures(db), ['ij_sharp']);
    const row = db.prepare('SELECT stage, lane, flags_json FROM intake_jobs WHERE id = ?').get('ij_sharp');
    assert.equal(row.stage, 'queued');
    assert.equal(row.lane, '');
    assert.equal(row.flags_json, '[]');
  });
});

describe('legacy variant images and the image proxy', () => {
  it('uploads a legacy id when it shares a supplier source, and skips a missing one', () => {
    const payload = {
      shopifyOptions: [{
        name: 'Color',
        values: [
          { value: 'Black', imageUrl: 'legacy-sku-9' },
          { value: 'Red', imageUrl: 'missing-id' },
        ],
      }],
      image_pipeline: {
        gallery: [{
          id: 'legacy-sku-9',
          source_url: 'https://cbu01.alicdn.com/img/O1CN01LEGACY.jpg',
          pipeline_url: '/m/pipeline/j/black.jpg',
          file: '/tmp/black.jpg',
        }],
      },
    };
    const fresh = planVariantMedia(payload, []);
    assert.equal(fresh[0].colour, 'Black');
    assert.equal(fresh[0].upload, true);
    assert.match(fresh[0].sourceKey, /O1CN01LEGACY/);
    assert.equal(fresh[1].skip, true);
    const again = planVariantMedia(payload, [{ sourceKey: fresh[0].sourceKey, mediaId: 'gid://shopify/MediaImage/9', colour: '' }]);
    assert.equal(again[0].upload, false);
    assert.equal(again[0].mediaId, 'gid://shopify/MediaImage/9');
  });

  it('rejects hosts outside 1688/alicdn and keeps our own images same-origin', () => {
    assert.equal(supplierHostAllowed('https://cbu01.alicdn.com/img/a.jpg'), true);
    assert.equal(supplierHostAllowed('https://detail.1688.com/offer/1.html'), true);
    assert.equal(supplierHostAllowed('https://evil.example/a.jpg'), false);
    assert.equal(displayImageUrl('https://cbu01.alicdn.com/img/a.jpg'), '/img?u=' + encodeURIComponent('https://cbu01.alicdn.com/img/a.jpg'));
    assert.equal(displayImageUrl('/m/pipeline/j/a.jpg'), '/m/pipeline/j/a.jpg');
    assert.equal(displayImageUrl('https://evil.example/a.jpg'), 'https://evil.example/a.jpg');
    assert.equal(cropImageSrc({
      source_url: 'https://cbu01.alicdn.com/img/a.jpg',
      pipeline_url: '/m/pipeline/j/a.jpg',
    }, 'j'), '/m/pipeline/j/a.jpg');
    assert.match(cropImageSrc({ url: 'https://cbu01.alicdn.com/img/a.jpg' }, 'j'), /^\/img\?u=/);
  });

  it('rejects a non-allowlisted host on GET /img', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r16img-'));
    const previous = process.env.DATA_DIR;
    process.env.DATA_DIR = dir;
    const db = openDatabase({ dataDir: dir });
    ensureImportV2Schema(db);
    const app = createApp(db);
    const server = app.listen(0);
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const blocked = await fetch(`${base}/img?u=${encodeURIComponent('https://evil.example/a.jpg')}`);
      assert.equal(blocked.status, 400);
      const own = await fetch(`${base}/img?u=${encodeURIComponent('https://cbu01.alicdn.com/not-a-real-file.jpg')}`);
      assert.notEqual(own.status, 400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      try { db.close(); } catch { /* closed */ }
      if (previous == null) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('crop all uses sharp', () => {
  let dir, db, server, base, token, previousData;

  before(async () => {
    previousData = process.env.DATA_DIR;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r16crop-'));
    process.env.DATA_DIR = dir;
    token = randomBytes(16).toString('hex');
    const jpeg = await sharp({
      create: { width: 200, height: 300, channels: 3, background: { r: 20, g: 40, b: 80 } },
    }).jpeg().toBuffer();
    fs.mkdirSync(path.join(dir, 'media'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'media', `${token}.jpg`), jpeg);
    db = openDatabase({ dataDir: dir });
    ensureImportV2Schema(db);
    db.prepare(`
      INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
      VALUES ('ij_r16', 'https://detail.1688.com/offer/1.html', 'r16', 'adler-house', 'plugin', 'processed', 'g', 'ready', ?, datetime('now'), datetime('now'))
    `).run(JSON.stringify({
      generated_images: [{ url: `/m/${token}`, id: token, type: 'generated' }],
      image_pipeline: { shape: '1:1', gallery: [], dropped: [], supplier_tray: [] },
    }));
    const app = express();
    app.use(express.json());
    app.use('/api', createImportV2Router(db, { dataDir: dir }));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (previousData == null) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousData;
    if (server) await new Promise((resolve) => server.close(resolve));
    try { db?.close(); } catch { /* closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('crops every selected image', async () => {
    const res = await fetch(`${base}/api/v2/jobs/ij_r16/images`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'crop_many', imageIds: [token], shape: '4:5' }),
    });
    const body = await res.json();
    assert.equal(res.status, 200, body.error || '');
    assert.equal(body.cropped.length, 1);
    assert.match(body.cropped[0].url, /\/m\/pipeline\/ij_r16\//);
  });
});
