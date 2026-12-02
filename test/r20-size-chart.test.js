/**
 * R20: the size chart written to Shopify matches the store format exactly
 * (h3 + table.size-chart with .header / .label cells, "in / cm" values, no inline styles).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeSizeChartHtml,
  renderSizeChartHtml,
  sanitizeSizeChartHtml,
  sizeChartHtmlForListing,
} from '../server/importv2/sizeChart.js';
import { _test } from '../server/importv2/shopifyPush.js';

/** The store's sample, with the rows filled in. Whitespace between tags is not significant. */
const GOLDEN = `<h3>Size Chart</h3>
<table class="size-chart"><thead><tr><th class="header">SIZE</th><th class="header">BUST<br><span>(in / cm)</span></th><th class="header">LENGTH<br><span>(in / cm)</span></th></tr></thead>
<tbody><tr><td class="label">S</td><td>33 / 84</td><td>39 / 100</td></tr>
<tr><td class="label">M</td><td>35 / 88</td><td>40 / 102</td></tr>
<tr><td class="label">L</td><td>36 / 92</td><td>41 / 104</td></tr></tbody></table>`;

const squash = (html) => String(html).replace(/>\s+</g, '><').trim();

describe('renderSizeChartHtml', () => {
  it('cm-only data renders exactly the store format', () => {
    const html = renderSizeChartHtml({
      headers: ['Size', 'Bust (cm)', 'Length (cm)'],
      rows: [['S', '84', '100'], ['M', '88', '102'], ['L', '92', '104']],
    });
    assert.equal(squash(html), squash(GOLDEN));
  });

  it('data already in "in / cm" is kept as is', () => {
    const html = renderSizeChartHtml({
      headers: ['SIZE', 'BUST (in / cm)', 'LENGTH (in / cm)'],
      rows: [['S', '33 / 84', '39 / 100'], ['M', '35 / 88', '40 / 102'], ['L', '36 / 92', '41 / 104']],
    });
    assert.equal(squash(html), squash(GOLDEN));
  });

  it('inch-only data gains the cm half, and ranges convert both ends', () => {
    const html = renderSizeChartHtml({ headers: ['Size', 'Waist (in)', 'Hip (cm)'], rows: [['M', '28', '90-94']] });
    assert.match(html, /<td>28 \/ 71<\/td>/);
    assert.match(html, /<td>35-37 \/ 90-94<\/td>/);
  });

  it('has no inline styles and the exact classes', () => {
    const html = renderSizeChartHtml({ headers: ['Size', 'Bust (cm)'], rows: [['S', '84']] });
    assert.ok(!/style=/.test(html));
    assert.ok(html.startsWith('<h3>Size Chart</h3>'));
    assert.ok(html.includes('<table class="size-chart">'));
    assert.ok(html.includes('<th class="header">SIZE</th>'));
    assert.ok(html.includes('<td class="label">S</td>'));
  });

  it('escapes text and rejects empty charts', () => {
    assert.match(renderSizeChartHtml({ headers: ['Size', 'Hip & Thigh'], rows: [['S', '1']] }), /HIP &amp; THIGH/);
    assert.ok(!renderSizeChartHtml({ headers: ['Size', 'Hip<script>x</script>'], rows: [['S', '1']] }).includes('<script'));
    assert.equal(renderSizeChartHtml(null), '');
    assert.equal(renderSizeChartHtml({ headers: ['Size'], rows: [] }), '');
  });
});

describe('sanitizeSizeChartHtml keeps the format tags', () => {
  it('keeps h3 and span, drops scripts', () => {
    const out = sanitizeSizeChartHtml(`${GOLDEN}<script>alert(1)</script>`);
    assert.ok(out.includes('<h3>Size Chart</h3>'));
    assert.ok(out.includes('<span>(in / cm)</span>'));
    assert.ok(!out.includes('<script'));
  });
});

describe('normalizeSizeChartHtml', () => {
  it('leaves a correct chart unchanged (idempotent)', () => {
    assert.equal(squash(normalizeSizeChartHtml(GOLDEN)), squash(GOLDEN));
    assert.equal(normalizeSizeChartHtml(normalizeSizeChartHtml(GOLDEN)), normalizeSizeChartHtml(GOLDEN));
  });

  it('rebuilds an old inline-styled "Size Guide" table into the store format', () => {
    const old = '<div class="size-chart" style="margin-top:16px"><p><strong>Size Guide</strong></p>'
      + '<table style="border-collapse:collapse"><thead><tr style="background:#f4f4f4"><th style="border:1px solid #ddd">Size</th><th style="border:1px solid #ddd">Bust (cm)</th><th>Length (cm)</th></tr></thead>'
      + '<tbody><tr><td style="x">S</td><td>84</td><td>100</td></tr><tr><td>M</td><td>88</td><td>102</td></tr><tr><td>L</td><td>92</td><td>104</td></tr></tbody></table></div>';
    assert.equal(squash(normalizeSizeChartHtml(old)), squash(GOLDEN));
  });

  it('rebuilds a pasted plain table with no classes or header tags', () => {
    const pasted = '<table><tr><td>Size</td><td>Bust (cm)</td><td>Length (cm)</td></tr><tr><td>S</td><td>84</td><td>100</td></tr><tr><td>M</td><td>88</td><td>102</td></tr><tr><td>L</td><td>92</td><td>104</td></tr></table>';
    assert.equal(squash(normalizeSizeChartHtml(pasted)), squash(GOLDEN));
  });

  it('an unreadable chart is returned sanitized, not dropped', () => {
    const odd = '<table class="size-chart"><tr><td>S</td><td>90</td></tr></table>';
    assert.ok(normalizeSizeChartHtml(odd).includes('<table'));
    assert.equal(normalizeSizeChartHtml(''), '');
  });
});

describe('listing size chart source', () => {
  const stage1 = { size_chart: { headers: ['Size', 'Bust (cm)', 'Length (cm)'], rows: [['S', '84', '100'], ['M', '88', '102'], ['L', '92', '104']] } };

  it('the AI chart wins, and both come out in store format', () => {
    assert.equal(squash(sizeChartHtmlForListing({ ai_size_chart_html: GOLDEN }, {})), squash(GOLDEN));
    // Real supplier chart lives in payload.size_chart or payload.stage1.size_chart (not second arg).
    assert.equal(squash(sizeChartHtmlForListing({ size_chart: stage1.size_chart }, {})), squash(GOLDEN));
    assert.equal(sizeChartHtmlForListing({}, {}), '');
  });

  it('the Shopify description carries the store format for clothing', () => {
    const payload = {
      tags: ['WOMEN', 'DRESSES'],
      shopifyOptions: [{ name: 'Size', values: [{ name: 'S' }] }],
      variantCombinations: [{ optionValues: ['S'], skuId: '1', price: 50 }],
      images: [],
      ai_size_chart_html: GOLDEN,
    };
    const { input } = _test.buildProductSetInput(payload, stage1, { title: 'Dress', description_html: '<p>Silk.</p>', price: '44.99', compare_tier: 'none' }, 'o1', 'Color', 'Size', { market: 'US', name: 'Adler House' });
    assert.ok(input.descriptionHtml.includes('<h3>Size Chart</h3>'));
    assert.ok(input.descriptionHtml.includes('<table class="size-chart">'));
    assert.ok(input.descriptionHtml.includes('<td class="label">S</td><td>33 / 84</td>'));
    assert.ok(!input.descriptionHtml.includes('Size Guide'));
    assert.equal(input.status, 'DRAFT');
  });
});
