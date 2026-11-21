/**
 * FIX_S5 Part 2.1 — 1688 crop editor acceptance tests.
 */
import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { openDatabase } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import { createApp } from '../server/app.js';

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's5crop-'));
  const db = openDatabase({ dataDir: dir });
  ensureImportV2Schema(db);
  return { db, dir };
}

describe('s5 crop editor', () => {
  let app, server, base, dataDir, db;
  let imgServer, imgBase, testJpeg;

  before(async () => {
    // Create a 200x300 test JPEG to serve as "original source image"
    testJpeg = await sharp({
      create: { width: 200, height: 300, channels: 3, background: '#ff8800' },
    }).jpeg().toBuffer();

    // Start a tiny HTTP server to serve the original image (simulates 1688 CDN)
    imgServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      res.end(testJpeg);
    });
    await new Promise((r) => imgServer.listen(0, '127.0.0.1', r));
    imgBase = `http://127.0.0.1:${imgServer.address().port}`;

    // Set up the app
    const fresh = freshDb();
    db = fresh.db;
    dataDir = fresh.dir;
    process.env.DATA_DIR = dataDir;
    app = createApp(db);
    await new Promise((r) => { server = app.listen(0, r); });
    base = `http://127.0.0.1:${server.address().port}`;

    // Insert a test job with source='plugin' and an image_pipeline
    const jobId = 'ij_crop_test';
    const stamp = new Date().toISOString();
    const payload = {
      image_pipeline: {
        shape: '4:5',
        gallery: [
          { id: 'img_0', url: `${imgBase}/original.jpg`, filename: 'crop-test-1.jpg', pipeline_url: `/m/pipeline/${jobId}/crop-test-1.jpg`, type: 'product_clean' },
        ],
        dropped: [
          { id: 'img_1', url: `${imgBase}/dropped.jpg`, reason: 'manual_drop' },
        ],
      },
    };
    db.prepare(`INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      jobId, 'https://detail.1688.com/offer/123.html', '1688:123', 'adler-house', 'plugin', 'ready',
      JSON.stringify(payload), stamp, stamp,
    );

    // Insert a non-plugin job for negative test
    db.prepare(`INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      'ij_spy_test', 'https://competitor.com/p/1', 'spy:1', 'adler-house', 'spy', 'ready',
      JSON.stringify({ image_pipeline: { shape: '1:1', gallery: [{ id: 'img_s0', url: `${imgBase}/spy.jpg` }], dropped: [] } }),
      stamp, stamp,
    );
  });

  after(() => {
    server?.close();
    imgServer?.close();
    delete process.env.DATA_DIR;
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  });

  describe('POST /api/v2/jobs/:id/images action=crop', () => {
    it('re-crops a gallery image to the given crop box', async () => {
      const res = await fetch(`${base}/api/v2/jobs/ij_crop_test/images`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'crop',
          imageId: 'img_0',
          cropBox: { left: 0.1, top: 0.1, width: 0.6, height: 0.6 },
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(body.ok);

      // Verify file was written
      const jobDir = path.join(dataDir, 'pipeline-images', 'ij_crop_test');
      const files = fs.readdirSync(jobDir);
      assert.ok(files.length > 0, 'Expected at least one cropped file');

      // Verify it's a valid JPEG with correct aspect (4:5 → 1080×1350)
      const filePath = path.join(jobDir, files[0]);
      const meta = await sharp(filePath).metadata();
      assert.equal(meta.format, 'jpeg');
      assert.equal(meta.width, 1080);
      assert.equal(meta.height, 1350);
    });

    it('updates the gallery entry with crop_box and pipeline_url', async () => {
      const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get('ij_crop_test');
      const payload = JSON.parse(job.payload_json);
      const img = payload.image_pipeline.gallery[0];
      assert.ok(img.crop_box, 'Expected crop_box to be set');
      assert.ok(img.pipeline_url.includes('/m/pipeline/ij_crop_test/'), 'Expected updated pipeline_url');
    });

    it('rejects missing cropBox fields', async () => {
      const res = await fetch(`${base}/api/v2/jobs/ij_crop_test/images`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'crop', imageId: 'img_0', cropBox: { left: 0 } }),
      });
      assert.equal(res.status, 400);
    });

    it('rejects out-of-bounds cropBox', async () => {
      const res = await fetch(`${base}/api/v2/jobs/ij_crop_test/images`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'crop', imageId: 'img_0', cropBox: { left: 0.5, top: 0.5, width: 0.8, height: 0.8 } }),
      });
      assert.equal(res.status, 400);
    });

    it('rejects unknown imageId', async () => {
      const res = await fetch(`${base}/api/v2/jobs/ij_crop_test/images`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'crop', imageId: 'img_999', cropBox: { left: 0, top: 0, width: 0.5, height: 0.5 } }),
      });
      assert.equal(res.status, 404);
    });

    it('rejects crop on non-plugin (spy) jobs', async () => {
      const res = await fetch(`${base}/api/v2/jobs/ij_spy_test/images`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'crop',
          imageId: 'img_s0',
          cropBox: { left: 0, top: 0, width: 0.5, height: 0.5 },
        }),
      });
      assert.equal(res.status, 400);
    });

    it('can crop a dropped image too', async () => {
      const res = await fetch(`${base}/api/v2/jobs/ij_crop_test/images`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'crop',
          imageId: 'img_1',
          cropBox: { left: 0, top: 0, width: 1, height: 1 },
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(body.ok);
    });
  });
});
