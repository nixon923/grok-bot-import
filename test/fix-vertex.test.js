import assert from 'node:assert/strict';
import test from 'node:test';
import { isRetryableModelError, withVertexGate } from '../server/vertexGate.js';

test('Vertex gate retries 429 three times with backoff, then gives up', async () => {
  let calls = 0;
  const waits = [];
  await assert.rejects(withVertexGate(async () => {
    calls += 1;
    throw new Error('Model HTTP 429: RESOURCE_EXHAUSTED');
  }, { sleep: async (ms) => { waits.push(ms); } }), /429/);
  assert.equal(calls, 3);
  assert.equal(waits.length, 2);
  assert.ok(waits[1] > waits[0]);
});

test('Vertex gate succeeds after a 429 and does not retry other errors', async () => {
  let calls = 0;
  const value = await withVertexGate(async () => {
    calls += 1;
    if (calls === 1) throw new Error('HTTP 429: busy');
    return 'ok';
  }, { sleep: async () => {} });
  assert.equal(value, 'ok');
  assert.equal(calls, 2);
  let bad = 0;
  await assert.rejects(withVertexGate(async () => { bad += 1; throw new Error('HTTP 400: bad'); }, { sleep: async () => {} }));
  assert.equal(bad, 1);
  assert.equal(isRetryableModelError(new Error('HTTP 503')), true);
});

test('Vertex gate caps concurrency at 2', async () => {
  let inFlight = 0;
  let peak = 0;
  await Promise.all(Array.from({ length: 6 }, () => withVertexGate(async () => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 15));
    inFlight -= 1;
  })));
  assert.equal(peak, 2);
});

test('Kie image generation still runs when vision classify fails', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const sharp = (await import('sharp')).default;
  const { openDatabase } = await import('../server/db.js');
  const { prepareListingImages } = await import('../server/imagePipeline.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-fix2-'));
  const db = openDatabase({ dataDir: dir });
  const jpg = await sharp({ create: { width: 600, height: 750, channels: 3, background: '#887766' } }).jpeg().toBuffer();
  let kieCalls = 0;
  const kie = {
    model: 'mock-kie',
    async generateImage() {
      kieCalls += 1;
      return { bytes: jpg, mime: 'image/jpeg', cost: { credits: 4 } };
    },
  };
  const client = {
    source: 'vertex',
    label: 'Vertex',
    visionModel: 'gemini-2.5-flash',
    async classify() { throw new Error('Model HTTP 429: RESOURCE_EXHAUSTED'); },
  };
  const store = db.prepare("SELECT * FROM stores WHERE slug = 'adler-house'").get();
  const result = await prepareListingImages({
    db,
    candidate: { supplier_images: ['https://cdn.test/a.jpg', 'https://cdn.test/b.jpg'], generate_images: true, keyword_title: 'Coat', category_path: '' },
    store: { ...store, generated_image_count: 2 },
    brandName: 'Adler House',
    dataDir: dir,
    client,
    kie,
    fetchImpl: async () => ({ ok: true, status: 200, headers: new Map([['content-type', 'image/jpeg']]), arrayBuffer: async () => jpg }),
  });
  assert.ok(kieCalls >= 1);
  assert.equal(result.image_status, 'generated');
  assert.match(result.curation.reason, /Vision failed/);
});
