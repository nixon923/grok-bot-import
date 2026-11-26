/**
 * R20: manual gallery order is saved, rebuilt the same way on the desk and in the
 * Shopify push, and drag helpers handle first / last / gaps.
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
import { _test as pushTest } from '../server/importv2/shopifyPush.js';
import {
  applyImageOrder, commitImageOrder, imageOrderKeys, moveKeyToIndex, nearestSlotIndex, stableImageKey,
} from '../server/importv2/galleryReorder.js';

const TOKEN = 'a'.repeat(32);

function payloadWith(order) {
  return {
    generated_images: [{ url: `/m/${TOKEN}`, type: 'generated' }],
    image_pipeline: {
      shape: '1:1',
      ...(order ? { image_order: order } : {}),
      gallery: [
        { id: 'img_1', url: 'https://cbu01.alicdn.com/a.jpg', pipeline_url: '/m/pipeline/j1/a.jpg', filename: 'a.jpg', type: 'product_clean', view: 'product', hero_score: 4 },
        { id: 'img_2', url: 'https://cbu01.alicdn.com/b.jpg', pipeline_url: '/m/pipeline/j1/b.jpg', filename: 'b.jpg', type: 'on_model', view: 'on_model', hero_score: 5 },
        { id: 'img_3', url: 'https://cbu01.alicdn.com/c.jpg', pipeline_url: '/m/pipeline/j1/c.jpg', filename: 'c.jpg', type: 'detail', view: 'na', hero_score: 2 },
      ],
    },
  };
}

describe('applyImageOrder', () => {
  const imgs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  it('is a permutation: new images go last, stale keys are ignored', () => {
    assert.deepEqual(applyImageOrder(imgs, ['c', 'zzz', 'a']).map((i) => i.id), ['c', 'a', 'b']);
    assert.deepEqual(applyImageOrder(imgs, []).map((i) => i.id), ['a', 'b', 'c']);
    assert.deepEqual(applyImageOrder(imgs, ['b', 'b', 'a', 'c']).map((i) => i.id), ['b', 'a', 'c']);
  });
  it('keys ignore the crop cache token on url-only images', () => {
    assert.equal(stableImageKey({ url: '/m/pipeline/j/x.jpg?v=123' }), '/m/pipeline/j/x.jpg');
  });
});

describe('the panel list honours the saved order', () => {
  it('without an order the default sort still applies (generated first)', () => {
    const keys = imageOrderKeys(buildPanelImages(payloadWith(null), 'j1'));
    assert.equal(keys[0], TOKEN);
  });

  it('a saved order wins, including moving the generated image last and a supplier image first', () => {
    const order = ['img_3', 'img_1', TOKEN, 'img_2'];
    const keys = imageOrderKeys(buildPanelImages(payloadWith(order), 'j1'));
    assert.deepEqual(keys, order);
  });

  it('an image added later lands at the end instead of reshuffling the rest', () => {
    const payload = payloadWith(['img_2', 'img_1', 'img_3', TOKEN]);
    payload.image_pipeline.gallery.push({ id: 'img_9', url: 'https://cbu01.alicdn.com/z.jpg', pipeline_url: '/m/pipeline/j1/z.jpg', filename: 'z.jpg', type: 'on_model', view: 'on_model', hero_score: 5 });
    const keys = imageOrderKeys(buildPanelImages(payload, 'j1'));
    assert.deepEqual(keys, ['img_2', 'img_1', 'img_3', TOKEN, 'img_9']);
  });

  it('the Shopify upload queue follows the same order the desk shows', () => {
    const payload = payloadWith(['img_3', TOKEN, 'img_1', 'img_2']);
    const queue = pushTest.buildReviewMediaQueue(payload, 'j1');
    const panel = buildPanelImages(payload, 'j1');
    assert.equal(queue.length, panel.length);
    assert.match(queue[0].filename, /^c\.jpg$/);
    assert.equal(queue[1].trackId, TOKEN);
  });
});

describe('commitImageOrder', () => {
  it('saves the keys and reorders the gallery array to match', () => {
    const pipeline = payloadWith(null).image_pipeline;
    const keys = commitImageOrder(pipeline, ['img_3', TOKEN, 'img_3', 'img_1']);
    assert.deepEqual(keys, ['img_3', TOKEN, 'img_1']);
    assert.deepEqual(pipeline.image_order, keys);
    assert.deepEqual(pipeline.gallery.map((g) => g.id), ['img_3', 'img_1', 'img_2']);
  });
});

describe('drag helpers', () => {
  const keys = ['a', 'b', 'c', 'd'];
  it('moves to first and last', () => {
    assert.deepEqual(moveKeyToIndex(keys, 'd', 0), ['d', 'a', 'b', 'c']);
    assert.deepEqual(moveKeyToIndex(keys, 'a', 3), ['b', 'c', 'd', 'a']);
    assert.deepEqual(moveKeyToIndex(keys, 'b', 2), ['a', 'c', 'b', 'd']);
    assert.equal(moveKeyToIndex(keys, 'b', 1), null);
    assert.equal(moveKeyToIndex(keys, 'nope', 1), null);
  });

  const rects = [0, 1, 2, 3].map((i) => ({ left: i * 100, top: 0, width: 90, height: 90 }));
  it('picks the tile under the pointer, the nearest one in a gap, and the ends beyond the grid', () => {
    assert.equal(nearestSlotIndex(rects, 150, 40), 1);
    assert.equal(nearestSlotIndex(rects, 95, 40), 0);
    assert.equal(nearestSlotIndex(rects, 105, 40), 1);
    assert.equal(nearestSlotIndex(rects, -500, -500), 0);
    assert.equal(nearestSlotIndex(rects, 9000, 400), 3);
    assert.equal(nearestSlotIndex([], 1, 1), -1);
  });
});

describe('reorder endpoint', () => {
  let dir, db, server, base;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r20order-'));
    db = openDatabase({ dataDir: dir });
    ensureImportV2Schema(db);
    db.prepare(`
      INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
      VALUES ('ij_order', 'https://detail.1688.com/offer/1.html', 'order', 'adler-house', 'plugin', 'processed', 'g', 'ready', ?, datetime('now'), datetime('now'))
    `).run(JSON.stringify(payloadWith(null)));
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
    const res = await fetch(`${base}/api/v2/jobs/ij_order/images`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }
  function panel() {
    const row = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('ij_order');
    return imageOrderKeys(buildPanelImages(JSON.parse(row.payload_json), 'ij_order'));
  }

  it('saves a drag that moves a supplier image above the generated one, and it sticks', async () => {
    const first = await post({ action: 'reorder', order: ['img_3', 'img_2', 'img_1', TOKEN] });
    assert.equal(first.status, 200);
    assert.deepEqual(panel(), ['img_3', 'img_2', 'img_1', TOKEN]);
    // Moving the last image to the front also works and later reads are stable.
    const second = await post({ action: 'reorder', order: [TOKEN, 'img_3', 'img_2', 'img_1'] });
    assert.equal(second.status, 200);
    assert.deepEqual(panel(), [TOKEN, 'img_3', 'img_2', 'img_1']);
    assert.deepEqual(panel(), [TOKEN, 'img_3', 'img_2', 'img_1']);
  });
});
