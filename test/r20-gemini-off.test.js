/**
 * R20: the Gemini / Vertex image-scan pass is off by default. The code stays, but without
 * IMAGE_SCAN_ENABLED=1 the image pipeline makes no vision model call at all.
 */
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { imageScanEnabled, runImagePipeline2 } from '../server/importv2/imagePipeline2.js';

const original = process.env.IMAGE_SCAN_ENABLED;
afterEach(() => {
  if (original === undefined) delete process.env.IMAGE_SCAN_ENABLED;
  else process.env.IMAGE_SCAN_ENABLED = original;
});

describe('imageScanEnabled', () => {
  it('is off unless explicitly turned on', () => {
    delete process.env.IMAGE_SCAN_ENABLED;
    assert.equal(imageScanEnabled(), false);
    process.env.IMAGE_SCAN_ENABLED = '';
    assert.equal(imageScanEnabled(), false);
    process.env.IMAGE_SCAN_ENABLED = '0';
    assert.equal(imageScanEnabled(), false);
    process.env.IMAGE_SCAN_ENABLED = 'false';
    assert.equal(imageScanEnabled(), false);
    process.env.IMAGE_SCAN_ENABLED = '1';
    assert.equal(imageScanEnabled(), true);
  });
});

describe('default image pipeline makes no model call', () => {
  it('sorts and crops without calling Vertex or Gemini', async () => {
    delete process.env.IMAGE_SCAN_ENABLED;
    const sharp = (await import('sharp')).default;
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r20-scan-'));
    const calls = [];
    const trap = (name) => (...args) => { calls.push(name); throw new Error(`${name} must not be called`); };
    const vertex = new Proxy({}, { get: (_t, prop) => trap(`vertex.${String(prop)}`) });
    const geminiPool = { call: trap('geminiPool.call'), callText: trap('geminiPool.callText') };

    const urls = ['https://cbu01.alicdn.com/img/ibank/one.jpg', 'https://cbu01.alicdn.com/img/ibank/two.jpg'];
    const fetchImpl = async () => {
      const raw = crypto.randomBytes(1000 * 1000 * 3);
      const buf = await sharp(raw, { raw: { width: 1000, height: 1000, channels: 3 } }).jpeg().toBuffer();
      return new Response(buf, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    };

    const result = await runImagePipeline2({
      payload: { images: urls.map((url) => ({ url, type: 'gallery' })), shopifyOptions: [] },
      jobId: 'ij_scan',
      title: 'Coat',
      gender: 'women',
      department: 'coat',
      colourOptions: [],
      offerId: 'o1',
      outputDir,
      aspect: '1:1',
      sharpFn: sharp,
      vertex,
      geminiPool,
      fetchImpl,
    });

    assert.equal(result.mode, 'sort_only');
    assert.deepEqual(calls, []);
    assert.equal(result.tokens_used, 0);
    assert.equal(result.cost_usd, 0);
    assert.equal(result.stats.downloaded, 2, JSON.stringify({ stats: result.stats, dropped: result.dropped }));
    assert.ok(result.stats.afterVision >= 1, JSON.stringify({ stats: result.stats, dropped: result.dropped }));
    fs.rmSync(outputDir, { recursive: true, force: true });
  });
});
