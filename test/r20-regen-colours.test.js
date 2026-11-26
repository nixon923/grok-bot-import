/**
 * R20: regenerate a colour's AI photo from the thumbnail chosen for that colour.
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
import { nextCandidateImage } from '../server/importv2/imageProxy.js';

const A = 'https://cbu01.alicdn.com/img/ibank/O1CNaaaaaaa1.jpg';
const B = 'https://cbu01.alicdn.com/img/ibank/O1CNbbbbbbb2.jpg';
const OLD = 'd'.repeat(24);

describe('regen_colour_images', () => {
  let dir; let db; let server; let base;
  const realFetch = globalThis.fetch;
  const sent = [];

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r20regen-'));
    process.env.DATA_DIR = dir;
    db = openDatabase({ dataDir: dir });
    ensureImportV2Schema(db);
    const sharp = (await import('sharp')).default;
    const jpeg = await sharp({ create: { width: 64, height: 80, channels: 3, background: '#336699' } }).jpeg().toBuffer();
    const nativeFetch = realFetch;
    globalThis.fetch = async (input, init = {}) => {
      const url = String(input);
      if (url.includes('/api/v1/jobs/createTask')) {
        sent.push(JSON.parse(init.body).input.image_input[0] || null);
        return new Response(JSON.stringify({ code: 200, data: { taskId: `t${sent.length}` } }), { status: 200 });
      }
      if (url.includes('/api/v1/jobs/recordInfo')) {
        return new Response(JSON.stringify({ code: 200, data: { state: 'success', resultJson: JSON.stringify({ resultUrls: ['https://files.example.com/out.jpg'] }) } }), { status: 200 });
      }
      if (url.startsWith('https://files.example.com')) return new Response(jpeg, { status: 200 });
      return nativeFetch(input, init);
    };
    const payload = {
      stage1: { category: 'women-dresses' },
      images: [{ url: A }, { url: B }],
      shopifyOptions: [{ name: 'Color', values: [{ name: 'Red', imageUrl: A }, { name: 'Blue', imageUrl: B }] }],
      generated_images: [
        { id: OLD, url: `/m/${OLD}`, type: 'generated', colour: 'Blue' },
        { id: 'e'.repeat(24), url: `/m/${'e'.repeat(24)}`, type: 'generated', colour: 'Red' },
      ],
      image_pipeline: { gallery: [] },
    };
    db.prepare(`
      INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
      VALUES ('ij_rg', 'https://detail.1688.com/offer/1.html', 'rg', 'adler-house', 'plugin', 'processed', 'g', 'ready', ?, datetime('now'), datetime('now'))
    `).run(JSON.stringify(payload));
    const app = express();
    app.use(express.json());
    app.use('/api', createImportV2Router(db, { dataDir: dir, kiePool: { call: async (fn) => fn('key') } }));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    globalThis.fetch = realFetch;
    delete process.env.DATA_DIR;
    if (server) await new Promise((resolve) => server.close(resolve));
    try { db.close(); } catch { /* closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const post = async (body) => {
    const res = await realFetch(`${base}/api/v2/jobs/ij_rg/images`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const load = () => JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id=?').get('ij_rg').payload_json);

  it('regenerates one colour from its own thumbnail and replaces only that photo', async () => {
    const res = await post({ action: 'regen_colour_images', colours: ['Blue'] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(sent, [B]);
    const saved = load().generated_images;
    assert.equal(saved.length, 2);
    assert.ok(!saved.some((g) => g.id === OLD), 'old Blue photo replaced');
    assert.ok(saved.some((g) => g.colour === 'Red' && g.id === 'e'.repeat(24)), 'Red untouched');
    assert.equal(saved.find((g) => g.colour === 'Blue').reference_source, 'colour_pick');
  });

  it('with no colours it regenerates every colour', async () => {
    sent.length = 0;
    const res = await post({ action: 'regen_colour_images', colours: [] });
    assert.equal(res.status, 200);
    assert.deepEqual(sent, [A, B]);
    assert.equal(load().generated_images.length, 2);
  });
});

describe('nextCandidateImage', () => {
  it('steps through candidates and stops at the end', () => {
    const el = { dataset: {}, src: 'a' };
    const ev = { currentTarget: el };
    nextCandidateImage(ev, ['a', 'b', 'c']);
    assert.equal(el.src, 'b');
    nextCandidateImage(ev, ['a', 'b', 'c']);
    assert.equal(el.src, 'c');
    nextCandidateImage(ev, ['a', 'b', 'c']);
    assert.equal(el.src, 'c');
  });
});
