/**
 * FIX_S5 Part 2.3 spy + plugin helpers.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  LISTING_ALL_IN_ONE_SYSTEM_PROMPT,
  LISTING_ALL_IN_ONE_USER_PROMPT,
  SEO_TITLE_SIMPLE_SYSTEM_PROMPT,
  SEO_TITLE_SIMPLE_USER_PROMPT,
  SPY_LISTING_SYSTEM_PROMPT,
} from '../server/pipelinePrompts.js';
import { EXPECTED_HASHES } from './fixtures/original-prompts/pipeline-prompts.original.js';
import { convertToStoreCurrency } from '../server/spy/fx.js';
import { extractSpySizeChart } from '../server/spy/sizeChartExtract.js';
import { normalizeCompetitorShoeSizes } from '../server/spy/shoeNormalize.js';
import { buildV2ListingPrompt } from '../server/importv2/copyV2.js';
import { applyShiftDown } from '../server/importv2/sizeChart.js';
import { landedFromSupplier } from '../server/charmPricing.js';
import { quoteFromCogsV2 } from '../server/pricing.js';
import { patchImportItem } from '../server/importv2/editItem.js';
import { openDatabase } from '../server/db.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function sha(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

describe('spy_listing does not alter locked listing prompts', () => {
  it('LISTING_ALL_IN_ONE hashes unchanged', () => {
    assert.equal(sha(LISTING_ALL_IN_ONE_SYSTEM_PROMPT), EXPECTED_HASHES.LISTING_ALL_IN_ONE_SYSTEM_PROMPT);
    assert.equal(sha(LISTING_ALL_IN_ONE_USER_PROMPT), EXPECTED_HASHES.LISTING_ALL_IN_ONE_USER_PROMPT);
    assert.equal(sha(SEO_TITLE_SIMPLE_SYSTEM_PROMPT), EXPECTED_HASHES.SEO_TITLE_SIMPLE_SYSTEM_PROMPT);
    assert.equal(sha(SEO_TITLE_SIMPLE_USER_PROMPT), EXPECTED_HASHES.SEO_TITLE_SIMPLE_USER_PROMPT);
    assert.match(SPY_LISTING_SYSTEM_PROMPT, /do not/i);
  });

  it('buildV2ListingPrompt injects competitor inspiration when source is spy', () => {
    // Spy source with competitor_title: should inject "Competitor title (inspiration, do not copy verbatim)"
    // into CUSTOM_INSTRUCTIONS, so "Competitor title" appears in the user prompt (or system if template uses it).
    const spy = buildV2ListingPrompt({
      product: { keyword_phrase: 'Women Heels', variants: [] },
      payload: {
        source: 'spy',
        title: 'Competitor Title',
        competitor_title: 'Rival Brand Heels',
        competitor_description: '<p>Beautiful heels for every occasion.</p>',
        tags: ['WOMEN', 'SHOES'],
      },
      store: { market: 'US', name: 'Adler House' },
      brandName: 'Elara',
      productType: 'WOMEN>SHOES',
    });
    const plugin = buildV2ListingPrompt({
      product: { keyword_phrase: 'Women Heels', variants: [] },
      payload: { source: 'plugin', title: 'Supplier' },
      store: { market: 'US', name: 'Adler House' },
      brandName: 'Elara',
      productType: 'WOMEN>SHOES',
    });
    // Spy and plugin prompts must differ (competitor inspiration is injected for spy)
    assert.notEqual(spy.system, plugin.system);
    // The user or system prompt must contain "competitor" from the injected inspiration line
    const combined = spy.system + spy.user;
    assert.match(combined, /competitor/i);
  });
});

describe('spy currency conversion', () => {
  it('converts GBP competitor price to USD store', () => {
    const usd = convertToStoreCurrency(100, 'GBP', { currency: 'USD' });
    assert.ok(usd > 120 && usd < 140);
  });

  it('converts USD to GBP store', () => {
    const gbp = convertToStoreCurrency(100, 'USD', { currency: 'GBP' });
    assert.ok(gbp > 70 && gbp < 90);
  });
});

describe('spy size chart extract', () => {
  it('finds table in body_html', () => {
    const r = extractSpySizeChart({
      body_html: '<p>Size guide</p><table><tr><th>Size</th><th>Bust</th></tr><tr><td>S</td><td>90</td></tr></table>',
    });
    assert.equal(r.found, true);
    assert.ok(r.html?.includes('<table'));
  });

  it('returns none when missing', () => {
    const r = extractSpySizeChart({ body_html: '<p>No chart</p>' });
    assert.equal(r.found, false);
  });
});

describe('spy shoe mislabel US → UK', () => {
  it('converts US-labeled sizes for UK store', () => {
    const out = normalizeCompetitorShoeSizes(['7', '8', '9', '10'], {
      market: 'UK',
      gender: 'women',
      competitorCurrency: 'USD',
    });
    assert.deepEqual(out, ['4.5', '5.5', '6.5', '7.5']);
  });
});

describe('manual COGS repricing', () => {
  it('patchImportItem sets charm price from cost_cny', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spy-cost-'));
    const db = openDatabase({ dataDir: dir });
    const stamp = new Date().toISOString();
    db.prepare(`UPDATE stores SET shipping_local = 0, cny_per_currency = 6.858 WHERE slug = 'adler-house'`).run();
    if (!db.prepare('SELECT slug FROM stores WHERE slug = ?').get('adler-house')) {
      db.prepare(`INSERT INTO stores (slug, name, niche, market, language, currency, currency_symbol, shipping_local, cny_per_currency, duty_pct, vat_pct, created_at, updated_at)
        VALUES ('adler-house', 'Adler House', '', 'US', 'en', 'USD', '$', 0, 6.858, 0, 0, ?, ?)`).run(stamp, stamp);
    }
    db.prepare(`INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
      VALUES ('ij_cogs', 'https://x', 'k', 'adler-house', 'spy', 'processed', '', 'review', ?, datetime('now'), datetime('now'))`)
      .run(JSON.stringify({ tags: ['WOMEN', 'CLOTHING'], copy: { title: 'Test' }, competitor_price_converted: 49.99 }));
    const r = patchImportItem(db, 'ij_cogs', { cost_cny: 50 });
    assert.equal(r.ok, true);
    const row = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('ij_cogs');
    const payload = JSON.parse(row.payload_json);
    assert.ok(Number(payload.cost_cny) === 50);
    assert.ok(Number(payload.copy.price) >= 29.99);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('sizeShiftDown3', () => {
  it('applyShiftDown shifts 3 steps', () => {
    const out = applyShiftDown(['M', 'L', 'XL'], { sizeShiftDown3: true });
    assert.deepEqual(out, ['XXS', 'XS', 'S']);
  });
});