/**
 * R20: one resolver for image references, so "Image not in pipeline gallery" never shows
 * for a photo that is in the gallery (or generated, tray, dropped lists).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import { createImportV2Router } from '../server/importv2/routes.js';
import { buildPanelImages } from '../server/importv2/panelImages.js';
import { imageOrderKeys } from '../server/importv2/galleryReorder.js';
import { findPipelineImage, resolveThumbnail } from '../server/importv2/pipelineImageRef.js';

const SUP = 'https://cbu01.alicdn.com/img/ibank/O1CN01abcDEF_1.jpg?x=1';
const TOKEN = 'b'.repeat(24);

function payload() {
  return {
    shopifyOptions: [{ name: 'Color', values: [{ name: 'Red' }, { name: 'Blue' }] }],
    generated_images: [{ id: TOKEN, url: `/m/${TOKEN}`, type: 'generated' }],
    image_pipeline: {
      gallery: [
        { id: 'img_1', filename: 'img_1.jpg', url: SUP, source_url: SUP, pipeline_url: '/m/pipeline/ij_r/img_1.jpg?v=5', type: 'product' },
        { id: 'img_2', filename: 'img_2.jpg', url: 'https://cbu01.alicdn.com/img/ibank/two.jpg', type: 'product' },
        { id: 'img_3', filename: 'img_3.jpg', url: 'https://cbu01.alicdn.com/img/ibank/three.jpg', type: 'product' },
      ],
      dropped: [{ id: 'img_9', url: 'https://cbu01.alicdn.com/img/ibank/nine.jpg', source_url: 'https://cbu01.alicdn.com/img/ibank/nine.jpg', file: 'C:/x/img_9.jpg', filename: 'img_9.jpg', type: 'product' }],
      supplier_tray: [{ id: 'img_7', url: 'https://cbu01.alicdn.com/img/ibank/seven.jpg', source_url: 'https://cbu01.alicdn.com/img/ibank/seven.jpg' }],
    },
  };
}

describe('findPipelineImage accepts every reference shape', () => {
  const p = payload();
  const shapes = {
    id: 'img_1',
    'filename with extension': 'img_1.jpg',
    'filename without extension': 'img_1',
    'pipeline url': '/m/pipeline/ij_r/img_1.jpg?v=5',
    'pipeline url without version': '/m/pipeline/ij_r/img_1.jpg',
    'supplier url': SUP,
    'supplier url without query': SUP.split('?')[0],
    'proxied supplier url': `/img?u=${encodeURIComponent(SUP)}`,
    'supplier key from another url': 'https://other.example.com/x/O1CN01abcDEF_1.png',
  };
  for (const [label, ref] of Object.entries(shapes)) {
    it(label, () => {
      const hit = findPipelineImage(p, ref);
      assert.equal(hit?.img?.id, 'img_1', label);
      assert.equal(hit.pool, 'gallery');
    });
  }

  it('finds a generated image by token, /m/ url, or filename', () => {
    assert.equal(findPipelineImage(p, TOKEN)?.pool, 'generated');
    assert.equal(findPipelineImage(p, `/m/${TOKEN}`)?.pool, 'generated');
  });

  it('finds tray and dropped images, and prefers the gallery', () => {
    assert.equal(findPipelineImage(p, 'img_7')?.pool, 'tray');
    assert.equal(findPipelineImage(p, 'img_9')?.pool, 'dropped');
    assert.equal(findPipelineImage(p, 'img_2')?.pool, 'gallery');
  });

  it('matches by legacy id and misses cleanly', () => {
    const q = payload();
    q.image_pipeline.gallery[1].legacy_id = 'old-2';
    assert.equal(findPipelineImage(q, 'old-2')?.img.id, 'img_2');
    assert.equal(findPipelineImage(q, 'nope'), null);
    assert.equal(findPipelineImage(q, ''), null);
  });

  it('does not match a tiny fragment by substring', () => {
    assert.equal(findPipelineImage(payload(), 'im'), null);
  });
});

describe('resolveThumbnail', () => {
  it('returns the servable pipeline url for a gallery image', () => {
    const q = payload();
    const out = resolveThumbnail(q, q.image_pipeline.gallery, 'img_1', 'ij_r');
    assert.equal(out.url, '/m/pipeline/ij_r/img_1.jpg?v=5');
  });

  it('brings a tray or dropped image into the gallery so the chip is allowed', () => {
    const q = payload();
    const gallery = q.image_pipeline.gallery;
    const fromTray = resolveThumbnail(q, gallery, 'img_7', 'ij_r');
    assert.ok(fromTray.url.startsWith('https://'));
    assert.ok(gallery.some((g) => g.id === 'img_7'));
    const fromDropped = resolveThumbnail(q, gallery, 'img_9', 'ij_r');
    assert.ok(fromDropped);
    assert.ok(gallery.some((g) => g.id === 'img_9' && g.file === 'C:/x/img_9.jpg'));
    assert.equal(q.image_pipeline.dropped.length, 0);
  });
});

describe('image actions use the resolver', () => {
  let dir; let db; let server; let base;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r20res-'));
    db = openDatabase({ dataDir: dir });
    ensureImportV2Schema(db);
    db.prepare(`
      INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
      VALUES ('ij_r', 'https://detail.1688.com/offer/1.html', 'res', 'adler-house', 'plugin', 'processed', 'g', 'ready', ?, datetime('now'), datetime('now'))
    `).run(JSON.stringify(payload()));
    const app = express();
    app.use(express.json());
    app.use('/api', createImportV2Router(db, { dataDir: dir }));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    try { db?.close(); } catch { /* closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function post(body) {
    const res = await fetch(`${base}/api/v2/jobs/ij_r/images`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }
  const load = () => JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('ij_r').payload_json);

  it('set_variant_image works with a filename, a url, a generated token and a tray image', async () => {
    for (const [colour, imageId] of [['Red', 'img_2.jpg'], ['Blue', 'https://cbu01.alicdn.com/img/ibank/three.jpg'], ['Red', `/m/${TOKEN}`], ['Blue', 'img_7']]) {
      const res = await post({ action: 'set_variant_image', colour, imageId });
      assert.equal(res.status, 200, `${colour} <- ${imageId}: ${JSON.stringify(res.body)}`);
    }
    const saved = load();
    assert.ok(saved.image_pipeline.gallery.some((g) => g.id === 'img_7'), 'tray image moved into gallery');
  });

  it('set_variant_image still 404s for an image that does not exist', async () => {
    const res = await post({ action: 'set_variant_image', colour: 'Red', imageId: 'ghost' });
    assert.equal(res.status, 404);
  });

  it('add_option_value accepts a filename without extension', async () => {
    const res = await post({ action: 'add_option_value', option: 'Color', name: 'Green', imageId: 'img_3' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  });

  it('keep restores a dropped image with its file, and hero moves any image first', async () => {
    const kept = await post({ action: 'keep', imageId: 'img_9' });
    assert.equal(kept.status, 200);
    const restored = load().image_pipeline.gallery.find((g) => g.id === 'img_9');
    assert.equal(restored?.file, 'C:/x/img_9.jpg');
    assert.equal(restored?.filename, 'img_9.jpg');
    assert.ok(!load().image_pipeline.dropped.some((d) => d.id === 'img_9'));

    const hero = await post({ action: 'hero', imageId: 'img_3.jpg' });
    assert.equal(hero.status, 200);
    assert.equal(imageOrderKeys(buildPanelImages(load(), 'ij_r'))[0], 'img_3');

    // A generated photo can be the hero too, and the order is what the desk shows.
    const hero2 = await post({ action: 'hero', imageId: TOKEN });
    assert.equal(hero2.status, 200);
    assert.equal(imageOrderKeys(buildPanelImages(load(), 'ij_r'))[0], TOKEN);
  });
});
