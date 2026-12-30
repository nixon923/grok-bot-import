// Smart size chart: compact JSON from Vertex/Gemini or Claude, every size kept,
// size up/down relabels only, multi-table (top + pants + fit guide), bag dimensions bullet.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseSizeChartReply,
  relabelChartSizes,
  normalizeSizeChartHtml,
  localizeSizeChartHtml,
  sizeChartHtmlForListing,
  formatDimensions,
  addDimensionsBullet,
  isBagProduct,
  shiftSizeDown,
  SIZE_CHART_JSON_PROMPT,
} from '../server/importv2/sizeChart.js';
import { extractSizeChartFromImage } from '../server/importv2/sizeChartApi.js';

const labels = (html) => [...html.matchAll(/class="label">([^<]+)/g)].map((m) => m[1]);

const SET_REPLY = JSON.stringify({
  tables: [
    { name: 'Top', unit: 'cm', headers: ['SIZE', 'BUST', 'LENGTH', 'SLEEVE'], rows: [['S', '84', '57', '59'], ['M', '88', '59', '61'], ['L', '92', '61', '63'], ['XL', '96', '63', '65'], ['2XL', '100', '65', '67']] },
    { name: 'Pants', unit: 'cm', headers: ['SIZE', 'WAIST', 'HIP', 'LENGTH'], rows: [['S', '66', '80', '78'], ['M', '70', '84', '80'], ['L', '74', '88', '82'], ['XL', '78', '92', '84'], ['2XL', '82', '96', '86']] },
  ],
  fit: [['S', '155-165', '40-50'], ['M', '160-170', '50-60'], ['L', '165-175', '57-67'], ['XL', '170-180', '65-75'], ['2XL', '175-185', '72-85']],
});

describe('smart size chart', () => {
  it('the prompt asks for compact JSON and never to drop or shift sizes', () => {
    assert.match(SIZE_CHART_JSON_PROMPT, /Never drop, merge, rename, shift or invent a size/);
    assert.match(SIZE_CHART_JSON_PROMPT, /"dimensions"/);
  });

  it('renders top, pants and fit guide tables with in/cm and lb/kg', () => {
    const { html, none } = parseSizeChartReply(SET_REPLY);
    assert.equal(none, false);
    assert.equal((html.match(/<table class="size-chart">/g) || []).length, 3);
    assert.match(html, /<p><strong>Top<\/strong><\/p>/);
    assert.match(html, /<p><strong>Pants<\/strong><\/p>/);
    assert.match(html, /<p><strong>Fit guide<\/strong><\/p>/);
    assert.match(html, /33 \/ 84/); // bust cm → in / cm
    assert.match(html, /88-110 \/ 40-50/); // weight kg → lb / kg
    assert.match(html, /WEIGHT<br><span>\(lb \/ kg\)<\/span>/);
    assert.equal(labels(html).length, 15);
  });

  it('size down relabels every table and keeps every row and measurement', () => {
    const { html } = parseSizeChartReply(SET_REPLY);
    for (const [steps, first] of [[1, 'XS'], [2, 'XXS'], [3, 'XXXS']]) {
      const out = relabelChartSizes(html, steps);
      const l = labels(out);
      assert.equal(l.length, 15, `${steps}↓ keeps all rows`);
      assert.equal(l[0], first);
      assert.equal(new Set(l.slice(0, 5)).size, 5, `${steps}↓ never merges two sizes into one`);
      assert.equal(out.replace(/class="label">[^<]+/g, ''), html.replace(/class="label">[^<]+/g, ''), 'measurements unchanged');
    }
  });

  it('a single table renders exactly as before (no section name)', () => {
    const { html } = parseSizeChartReply({ tables: [{ name: 'Top', unit: 'cm', headers: ['SIZE', 'BUST'], rows: [['S', '84'], ['M', '88']] }] });
    assert.ok(html.startsWith('<h3>Size Chart</h3>\n<table class="size-chart">'));
    assert.ok(!html.includes('<strong>'));
  });

  it('multi-table charts survive normalize, localize and the listing path', () => {
    const { html } = parseSizeChartReply(SET_REPLY);
    assert.equal(normalizeSizeChartHtml(html), html);
    const de = localizeSizeChartHtml(html, 'de');
    assert.equal((de.match(/<table/g) || []).length, 3);
    assert.match(de, /Hose/);
    const listing = sizeChartHtmlForListing({ ai_size_chart_html: html, ai_size_chart_shift_applied: 0, sizeShiftDown1: true }, {});
    assert.equal(labels(listing).length, 15);
    assert.equal(labels(listing)[0], 'XS');
  });

  it('numbers stay as printed; unknown labels and size-system columns are not altered', () => {
    const { html } = parseSizeChartReply({ tables: [{ unit: 'cm', headers: ['SIZE', 'US', 'BUST'], rows: [['M/L', '8', '90'], ['Free', '10', '94']] }] });
    assert.deepEqual(labels(relabelChartSizes(html, 2)), ['M/L', 'Free']);
    assert.match(html, /<td>8<\/td>/);
    assert.match(html, /35 \/ 90/);
  });

  it('unreadable or empty replies give nothing, never a guess', () => {
    for (const raw of ['', 'NO_CHART', '{"none":true}', 'sorry', '{"tables":[]}']) {
      assert.deepEqual(parseSizeChartReply(raw), { html: '', dimensions: '', none: true }, raw);
    }
  });

  it('legacy HTML replies still work', () => {
    const raw = '<table><tr><th>Size</th><th>Bust (cm)</th></tr><tr><td>S</td><td>84</td></tr><tr><td>M</td><td>88</td></tr></table>';
    assert.match(parseSizeChartReply(raw).html, /<table class="size-chart">/);
  });

  it('shift ladder matches the plugin: XXXS at the bottom, no merging', () => {
    assert.equal(shiftSizeDown('S', 3), 'XXXS');
    assert.equal(shiftSizeDown('XS', 3), 'XS');
    assert.equal(shiftSizeDown('M', 3), 'XXS');
  });
});

describe('bag dimensions', () => {
  it('formats dimensions as one bullet text', () => {
    assert.equal(formatDimensions({ width: 20, depth: 12, height: 15, unit: 'cm' }), '20x12x15cm (Width x Depth x Height)');
    assert.equal(formatDimensions({ width: '30cm', height: 20 }), '30x20cm (Width x Height)');
    assert.equal(formatDimensions({ width: 20 }), '');
    assert.equal(parseSizeChartReply('{"dimensions":{"width":20,"depth":12,"height":15,"unit":"cm"}}').dimensions, '20x12x15cm (Width x Depth x Height)');
  });

  it('adds the Dimensions bullet under the existing bullets, once', () => {
    const desc = '<p>Hook</p><div style="text-align: left;"><ul style="display: inline-block; text-align: left;"><li>Adjustable shoulder strap</li><li>Durable Vegan Leather</li></ul></div>';
    const once = addDimensionsBullet(desc, '20x12x15cm (Width x Depth x Height)');
    assert.match(once, /<li>Durable Vegan Leather<\/li><li><strong>Dimensions:<\/strong> 20x12x15cm \(Width x Depth x Height\)<\/li><\/ul>/);
    assert.equal(addDimensionsBullet(once, '20x12x15cm (Width x Depth x Height)'), once);
    assert.equal(addDimensionsBullet(desc, ''), desc);
  });

  it('knows bags', () => {
    assert.equal(isBagProduct(['WOMEN', 'BAGS']), true);
    assert.equal(isBagProduct(['WOMEN', 'CLOTHING']), false);
  });

  it('one model call reads the chart image; bags keep only dimensions', async () => {
    const fetchImpl = async () => ({ ok: true, headers: new Map([['content-type', 'image/png']]), arrayBuffer: async () => new ArrayBuffer(4) });
    let calls = 0;
    const callModel = async ({ systemText, parts }) => {
      calls += 1;
      assert.equal(systemText, SIZE_CHART_JSON_PROMPT);
      assert.ok(parts[0].inlineData);
      return { candidates: [{ content: { parts: [{ text: '{"dimensions":{"width":20,"depth":12,"height":15,"unit":"cm"},"tables":[{"headers":["SIZE","W"],"rows":[["A","1"],["B","2"]]}]}' }] } }] };
    };
    const read = await extractSizeChartFromImage('https://x/chart.png', { fetchImpl, callModel, kind: 'bag', vertex: {} });
    assert.equal(calls, 1);
    assert.equal(read.dimensions, '20x12x15cm (Width x Depth x Height)');
    assert.equal(read.html, '');
  });
});
