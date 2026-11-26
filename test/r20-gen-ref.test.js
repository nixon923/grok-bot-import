/**
 * R20: each colour is generated from its OWN supplier photo (the plugin's colour thumbnail),
 * not from the first image for every colour.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import { colourReference, generateV2Images } from '../server/importv2/imageGen.js';

const A = 'https://cbu01.alicdn.com/img/ibank/O1CNaaaaaaa1.jpg';
const B = 'https://cbu01.alicdn.com/img/ibank/O1CNbbbbbbb2.jpg';
const C = 'https://cbu01.alicdn.com/img/ibank/O1CNccccccc3.jpg';

function payload3() {
  return {
    images: [{ url: A }, { url: B }, { url: C }],
    shopifyOptions: [
      { name: 'Color', values: [
        { name: 'Red', imageUrl: A },
        { name: 'Blue', imageUrl: B },
        { name: 'Green', imageUrl: C },
      ] },
    ],
    image_pipeline: { gallery: [] },
  };
}

describe('colourReference', () => {
  it('uses the plugin colour thumbnail for each colour', () => {
    const p = payload3();
    assert.deepEqual(colourReference(p, 'Red', A).reference, { url: A });
    assert.deepEqual(colourReference(p, 'Blue', A).reference, { url: B });
    assert.deepEqual(colourReference(p, 'Green', A).reference, { url: C });
    assert.equal(colourReference(p, 'Blue', A).source, 'colour_pick');
  });

  it('follows a colour rename', () => {
    const p = payload3();
    p._colourRenames = { Blue: 'Navy' };
    assert.deepEqual(colourReference(p, 'Navy', A).reference, { url: B });
  });

  it('uses a gallery photo tagged with the colour when there is no explicit pick', () => {
    const p = payload3();
    p.shopifyOptions = [{ name: 'Color', values: [{ name: 'Red' }, { name: 'Blue' }] }];
    p.image_pipeline.gallery = [{ id: 'g2', url: B, source_url: B, colour: 'Blue' }];
    const hit = colourReference(p, 'Blue', A);
    assert.deepEqual(hit.reference, { url: B });
    assert.equal(hit.source, 'colour_tag');
  });

  it('reads a local file when the supplier image has no https url', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-ref-'));
    const file = path.join(dir, 'blue.jpg');
    fs.writeFileSync(file, Buffer.from([1, 2, 3, 4]));
    const p = payload3();
    p.shopifyOptions = [{ name: 'Color', values: [{ name: 'Blue', imageUrl: 'blue-id' }] }];
    p.image_pipeline.gallery = [{ id: 'blue-id', url: '/m/pipeline/J/blue.jpg', file, filename: 'blue.jpg' }];
    const { reference, source } = colourReference(p, 'Blue', A);
    assert.equal(source, 'colour_pick');
    assert.deepEqual([...reference.bytes], [1, 2, 3, 4]);
    assert.equal(reference.mime, 'image/jpeg');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('falls back to the first image only when nothing is known for the colour', () => {
    const p = payload3();
    const hit = colourReference(p, 'Purple', A);
    assert.equal(hit.source, 'hero');
    assert.deepEqual(hit.reference, { url: A });
  });
});

describe('generateV2Images sends a different reference per colour', () => {
  let dir;
  let db;
  const realFetch = globalThis.fetch;
  const sent = [];

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-genref-'));
    process.env.DATA_DIR = dir;
    db = openDatabase({ dataDir: dir });
    ensureImportV2Schema(db);
    const sharp = (await import('sharp')).default;
    const jpeg = await sharp({ create: { width: 64, height: 80, channels: 3, background: '#aa3333' } }).jpeg().toBuffer();
    globalThis.fetch = async (input, init = {}) => {
      const url = String(input);
      if (url.includes('/api/v1/jobs/createTask')) {
        sent.push(JSON.parse(init.body).input.image_input[0] || null);
        return new Response(JSON.stringify({ code: 200, data: { taskId: `t${sent.length}` } }), { status: 200 });
      }
      if (url.includes('/api/v1/jobs/recordInfo')) {
        return new Response(JSON.stringify({ code: 200, data: { state: 'success', resultJson: JSON.stringify({ resultUrls: ['https://files.example.com/out.jpg'] }) } }), { status: 200 });
      }
      return new Response(jpeg, { status: 200 });
    };
  });

  after(() => {
    globalThis.fetch = realFetch;
    delete process.env.DATA_DIR;
    try { db.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('3 colours -> 3 different references', async () => {
    const kiePool = { call: async (fn) => fn('test-key') };
    const result = await generateV2Images({
      db,
      stage1: { category: 'women-dresses' },
      payload: payload3(),
      kiePool,
      storeRules: {},
      storeSlug: 'adler-house',
    });
    assert.deepEqual(result.errors, []);
    assert.equal(result.images.length, 3);
    assert.deepEqual(sent, [A, B, C]);
    assert.deepEqual(result.images.map((i) => i.reference_source), ['colour_pick', 'colour_pick', 'colour_pick']);
  });
});
