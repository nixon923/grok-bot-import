/**
 * S15 — reimport, GMC trim, import registry, fresh jobs, copy prompt upgrades.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, loadCopyPromptsForV2 } from '../server/db.js';
import { initCrypto } from '../server/crypto.js';
import { createImportGroup, deleteImportJob } from '../server/importv2/pipeline.js';
import { descriptionPlainText } from '../server/importv2/copyV2.js';
import { lookupImportedProduct, upsertImportRegistry } from '../server/importv2/importRegistry.js';
import { upgradeSeoPromptPair } from '../server/copyPromptUpgrades.js';
import { shoeSizeRangeSummary } from '../server/importv2/shoeSizes.js';

describe('S15 fresh reimport', () => {
  let db, dir;

  before(() => {
    if (!process.env.APP_SECRET) process.env.APP_SECRET = 's15-test';
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-s15-'));
    initCrypto(dir);
    db = openDatabase({ dataDir: dir });
  });
  after(() => {
    try { db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('creates a new job when offer already exists in done-equivalent state', () => {
    const first = createImportGroup(db, { offer_id: 're-1', stores: ['adler-house'], scraped: {}, dataDir: dir });
    const jobId = first.jobs[0].id;
    db.prepare("UPDATE intake_jobs SET lane='done', shopify_product_id='gid://x/1' WHERE id=?").run(jobId);
    const second = createImportGroup(db, { offer_id: 're-1', stores: ['adler-house'], scraped: { title: 'Fresh' }, dataDir: dir });
    assert.equal(second.jobs[0].deduped, false);
    assert.notEqual(second.jobs[0].id, jobId);
    const old = db.prepare('SELECT id FROM intake_jobs WHERE id=?').get(jobId);
    assert.equal(old, undefined);
  });

  it('import_registry tracks per store', () => {
    upsertImportRegistry(db, {
      store_slug: 'adler-house',
      url_key: 'offer:re-2',
      source_url: 'https://x',
      offer_id: 're-2',
      shopify_product_id: 'gid://shopify/Product/2',
    });
    const hit = lookupImportedProduct(db, { store_slug: 'adler-house', offer_id: 're-2' });
    assert.equal(hit.imported, true);
    assert.equal(hit.shopify_product_id, 'gid://shopify/Product/2');
    const other = lookupImportedProduct(db, { store_slug: 'adler-bay', offer_id: 're-2' });
    assert.equal(other.imported, false);
  });
});

describe('S15 → R77 descriptionPlainText', () => {
  it('strips HTML tags and collapses whitespace', () => {
    const html = '<p>Hello <b>world</b>.</p><ul><li>Bullet one</li></ul>';
    const out = descriptionPlainText(html);
    assert.ok(!/</.test(out), 'no HTML tags in output');
    assert.ok(out.includes('Hello world'), 'text content preserved');
    assert.ok(out.includes('Bullet one'), 'list content preserved');
  });
});

describe('S15 copy prompts for v2', () => {
  it('loadCopyPromptsForV2 includes BUYER KEYWORDS on customized seo', () => {
    if (!process.env.APP_SECRET) process.env.APP_SECRET = 's15-prompt';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-s15-p-'));
    initCrypto(dir);
    const db = openDatabase({ dataDir: dir });
    db.prepare(`UPDATE copy_prompts SET system_prompt = ?, user_prompt = ?, updated_at = datetime('now') WHERE id = 'seo'`)
      .run('CUSTOM SEO ONLY', 'CUSTOM USER');
    const loaded = loadCopyPromptsForV2(db);
    assert.match(loaded.seo.system_prompt, /BUYER KEYWORDS/);
    assert.match(loaded.seo.system_prompt, /Vegan Leather/);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('upgradeSeoPromptPair is idempotent', () => {
    const up = upgradeSeoPromptPair('x', 'y');
    const up2 = upgradeSeoPromptPair(up.system_prompt, up.user_prompt);
    assert.equal(up.system_prompt, up2.system_prompt);
  });
});

describe('S15 shoe size display', () => {
  it('builds compact range for shoes', () => {
    const payload = {
      tags: ['WOMEN', 'SHOES'],
      shopifyOptions: [{ name: 'Size', values: [{ name: '6' }, { name: '7' }, { name: '8' }] }],
    };
    const summary = shoeSizeRangeSummary(payload, { market: 'US' }, { gender: 'women' });
    assert.equal(summary.display, 'US 6–8');
  });
});