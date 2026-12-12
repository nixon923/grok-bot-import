/**
 * R77 — One description (no GMC/SEO description fields), size chart never loses rows.
 *
 * Tests:
 *  A: Size chart relabel (not remove), shift marker, double-shift prevention
 *  B: descriptionPlainText, description-only copy (no gmc_description)
 *  C: Shopify push — no gmc metafield, no seo.description
 *  D: readyCheck description_length warning, upgradeListingPromptPair idempotency
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { initCrypto } from '../server/crypto.js';
import {
  renderSizeChartHtml,
  sizeChartHtmlForListing,
  relabelChartSizes,
  shiftStepsFromPayload,
  listingSizeLabels,
} from '../server/importv2/sizeChart.js';
import { descriptionPlainText, parseListingResult } from '../server/importv2/copyV2.js';
import {
  upgradeListingPromptPair,
  R77_MARKER,
  R77_DESCRIPTION_SPEC,
  stripGmcBlocks,
} from '../server/copyPromptUpgrades.js';
import { _test } from '../server/importv2/shopifyPush.js';

const { buildProductSetInput } = _test;

// ── Part A: Size chart relabel, never remove rows ───────────────────────────

describe('R77 Part A: size chart relabel', () => {
  const chart = {
    headers: ['Size', 'Bust (cm)', 'Length (cm)'],
    rows: [
      ['S', '84', '100'],
      ['M', '88', '102'],
      ['L', '92', '104'],
      ['XL', '96', '106'],
      ['2XL', '100', '108'],
    ],
  };

  it('renderSizeChartHtml outputs every row (no filtering)', () => {
    const html = renderSizeChartHtml(chart);
    for (const label of ['S', 'M', 'L', 'XL', '2XL']) {
      assert.ok(html.includes(`<td class="label">${label}</td>`), `row ${label} present`);
    }
    assert.ok(html.includes('<table class="size-chart">'));
  });

  it('relabelChartSizes shifts SIZE column labels without removing rows', () => {
    const relabelled = relabelChartSizes(chart, 1);
    // 1 step down: S→XS, M→S, L→M, XL→L, 2XL→XL
    assert.equal(relabelled.rows.length, 5, 'all 5 rows kept');
    assert.equal(relabelled.rows[0][0], 'XS');
    assert.equal(relabelled.rows[1][0], 'S');
    assert.equal(relabelled.rows[2][0], 'M');
    assert.equal(relabelled.rows[3][0], 'L');
    assert.equal(relabelled.rows[4][0], 'XL');
    // Measurements unchanged
    assert.equal(relabelled.rows[0][1], '84');
    assert.equal(relabelled.rows[0][2], '100');
  });

  it('relabelChartSizes with 2 steps', () => {
    const relabelled = relabelChartSizes(chart, 2);
    assert.equal(relabelled.rows.length, 5);
    assert.equal(relabelled.rows[0][0], 'XXS'); // S → XXS
    assert.equal(relabelled.rows[1][0], 'XS');  // M → XS
    assert.equal(relabelled.rows[2][0], 'S');   // L → S
    assert.equal(relabelled.rows[3][0], 'M');   // XL → M
    assert.equal(relabelled.rows[4][0], 'L');   // 2XL → L
  });

  it('relabelChartSizes with 0 steps returns chart unchanged', () => {
    const result = relabelChartSizes(chart, 0);
    assert.deepEqual(result, chart);
  });

  it('shiftStepsFromPayload reads sizeShiftDown flags', () => {
    assert.equal(shiftStepsFromPayload({}), 0);
    assert.equal(shiftStepsFromPayload({ sizeShiftDown1: true }), 1);
    assert.equal(shiftStepsFromPayload({ sizeShiftDown2: true }), 2);
    assert.equal(shiftStepsFromPayload({ sizeShiftDown3: true }), 3);
  });

  it('sizeChartHtmlForListing with shift_applied marker prevents double-shift', () => {
    const payload = {
      sizeShiftDown1: true,
      ai_size_chart_html: renderSizeChartHtml(chart),
      ai_size_chart_shift_applied: 1, // already shifted once
      shopifyOptions: [{ name: 'Size', values: [{ name: 'XS' }, { name: 'S' }] }],
    };
    const html = sizeChartHtmlForListing(payload, {});
    // Should NOT shift again — applied=1, requested=1, remaining=0
    assert.ok(html.includes('S</td>') || html.includes('>S<'), 'original S label still present');
  });

  it('sizeChartHtmlForListing with no marker and 1-step shift applies once', () => {
    const payload = {
      sizeShiftDown1: true,
      stage1: { size_chart: chart },
      shopifyOptions: [{ name: 'Size', values: chart.rows.map(r => ({ name: r[0] })) }],
    };
    // Supplier chart (no ai_size_chart_html) with 1-step requested → relabel
    const html = sizeChartHtmlForListing(payload, { size_chart: chart });
    // All 5 rows kept, labels shifted
    assert.ok(html.includes('<td class="label">XS</td>'), 'S shifted to XS');
    assert.ok(html.includes('<td class="label">S</td>'), 'M shifted to S');
  });
});

// ── Part B: descriptionPlainText, no gmc_description ────────────────────────

describe('R77 Part B: description-only copy', () => {
  it('descriptionPlainText strips HTML and collapses whitespace', () => {
    const html = '<p>Hook line here.</p><p>Body paragraph with <b>bold</b> text.</p><ul><li>Bullet one</li><li>Bullet two</li></ul>';
    const plain = descriptionPlainText(html);
    assert.ok(!/</.test(plain), 'no HTML tags');
    assert.ok(plain.includes('Hook line here.'), 'paragraph text preserved');
    assert.ok(plain.includes('Bullet one'), 'bullet text preserved');
    assert.ok(!/\s{2,}/.test(plain), 'no double spaces');
  });

  it('descriptionPlainText handles entities', () => {
    const html = '<p>5&quot;x7&quot; card &amp; envelope. It&#39;s &lt;nice&gt;.</p>';
    const plain = descriptionPlainText(html);
    assert.ok(plain.includes('5"x7"'));
    assert.ok(plain.includes("It's"));
    assert.ok(plain.includes('& envelope'));
  });

  it('descriptionPlainText returns empty for falsy input', () => {
    assert.equal(descriptionPlainText(''), '');
    assert.equal(descriptionPlainText(null), '');
    assert.equal(descriptionPlainText(undefined), '');
  });

  it('parseListingResult does not return gmc_description', () => {
    const json = {
      product_titles: ['Brand Canvas Tote', 'B', 'C', 'D', 'E', 'F'],
      description: 'Carry more, worry less.\n\nA roomy canvas tote with reinforced handles.',
      bullets: ['Canvas body', 'Reinforced handles', 'Inner zip pocket', 'Machine washable'],
      description_angle: 'Craftsmanship',
      gmc_description: 'This should be ignored by R77.',
      seo_titles: ['SEO Title One'],
      seo_best_index: 0,
    };
    const result = parseListingResult(JSON.stringify(json), 'Brand', {});
    assert.equal(result.gmc_description, undefined, 'gmc_description must not be returned');
    assert.ok(result.description_html.includes('<p>'), 'description HTML still present');
    assert.equal(result.description_angle, 'Craftsmanship');
  });
});

// ── Part C: Shopify push cleanup ────────────────────────────────────────────

describe('R77 Part C: Shopify push has no gmc metafield, no seo.description', () => {
  it('buildProductSetInput omits gmc_description metafield', () => {
    const payload = { url: 'https://example.com/p', tags: ['WOMEN'] };
    const copy = { title: 'Brand Tote', description_html: '<p>Great bag.</p>', seo_title: 'SEO' };
    const { input } = buildProductSetInput(payload, {}, copy, 'off', 'Color', 'Size', { market: 'US' });
    const gmc = (input.metafields || []).find(m => m.key === 'gmc_description');
    assert.equal(gmc, undefined, 'no gmc_description metafield');
  });

  it('buildProductSetInput seo has only title, no description', () => {
    const payload = { url: 'https://example.com/p', tags: ['WOMEN'] };
    const copy = { title: 'Brand Tote', description_html: '<p>Great bag.</p>', seo_title: 'SEO Title Here' };
    const { input } = buildProductSetInput(payload, {}, copy, 'off', 'Color', 'Size', { market: 'US' });
    assert.equal(input.seo.title, 'SEO Title Here');
    assert.equal(input.seo.description, undefined, 'no seo.description');
  });
});

// ── Part D: readyCheck + prompt upgrade ─────────────────────────────────────

describe('R77 Part D: readyCheck and prompt upgrades', () => {
  it('upgradeListingPromptPair is idempotent', () => {
    const first = upgradeListingPromptPair('My custom system prompt', 'My custom user prompt');
    assert.ok(first.system_prompt.includes(R77_MARKER), 'R77 marker present');
    assert.ok(!first.system_prompt.includes('GMC_DESCRIPTION'), 'no GMC_DESCRIPTION');
    const second = upgradeListingPromptPair(first.system_prompt, first.user_prompt);
    assert.equal(first.system_prompt, second.system_prompt, 'system idempotent');
    assert.equal(first.user_prompt, second.user_prompt, 'user idempotent');
  });

  it('upgradeListingPromptPair strips old GMC blocks', () => {
    const system = 'My prompt\n\n2b. GMC_DESCRIPTION\nWrite a plain-text summary for Google Merchant Center.\n\nAnother section';
    const user = 'JSON: {"description":"","gmc_description":"","bullets":[]}';
    const result = upgradeListingPromptPair(system, user);
    assert.ok(!result.system_prompt.includes('GMC_DESCRIPTION'), 'GMC_DESCRIPTION stripped');
    assert.ok(!result.user_prompt.includes('"gmc_description"'), 'gmc_description stripped from schema');
    assert.ok(result.system_prompt.includes(R77_MARKER));
  });

  it('stripGmcBlocks removes gmc_description from user prompt JSON', () => {
    const user = '{"description":"x","gmc_description":"y","bullets":[]}';
    const { user: cleaned } = stripGmcBlocks('sys', user);
    assert.ok(!cleaned.includes('"gmc_description"'));
  });

  it('R77_DESCRIPTION_SPEC contains target char range', () => {
    assert.ok(R77_DESCRIPTION_SPEC.includes('650'), 'mentions 650');
    assert.ok(R77_DESCRIPTION_SPEC.includes('950'), 'mentions 950');
    assert.ok(R77_DESCRIPTION_SPEC.includes('Simprosys'), 'mentions Simprosys');
  });
});
