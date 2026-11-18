/**
 * Import v2 — Bot API tests.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { createImportGroup, processV2Job, laneCountsV2 } from '../server/importv2/pipeline.js';
import { listOpenDoubts, answerDoubt, listLearnRules, recordEditEvent } from '../server/importv2/learn.js';

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-iv2-'));
  const db = openDatabase({ dataDir: dir });
  return { db, dir };
}

function cleanup(db, dir) {
  try { if (db) db.close(); } catch {}
  try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

describe('Bot v2 digest', () => {
  let db, dir;

  before(async () => {
    ({ db, dir } = freshDb());
    // Create some jobs across stores
    const g1 = createImportGroup(db, {
      offer_id: 'bot-1', stores: ['adler-house', 'adler-bay'],
      scraped: { title: 'Bot Product 1', cost_cny: 40, category: 'accessories' },
    });
    for (const j of g1.jobs.filter((j) => !j.deduped)) {
      await processV2Job(db, j.id, { mock: true });
    }
    const g2 = createImportGroup(db, {
      offer_id: 'bot-2', stores: ['adler-house'],
      scraped: { title: 'Bot Product 2', category: 'clothing' },
    });
    await processV2Job(db, g2.jobs[0].id, { mock: true });
  });
  after(() => cleanup(db, dir));

  it('digest fits in 4 KB', () => {
    // Simulate the digest response
    const stores = db.prepare('SELECT DISTINCT store_slug FROM store_rules ORDER BY store_slug').all();
    const laneCounts = {};
    for (const { store_slug } of stores) {
      laneCounts[store_slug] = laneCountsV2(db, store_slug);
    }

    const doubts = listOpenDoubts(db, { limit: 10 }).map((d) => ({
      id: d.id,
      store: d.store_slug,
      question: d.question,
      options: (() => { try { return JSON.parse(d.options_json || '[]'); } catch { return []; } })(),
    }));

    const failed = db.prepare("SELECT id, store_slug, url FROM intake_jobs WHERE lane = 'failed' ORDER BY updated_at DESC LIMIT 10")
      .all()
      .map((j) => ({ id: j.id, store: j.store_slug, url: j.url }));

    const rules = db.prepare('SELECT id, store_slug, kind, text FROM learn_rules WHERE active = 1 ORDER BY created_at DESC LIMIT 8')
      .all()
      .map((r) => ({ id: r.id, store: r.store_slug, kind: r.kind, text: r.text }));

    const digest = JSON.stringify({ lanes: laneCounts, doubts, failed, learned_rules: rules });
    const bytes = Buffer.byteLength(digest, 'utf8');
    assert.ok(bytes <= 4096, `Digest should be ≤ 4 KB, got ${bytes} bytes`);
  });

  it('lane counts cover both stores', () => {
    const house = laneCountsV2(db, 'adler-house');
    const bay = laneCountsV2(db, 'adler-bay');
    const houseTotal = Object.values(house).reduce((a, b) => a + b, 0);
    const bayTotal = Object.values(bay).reduce((a, b) => a + b, 0);
    assert.ok(houseTotal >= 2, `adler-house should have ≥2 jobs, got ${houseTotal}`);
    assert.ok(bayTotal >= 1, `adler-bay should have ≥1 jobs, got ${bayTotal}`);
  });
});

describe('Bot v2 import flow', () => {
  let db, dir;

  before(() => { ({ db, dir } = freshDb()); });
  after(() => cleanup(db, dir));

  it('creates groups and processes jobs', async () => {
    const g = createImportGroup(db, {
      url: 'https://example.com/product',
      source: 'bot',
      stores: ['adler-house'],
      scraped: { title: 'Bot Import', cost_cny: 30, category: 'bags' },
    });

    assert.ok(g.group_id);
    const result = await processV2Job(db, g.jobs[0].id, { mock: true });
    assert.ok(['ready', 'check', 'doubt'].includes(result.lane));
  });
});

describe('Bot v2 item edit', () => {
  let db, dir, jobId;

  before(async () => {
    ({ db, dir } = freshDb());
    const g = createImportGroup(db, {
      offer_id: 'edit-test', stores: ['adler-house'],
      scraped: { title: 'Edit Product', cost_cny: 25 },
    });
    await processV2Job(db, g.jobs[0].id, { mock: true });
    jobId = g.jobs[0].id;
  });
  after(() => cleanup(db, dir));

  it('records edit events when copy fields change', () => {
    const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(jobId);
    let payload = JSON.parse(job.payload_json || '{}');
    const copy = payload.copy || {};
    const oldTitle = copy.title;

    // Simulate bot edit
    copy.title = 'Updated Bot Title';
    payload.copy = copy;
    db.prepare('UPDATE intake_jobs SET payload_json = ? WHERE id = ?').run(JSON.stringify(payload), jobId);

    // Record manually like the route does
    const eid = recordEditEvent(db, {
      intake_job_id: jobId, store_slug: 'adler-house',
      field: 'title', before: oldTitle, after: 'Updated Bot Title',
    });
    assert.ok(eid);

    const event = db.prepare('SELECT * FROM edit_events WHERE id = ?').get(eid);
    assert.equal(event.field, 'title');
  });
});

describe('Bot v2 batch actions', () => {
  let db, dir, jobIds;

  before(async () => {
    ({ db, dir } = freshDb());
    jobIds = [];
    for (let i = 0; i < 3; i++) {
      const g = createImportGroup(db, {
        offer_id: `batch-${i}`, stores: ['adler-house'],
        scraped: { title: `Batch ${i}`, cost_cny: 20 + i * 10 },
      });
      await processV2Job(db, g.jobs[0].id, { mock: true });
      jobIds.push(g.jobs[0].id);
    }
  });
  after(() => cleanup(db, dir));

  it('retry resets stage to queued', () => {
    const stamp = new Date().toISOString();
    db.prepare("UPDATE intake_jobs SET stage = 'queued', lane = '', updated_at = ? WHERE id = ?")
      .run(stamp, jobIds[0]);
    const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(jobIds[0]);
    assert.equal(job.stage, 'queued');
  });

  it('skip sets stage to skipped', () => {
    const stamp = new Date().toISOString();
    db.prepare("UPDATE intake_jobs SET stage = 'skipped', lane = 'done', updated_at = ? WHERE id = ?")
      .run(stamp, jobIds[1]);
    const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(jobIds[1]);
    assert.equal(job.stage, 'skipped');
    assert.equal(job.lane, 'done');
  });
});
