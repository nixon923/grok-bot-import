/** R83: every crop is cut from the untouched original. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { writeReviewCrop, renderFractionCrop } from '../server/importv2/manualCrop.js';

async function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r83-'));
  process.env.DATA_DIR = dataDir;
  fs.mkdirSync(path.join(dataDir, 'media'), { recursive: true });
  const dir = path.join(dataDir, 'pipeline-images', 'j1');
  fs.mkdirSync(dir, { recursive: true });
  const raw = Buffer.alloc(200 * 300 * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 7) % 256;
  const orig = await sharp(raw, { raw: { width: 200, height: 300, channels: 3 } }).jpeg().toBuffer();
  return { dataDir, dir, orig };
}
const merge = (img, w) => ({ ...img, ...w.image });
const A = { left: 0, top: 0, width: 0.5, height: 0.5 * (200 / 300) * (4 / 3) };
const B = { left: 0.3, top: 0.2, width: 0.6, height: 0.6 * (200 / 300) * (4 / 3) };

describe('R83 recrop from original', () => {
  it('gallery image: second crop equals direct crop of original, original untouched', async () => {
    const { dir, orig } = await setup();
    const file = path.join(dir, 'sup0.jpg');
    fs.writeFileSync(file, orig);
    const origFetch = globalThis.fetch;
    globalThis.fetch = () => { throw new Error('no fetch'); };
    try {
      let img = { id: 'sup0', file, filename: 'sup0.jpg', url: 'https://cdn.x/a.jpg', source_url: 'https://cdn.x/a.jpg', pipeline_url: '/m/pipeline/j1/sup0.jpg' };
      const j = { id: 'j1' };
      let w = await writeReviewCrop(j, img, A, '3:4'); assert.ok(!w.error, w.error);
      img = merge(img, w);
      assert.match(img.filename, /-crop\.jpg$/); assert.notEqual(img.file, file);
      assert.equal(img.orig_file, file);
      w = await writeReviewCrop(j, img, B, '3:4'); assert.ok(!w.error, w.error);
      img = merge(img, w);
      assert.equal(img.orig_file, file);
      assert.ok(fs.readFileSync(file).equals(orig));
      const direct = (await renderFractionCrop(orig, B, '3:4')).buf;
      const got = fs.readFileSync(img.file);
      assert.ok(got.equals(direct));
      // repeat with same box: identical
      w = await writeReviewCrop(j, img, B, '3:4');
      assert.ok(fs.readFileSync(w.image.file).equals(direct));
      assert.match(w.image.filename, /sup0-crop\.jpg$/);
    } finally { globalThis.fetch = origFetch; }
  });

  it('AI image (/m/token): repeat crops are identical', async () => {
    const { dataDir, orig } = await setup();
    const token = 'ab11223344556677889900ab';
    fs.writeFileSync(path.join(dataDir, 'media', `${token}.jpg`), orig);
    let img = { url: `/m/${token}`, type: 'generated' };
    const direct = (await renderFractionCrop(orig, B, '3:4')).buf;
    for (let i = 0; i < 3; i++) {
      const w = await writeReviewCrop({ id: 'j1' }, img, B, '3:4'); assert.ok(!w.error, w.error);
      img = { ...img, ...w.image, url: w.image.pipeline_url, source_url: img.source_url || `/m/${token}` };
      assert.ok(fs.readFileSync(img.file).equals(direct));
    }
  });

  it('legacy damaged image with crop_box and no orig_file loads remote source', async () => {
    const { dir, orig } = await setup();
    const file = path.join(dir, 'old.jpg');
    fs.writeFileSync(file, Buffer.from('cropped-junk'));
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(orig);
    try {
      const img = { id: 'old', file, filename: 'old.jpg', source_url: 'https://cdn.x/o.jpg', pipeline_url: '/m/pipeline/j1/old.jpg', crop_box: A };
      const w = await writeReviewCrop({ id: 'j1' }, img, B, '3:4');
      assert.ok(!w.error, w.error);
      assert.ok(fs.readFileSync(w.image.file).equals((await renderFractionCrop(orig, B, '3:4')).buf));
    } finally { globalThis.fetch = origFetch; }
  });
});
