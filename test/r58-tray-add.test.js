/** R58: "more from supplier" add-to-gallery works end to end for every tray row shape. */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import sharp from 'sharp';
import { openDatabase } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import { createImportV2Router } from '../server/importv2/routes.js';
import { buildPanelImages } from '../server/importv2/panelImages.js';
import { imageOrderKeys } from '../server/importv2/galleryReorder.js';

const RAW = 'https://cbu01.alicdn.com/img/ibank/O1CN01tray_!!1.jpg';
const RAW2 = 'https://cbu01.alicdn.com/img/ibank/O1CN01tray2_!!1.jpg';

describe('add_from_tray end to end', () => {
  let dir, db, server, base, realFetch, jpg;
  before(async () => {
    jpg = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#888' } }).jpeg().toBuffer();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r58tray-'));
    process.env.DATA_DIR = dir;
    db = openDatabase({ dataDir: dir });
    ensureImportV2Schema(db);
    fs.mkdirSync(path.join(dir, 'pipeline-images', 'ij_t'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'pipeline-images', 'ij_t', 'moved.jpg'), jpg);
    const payload = {
      image_pipeline: {
        shape: '1:1',
        image_order: ['g1'],
        gallery: [{ id: 'g1', url: 'https://cbu01.alicdn.com/img/g1.jpg', pipeline_url: '/m/pipeline/ij_t/g1.jpg', filename: 'g1.jpg', type: 'product_clean' }],
        supplier_tray: [
          { id: 't_raw', url: RAW, source_url: RAW, reason: 'capped' },
          { id: 't_proxy', url: `/img?u=${encodeURIComponent(RAW2)}`, source_url: RAW2, reason: 'capped' },
          { id: 't_moved', url: '/m/pipeline/ij_t/moved.jpg', source_url: '/m/pipeline/ij_t/moved.jpg', reason: 'finish_quality' },
        ],
      },
    };
    db.prepare(`INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
      VALUES ('ij_t', 'https://detail.1688.com/offer/1.html', 'tray', 'adler-house', 'plugin', 'processed', 'g', 'check', ?, datetime('now'), datetime('now'))`).run(JSON.stringify(payload));
    const app = express();
    app.use(express.json());
    app.use('/api', createImportV2Router(db, { dataDir: dir }));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
    realFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes('alicdn.com')) return new Response(jpg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      return realFetch(url, opts);
    };
  });
  after(async () => {
    globalThis.fetch = realFetch;
    if (server) await new Promise((resolve) => server.close(resolve));
    try { db?.close(); } catch { /* closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function post(body) {
    const res = await realFetch(`${base}/api/v2/jobs/ij_t/images`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  }
  for (const [id, sourceUrl] of [['t_raw', RAW], ['t_proxy', RAW2], ['t_moved', '/m/pipeline/ij_t/moved.jpg']]) {
    it(`adds ${id} to the gallery, shows it in the panel, and removes it from the tray`, async () => {
      const r = await post({ action: 'add_from_tray', imageId: id, sourceUrl });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const row = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('ij_t').payload_json);
      assert.ok(row.image_pipeline.gallery.some((g) => g.id === id));
      assert.ok(!row.image_pipeline.supplier_tray.some((t) => t.id === id));
      assert.ok(imageOrderKeys(buildPanelImages(row, 'ij_t')).includes(id), 'panel lists the new image');
    });
  }
});

describe('add_from_tray failure is reported, not silent', () => {
  it('the desk shows the server error text when a tray add fails', () => {
    const jsx = fs.readFileSync(new URL('../src/importv2/ImportsPage.jsx', import.meta.url), 'utf8');
    assert.match(jsx, /setTrayError\(err\?\.message/);
    assert.match(jsx, /Could not add photo:/);
  });
});
