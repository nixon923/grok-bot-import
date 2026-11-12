import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createKieClient } from '../server/kie.js';
import { createModelClient } from '../server/modelClient.js';
import { openDatabase } from '../server/db.js';
import { resolveVertex } from '../server/settings.js';
import { assignAutoFolders, spyHome } from '../server/spy/folders.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

test('Kie creates a task, retries, polls, and logs the image cost', async () => {
  const calls = [];
  const costs = [];
  let creates = 0;
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes('createTask')) {
      creates += 1;
      if (creates === 1) return json({ code: 429, msg: 'slow down' }, 429);
      return json({ code: 200, data: { taskId: 'task_1' } });
    }
    if (String(url).includes('recordInfo')) {
      return json({
        code: 200,
        data: {
          taskId: 'task_1',
          state: 'success',
          resultJson: JSON.stringify({ resultUrls: ['https://cdn.test/out.jpg'] }),
          creditsConsumed: 4,
          costTime: 3,
        },
      });
    }
    if (String(url) === 'https://cdn.test/out.jpg') {
      return { ok: true, status: 200, arrayBuffer: async () => PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength) };
    }
    throw new Error(`unexpected ${url}`);
  };
  const client = createKieClient({ apiKey: 'test-key', fetchImpl, pause: async () => {}, pollMs: 1, timeoutMs: 1000, log: (cost) => costs.push(cost) });
  const image = await client.generateImage({ prompt: 'wool coat', aspect: '4:5' });
  assert.equal(image.bytes.length, PNG.length);
  assert.equal(image.cost.credits, 4);
  assert.equal(image.cost.usd, 0.02);
  assert.equal(image.cost.model, 'nano-banana-2-1');
  assert.equal(costs[0].taskId, 'task_1');
  assert.ok(calls.filter((url) => url.includes('createTask')).length >= 2);
  assert.equal(typeof createModelClient({ gemini: { apiKey: 'g' }, vertex: null, visionModel: 'gemini-2.5-flash' }).generateImage, 'undefined');
});

test('Vertex text is preferred and the project id comes from the service account JSON', async () => {
  const previous = {
    json: process.env.VERTEX_SERVICE_ACCOUNT_JSON,
    project: process.env.VERTEX_PROJECT,
    location: process.env.VERTEX_LOCATION,
  };
  process.env.VERTEX_SERVICE_ACCOUNT_JSON = JSON.stringify({
    type: 'service_account',
    project_id: 'moar-vertex-proj',
    client_email: 'desk@moar-vertex-proj.iam.gserviceaccount.com',
    private_key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
  });
  delete process.env.VERTEX_PROJECT;
  delete process.env.VERTEX_LOCATION;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-vertex-'));
  const db = openDatabase({ dataDir: dir });
  try {
    const vertex = resolveVertex(db);
    assert.equal(vertex.mode, 'service_account');
    assert.equal(vertex.project, 'moar-vertex-proj');
    assert.equal(vertex.location, 'us-central1');
    const hits = [];
    const original = global.fetch;
    global.fetch = async (url) => {
      hits.push(String(url));
      return json({
        candidates: [{ content: { parts: [{ text: '{"sharpness":0.8,"resolution_ok":true}' }] } }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 },
      });
    };
    try {
      const client = createModelClient({
        gemini: { apiKey: 'gemini-key' },
        vertex: { project: 'moar-vertex-proj', location: 'us-central1', apiKey: 'vertex-key' },
        visionModel: 'gemini-2.5-flash',
      });
      assert.equal(client.source, 'vertex');
      await client.classify({ bytes: PNG, mime: 'image/png' });
      assert.match(hits[0], /us-central1-aiplatform\.googleapis\.com/);
      assert.doesNotMatch(hits[0], /generativelanguage/);
    } finally {
      global.fetch = original;
    }
  } finally {
    db.close();
    restore('VERTEX_SERVICE_ACCOUNT_JSON', previous.json);
    restore('VERTEX_PROJECT', previous.project);
    restore('VERTEX_LOCATION', previous.location);
  }
});

test('crawled products land in a Women Clothing folder', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-folders-'));
  const db = openDatabase({ dataDir: dir });
  const stamp = new Date().toISOString();
  const store = db.prepare(`INSERT INTO spy_stores (domain, name, cohort, category, market, created_at, updated_at) VALUES (?, ?, 'original', ?, 'US', ?, ?)`).run('sample-women.example', 'Sample Women', "Women's Fashion", stamp, stamp);
  db.prepare(`INSERT INTO spy_products (store_id, handle, title, product_type, image_url, first_seen_at, updated_at) VALUES (?, 'dress', ?, 'Dress', 'https://cdn.test/dress.jpg', ?, ?)`).run(Number(store.lastInsertRowid), "Women's linen dress", stamp, stamp);
  assignAutoFolders(db);
  const home = spyHome(db);
  const tile = home.stores.find((item) => item.domain === 'sample-women.example');
  const folder = home.folders.find((item) => item.id === tile.folder_id);
  const parent = home.folders.find((item) => item.id === folder.parent_id);
  assert.equal(parent.name, 'Women');
  assert.equal(folder.name, 'Clothing');
  assert.deepEqual(tile.images, ['https://cdn.test/dress.jpg']);
  db.close();
});

function json(body, status = 200) {
  return {
    ok: status < 400,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
    arrayBuffer: async () => new ArrayBuffer(0),
  };
}

function restore(name, value) {
  if (value == null) delete process.env[name];
  else process.env[name] = value;
}
