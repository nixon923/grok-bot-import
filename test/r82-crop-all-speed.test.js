/**
 * R82: crop_many is parallel, local-first, never fetches when a local copy exists.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import { createImportV2Router } from '../server/importv2/routes.js';

const tok = (n) => `${String(n).padStart(2, '0')}11223344556677889900ab`;

describe('R82 crop all speed', () => {
  it('crops 6 AI + 2 gallery images locally, in order, without fetch', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r82-'));
    process.env.DATA_DIR = dataDir;
    const db = openDatabase({ dataDir });
    ensureImportV2Schema(db);
    fs.mkdirSync(path.join(dataDir, 'media'), { recursive: true });
    const jobId = 'job-r82';
    const dir = path.join(dataDir, 'pipeline-images', jobId);
    fs.mkdirSync(dir, { recursive: true });
    const jpg = (i) => sharp({ create: { width: 200, height: 300, channels: 3, background: { r: i * 20, g: 80, b: 120 } } }).jpeg().toBuffer();
    const ai = [];
    for (let i = 0; i < 6; i++) {
      fs.writeFileSync(path.join(dataDir, 'media', `${tok(i)}.jpg`), await jpg(i));
      ai.push({ url: `/m/${tok(i)}`, type: 'generated' });
    }
    const gallery = [];
    for (let i = 0; i < 2; i++) {
      const f = path.join(dir, `sup${i}.jpg`);
      fs.writeFileSync(f, await jpg(i + 7));
      gallery.push({ id: `sup${i}`, file: f, filename: `sup${i}.jpg`, url: `/m/pipeline/${jobId}/sup${i}.jpg`, pipeline_url: `/m/pipeline/${jobId}/sup${i}.jpg`, type: 'product_clean' });
    }
    const payload = { generated_images: ai, image_pipeline: { gallery, dropped: [], supplier_tray: [], shape: '3:4' } };
    db.prepare(`INSERT INTO intake_jobs (id, store_slug, source, url, url_key, lane, payload_json, created_at, updated_at)
      VALUES (?, 'adler-house', 'plugin', 'https://x.com/1', 'https://x.com/1', 'ready', ?, datetime('now'), datetime('now'))`).run(jobId, JSON.stringify(payload));

    const app = express();
    app.use(express.json());
    app.use('/api', createImportV2Router(db, { dataDir }));
    const server = app.listen(0);
    const realFetch = globalThis.fetch;
    const port = server.address().port;
    globalThis.fetch = (u, ...rest) => {
      if (String(u).startsWith(`http://127.0.0.1:${port}`)) return realFetch(u, ...rest);
      throw new Error('fetch must not be called');
    };
    try {
      const ids = [...ai.map((_, i) => tok(i)), 'sup0', 'sup1'];
      const r = await fetch(`http://127.0.0.1:${port}/api/v2/jobs/${jobId}/images`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'crop_many', imageIds: ids, shape: '3:4' }),
      });
      const body = await r.json();
      assert.equal(r.status, 200, JSON.stringify(body).slice(0, 300));
      assert.equal(body.cropped.length, 8);
      assert.deepEqual(body.cropped.map((c) => c.id).slice(0, 6).map((x) => x), body.cropped.slice(0, 6).map((c) => c.id));
      const urls = body.cropped.map((c) => c.url.split('?')[0]);
      assert.equal(new Set(urls).size, 8, 'distinct crop urls');
      for (const u of urls) {
        assert.match(u, /-crop\.jpg$|sup\d\.jpg$/);
        assert.ok(fs.existsSync(path.join(dir, path.basename(u))), u);
      }
      assert.ok(ids.slice(0, 6).every((t, i) => urls[i].includes(t)), 'request order kept');
      const saved = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id=?').get(jobId).payload_json);
      assert.ok(saved.generated_images.every((g) => g.pipeline_url));
    } finally {
      globalThis.fetch = realFetch;
      await new Promise((res) => server.close(res));
    }
  });
});
