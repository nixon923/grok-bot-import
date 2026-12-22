/**
 * S12 — SEO_TITLE_SIMPLE buyer keywords prompt + DB migration.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { openDatabase } from '../server/db.js';
import { initCrypto } from '../server/crypto.js';
import {
  SEO_TITLE_SIMPLE_SYSTEM_PROMPT,
  SEO_TITLE_SIMPLE_USER_PROMPT,
  LISTING_ALL_IN_ONE_SYSTEM_PROMPT,
} from '../server/pipelinePrompts.js';
import {
  SEO_TITLE_SIMPLE_SYSTEM_PROMPT_LEGACY,
  SEO_TITLE_SIMPLE_USER_PROMPT_LEGACY,
} from '../server/seoPromptLegacy.js';
import { EXPECTED_HASHES, LEGACY_SEO_HASHES } from './fixtures/original-prompts/pipeline-prompts.original.js';

function sha(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

describe('S12 SEO_TITLE_SIMPLE prompt content', () => {
  it('includes buyer keywords, material mapping, seasons, and few-shot anti-stuffing', () => {
    assert.match(SEO_TITLE_SIMPLE_SYSTEM_PROMPT, /BUYER KEYWORDS/);
    assert.match(SEO_TITLE_SIMPLE_SYSTEM_PROMPT, /Women's → Vegan Leather/);
    assert.match(SEO_TITLE_SIMPLE_SYSTEM_PROMPT, /Men's → Man-Made Leather/);
    assert.match(SEO_TITLE_SIMPLE_SYSTEM_PROMPT, /Winter Spring/);
    assert.match(SEO_TITLE_SIMPLE_SYSTEM_PROMPT, /NO stuffing/);
    assert.match(SEO_TITLE_SIMPLE_SYSTEM_PROMPT, /oversized bomber jacket/);
    assert.match(SEO_TITLE_SIMPLE_USER_PROMPT, /TITLE_KEYWORDS_JSON is \[\] or empty/);
    assert.match(LISTING_ALL_IN_ONE_SYSTEM_PROMPT, /Never stuff/);
  });

  it('snapshot hashes match S12 fixture', () => {
    assert.equal(sha(SEO_TITLE_SIMPLE_SYSTEM_PROMPT), EXPECTED_HASHES.SEO_TITLE_SIMPLE_SYSTEM_PROMPT);
    assert.equal(sha(SEO_TITLE_SIMPLE_USER_PROMPT), EXPECTED_HASHES.SEO_TITLE_SIMPLE_USER_PROMPT);
  });

  it('legacy file matches pre-S12 hashes', () => {
    assert.equal(sha(SEO_TITLE_SIMPLE_SYSTEM_PROMPT_LEGACY), LEGACY_SEO_HASHES.SEO_TITLE_SIMPLE_SYSTEM_PROMPT);
    assert.equal(sha(SEO_TITLE_SIMPLE_USER_PROMPT_LEGACY), LEGACY_SEO_HASHES.SEO_TITLE_SIMPLE_USER_PROMPT);
  });
});

describe('S12 copy_prompts migration', () => {
  let db, dir;

  before(() => {
    if (!process.env.APP_SECRET) process.env.APP_SECRET = 's12-migrate-test';
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-s12-'));
    initCrypto(dir);
    db = openDatabase({ dataDir: dir });
  });
  after(() => {
    try { db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('upgrades unmodified legacy seo row to S12 default', () => {
    db.prepare(`
      UPDATE copy_prompts SET system_prompt = ?, user_prompt = ?, updated_at = datetime('now') WHERE id = 'seo'
    `).run(SEO_TITLE_SIMPLE_SYSTEM_PROMPT_LEGACY, SEO_TITLE_SIMPLE_USER_PROMPT_LEGACY);

    db.prepare("DELETE FROM settings WHERE key = 'migration_seo_prompt_s12'").run();

    db.close();
    db = openDatabase({ dataDir: dir });

    const row = db.prepare("SELECT system_prompt, user_prompt FROM copy_prompts WHERE id = 'seo'").get();
    assert.equal(row.system_prompt, SEO_TITLE_SIMPLE_SYSTEM_PROMPT);
    assert.equal(row.user_prompt, SEO_TITLE_SIMPLE_USER_PROMPT);
  });

  it('appends S12 buyer keywords to customized seo prompt', () => {
    const custom = 'CUSTOM SEO PROMPT';
    db.prepare(`UPDATE copy_prompts SET system_prompt = ?, user_prompt = ?, updated_at = datetime('now') WHERE id = 'seo'`)
      .run(custom, custom);
    db.prepare("DELETE FROM settings WHERE key = 'migration_seo_prompt_s12'").run();
    db.prepare("DELETE FROM settings WHERE key = 'migration_copy_prompt_append_s15'").run();

    db.close();
    db = openDatabase({ dataDir: dir });

    const row = db.prepare("SELECT system_prompt FROM copy_prompts WHERE id = 'seo'").get();
    assert.ok(row.system_prompt.startsWith(custom));
    assert.match(row.system_prompt, /BUYER KEYWORDS/);
  });
});