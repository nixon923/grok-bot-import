/**
 * R20: pushing one store's job must never take the pictures away from the other store's
 * job for the same product (grey/broken supplier images on the second store).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import { deleteImportJob, finalizePushedImportJob } from '../server/importv2/pipeline.js';
import { adoptPipelineFiles, liveReferences, referencesInText, unreferencedTokens } from '../server/importv2/sharedFiles.js';
import { imageFallbackUrl } from '../server/importv2/imageProxy.js';

const TOKEN = 'c'.repeat(24);
const SUP = 'https://cbu01.alicdn.com/img/ibank/x.jpg';

let dir; let db;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r20shared-'));
  db = openDatabase({ dataDir: dir });
  ensureImportV2Schema(db);
});
after(() => {
  try { db.close(); } catch { /* closed */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

function put(jobId, name, body = name) {
  const d = path.join(dir, 'pipeline-images', jobId);
  fs.mkdirSync(d, { recursive: true });
  const file = path.join(d, name);
  fs.writeFileSync(file, body);
  return file;
}
function entry(jobId, name, file) {
  return { id: name.replace('.jpg', ''), url: SUP, source_url: SUP, file, filename: name, pipeline_url: `/m/pipeline/${jobId}/${name}`, type: 'product' };
}
function insert(id, store, pipeline, extra = {}) {
  db.prepare(`
    INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
    VALUES (?, 'https://example.com', ?, ?, 'plugin', 'processed', 'ig_shared', 'ready', ?, datetime('now'), datetime('now'))
  `).run(id, `k-${id}`, store, JSON.stringify({ image_pipeline: pipeline, ...extra }));
}

describe('reference scanning', () => {
  it('finds pipeline files and tokens in escaped payload text', () => {
    const file = 'C:\\data\\pipeline-images\\ij_a\\one.jpg';
    const text = JSON.stringify({ file, u: '/m/pipeline/ij_b/two.jpg?v=3', g: `/m/${TOKEN}` });
    const refs = referencesInText(text);
    assert.ok(refs.files.get('ij_a').has('one.jpg'));
    assert.ok(refs.files.get('ij_b').has('two.jpg'));
    assert.ok(refs.tokens.has(TOKEN));
  });
});

describe('deleting one store job keeps files another job uses', () => {
  it('finalizing A leaves B\'s pictures on disk, and the last job cleans up', () => {
    const shared = put('ij_A', 'one.jpg');
    const alone = put('ij_A', 'only-a.jpg');
    // B still points into A's folder (it never made its own copy).
    insert('ij_A', 'adler-house', { gallery: [entry('ij_A', 'one.jpg', shared), entry('ij_A', 'only-a.jpg', alone)] });
    insert('ij_B', 'adler-bay', { gallery: [entry('ij_A', 'one.jpg', shared)] });

    assert.ok(finalizePushedImportJob(db, 'ij_A', 'gid://shopify/Product/1', { dataDir: dir }));
    assert.ok(fs.existsSync(shared), 'B still needs this picture');
    assert.ok(!fs.existsSync(alone), 'only A used this one, so it is cleaned up');

    assert.ok(deleteImportJob(db, 'ij_B', { dataDir: dir }));
    assert.ok(!fs.existsSync(path.join(dir, 'pipeline-images', 'ij_A')), 'nobody left, folder removed');
  });

  it('a job nobody else references is removed completely', () => {
    const f = put('ij_C', 'c.jpg');
    insert('ij_C', 'adler-house', { gallery: [entry('ij_C', 'c.jpg', f)] });
    deleteImportJob(db, 'ij_C', { dataDir: dir });
    assert.ok(!fs.existsSync(path.join(dir, 'pipeline-images', 'ij_C')));
  });

  it('keeps generated /m/ photos that another job still shows', () => {
    insert('ij_G1', 'adler-house', {}, { generated_images: [{ url: `/m/${TOKEN}` }] });
    insert('ij_G2', 'adler-bay', {}, { generated_images: [{ url: `/m/${TOKEN}` }] });
    assert.deepEqual(unreferencedTokens(db, 'ij_G1', [TOKEN]), []);
    deleteImportJob(db, 'ij_G2', { dataDir: dir });
    assert.deepEqual(unreferencedTokens(db, 'ij_G1', [TOKEN]), [TOKEN]);
    deleteImportJob(db, 'ij_G1', { dataDir: dir });
  });

  it('liveReferences lists only files in the named job folder', () => {
    const f = put('ij_L1', 'a.jpg');
    insert('ij_L1', 'adler-house', { gallery: [entry('ij_L1', 'a.jpg', f)] });
    insert('ij_L2', 'adler-bay', { gallery: [entry('ij_L1', 'a.jpg', f), entry('ij_L2', 'b.jpg', put('ij_L2', 'b.jpg'))] });
    const refs = liveReferences(db, 'ij_L1');
    assert.deepEqual([...refs.files], ['a.jpg']);
    deleteImportJob(db, 'ij_L1', { dataDir: dir });
    deleteImportJob(db, 'ij_L2', { dataDir: dir });
  });
});

describe('adoptPipelineFiles gives each store its own copy', () => {
  it('copies into the job folder, rewrites paths, leaves the shared result untouched', () => {
    const shared = put('ij_S1', 'p.jpg', 'pixels');
    const pipeline = {
      gallery: [entry('ij_S1', 'p.jpg', shared)],
      variantImages: { Red: '/m/pipeline/ij_S1/p.jpg?v=2' },
    };
    const payload = { shopifyOptions: [{ name: 'Color', values: [{ name: 'Red', imageUrl: '/m/pipeline/ij_S1/p.jpg' }] }] };
    const own = adoptPipelineFiles(payload, pipeline, 'ij_S2', dir);

    const copied = path.join(dir, 'pipeline-images', 'ij_S2', 'p.jpg');
    assert.equal(fs.readFileSync(copied, 'utf8'), 'pixels');
    assert.equal(own.gallery[0].file, copied);
    assert.equal(own.gallery[0].pipeline_url, '/m/pipeline/ij_S2/p.jpg');
    assert.equal(own.variantImages.Red, '/m/pipeline/ij_S2/p.jpg?v=2');
    assert.equal(payload.shopifyOptions[0].values[0].imageUrl, '/m/pipeline/ij_S2/p.jpg');
    assert.equal(pipeline.gallery[0].file, shared, 'shared object is not mutated');

    // The first store can now be pushed and deleted; the second keeps working.
    fs.rmSync(path.join(dir, 'pipeline-images', 'ij_S1'), { recursive: true, force: true });
    assert.ok(fs.existsSync(own.gallery[0].file));
  });

  it('is a no-op for a job\'s own files and keeps the old path when the file is missing', () => {
    const mine = put('ij_S3', 'q.jpg');
    const same = adoptPipelineFiles(null, { gallery: [entry('ij_S3', 'q.jpg', mine)] }, 'ij_S3', dir);
    assert.equal(same.gallery[0].pipeline_url, '/m/pipeline/ij_S3/q.jpg');

    const gone = entry('ij_S9', 'gone.jpg', path.join(dir, 'pipeline-images', 'ij_S9', 'gone.jpg'));
    const out = adoptPipelineFiles(null, { gallery: [gone] }, 'ij_S4', dir);
    assert.equal(out.gallery[0].pipeline_url, '/m/pipeline/ij_S9/gone.jpg');
  });
});

describe('shared files take no extra space and stay independent', () => {
  it('links instead of copying; a crop on one store never changes the other', async () => {
    const { writeFileReplacing } = await import('../server/importv2/fileWrite.js');
    const shared = put('ij_H1', 'h-crop.jpg', 'first');
    const own = adoptPipelineFiles(null, { gallery: [entry('ij_H1', 'h-crop.jpg', shared)] }, 'ij_H2', dir);
    const mine = own.gallery[0].file;
    assert.equal(fs.statSync(mine).ino, fs.statSync(shared).ino, 'one copy on disk');

    // Store 2 crops again (same file name in its own folder): store 1 keeps its photo.
    writeFileReplacing(mine, 'store2-crop');
    assert.equal(fs.readFileSync(shared, 'utf8'), 'first');
    assert.equal(fs.readFileSync(mine, 'utf8'), 'store2-crop');

    // Store 1 re-crops, then store 2 takes the newer crop (sync): store 2 gets the new bytes.
    writeFileReplacing(shared, 'store1-recrop');
    adoptPipelineFiles(null, { gallery: [entry('ij_H1', 'h-crop.jpg', shared)] }, 'ij_H2', dir);
    assert.equal(fs.readFileSync(mine, 'utf8'), 'store1-recrop');

    // Store 1 is pushed and its folder deleted: store 2 still has the photo.
    fs.rmSync(path.join(dir, 'pipeline-images', 'ij_H1'), { recursive: true, force: true });
    assert.equal(fs.readFileSync(mine, 'utf8'), 'store1-recrop');
    assert.deepEqual(fs.readdirSync(path.dirname(mine)).filter((f) => f.endsWith('.tmp')), [], 'no temp files left');
  });
});

describe('imageFallbackUrl', () => {
  it('falls back to the proxied supplier photo when the saved file is gone', () => {
    const img = { url: '/m/pipeline/ij_A/one.jpg', source_url: SUP };
    assert.equal(imageFallbackUrl(img, '/m/pipeline/ij_A/one.jpg'), `/img?u=${encodeURIComponent(SUP)}`);
  });
  it('gives up when there is no different real url', () => {
    assert.equal(imageFallbackUrl({ url: '/m/abc' }, '/m/abc'), '');
    assert.equal(imageFallbackUrl({ source_url: SUP }, `/img?u=${encodeURIComponent(SUP)}`), '');
  });
});
