/**
 * R47: image edits on older Review listings must show immediately.
 * The Review list is capped at 50, so a refetch of "the newest 50" used to
 * miss the open job and leave the panel stale until a full reload.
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
import { listV2Jobs } from '../server/importv2/pipeline.js';

let db, dir, server, base;

function insertJob(id, { created, payload, store = 'adler-house', lane = 'check', url_key = 'offer:r47', group_id = 'ig_r47' } = {}) {
  const stamp = created || new Date().toISOString();
  db.prepare(`
    INSERT INTO intake_jobs
      (id, url, url_key, store_slug, source, stage, group_id, lane, shopify_product_id, payload_json, created_at, updated_at)
    VALUES (?, 'https://detail.1688.com/offer/r47.html', ?, ?, 'plugin', 'processed', ?, ?, '', ?, ?, ?)
  `).run(id, url_key, store, group_id, lane, JSON.stringify(payload || {
    image_pipeline: {
      gallery: [
        { id: 'img-a', url: 'https://img.example/a.jpg', type: 'product' },
        { id: 'img-b', url: 'https://img.example/b.jpg', type: 'detail' },
      ],
      dropped: [],
    },
  }), stamp, stamp);
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r47-'));
  db = openDatabase({ dataDir: dir });
  ensureImportV2Schema(db);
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

describe('R47 GET /api/v2/imports/:id is not limited to the first 50', () => {
  it('returns an older job that is outside listV2Jobs(..., { limit: 50 })', async () => {
    const now = Date.now();
    for (let i = 0; i < 55; i += 1) {
      insertJob(`ij_r47_new_${i}`, {
        created: new Date(now - i * 1000).toISOString(),
        url_key: `offer:new${i}`,
        group_id: `ig_new_${i}`,
        payload: { image_pipeline: { gallery: [{ id: `n${i}`, url: `https://img.example/${i}.jpg` }] } },
      });
    }
    insertJob('ij_r47_old', {
      created: new Date(now - 86_400_000).toISOString(),
      url_key: 'offer:old',
      group_id: 'ig_old',
      payload: { image_pipeline: { gallery: [{ id: 'old-hero', url: 'https://img.example/old.jpg' }] } },
    });

    const listed = listV2Jobs(db, { limit: 50 }).map((j) => j.id);
    assert.equal(listed.length, 50);
    assert.ok(!listed.includes('ij_r47_old'), 'the older job must sit outside the default 50');

    const res = await fetch(`${base}/api/v2/imports/ij_r47_old`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.job.id, 'ij_r47_old');
    const payload = JSON.parse(body.job.payload_json);
    assert.equal(payload.image_pipeline.gallery[0].id, 'old-hero');
  });
});

describe('R47 image drop returns the updated payload immediately', () => {
  it('POST drop removes the image and includes payload in the response', async () => {
    insertJob('ij_r47_drop', { url_key: 'offer:drop', group_id: 'ig_drop' });
    const t0 = Date.now();
    const res = await fetch(`${base}/api/v2/jobs/ij_r47_drop/images`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'drop', imageId: 'img-a' }),
    });
    const ms = Date.now() - t0;
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.ok);
    assert.ok(body.payload, 'response must include payload so the UI can update without a list refetch');
    assert.equal(body.payload.image_pipeline.gallery.length, 1);
    assert.equal(body.payload.image_pipeline.gallery[0].id, 'img-b');
    assert.equal(body.gallery.length, 1);
    assert.ok(ms < 1500, `drop should not wait on sibling file-sync, took ${ms}ms`);
  });

  it('drop on a job with an unpushed sibling still returns immediately; sibling catches up shortly after', async () => {
    insertJob('ij_r47_a', {
      store: 'adler-house',
      url_key: 'offer:sibsync',
      group_id: 'ig_sibsync',
      payload: {
        offer_id: 'sibsync',
        image_pipeline: {
          gallery: [
            { id: 'keep-me', url: 'https://img.example/keep.jpg' },
            { id: 'drop-me', url: 'https://img.example/drop.jpg' },
          ],
          dropped: [],
        },
      },
    });
    insertJob('ij_r47_b', {
      store: 'adler-bay',
      url_key: 'offer:sibsync',
      group_id: 'ig_sibsync',
      payload: {
        offer_id: 'sibsync',
        image_pipeline: {
          gallery: [
            { id: 'keep-me', url: 'https://img.example/keep.jpg' },
            { id: 'drop-me', url: 'https://img.example/drop.jpg' },
          ],
          dropped: [],
        },
      },
    });
    const t0 = Date.now();
    const res = await fetch(`${base}/api/v2/jobs/ij_r47_a/images`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'drop', imageId: 'drop-me' }),
    });
    const ms = Date.now() - t0;
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.payload.image_pipeline.gallery.map((g) => g.id), ['keep-me']);
    assert.ok(ms < 1500, `response was blocked on sibling sync (${ms}ms)`);

    // Sibling sync is deferred; wait briefly for it.
    const deadline = Date.now() + 2000;
    let sibGallery;
    while (Date.now() < deadline) {
      const sib = JSON.parse(db.prepare("SELECT payload_json FROM intake_jobs WHERE id='ij_r47_b'").get().payload_json);
      sibGallery = (sib.image_pipeline?.gallery || []).map((g) => g.id);
      if (sibGallery.length === 1 && sibGallery[0] === 'keep-me') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.deepEqual(sibGallery, ['keep-me']);
  });
});
