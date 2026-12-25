// German (and other non-English) stores: every variant value and the size charts follow the store language.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { translateVariant, translatePayloadOptions } from './locale.js';
import { sizeChartHtmlForListing, normalizeSizeChartHtml, localizeSizeChartHtml, translateChartHeader } from './sizeChart.js';
import { shoeChartForListing } from './shoeSizeChartHtml.js';

const payloadWith = (colours, sizes = ['S', 'M'], extra = null) => ({
  shopifyOptions: [
    { name: 'Color', values: colours.map((v) => ({ name: v, value: v })) },
    { name: 'Size', values: sizes.map((v) => ({ name: v, value: v })) },
    ...(extra ? [{ name: extra.name, values: extra.values.map((v) => ({ name: v, value: v })) }] : []),
  ],
  variantCombinations: colours.flatMap((c) => sizes.map((s) => ({ optionValues: [c, s], label: `${c} / ${s}` }))),
});

describe('German store: variant values', () => {
  it('translates common and newly added colours', () => {
    const cases = {
      Blue: 'Blau', blue: 'Blau', 'Light Blue': 'Hellblau', Turquoise: 'Türkis', Lavender: 'Lavendel',
      Mustard: 'Senfgelb', Rust: 'Rostrot', 'Haze Blue': 'Rauchblau', 'Grey Blue': 'Graublau',
      'Leopard Print': 'Leopard', Multi: 'Mehrfarbig', 'Denim Blue': 'Jeansblau', '雾霾蓝': 'Rauchblau',
    };
    for (const [from, to] of Object.entries(cases)) assert.equal(translateVariant(from, 'de'), to, from);
  });

  it('translates two-tone colour values word by word', () => {
    assert.equal(translateVariant('Black White', 'de'), 'Schwarz-Weiß');
    assert.equal(translateVariant('Black/White', 'de'), 'Schwarz/Weiß');
    assert.equal(translateVariant('Blue & Pink', 'de'), 'Blau & Rosa');
    assert.equal(translateVariant('Navy Blue White', 'de'), 'Marineblau-Weiß');
    assert.equal(translateVariant('Noir Blanc', 'de'), 'Schwarz-Weiß');
    assert.equal(translateVariant('Black White', 'fr'), 'Noir Blanc');
  });

  it('translates garment-piece values', () => {
    assert.equal(translateVariant('Pants', 'de'), 'Hose');
    assert.equal(translateVariant('Top', 'de'), 'Oberteil');
    assert.equal(translateVariant('Set', 'fr'), 'Ensemble');
  });

  it('English stores keep English two-tone names', () => {
    assert.equal(translateVariant('Black White', 'en'), 'Black White');
    assert.equal(translateVariant('Schwarz Weiß', 'en'), 'Black White');
  });

  it('sends English leftovers to the model instead of keeping them silently', () => {
    const p = payloadWith(['Blue', 'Black White', 'Black Set', 'Floral Blue', 'Navy Stripe'], ['S', '2-3 Years'], { name: 'Style', values: ['Single Coat', 'Set'] });
    const r = translatePayloadOptions(p, { lang: 'de' });
    assert.deepEqual(p.shopifyOptions[0].values.map((v) => v.name).slice(0, 2), ['Blau', 'Schwarz-Weiß']);
    assert.equal(p.shopifyOptions[0].name, 'Farbe');
    assert.equal(p.shopifyOptions[1].name, 'Größe');
    assert.equal(p.shopifyOptions[2].name, 'Stil');
    for (const v of ['Black Set', 'Floral Blue', 'Navy Stripe', '2-3 Years', 'Single Coat']) {
      assert.ok(r.unresolvedValues.includes(v), v);
    }
    assert.ok(!r.unresolvedValues.includes('S'));
    assert.ok(!r.unresolvedValues.includes('Set'));
  });

  it('applies model translations to the leftovers, combos included', () => {
    const p = payloadWith(['Blue', 'Black Set']);
    translatePayloadOptions(p, { lang: 'de' });
    translatePayloadOptions(p, { lang: 'de', aiTranslations: { labels: {}, values: { 'Black Set': 'Schwarzes Set' } } });
    assert.deepEqual(p.shopifyOptions[0].values.map((v) => v.name), ['Blau', 'Schwarzes Set']);
    assert.deepEqual(p.variantCombinations.map((c) => c.label), ['Blau / S', 'Blau / M', 'Schwarzes Set / S', 'Schwarzes Set / M']);
  });

  it('values already in German are not flagged', () => {
    const p = payloadWith(['Blau', 'Hellkaffee', 'Schwarz-Weiß', 'Beige'], ['Einheitsgröße', 'XL/2XL']);
    const r = translatePayloadOptions(p, { lang: 'de' });
    assert.deepEqual(r.unresolvedValues, []);
  });
});

describe('German store: size charts', () => {
  const chart = '<table><tr><th>Size</th><th>Bust (cm)</th><th>Waist (cm)</th><th>Sleeve Length (cm)</th></tr><tr><td>S</td><td>84</td><td>66</td><td>58</td></tr><tr><td>One Size</td><td>88</td><td>70</td><td>59</td></tr></table>';

  it('clothing chart: title, size column, measurements, units and size words', () => {
    const html = sizeChartHtmlForListing({ ai_size_chart_html: chart }, null, { lang: 'de' });
    assert.match(html, /<h3>Größentabelle<\/h3>/);
    assert.match(html, /<th class="header">GRÖSSE<\/th>/);
    assert.match(html, /BRUST<br><span>\(Zoll \/ cm\)<\/span>/);
    assert.match(html, /TAILLE<br>/);
    assert.match(html, /ÄRMELLÄNGE<br>/);
    assert.match(html, /<td class="label">Einheitsgröße<\/td>/);
    assert.match(html, /<td>33 \/ 84<\/td>/);
    assert.doesNotMatch(html, /Size Chart|BUST|SIZE/);
  });

  it('English stores keep the English chart', () => {
    assert.equal(sizeChartHtmlForListing({ ai_size_chart_html: chart }, null), normalizeSizeChartHtml(chart));
    assert.equal(sizeChartHtmlForListing({ ai_size_chart_html: chart }, null, { lang: 'en-GB' }), normalizeSizeChartHtml(chart));
  });

  it('localizing twice is stable and keeps measurements', () => {
    const once = localizeSizeChartHtml(normalizeSizeChartHtml(chart), 'de');
    assert.equal(localizeSizeChartHtml(once, 'de'), once);
  });

  it('size shift still applies before translation', () => {
    const html = sizeChartHtmlForListing({ ai_size_chart_html: chart, sizeShiftDown1: true, ai_size_chart_shift_applied: 0 }, null, { lang: 'de' });
    assert.match(html, /<td class="label">XS<\/td>/);
  });

  it('unknown headers stay; other languages work', () => {
    assert.equal(translateChartHeader('ZIPPER', 'de'), 'ZIPPER');
    assert.equal(translateChartHeader('HIP', 'fr'), 'HANCHES');
  });

  it('shoe chart title follows the store language', () => {
    const html = shoeChartForListing({ tags: ['WOMEN', 'SHOES'], market: 'DE', lang: 'de' });
    assert.match(html, /<h3>Größentabelle Damen<\/h3>/);
    assert.match(html, /<th>EU<\/th><th>UK<\/th><th>US<\/th>/);
    const men = shoeChartForListing({ tags: ['MEN', 'SHOES'], market: 'DE', lang: 'de' });
    assert.match(men, /Größentabelle Herren/);
    assert.match(shoeChartForListing({ tags: ['WOMEN', 'SHOES'] }), /Women's Size Chart/);
  });
});
