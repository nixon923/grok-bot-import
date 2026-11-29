import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  optionLabels,
  translateVariant,
  shoeChart,
  productSku,
  variantSku,
  spySku,
  v2Metafields,
} from '../server/importv2/locale.js';
import { cleanColourOptions } from '../server/importv2/variantCleanup.js';

describe('optionLabels', () => {
  it('returns localized labels for adler-bay (UK)', () => {
    const labels = optionLabels({ size_option_label: 'SIZE (UK)', color_option_label: 'Colour' });
    assert.equal(labels.size, 'SIZE (UK)');
    assert.equal(labels.color, 'Colour');
  });

  it('returns US defaults', () => {
    const labels = optionLabels({ size_option_label: 'Size', color_option_label: 'Color' });
    assert.equal(labels.size, 'Size');
    assert.equal(labels.color, 'Color');
  });

  it('returns German labels', () => {
    const labels = optionLabels({ size_option_label: 'GRÖSSE (EU)', color_option_label: 'Farbe' });
    assert.equal(labels.size, 'GRÖSSE (EU)');
    assert.equal(labels.color, 'Farbe');
  });

  it('falls back to English defaults when null', () => {
    const labels = optionLabels(null);
    assert.equal(labels.size, 'Size');
    assert.equal(labels.color, 'Color');
  });
});

describe('translateVariant', () => {
  it('green → Green in English', () => {
    assert.equal(translateVariant('green', 'en'), 'Green');
  });

  it('army green and Olive → Green', () => {
    assert.equal(translateVariant('army green', 'en'), 'Green');
    assert.equal(translateVariant('Olive', 'en'), 'Green');
    assert.equal(translateVariant('Khaki color', 'en'), 'Khaki');
  });

  it('Black → Schwarz in German', () => {
    assert.equal(translateVariant('Black', 'de'), 'Schwarz');
  });

  it('green → Grün in German', () => {
    assert.equal(translateVariant('green', 'de'), 'Grün');
  });

  it('one size → Einheitsgröße in German', () => {
    assert.equal(translateVariant('one size', 'de'), 'Einheitsgröße');
  });

  it('learned alias wins over dictionary', () => {
    const aliases = [{ before: 'green', after: 'Sage' }];
    assert.equal(translateVariant('green', 'en', aliases), 'Sage');
  });

  it('learned alias wins over German dictionary', () => {
    const aliases = [{ before: 'Black', after: 'Midnight' }];
    assert.equal(translateVariant('Black', 'de', aliases), 'Midnight');
  });

  it('preserves title case for unknown en colours', () => {
    assert.equal(translateVariant('teal', 'en'), 'Teal');
  });

  it('leaves sizes unchanged in English', () => {
    assert.equal(translateVariant('M', 'en'), 'M');
    assert.equal(translateVariant('XL', 'en'), 'XL');
  });

  it('en-GB uses the same English cleanup', () => {
    assert.equal(translateVariant('green', 'en-GB'), 'Green');
    assert.equal(translateVariant('wine red', 'en-GB'), 'Burgundy');
  });
});

describe('shoeChart goldens', () => {
  it('UK first for adler-bay', () => {
    const chart = shoeChart([36, 37, 38, 39], 'EU', 'UK', 'women');
    assert.deepEqual(chart.headers, ['UK', 'EU', 'US']);
    assert.equal(chart.rows.length, 4);
    // EU 36 = UK 3.5
    assert.equal(chart.rows[0][0], 3.5);  // UK
    assert.equal(chart.rows[0][1], 36);    // EU
    assert.equal(chart.rows[0][2], 6);     // US
    // EU 38 = UK 5
    assert.equal(chart.rows[2][0], 5);
  });

  it('US first for adler-house', () => {
    const chart = shoeChart([36, 37, 38], 'EU', 'US', 'women');
    assert.deepEqual(chart.headers, ['US', 'EU', 'UK']);
    assert.equal(chart.rows[0][0], 6);     // US
    assert.equal(chart.rows[0][1], 36);    // EU
    assert.equal(chart.rows[0][2], 3.5);   // UK
  });

  it('EU first for a mock DE store', () => {
    const chart = shoeChart([40, 41, 42], 'EU', 'EU', 'men');
    assert.deepEqual(chart.headers, ['EU', 'UK', 'US']);
    assert.equal(chart.rows[0][0], 40);    // EU
    assert.equal(chart.rows[0][1], 6);     // UK
    assert.equal(chart.rows[0][2], 7);     // US
  });

  it('men sizes are correct', () => {
    const chart = shoeChart([43, 44, 45], 'EU', 'UK', 'men');
    // EU 43 = UK 8.5
    assert.equal(chart.rows[0][0], 8.5);
    // EU 44 = UK 9.5
    assert.equal(chart.rows[1][0], 9.5);
    // EU 45 = UK 10.5
    assert.equal(chart.rows[2][0], 10.5);
  });

  it('unknown sizes get dashes', () => {
    const chart = shoeChart([33, 50], 'EU', 'US', 'women');
    assert.equal(chart.rows[0][0], '—');   // US unknown
    assert.equal(chart.rows[0][1], 33);    // EU source
    assert.equal(chart.rows[0][2], '—');   // UK unknown
  });
});

describe('v2 SKU', () => {
  it('product SKU = offer ID', () => {
    assert.equal(productSku('738291456'), '738291456');
  });

  it('variant SKU with supplier SKU id', () => {
    assert.equal(variantSku('738291456', 'sk001'), '738291456-sk001');
  });

  it('variant SKU fallback to index', () => {
    assert.equal(variantSku('738291456', null, 3), '738291456-3');
    assert.equal(variantSku('738291456', '', 1), '738291456-1');
  });

  it('spy SKU format', () => {
    const sku = spySku('competitor-store.com', 'cozy-fleece-jacket');
    assert.match(sku, /^SPY-/);
    // SPY-{shortDomain}-{6 hex chars}
    const parts = sku.split('-');
    assert.equal(parts[0], 'SPY');
    assert.match(parts[parts.length - 1], /^[0-9a-f]{6}$/);
  });

  it('v1 jobs unchanged — productSku with no offerId returns empty', () => {
    assert.equal(productSku(''), '');
    assert.equal(productSku(null), '');
  });
});

describe('cleanColourOptions lang support', () => {
  it('cleanColourOptions with lang=de returns a German translation (not English) for Chinese colour', () => {
    // 红色 = Red in Chinese
    const { cleaned } = cleanColourOptions(['红色'], { lang: 'de' });
    assert.ok(cleaned.length > 0, 'should produce a cleaned colour');
    // In German, Red should be "Rot" not "Red"
    const result = cleaned[0];
    assert.notEqual(result, 'Red', 'German translation should not be English "Red"');
    assert.equal(result, 'Rot', 'German translation of 红色 should be Rot');
  });

  it('cleanColourOptions with lang=en returns English for Chinese colour', () => {
    const { cleaned } = cleanColourOptions(['红色'], { lang: 'en' });
    assert.equal(cleaned[0], 'Red', 'English translation of 红色 should be Red');
  });
});

describe('v2 metafields', () => {
  it('returns offer_id and supplier_url', () => {
    const fields = v2Metafields('738291456', 'https://detail.1688.com/offer/738291456.html');
    assert.equal(fields.length, 2);
    assert.equal(fields[0].namespace, 'moar');
    assert.equal(fields[0].key, 'offer_id');
    assert.equal(fields[0].value, '738291456');
    assert.equal(fields[1].key, 'supplier_url');
  });

  it('omits fields when empty', () => {
    assert.equal(v2Metafields('', '').length, 0);
    assert.equal(v2Metafields(null, null).length, 0);
  });
});
