/**
 * Import v2 — Regen and copy version tests (mock only, no real API calls).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import { saveVersion, listVersions, chooseVersion, shuffleBrand, recordToneChoice } from '../server/importv2/regen.js';

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-iv2-regen-'));
  const db = openDatabase({ dataDir: dir });
  return { db, dir };
}

function cleanup(db, dir) {
  try { if (db) db.close(); } catch {}
  try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function insertJob(db, { id = 'ij_r1', storeSlug = 'adler-house', payload = {} } = {}) {
  db.prepare(`
    INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
    VALUES (?, 'https://example.com', ?, ?, 'plugin', 'processed', 'ig_test', 'ready', ?, datetime('now'), datetime('now'))
  `).run(id, `key-${id}`, storeSlug, JSON.stringify(payload));
}

// ── saveVersion ───────────────────────────────────────────────────────────────

describe('saveVersion', () => {
  let db, dir;
  before(() => ({ db, dir } = freshDb()));
  after(() => cleanup(db, dir));

  it('creates a copy_version record', () => {
    insertJob(db, { id: 'ij_sv1' });
    const vId = saveVersion(db, { jobId: 'ij_sv1', field: 'title', body: 'My Title', tone: '', hint: '' });
    assert.ok(vId.startsWith('cv_'), 'version id should start with cv_');
    const row = db.prepare("SELECT * FROM copy_versions WHERE id=?").get(vId);
    assert.ok(row, 'version row should exist');
    assert.equal(row.job_id, 'ij_sv1');
    assert.equal(row.field, 'title');
    assert.equal(row.body, 'My Title');
    assert.equal(row.chosen, 0);
  });

  it('trims to 5 versions per (jobId, field), keeping newest', () => {
    insertJob(db, { id: 'ij_sv2' });
    const ids = [];
    for (let i = 1; i <= 7; i++) {
      ids.push(saveVersion(db, { jobId: 'ij_sv2', field: 'description', body: `Body ${i}` }));
    }
    const all = db.prepare("SELECT * FROM copy_versions WHERE job_id='ij_sv2' AND field='description' ORDER BY created_at DESC").all();
    assert.equal(all.length, 5, 'should trim to 5 versions');
    // Newest 5 should be ids[2..6]
    const remaining = all.map((r) => r.id);
    // The last 5 saved should remain (most recent)
    for (const id of ids.slice(-5)) {
      assert.ok(remaining.includes(id), `Version ${id} should still exist`);
    }
    // The first 2 should be gone
    for (const id of ids.slice(0, 2)) {
      assert.ok(!remaining.includes(id), `Old version ${id} should be trimmed`);
    }
  });

  it('different fields are independent (each can have 5)', () => {
    insertJob(db, { id: 'ij_sv3' });
    for (let i = 1; i <= 5; i++) {
      saveVersion(db, { jobId: 'ij_sv3', field: 'title', body: `Title ${i}` });
      saveVersion(db, { jobId: 'ij_sv3', field: 'seo_title', body: `SEO ${i}` });
    }
    const titles = db.prepare("SELECT COUNT(*) as n FROM copy_versions WHERE job_id='ij_sv3' AND field='title'").get();
    const seos = db.prepare("SELECT COUNT(*) as n FROM copy_versions WHERE job_id='ij_sv3' AND field='seo_title'").get();
    assert.equal(titles.n, 5);
    assert.equal(seos.n, 5);
  });
});

// ── listVersions ──────────────────────────────────────────────────────────────

describe('listVersions', () => {
  let db, dir;
  before(() => ({ db, dir } = freshDb()));
  after(() => cleanup(db, dir));

  it('returns versions newest first', () => {
    insertJob(db, { id: 'ij_lv1' });
    saveVersion(db, { jobId: 'ij_lv1', field: 'title', body: 'First' });
    saveVersion(db, { jobId: 'ij_lv1', field: 'title', body: 'Second' });
    saveVersion(db, { jobId: 'ij_lv1', field: 'title', body: 'Third' });

    const versions = listVersions(db, 'ij_lv1', 'title');
    assert.equal(versions.length, 3);
    assert.equal(versions[0].body, 'Third');
    assert.equal(versions[1].body, 'Second');
    assert.equal(versions[2].body, 'First');
  });

  it('returns empty array for unknown job', () => {
    const versions = listVersions(db, 'ij_nonexistent', 'title');
    assert.ok(Array.isArray(versions));
    assert.equal(versions.length, 0);
  });
});

// ── chooseVersion ─────────────────────────────────────────────────────────────

describe('chooseVersion', () => {
  let db, dir;
  before(() => ({ db, dir } = freshDb()));
  after(() => cleanup(db, dir));

  it('sets chosen=1 for chosen version, 0 for others', () => {
    const payload = {
      copy: { title: 'Old Title', description_html: '<p>Old</p>', seo_title: 'Old SEO', brand_name: 'Elara' },
      stage1: { category: 'women-tops' },
    };
    insertJob(db, { id: 'ij_cv1', payload });

    const v1 = saveVersion(db, { jobId: 'ij_cv1', field: 'title', body: 'Version A' });
    const v2 = saveVersion(db, { jobId: 'ij_cv1', field: 'title', body: 'Version B' });
    const v3 = saveVersion(db, { jobId: 'ij_cv1', field: 'title', body: 'Version C' });

    const result = chooseVersion(db, v2, 'ij_cv1', 'title');
    assert.equal(result.ok, true);
    assert.equal(result.body, 'Version B');

    const rows = db.prepare("SELECT id, chosen FROM copy_versions WHERE job_id='ij_cv1' AND field='title'").all();
    const chosenRow = rows.find((r) => r.id === v2);
    assert.equal(chosenRow?.chosen, 1, 'chosen version should have chosen=1');
    for (const row of rows) {
      if (row.id !== v2) assert.equal(row.chosen, 0, `other version ${row.id} should have chosen=0`);
    }
  });

  it('updates payload_json copy.title when field=title chosen', () => {
    const payload = {
      copy: { title: 'Original Title', description_html: '', seo_title: 'SEO', brand_name: 'Elara' },
      stage1: {},
    };
    insertJob(db, { id: 'ij_cv2', payload });

    const v1 = saveVersion(db, { jobId: 'ij_cv2', field: 'title', body: 'Chosen Title' });
    chooseVersion(db, v1, 'ij_cv2', 'title');

    const job = db.prepare("SELECT payload_json FROM intake_jobs WHERE id='ij_cv2'").get();
    const p = JSON.parse(job.payload_json);
    assert.equal(p.copy.title, 'Chosen Title');
  });

  it('updates payload_json copy.description_html when field=description', () => {
    const payload = {
      copy: { title: 'Title', description_html: '<p>Old</p>', seo_title: 'SEO', brand_name: 'Elara' },
      stage1: {},
    };
    insertJob(db, { id: 'ij_cv3', payload });

    const v1 = saveVersion(db, { jobId: 'ij_cv3', field: 'description', body: '<p>New Description</p>' });
    chooseVersion(db, v1, 'ij_cv3', 'description');

    const job = db.prepare("SELECT payload_json FROM intake_jobs WHERE id='ij_cv3'").get();
    const p = JSON.parse(job.payload_json);
    assert.equal(p.copy.description_html, '<p>New Description</p>');
  });

  it('throws when version not found', () => {
    insertJob(db, { id: 'ij_cv4' });
    assert.throws(() => chooseVersion(db, 'cv_nonexistent', 'ij_cv4', 'title'), /not found/i);
  });
});

// ── shuffleBrand ──────────────────────────────────────────────────────────────

describe('shuffleBrand', () => {
  let db, dir;
  before(() => ({ db, dir } = freshDb()));
  after(() => cleanup(db, dir));

  it('changes the brand name', () => {
    const payload = {
      copy: { title: 'Product', brand_name: 'Elara' },
      stage1: {},
    };
    insertJob(db, { id: 'ij_sb1', payload });

    const result = shuffleBrand(db, 'ij_sb1');
    assert.ok(typeof result.brand_name === 'string', 'brand_name should be a string');
    assert.ok(result.brand_name.length > 0, 'brand_name should not be empty');
    // Should be different from current
    assert.notEqual(result.brand_name, 'Elara', 'brand_name should change');
  });

  it('updates payload_json copy.brand_name', () => {
    const payload = {
      copy: { title: 'Product', brand_name: 'Velory' },
      stage1: {},
    };
    insertJob(db, { id: 'ij_sb2', payload });

    const { brand_name } = shuffleBrand(db, 'ij_sb2');
    const job = db.prepare("SELECT payload_json FROM intake_jobs WHERE id='ij_sb2'").get();
    const p = JSON.parse(job.payload_json);
    assert.equal(p.copy.brand_name, brand_name);
  });

  it('does not use a model (no network call)', () => {
    // If this test runs, shuffleBrand completed without any model call
    const payload = { copy: { brand_name: 'Noven' }, stage1: {} };
    insertJob(db, { id: 'ij_sb3', payload });

    // Should complete synchronously
    const result = shuffleBrand(db, 'ij_sb3');
    assert.ok(result.brand_name, 'should return a brand name');
  });

  it('throws for unknown job', () => {
    assert.throws(() => shuffleBrand(db, 'ij_sb_nonexistent'), /not found/i);
  });
});

// ── recordToneChoice ──────────────────────────────────────────────────────────

describe('recordToneChoice', () => {
  let db, dir;
  before(() => ({ db, dir } = freshDb()));
  after(() => cleanup(db, dir));

  it('increments tone_stats count', () => {
    const payload = { stage1: { category: 'women-dresses' }, copy: {} };
    insertJob(db, { id: 'ij_tc1', storeSlug: 'adler-house', payload });

    recordToneChoice(db, 'ij_tc1', 'Witty');

    const row = db.prepare("SELECT count FROM tone_stats WHERE store_slug='adler-house' AND category='women-dresses' AND tone='Witty'").get();
    assert.ok(row, 'tone_stats row should exist');
    assert.equal(row.count, 1);
  });

  it('increments again on second call', () => {
    const payload = { stage1: { category: 'women-dresses' }, copy: {} };
    insertJob(db, { id: 'ij_tc2', storeSlug: 'adler-house', payload });

    recordToneChoice(db, 'ij_tc2', 'Luxury');
    recordToneChoice(db, 'ij_tc2', 'Luxury');

    const row = db.prepare("SELECT count FROM tone_stats WHERE store_slug='adler-house' AND category='women-dresses' AND tone='Luxury'").get();
    assert.ok(row?.count >= 2, 'count should be at least 2');
  });

  it('is a no-op for unknown job', () => {
    // Should not throw
    recordToneChoice(db, 'ij_tc_ghost', 'Witty');
    assert.ok(true);
  });

  it('uses category from stage1', () => {
    const payload = { stage1: { category: 'men-tops' }, copy: {} };
    insertJob(db, { id: 'ij_tc3', storeSlug: 'adler-house', payload });

    recordToneChoice(db, 'ij_tc3', 'Style');

    const row = db.prepare("SELECT count FROM tone_stats WHERE store_slug='adler-house' AND category='men-tops' AND tone='Style'").get();
    assert.ok(row, 'should use men-tops category');
    assert.equal(row.count, 1);
  });
});
