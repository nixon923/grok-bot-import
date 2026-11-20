/**
 * Import v2 — Doubts, learning loop, edit events tests.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { createImportGroup, processV2Job } from '../server/importv2/pipeline.js';
import {
  answerDoubt, learnVariantAlias, recordEditEvent,
  listLearnRules, toggleLearnRule, deleteLearnRule, listOpenDoubts,
} from '../server/importv2/learn.js';

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-iv2-'));
  const db = openDatabase({ dataDir: dir });
  return { db, dir };
}

function cleanup(db, dir) {
  try { if (db) db.close(); } catch {}
  try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

describe('answerDoubt', () => {
  let db, dir;

  before(async () => {
    ({ db, dir } = freshDb());
    // Create a job with doubts (no cost + apparel = doubts)
    const group = createImportGroup(db, {
      offer_id: 'doubt-test', stores: ['adler-house'],
      scraped: { title: 'Dress Item', category: 'clothing' },
    });
    await processV2Job(db, group.jobs[0].id, { mock: true });
  });
  after(() => cleanup(db, dir));

  it('answers an open doubt', () => {
    const doubts = listOpenDoubts(db, { store: 'adler-house' });
    assert.ok(doubts.length > 0, 'Should have open doubts');

    const doubt = doubts[0];
    const result = answerDoubt(db, doubt.id, { answer: 'Yes', remember: true });
    assert.equal(result.doubt.status, 'answered');
    assert.equal(result.doubt.answer, 'Yes');
    assert.ok(result.job_lane, 'Should return job_lane');
  });

  it('creates a learn rule when remember is true', () => {
    const rules = listLearnRules(db, 'adler-house');
    assert.ok(rules.length > 0, 'Should have created a learn rule');
    assert.equal(rules[0].source, 'answer');
  });

  it('throws on already-answered doubt', () => {
    const doubts = db.prepare("SELECT * FROM import_doubts WHERE status = 'answered' LIMIT 1").all();
    assert.ok(doubts.length > 0);
    assert.throws(() => answerDoubt(db, doubts[0].id, { answer: 'No' }), /already answered/);
  });

  it('throws on nonexistent doubt', () => {
    assert.throws(() => answerDoubt(db, 'nonexistent', { answer: 'Yes' }), /not found/);
  });
});

describe('learnVariantAlias', () => {
  let db, dir;

  before(() => { ({ db, dir } = freshDb()); });
  after(() => cleanup(db, dir));

  it('creates an alias learn rule', () => {
    const id = learnVariantAlias(db, 'adler-house', 'army green', 'Olive');
    assert.ok(id);
    const rule = db.prepare('SELECT * FROM learn_rules WHERE id = ?').get(id);
    assert.equal(rule.kind, 'alias');
    assert.equal(rule.before, 'army green');
    assert.equal(rule.after, 'Olive');
    assert.equal(rule.scope, 'variant');
  });

  it('returns null for identical before/after', () => {
    const id = learnVariantAlias(db, 'adler-house', 'Black', 'Black');
    assert.equal(id, null);
  });
});

describe('recordEditEvent', () => {
  let db, dir;

  before(() => { ({ db, dir } = freshDb()); });
  after(() => cleanup(db, dir));

  it('records a title edit', () => {
    const id = recordEditEvent(db, {
      intake_job_id: 'job1', store_slug: 'adler-house',
      field: 'title', before: 'Old Title', after: 'New Title',
    });
    assert.ok(id);
    const event = db.prepare('SELECT * FROM edit_events WHERE id = ?').get(id);
    assert.equal(event.field, 'title');
    assert.equal(event.before, 'Old Title');
    assert.equal(event.after, 'New Title');
  });

  it('returns null when before equals after', () => {
    const id = recordEditEvent(db, {
      intake_job_id: 'job1', store_slug: 'adler-house',
      field: 'title', before: 'Same', after: 'Same',
    });
    assert.equal(id, null);
  });
});

describe('listLearnRules', () => {
  let db, dir;

  before(() => {
    ({ db, dir } = freshDb());
    learnVariantAlias(db, 'adler-house', 'green', 'Olive');
    learnVariantAlias(db, '*', 'grey', 'Gray');
    learnVariantAlias(db, 'adler-bay', 'grey', 'Grey');
  });
  after(() => cleanup(db, dir));

  it('includes store-specific and global rules', () => {
    const rules = listLearnRules(db, 'adler-house');
    const texts = rules.map((r) => r.text);
    assert.ok(texts.some((t) => t.includes('Olive')), 'Should include store rule');
    assert.ok(texts.some((t) => t.includes('Gray')), 'Should include global rule');
    assert.ok(!texts.some((t) => t.includes('Grey')), 'Should not include other store rule');
  });
});

describe('toggleLearnRule', () => {
  let db, dir;

  before(() => { ({ db, dir } = freshDb()); });
  after(() => cleanup(db, dir));

  it('deactivates and reactivates a rule', () => {
    const id = learnVariantAlias(db, 'adler-house', 'beige', 'Sand');
    let rule = toggleLearnRule(db, id, false);
    assert.equal(rule.active, 0);
    rule = toggleLearnRule(db, id, true);
    assert.equal(rule.active, 1);
  });
});

describe('deleteLearnRule', () => {
  let db, dir;

  before(() => { ({ db, dir } = freshDb()); });
  after(() => cleanup(db, dir));

  it('removes a rule', () => {
    const id = learnVariantAlias(db, 'adler-house', 'coffee', 'Brown');
    deleteLearnRule(db, id);
    const rule = db.prepare('SELECT * FROM learn_rules WHERE id = ?').get(id);
    assert.equal(rule, undefined);
  });
});

describe('listOpenDoubts', () => {
  let db, dir;

  before(async () => {
    ({ db, dir } = freshDb());
    // Create jobs that produce doubts
    const g1 = createImportGroup(db, {
      offer_id: 'open-d1', stores: ['adler-house'],
      scraped: { title: 'Item 1', category: 'clothing' },
    });
    await processV2Job(db, g1.jobs[0].id, { mock: true });
    const g2 = createImportGroup(db, {
      offer_id: 'open-d2', stores: ['adler-bay'],
      scraped: { title: 'Item 2', category: 'shoes' },
    });
    await processV2Job(db, g2.jobs[0].id, { mock: true });
  });
  after(() => cleanup(db, dir));

  it('returns open doubts', () => {
    const doubts = listOpenDoubts(db);
    assert.ok(doubts.length > 0);
    assert.ok(doubts.every((d) => d.status === 'open'));
  });

  it('filters by store', () => {
    const doubts = listOpenDoubts(db, { store: 'adler-house' });
    assert.ok(doubts.every((d) => d.store_slug === 'adler-house'));
  });
});
