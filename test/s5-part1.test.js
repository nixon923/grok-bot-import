/**
 * FIX_S5 Part 1 acceptance tests.
 */
import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { openDatabase } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import { createApp } from '../server/app.js';
import { createImportV2Router } from '../server/importv2/routes.js';
import { saveLibraryCategory, listPromptVersions, normalizeCategoryPath } from '../server/promptLibrary.js';
import { lintSeoTitle } from '../server/importv2/seoLint.js';
import { cleanColourOptions } from '../server/importv2/variantCleanup.js';
import { _test as pushTest } from '../server/importv2/shopifyPush.js';
import { _test as pipelineTest, deleteImportJob } from '../server/importv2/pipeline.js';
import { callV2Model } from '../server/importv2/copyV2.js';

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's5p1-'));
  const db = openDatabase({ dataDir: dir });
  ensureImportV2Schema(db);
  return { db, dir };
}

describe('s5 part1', () => {
  describe('GET /m/pipeline/:jobId/:filename', () => {
    let app;
    let server;
    let base;
    let dataDir;

    before(async () => {
      const { db, dir } = freshDb();
      dataDir = dir;
      process.env.DATA_DIR = dataDir;
      app = createApp(db);
      await new Promise((r) => {
        server = app.listen(0, r);
      });
      base = `http://127.0.0.1:${server.address().port}`;
      const jobId = 'ij_test';
      const pipeDir = path.join(dataDir, 'pipeline-images', jobId);
      fs.mkdirSync(pipeDir, { recursive: true });
      const jpeg = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#888' } }).jpeg().toBuffer();
      fs.writeFileSync(path.join(pipeDir, 'hero-1.jpg'), jpeg);
    });

    after(() => {
      server?.close();
      delete process.env.DATA_DIR;
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
    });

    it('returns 200 image/jpeg for valid path', async () => {
      const res = await fetch(`${base}/m/pipeline/ij_test/hero-1.jpg`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /image\/jpeg/);
    });

    it('rejects path traversal', async () => {
      const res = await fetch(`${base}/m/pipeline/${encodeURIComponent('..')}/${encodeURIComponent('secret.jpg')}`);
      assert.ok(res.status === 400 || res.status === 404);
    });
  });

  describe('callV2Model lite 404 fallback', () => {
    it('retries gemini-2.5-flash when lite 404s on Vertex', async () => {
      let calls = 0;
      const vertex = { project: 'p', location: 'us-central1', apiKey: 'k' };
      const origFetch = global.fetch;
      global.fetch = async (url) => {
        calls += 1;
        const m = String(url);
        if (m.includes('flash-lite')) {
          return { ok: false, status: 404, text: async () => 'not found' };
        }
        if (m.includes('gemini-2.5-flash:')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }),
          };
        }
        return origFetch(url);
      };
      try {
        const data = await callV2Model({
          vertex,
          geminiPool: null,
          model: 'gemini-2.5-flash-lite',
          systemText: 'test',
          parts: [{ text: 'hi' }],
        });
        assert.ok(data?.candidates);
        assert.ok(calls >= 2);
      } finally {
        global.fetch = origFetch;
      }
    });
  });

  it('lintSeoTitle passes faux fur with evidence', () => {
    const r = lintSeoTitle('Soft Faux Fur Coat', { evidence: ['Faux Fur'] });
    const unsupported = r.rules.find((x) => x.rule === 'unsupported_claim');
    assert.equal(unsupported?.pass, true);
  });

  it('cleanColourOptions maps Apricot → Beige and flags picture color', () => {
    const { cleaned, doubts } = cleanColourOptions(['Apricot', 'Burgundy', 'Champagne', 'Picture color', 'Dark brown']);
    assert.ok(cleaned.includes('Beige'));
    assert.ok(cleaned.includes('Burgundy'));
    assert.ok(cleaned.includes('Champagne'));
    assert.ok(cleaned.includes('Dark Brown'));
    assert.ok(!cleaned.includes('Color'));
    assert.ok(doubts.length >= 1 || cleaned.some((c) => /picture/i.test(c)) === false);
  });

  it('cleanColourOptions maps Picture color via geminiColourMap', () => {
    const { cleaned, doubts } = cleanColourOptions(['Picture color', 'Dark brown'], {
      geminiColourMap: { 'Picture color': 'Ivory' },
    });
    assert.ok(cleaned.includes('Ivory'));
    assert.ok(cleaned.includes('Dark Brown'));
    assert.ok(!cleaned.includes('Color'));
    assert.ok(!cleaned.some((c) => /picture/i.test(c)));
  });

  it('shopifyPush applies colour renames', () => {
    const payload = {
      _colourRenames: { 'Picture color': 'Ivory' },
      shopifyOptions: [{ name: 'Color', values: [{ value: 'Picture color' }] }],
      variantCombinations: [{ optionValues: ['Picture color'], label: 'Picture color' }],
      variantPricesStock: {},
    };
    const vars = pushTest.parseVariants(payload, {}, 'en');
    assert.equal(vars[0].color, 'Ivory');
  });

  it('resolveShape picks 1:1 when majority square', () => {
    const dims = [
      { width: 1000, height: 1000 },
      { width: 900, height: 900 },
      { width: 800, height: 1200 },
    ];
    assert.equal(pipelineTest.majorityShapeFromDimensions(dims), '1:1');
    const shape = pipelineTest.resolveShape({}, { category: 'dress' }, { default_aspect: '4:5' }, null, dims);
    assert.equal(shape, '1:1');
    const fallback = pipelineTest.resolveShape({}, { category: 'dress' }, { default_aspect: '3:4' }, null, []);
    assert.equal(fallback, '1:1');
  });

  describe('DELETE /api/v2/imports/:id', () => {
    let db;
    let dir;
    let base;
    let server;

    before(async () => {
      ({ db, dir } = freshDb());
      const app = express();
      app.use(express.json());
      app.use('/api', createImportV2Router(db, { dataDir: dir }));
      server = app.listen(0);
      base = `http://127.0.0.1:${server.address().port}`;
      const stamp = new Date().toISOString();
      db.prepare(`
        INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, flags_json, created_at, updated_at)
        VALUES ('ij_del', 'https://example.com/p', 'example', 'adler-house', 'bot', 'processed', '', 'check', '{}', '[]', ?, ?)
      `).run(stamp, stamp);
      db.prepare(`INSERT INTO import_doubts (id, intake_job_id, store_slug, kind, question, options_json, status, created_at)
        VALUES ('d1', 'ij_del', 'adler-house', 'rule', 'Q?', '[]', 'open', ?)`).run(stamp);
    });

    after(() => {
      server?.close();
      try { db.close(); } catch {}
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });

    it('deletes job and doubts', async () => {
      const res = await fetch(`${base}/api/v2/imports/ij_del`, { method: 'DELETE' });
      assert.equal(res.status, 200);
      assert.equal(db.prepare('SELECT id FROM intake_jobs WHERE id = ?').get('ij_del'), undefined);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM import_doubts WHERE intake_job_id = ?').get('ij_del').n, 0);
      assert.equal(deleteImportJob(db, 'ij_del'), false);
    });
  });

  it('saveLibraryCategory writes prompt_versions and accepts HOME', () => {
    const { db, dir } = freshDb();
    try {
      assert.equal(normalizeCategoryPath('HOME'), 'HOME');
      saveLibraryCategory(db, { path: 'HOME', label: 'Home', base_prompt: 'Home prompt v1' });
      saveLibraryCategory(db, { path: 'HOME', label: 'Home', base_prompt: 'Home prompt v2' });
      const versions = listPromptVersions(db, 'HOME');
      assert.ok(versions.length >= 1);
      assert.ok(versions[0].body.includes('v1'));
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('PATCH /api/v2/items/:id', () => {
    let db, dir, base, server;

    before(async () => {
      ({ db, dir } = freshDb());
      const app = express();
      app.use(express.json());
      app.use('/api', createImportV2Router(db, { dataDir: dir }));
      server = app.listen(0);
      base = `http://127.0.0.1:${server.address().port}`;
      const stamp = new Date().toISOString();
      const payload = { copy: { title: 'Old Title', seo_title: 'Old SEO', price: 40, compare_at: 60 } };
      db.prepare(`
        INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, flags_json, created_at, updated_at)
        VALUES ('ij_edit', 'https://example.com/p', 'example-edit', 'adler-house', 'bot', 'processed', '', 'check', ?, '[]', ?, ?)
      `).run(JSON.stringify(payload), stamp, stamp);
    });

    after(() => {
      server?.close();
      try { db.close(); } catch {}
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });

    it('persists title, seo title, price and compare_at', async () => {
      const res = await fetch(`${base}/api/v2/items/ij_edit`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'New Title',
          seo_title: 'New SEO Title For Listing',
          price: 49.9,
          compare_at: 79.9,
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.ok(body.edits >= 4);
      const row = db.prepare('SELECT title, payload_json FROM intake_jobs WHERE id = ?').get('ij_edit');
      assert.equal(row.title, 'New Title');
      const copy = JSON.parse(row.payload_json).copy;
      assert.equal(copy.title, 'New Title');
      assert.equal(copy.seo_title, 'New SEO Title For Listing');
      assert.equal(copy.price, 49.9);
      assert.equal(copy.compare_at, 79.9);
    });
  });
});