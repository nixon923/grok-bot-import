/**
 * R81: per-image AI crop files, sibling sync copies crop files + tokens, heal, sidebar rail.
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
import { healGeneratedImages } from '../server/importv2/sharedFiles.js';
import { syncGalleryFromJob, applyGalleryToJob, applySnapshotToPayload } from '../server/importv2/sharedGallery.js';
import { deleteImportJob } from '../server/importv2/pipeline.js';

const COLOURS = [{ r: 220, g: 20, b: 20 }, { r: 20, g: 200, b: 30 }, { r: 20, g: 30, b: 220 }];
const TOKENS = ['aa11223344556677889900a1', 'bb11223344556677889900b2', 'cc11223344556677889900c3'];

function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r81-'));
  process.env.DATA_DIR = dataDir;
  const db = openDatabase({ dataDir });
  ensureImportV2Schema(db);
  fs.mkdirSync(path.join(dataDir, 'media'), { recursive: true });
  return { db, dataDir };
}
function insertJob(db, id, store, payload, url = 'https://example.com/p/1') {
  db.prepare(`INSERT OR REPLACE INTO intake_jobs (id, store_slug, source, url, url_key, lane, payload_json, created_at, updated_at)
    VALUES (?, ?, 'plugin', ?, ?, 'ready', ?, datetime('now'), datetime('now'))`).run(id, store, url, url, JSON.stringify(payload));
}
async function writeTokens(dataDir) {
  for (let i = 0; i < 3; i++) {
    const buf = await sharp({ create: { width: 120, height: 160, channels: 3, background: COLOURS[i] } }).jpeg().toBuffer();
    fs.writeFileSync(path.join(dataDir, 'media', `${TOKENS[i]}.jpg`), buf);
  }
}
const aiEntries = () => TOKENS.map((t, i) => ({ url: `/m/${t}`, type: 'generated', colour: ['Red', 'Green', 'Blue'][i] }));
const getPayload = (db, id) => JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id=?').get(id).payload_json);

async function post(db, dataDir, jobId, body) {
  const app = express();
  app.use(express.json());
  app.use('/api', createImportV2Router(db, { dataDir }));
  const server = app.listen(0);
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/v2/jobs/${jobId}/images`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  } finally { await new Promise((r) => server.close(r)); }
}
async function mean(file) {
  const { channels } = await sharp(file).stats();
  return channels.slice(0, 3).map((c) => c.mean);
}
const pipeFile = (dataDir, url) => {
  const m = String(url).split('?')[0].match(/\/m\/pipeline\/([^/]+)\/([^/]+)$/);
  return path.join(dataDir, 'pipeline-images', m[1], m[2]);
};
const BOX = { left: 0.1, top: 0.1, width: 0.8, height: 0.8 };

async function cropAll(db, dataDir, jobId) {
  const r = await post(db, dataDir, jobId, { action: 'crop_many', imageIds: TOKENS, shape: '3:4' });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
  return getPayload(db, jobId).generated_images;
}
async function jobWithCrops(db, dataDir, id, store, withSupplier) {
  await writeTokens(dataDir);
  const payload = { generated_images: aiEntries(), image_pipeline: { gallery: [], dropped: [], supplier_tray: [], shape: '3:4' } };
  if (withSupplier) {
    const dir = path.join(dataDir, 'pipeline-images', id);
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'sup1.jpg');
    fs.writeFileSync(f, await sharp({ create: { width: 90, height: 120, channels: 3, background: '#888' } }).jpeg().toBuffer());
    payload.image_pipeline.gallery = [{ id: 'sup1', file: f, filename: 'sup1.jpg', url: `/m/pipeline/${id}/sup1.jpg`, pipeline_url: `/m/pipeline/${id}/sup1.jpg`, type: 'product_clean' }];
  }
  insertJob(db, id, store, payload);
  return cropAll(db, dataDir, id);
}

describe('R81 bug 1: per-image AI crop files', () => {
  it('crop_many keeps each AI image its own file + colour; single crop leaves others alone', async () => {
    const { db, dataDir } = setup();
    const gen = await jobWithCrops(db, dataDir, 'A', 'adler-house', false);
    const names = gen.map((g) => g.filename);
    assert.equal(new Set(names).size, 3, `filenames: ${names}`);
    const files = gen.map((g) => pipeFile(dataDir, g.pipeline_url));
    assert.equal(new Set(files).size, 3);
    for (let i = 0; i < 3; i++) {
      const [r, g, b] = await mean(files[i]);
      const c = COLOURS[i];
      assert.ok(Math.abs(r - c.r) < 25 && Math.abs(g - c.g) < 25 && Math.abs(b - c.b) < 25, `img ${i} colour ${[r, g, b]}`);
    }
    const before = files.map((f) => fs.readFileSync(f));
    const one = await post(db, dataDir, 'A', { action: 'crop', imageId: TOKENS[1], cropBox: BOX, shape: '1:1' });
    assert.equal(one.status, 200);
    const after = getPayload(db, 'A').generated_images.map((g) => pipeFile(dataDir, g.pipeline_url));
    assert.deepEqual(after, files);
    assert.ok(before[0].equals(fs.readFileSync(files[0])));
    assert.ok(before[2].equals(fs.readFileSync(files[2])));
    // second crop_many on already-cropped entries
    const again = await cropAll(db, dataDir, 'A');
    assert.equal(new Set(again.map((g) => g.filename)).size, 3);
  });
});

async function assertSibling(db, dataDir, aGen, bId) {
  const bGen = getPayload(db, bId).generated_images;
  assert.equal(bGen.length, 3);
  for (let i = 0; i < 3; i++) {
    const e = bGen[i];
    assert.ok(e.url.startsWith(`/m/pipeline/${bId}/`), e.url);
    const bf = pipeFile(dataDir, e.url);
    assert.ok(fs.existsSync(bf), `missing ${bf}`);
    assert.ok(fs.readFileSync(bf).equals(fs.readFileSync(pipeFile(dataDir, aGen[i].pipeline_url))));
    const tok = e.source_url.split('?')[0].replace('/m/', '');
    assert.notEqual(tok, TOKENS[i]);
    assert.ok(fs.existsSync(path.join(dataDir, 'media', `${tok}.jpg`)));
  }
  return bGen;
}

describe('R81 bug 3: sibling sync owns AI crop files + tokens', () => {
  for (const withSupplier of [true, false]) {
    it(`A→B sync (supplier gallery: ${withSupplier}), survives push of A`, async () => {
      const { db, dataDir } = setup();
      const aGen = await jobWithCrops(db, dataDir, 'A', 'adler-house', withSupplier);
      insertJob(db, 'B', 'adler-bay', { image_pipeline: { gallery: [] } });
      assert.ok(applyGalleryToJob(db, 'A', 'B', dataDir).ok);
      const bGen = await assertSibling(db, dataDir, aGen, 'B');
      deleteImportJob(db, 'A', { dataDir });
      for (const e of bGen) {
        assert.ok(fs.existsSync(pipeFile(dataDir, e.url)));
        assert.ok(fs.existsSync(path.join(dataDir, 'media', `${e.source_url.replace('/m/', '')}.jpg`)));
      }
    });
  }

  it('snapshot path', async () => {
    const { db, dataDir } = setup();
    const aGen = await jobWithCrops(db, dataDir, 'A', 'adler-house', true);
    const snap = JSON.parse(JSON.stringify({ gallery: getPayload(db, 'A').image_pipeline.gallery, dropped: [], supplier_tray: [], generated_images: aGen }));
    assert.ok(syncGalleryFromJob(db, 'A', dataDir));
    const payload = { image_pipeline: {} };
    applySnapshotToPayload(payload, snap, 'C', dataDir);
    insertJob(db, 'C', 'adler-bay', payload);
    await assertSibling(db, dataDir, aGen, 'C');
  });
});

describe('R81: healGeneratedImages', () => {
  it('resets missing / shared crop files; healthy payload untouched', async () => {
    const { dataDir } = setup();
    await writeTokens(dataDir);
    const broken = () => ({ generated_images: TOKENS.map((t, i) => ({ url: `/m/pipeline/B/img-crop.jpg?v=${i}`, pipeline_url: `/m/pipeline/B/img-crop.jpg?v=${i}`, source_url: `/m/${t}`, filename: 'img-crop.jpg', crop_rev: i, type: 'generated' })) });
    const p = broken();
    assert.equal(healGeneratedImages(p, 'B', dataDir), true);
    p.generated_images.forEach((e, i) => { assert.equal(e.url, `/m/${TOKENS[i]}`); assert.equal(e.pipeline_url, undefined); });

    fs.mkdirSync(path.join(dataDir, 'pipeline-images', 'B'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'pipeline-images', 'B', 'img-crop.jpg'), 'x');
    const shared = broken();
    assert.equal(healGeneratedImages(shared, 'B', dataDir), true);
    assert.ok(shared.generated_images.every((e) => !e.pipeline_url));

    const ok = { generated_images: [{ url: '/m/pipeline/B/img-crop.jpg?v=1', pipeline_url: '/m/pipeline/B/img-crop.jpg?v=1', source_url: `/m/${TOKENS[0]}` }] };
    const snapshot = JSON.stringify(ok);
    assert.equal(healGeneratedImages(ok, 'B', dataDir), false);
    assert.equal(JSON.stringify(ok), snapshot);
  });
});

describe('R81 bug 2: sidebar', () => {
  const shell = fs.readFileSync(new URL('../src/Shell.jsx', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  it('no Bot API link, status stays', () => {
    assert.ok(!shell.includes('Bot API'));
    assert.ok(!shell.includes('href="/docs"'));
    assert.ok(shell.includes('sb-live'));
  });
  it('rail hides labels; mobile does not', () => {
    const start = css.indexOf('@media (min-width: 861px)', css.indexOf('/* rail */'));
    const rail = css.slice(start, css.indexOf('\n}\n', start));
    assert.match(rail, /nav-closed[^{}]*a\.sb-item[^{}]*\.sb-label[^{}]*\{\s*display:\s*none/);
    for (const k of ['.sb-ghead', '.sb-scope', '.sb-k']) assert.ok(rail.includes(k), k);
    const ms = css.indexOf('@media (max-width: 860px)');
    const mobile = css.slice(ms, css.indexOf('\n}\n', ms));
    assert.ok(!/\.sb-label[^{}]*\{[^}]*display:\s*none/.test(mobile));
  });
});
