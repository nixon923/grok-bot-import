/**
 * Stage 1 (understand) runs once per import group for stores that read the product the
 * same way (language + size system + learned rules). Copy stays one call per store.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { createImportGroup, processV2Job, understandShareKey } from '../server/importv2/pipeline.js';

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-share-'));
  process.env.DATA_DIR = dir;
  return { db: openDatabase({ dataDir: dir }), dir };
}

const VERTEX = { project: 'test-proj', apiKey: 'test-key', location: 'us-central1' };

function fakeModel(counter) {
  return async (url, init) => {
    if (!String(url).includes('aiplatform')) return { ok: false, status: 404, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0), headers: new Headers() };
    const body = JSON.parse(init.body);
    const system = body.systemInstruction?.parts?.[0]?.text || '';
    let out;
    if (/analyze a supplier product listing/i.test(system)) {
      counter.understand += 1;
      out = { gender: 'women', department: 'clothing', category: 'women-tops', features: [], keyword_phrase: "Women's Cotton Tee", variants: [], size_chart_missing: true, confidence: 0.9, doubts: [] };
    } else {
      counter.other += 1;
      out = {
        product_titles: ['Elara Cotton Tee'],
        descriptions: [{ label: 'Comfort', description: 'A soft cotton tee. '.repeat(40), bullets: ['Soft', 'Cotton', 'Crew', 'Wash cold'] }],
        seo_titles: ["Women's Cotton Crew Neck Tee"],
        seo_best_index: 0,
        candidates: [{ id: 'a', seo_title: "Women's Cotton Crew Neck T-Shirt Soft Tee" }],
        recommended_id: 'a',
      };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }], usageMetadata: { totalTokenCount: 10 } }) };
  };
}

function addStore(db, slug, market, language, sizeSystem) {
  const stamp = new Date().toISOString();
  db.prepare(`INSERT INTO stores (slug, name, niche, market, language, currency, currency_symbol, created_at, updated_at)
    VALUES (?, ?, '', ?, ?, 'USD', '$', ?, ?)`).run(slug, slug, market, language, stamp, stamp);
  db.prepare(`INSERT OR REPLACE INTO store_rules (store_slug, language, size_system, size_option_label, color_option_label, default_aspect, ready_threshold, picks_per_week, lifestyle_count, updated_at)
    VALUES (?, ?, ?, 'Size', 'Color', '3:4', 0.85, 25, 1, ?)`).run(slug, language, sizeSystem, new Date().toISOString());
}

test('same-market stores in one group share one understand call; other markets get their own', async () => {
  const { db } = freshDb();
  addStore(db, 'second-us', 'US', 'en', 'US');
  const counter = { understand: 0, other: 0 };
  const orig = globalThis.fetch;
  globalThis.fetch = fakeModel(counter);
  try {
    const group = createImportGroup(db, {
      url: 'https://detail.1688.com/offer/9101.html',
      offer_id: '9101',
      source: 'plugin',
      stores: ['adler-house', 'second-us', 'adler-bay'],
      scraped: { title: 'Cotton Tee', title_en: 'Cotton Tee', cost_cny: 30, tags: ['WOMEN', 'CLOTHING'], images: [] },
    });
    assert.equal(group.jobs.length, 3);
    for (const job of group.jobs) await processV2Job(db, job.id, { vertex: VERTEX, retryDelaysMs: [] });
    // adler-house + second-us share (en/US); adler-bay is en-GB/UK
    assert.equal(counter.understand, 2);
    const byStore = Object.fromEntries(group.jobs.map((j) => {
      const p = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(j.id).payload_json);
      return [j.store_slug, p];
    }));
    assert.equal(byStore['second-us'].stage1.shared_from_group, true);
    assert.equal(byStore['second-us'].stage1.keyword_phrase, "Women's Cotton Tee");
    assert.ok(byStore['second-us'].copy.title, 'each store still writes its own copy');

    // A reprocess asks for a fresh read and never borrows the sibling's result.
    const before = counter.understand;
    await processV2Job(db, group.jobs.find((j) => j.store_slug === 'second-us').id, { vertex: VERTEX, retryDelaysMs: [] });
    assert.equal(counter.understand, before + 1);
  } finally {
    globalThis.fetch = orig;
    db.close();
  }
});

test('share key needs a group and splits on language, size system and rules', () => {
  const job = { id: 'j1', group_id: 'g1' };
  const us = understandShareKey(job, { language: 'en', size_system: 'US' }, {}, []);
  assert.equal(us, understandShareKey({ id: 'j2', group_id: 'g1' }, { language: 'en', size_system: 'US' }, {}, []));
  assert.notEqual(us, understandShareKey(job, { language: 'en-GB', size_system: 'UK' }, {}, []));
  assert.notEqual(us, understandShareKey(job, { language: 'en', size_system: 'US' }, {}, [{ text: 'never say cozy', scope: 'copy', active: 1 }]));
  assert.equal(understandShareKey({ id: 'j3', group_id: '' }, { language: 'en' }, {}, []), '');
  // Different store examples or product text change the model input: no sharing.
  const withEx = understandShareKey(job, { language: 'en', size_system: 'US' }, {}, [], { examples: [{ title: 'Elara Tee' }] });
  assert.notEqual(us, withEx);
  const otherTitle = understandShareKey(job, { language: 'en', size_system: 'US' }, {}, [], { product: { title_en: 'Wool Coat' } });
  assert.notEqual(us, otherTitle);
});
