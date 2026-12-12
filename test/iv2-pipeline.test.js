/**
 * Import v2 — Pipeline, confidence, copy, and lane tests.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { computeConfidence, assignLane, generateDoubts } from '../server/importv2/confidence.js';
import { buildV2CopyPrompt, parseV2CopyResult, stubV2Copy } from '../server/importv2/copyV2.js';
import { createImportGroup, processV2Job, listV2Jobs, laneCountsV2 } from '../server/importv2/pipeline.js';

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-iv2-'));
  const db = openDatabase({ dataDir: dir });
  return { db, dir };
}

function cleanup(db, dir) {
  try { if (db) db.close(); } catch {}
  try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

// ---- Confidence ----

describe('computeConfidence', () => {
  it('returns model confidence when no penalties apply', () => {
    const { confidence, penalties } = computeConfidence(0.9, {
      hasCost: true, hasSizeChart: true, isApparel: false,
      keywordOverlapWeak: false, variantImageMismatch: false, priceOutsideBand: false,
    });
    assert.equal(confidence, 0.9);
    assert.equal(penalties.length, 0);
  });

  it('applies missing_cost penalty (-0.2)', () => {
    const { confidence, penalties } = computeConfidence(0.9, {
      hasCost: false, hasSizeChart: true, isApparel: false,
      keywordOverlapWeak: false, variantImageMismatch: false, priceOutsideBand: false,
    });
    assert.equal(confidence, 0.7);
    assert.ok(penalties.some((p) => p.code === 'missing_cost'));
  });

  it('stacks multiple penalties', () => {
    const { confidence, penalties } = computeConfidence(0.9, {
      hasCost: false, hasSizeChart: false, isApparel: true,
      keywordOverlapWeak: true, variantImageMismatch: true, priceOutsideBand: false,
    });
    // -0.2 (cost) -0.15 (size chart) -0.1 (keyword) -0.1 (variant) = -0.55
    assert.equal(confidence, 0.35);
    assert.equal(penalties.length, 4);
  });

  it('floors at 0', () => {
    const { confidence } = computeConfidence(0.1, {
      hasCost: false, hasSizeChart: false, isApparel: true,
      keywordOverlapWeak: true, variantImageMismatch: true, priceOutsideBand: true,
    });
    assert.equal(confidence, 0);
  });

  it('caps at 1', () => {
    const { confidence } = computeConfidence(1.5, {
      hasCost: true, hasSizeChart: true, isApparel: false,
      keywordOverlapWeak: false, variantImageMismatch: false, priceOutsideBand: false,
    });
    assert.equal(confidence, 1);
  });
});

// ---- Lane assignment ----

describe('assignLane', () => {
  it('ready when confidence >= threshold and no flags', () => {
    assert.equal(assignLane(0.9, [], 0.85), 'ready');
  });

  it('check when confidence >= threshold but has soft flags', () => {
    assert.equal(assignLane(0.9, [{ type: 'soft', code: 'test' }], 0.85), 'check');
  });

  it('doubt when hard flag present', () => {
    assert.equal(assignLane(0.95, [{ type: 'hard', code: 'missing_cost' }], 0.85), 'doubt');
  });

  it('doubt when confidence < 0.6', () => {
    assert.equal(assignLane(0.5, [], 0.85), 'doubt');
  });

  it('check between 0.6 and threshold', () => {
    assert.equal(assignLane(0.7, [], 0.85), 'check');
  });
});

// ---- Doubts ----

describe('generateDoubts', () => {
  it('generates doubt for missing_cost', () => {
    const flags = [{ type: 'hard', code: 'missing_cost', message: 'No cost' }];
    const doubts = generateDoubts(flags, {});
    assert.equal(doubts.length, 1);
    assert.equal(doubts[0].kind, 'missing_cost');
  });

  it('caps at 2 doubts', () => {
    const flags = [
      { type: 'hard', code: 'missing_cost', message: 'No cost' },
      { type: 'hard', code: 'few_images', message: 'Few images' },
      { type: 'hard', code: 'chinese_text', message: 'Chinese text' },
    ];
    const doubts = generateDoubts(flags, {});
    assert.equal(doubts.length, 2);
  });

  it('ignores soft flags', () => {
    const flags = [{ type: 'soft', code: 'variant_no_image', message: 'No image' }];
    const doubts = generateDoubts(flags, {});
    assert.equal(doubts.length, 0);
  });
});

// ---- Copy prompt builder ----

describe('buildV2CopyPrompt', () => {
  it('builds system and user prompt strings', () => {
    const { system, user } = buildV2CopyPrompt({
      product: { keyword_phrase: 'leather wallet', category: 'accessories', gender: 'unisex', variants: [] },
      store: { name: 'Adler House', market: 'US' },
      storeRules: { language: 'en' },
      brandName: 'Elara',
    });
    assert.ok(system.includes('Elara'), 'System prompt should include brand name');
    assert.ok(system.includes('JSON'), 'System prompt should mention JSON');
    assert.ok(user.includes('leather wallet'), 'User prompt should include keywords');
    assert.ok(user.includes('Adler House'), 'User prompt should include store name');
  });

  it('includes learn rules and examples when provided', () => {
    const { system, user } = buildV2CopyPrompt({
      product: { keyword_phrase: 'test', category: 'test', variants: [] },
      store: { name: 'Test', market: 'US' },
      storeRules: { language: 'en' },
      brandName: 'TestBrand',
      learnRules: [{ text: 'Always mention free shipping', active: true, hits: 5 }],
      examples: [{ title: 'Example Product', seo_title: 'Example SEO', keyword_phrase: 'example keywords' }],
    });
    assert.ok(system.includes('free shipping'), 'Should include learn rule');
    assert.ok(user.includes('Example Product'), 'Should include example');
  });
});

// ---- Copy parser ----

describe('parseV2CopyResult', () => {
  it('parses valid JSON response', () => {
    const json = JSON.stringify({
      title: 'Elara Leather Wallet',
      description: '<p>A fine wallet.</p>',
      description_tone: 'Craftsmanship',
      hooks: [
        { tone: 'Witty', hook: 'Your pocket deserves better.' },
        { tone: 'Comfort', hook: 'Feels like it was made for you.' },
        { tone: 'Style', hook: 'Understated elegance.' },
      ],
      seo_title: 'Leather Wallet for Men and Women',
      keyword_phrase: 'leather wallet',
      confidence: 0.88,
    });
    const result = parseV2CopyResult(json, 'Elara');
    assert.equal(result.title, 'Elara Leather Wallet');
    assert.equal(result.description_tone, 'Craftsmanship');
    assert.equal(result.hooks.length, 3);
    assert.equal(result.brand_name, 'Elara');
    assert.equal(result.confidence, 0.88);
  });

  it('throws on non-JSON input', () => {
    assert.throws(() => parseV2CopyResult('not json'), /No JSON found/);
  });

  it('extracts JSON embedded in markdown fence', () => {
    const text = '```json\n{"title":"Test","description":"<p>ok</p>","description_tone":"Style","hooks":[],"seo_title":"Test","keyword_phrase":"test","confidence":0.8}\n```';
    const result = parseV2CopyResult(text, 'Brand');
    assert.equal(result.title, 'Test');
  });
});

// ---- Stub copy ----

describe('stubV2Copy', () => {
  it('returns mock copy with all required fields', () => {
    const result = stubV2Copy({
      product: { keyword_phrase: 'canvas tote bag', variants: [] },
      store: { name: 'Adler House', market: 'US' },
      brandName: 'Elara',
    });
    assert.ok(result.title.startsWith('Elara'));
    assert.ok(result.description_html);
    assert.equal(result.description_angle, 'Craftsmanship');
    // R77: gmc_description removed — description IS the GMC description
    assert.ok(result.seo_title);
    assert.equal(result.mock, true);
    assert.equal(result.confidence, 0.85);
  });
});

// ---- Pipeline integration ----

describe('createImportGroup', () => {
  let db, dir;

  before(() => {
    ({ db, dir } = freshDb());
  });
  after(() => cleanup(db, dir));

  it('creates group and fan-out jobs for 2 stores', () => {
    const result = createImportGroup(db, {
      url: 'https://detail.1688.com/offer/123456.html',
      offer_id: '123456',
      source: 'plugin',
      stores: ['adler-house', 'adler-bay'],
      settings: { image_mode: 'auto' },
      scraped: { title: 'Test Product', cost_cny: 45 },
    });

    assert.ok(result.group_id.startsWith('ig_'));
    assert.equal(result.jobs.length, 2);
    assert.equal(result.jobs[0].store_slug, 'adler-house');
    assert.equal(result.jobs[1].store_slug, 'adler-bay');
    assert.equal(result.jobs[0].deduped, false);
    assert.equal(result.jobs[1].deduped, false);

    // Verify group row
    const group = db.prepare('SELECT * FROM import_groups WHERE id = ?').get(result.group_id);
    assert.ok(group);
    assert.equal(group.offer_id, '123456');

    // Verify intake_job rows
    for (const j of result.jobs) {
      const row = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(j.id);
      assert.ok(row);
      assert.equal(row.group_id, result.group_id);
      assert.equal(row.stage, 'queued');
    }
  });

  it('deduplicates same offer_id + store', () => {
    const first = createImportGroup(db, {
      offer_id: 'dedup-test',
      stores: ['adler-house'],
      scraped: {},
    });
    const second = createImportGroup(db, {
      offer_id: 'dedup-test',
      stores: ['adler-house'],
      scraped: {},
    });

    assert.equal(second.jobs[0].deduped, false);
    assert.notEqual(second.jobs[0].id, first.jobs[0].id);
  });

  it('throws when no stores provided', () => {
    assert.throws(() => createImportGroup(db, { stores: [] }), /At least one store/);
  });

  it('folds settings, tags, note, and size chart into each job payload', () => {
    const result = createImportGroup(db, {
      url: 'https://detail.1688.com/offer/fold-fields.html',
      offer_id: 'fold-fields',
      source: 'plugin',
      stores: ['adler-house'],
      settings: { generate: true, backgrounds: ['Cafe'], unique_images_per_store: false },
      tags: ['WOMEN', 'CLOTHING'],
      note: 'Keep the collar in frame',
      scraped: {
        title: 'Autumn Jacket',
        images: ['https://img.example/1.jpg'],
        sizeChartImageUrl: 'https://img.example/chart.jpg',
      },
    });

    const row = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(result.jobs[0].id);
    const payload = JSON.parse(row.payload_json);
    assert.equal(payload.settings.generate, true);
    assert.deepEqual(payload.settings.backgrounds, ['Cafe']);
    assert.equal(payload.settings.unique_images_per_store, false);
    assert.deepEqual(payload.tags, ['WOMEN', 'CLOTHING']);
    assert.equal(payload.note, 'Keep the collar in frame');
    assert.equal(payload.size_chart_image_url, 'https://img.example/chart.jpg');
    assert.ok(payload.size_chart, 'size_chart must be present so apparel is not flagged missing');
    assert.ok(payload.images.some((img) => img.url === 'https://img.example/1.jpg' && img.type === 'gallery'));
    assert.ok(payload.images.some((img) => img.url === 'https://img.example/chart.jpg' && img.type === 'description'));

    const group = db.prepare('SELECT * FROM import_groups WHERE id = ?').get(result.group_id);
    const groupSettings = JSON.parse(group.settings_json);
    assert.equal(groupSettings.generate, true);
    assert.deepEqual(groupSettings.tags, ['WOMEN', 'CLOTHING']);
    assert.equal(groupSettings.note, 'Keep the collar in frame');
  });
});

describe('processV2Job', () => {
  let db, dir;

  before(() => {
    ({ db, dir } = freshDb());
  });
  after(() => cleanup(db, dir));

  it('processes a job in mock mode and assigns lane', async () => {
    const group = createImportGroup(db, {
      url: 'https://detail.1688.com/offer/789.html',
      offer_id: '789',
      source: 'plugin',
      stores: ['adler-house'],
      scraped: {
        title: 'Cotton T-Shirt',
        title_en: 'Cotton T-Shirt',
        cost_cny: 35,
        category: 'clothing',
        gender: 'women',
        variants: [{ name: 'Black / S' }, { name: 'Black / M' }],
      },
    });

    const jobId = group.jobs[0].id;
    const result = await processV2Job(db, jobId, { mock: true });

    assert.equal(result.job_id, jobId);
    assert.ok(['ready', 'check', 'doubt'].includes(result.lane));
    assert.ok(typeof result.confidence === 'number');
    assert.ok(result.copy);
    assert.ok(result.copy.title);

    // Job row updated
    const row = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(jobId);
    assert.equal(row.stage, 'processed');
    assert.ok(row.lane);
  });

  it('assigns doubt lane when cost is missing', async () => {
    const group = createImportGroup(db, {
      url: 'https://detail.1688.com/offer/nocost.html',
      offer_id: 'nocost',
      stores: ['adler-house'],
      scraped: { title: 'Mystery Item' },
    });

    const result = await processV2Job(db, group.jobs[0].id, { mock: true });
    // missing_cost is a -0.2 penalty, and mock confidence is 0.85
    // 0.85 - 0.2 = 0.65, plus missing_cost is a hard flag → doubt
    assert.equal(result.lane, 'doubt');
    assert.ok(result.flags.some((f) => f.code === 'missing_cost'));
  });

  it('creates doubts for hard flags', async () => {
    const group = createImportGroup(db, {
      url: 'https://detail.1688.com/offer/doubts.html',
      offer_id: 'doubts',
      stores: ['adler-bay'],
      scraped: { title: 'Apparel Item', category: 'clothing' },
    });

    const result = await processV2Job(db, group.jobs[0].id, { mock: true });
    // No cost + apparel with no size chart → 2 hard flags
    assert.ok(result.doubts.length > 0);
    assert.ok(result.doubts.length <= 2, 'Capped at 2 doubts');

    // Doubts stored in DB
    const dbDoubts = db.prepare('SELECT * FROM import_doubts WHERE intake_job_id = ?').all(group.jobs[0].id);
    assert.equal(dbDoubts.length, result.doubts.length);
  });

  it('one mock copy call per store (multi-store fan-out)', async () => {
    const group = createImportGroup(db, {
      url: 'https://detail.1688.com/offer/multi.html',
      offer_id: 'multi',
      stores: ['adler-house', 'adler-bay'],
      scraped: { title: 'Multi-Store Product', cost_cny: 50 },
    });

    const results = await Promise.all(
      group.jobs
        .filter((j) => !j.deduped)
        .map((j) => processV2Job(db, j.id, { mock: true })),
    );

    assert.equal(results.length, 2);
    // Each store gets its own copy result
    assert.ok(results[0].copy);
    assert.ok(results[1].copy);
    // Both reference the same group
    assert.equal(results[0].group_id, results[1].group_id);
  });

  it('throws for nonexistent job', async () => {
    await assert.rejects(() => processV2Job(db, 'nonexistent'), /Job not found/);
  });
});

describe('listV2Jobs', () => {
  let db, dir;

  before(() => {
    ({ db, dir } = freshDb());
    // Create some jobs
    createImportGroup(db, {
      offer_id: 'list-1', stores: ['adler-house', 'adler-bay'],
      scraped: { title: 'Product 1', cost_cny: 30 },
    });
    createImportGroup(db, {
      offer_id: 'list-2', stores: ['adler-house'],
      scraped: { title: 'Product 2', cost_cny: 40 },
    });
  });
  after(() => cleanup(db, dir));

  it('returns all v2 jobs', () => {
    const jobs = listV2Jobs(db);
    assert.ok(jobs.length >= 3);
  });

  it('filters by store', () => {
    const jobs = listV2Jobs(db, { store: 'adler-bay' });
    assert.ok(jobs.length >= 1);
    assert.ok(jobs.every((j) => j.store_slug === 'adler-bay'));
  });

  it('respects limit', () => {
    const jobs = listV2Jobs(db, { limit: 1 });
    assert.equal(jobs.length, 1);
  });
});

describe('laneCountsV2', () => {
  let db, dir;

  before(() => {
    ({ db, dir } = freshDb());
    const group = createImportGroup(db, {
      offer_id: 'counts-1', stores: ['adler-house'],
      scraped: { title: 'Count Product', cost_cny: 50 },
    });
    // Process to get a lane assigned
    processV2Job(db, group.jobs[0].id, { mock: true });
  });
  after(() => cleanup(db, dir));

  it('returns counts by lane', () => {
    const counts = laneCountsV2(db);
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    assert.ok(total >= 1);
  });

  it('filters by store', () => {
    const counts = laneCountsV2(db, 'adler-house');
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    assert.ok(total >= 1);
  });
});
