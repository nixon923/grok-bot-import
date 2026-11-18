import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';

describe('Import v2 schema', () => {
  let db;
  let dir;

  function freshDb() {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-iv2-'));
    return openDatabase({ dataDir: dir });
  }

  after(() => {
    try { if (db) db.close(); } catch {}
    try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  it('creates all v2 tables and is idempotent', () => {
    db = freshDb();

    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
    ).all().map((r) => r.name);

    for (const t of [
      'store_rules', 'import_groups', 'import_doubts', 'edit_events',
      'learn_rules', 'supplier_offers', 'copy_versions', 'tone_stats',
      'prompt_versions', 'example_listings',
    ]) {
      assert.ok(tables.includes(t), `Missing table: ${t}`);
    }

    // Additive columns on intake_jobs
    const cols = db.prepare('PRAGMA table_info(intake_jobs)').all().map((c) => c.name);
    for (const c of ['group_id', 'lane', 'confidence', 'flags_json']) {
      assert.ok(cols.includes(c), `Missing intake_jobs column: ${c}`);
    }

    // Running again should not throw (idempotent)
    ensureImportV2Schema(db);
  });

  it('does not drop or rename existing tables', () => {
    db = freshDb();
    const existing = [
      'stores', 'brands', 'prompts', 'candidates', 'jobs',
      'copy_prompts', 'settings', 'intake_jobs',
    ];
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table'"
    ).all().map((r) => r.name);
    for (const t of existing) {
      assert.ok(tables.includes(t), `Existing table missing: ${t}`);
    }
  });

  it('seeds store_rules for adler-house and adler-bay', () => {
    db = freshDb();
    const house = db.prepare("SELECT * FROM store_rules WHERE store_slug = 'adler-house'").get();
    const bay = db.prepare("SELECT * FROM store_rules WHERE store_slug = 'adler-bay'").get();

    assert.ok(house, 'adler-house store_rules missing');
    assert.ok(bay, 'adler-bay store_rules missing');

    assert.equal(house.language, 'en');
    assert.equal(house.size_system, 'US');
    assert.equal(house.color_option_label, 'Color');

    assert.equal(bay.language, 'en-GB');
    assert.equal(bay.size_system, 'UK');
    assert.equal(bay.size_option_label, 'SIZE (UK)');
    assert.equal(bay.color_option_label, 'Colour');
    assert.equal(bay.ready_threshold, 0.85);
  });

  it('intake_jobs additive columns have correct defaults', () => {
    db = freshDb();
    db.prepare(`
      INSERT INTO intake_jobs (id, url, url_key, store_slug, created_at, updated_at)
      VALUES ('test1', 'https://example.com', 'key1', 'adler-house', '2024-01-01', '2024-01-01')
    `).run();

    const row = db.prepare("SELECT group_id, lane, confidence, flags_json FROM intake_jobs WHERE id = 'test1'").get();
    assert.equal(row.group_id, '');
    assert.equal(row.lane, '');
    assert.equal(row.confidence, 0);
    assert.equal(row.flags_json, '[]');
  });

  it('v2 tables do not default status to active', () => {
    db = freshDb();
    const tables = ['import_groups', 'import_doubts', 'supplier_offers'];
    for (const t of tables) {
      const cols = db.prepare(`PRAGMA table_info(${t})`).all();
      for (const col of cols) {
        if (col.name === 'status') {
          assert.notEqual(col.dflt_value, "'active'", `${t}.status should not default to active`);
        }
      }
    }
  });
});
