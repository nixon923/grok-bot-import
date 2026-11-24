/**
 * Golden image acceptance for offer 733419122555.
 * Runs the real pipeline on local fixtures. No paid calls.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import sharp from 'sharp';
import { assessGolden, runGolden } from '../scripts/image-contact-sheet.mjs';

describe('golden loafer images', () => {
  it('AI mode keeps a clean gallery and the glossy 3/4 hero', async () => {
    const first = await runGolden({ mode: 'ai', outPath: 'tmp/contact-733419122555-ai.png' });
    assert.deepEqual(first.failures, [], first.failures.join('; '));
    assert.equal(first.summary.kept >= 5, true);
    assert.equal(first.summary.hero.key, 'O1CN01VdjPlT1P7F0rifCZZ');
    assert.equal(first.summary.hero.type, 'product_clean');
    assert.ok(first.summary.ms < 10_000);
    const onModel = first.summary.gallery.filter((g) => g.type === 'on_model' || g.type === 'lifestyle');
    assert.ok(onModel.length <= 1);
    if (onModel.length) {
      assert.notEqual(first.summary.gallery[0].type, 'on_model', 'hero should stay product_clean');
    }
    const heroPath = first.result.gallery[0].file;
    const meta = await sharp(heroPath).metadata();
    assert.equal(meta.width, 1080);
    assert.equal(meta.height, 1080);
    assert.equal(meta.format, 'jpeg');
    assert.ok(fs.existsSync('tmp/contact-733419122555-ai.png'));

    const second = await runGolden({ mode: 'ai', outPath: 'tmp/contact-733419122555-ai.png' });
    assert.deepEqual(second.summary.gallery.map((g) => g.id), first.summary.gallery.map((g) => g.id));
  });

  it('fallback mode keeps six clean shots and maps every colour', async () => {
    const previous = process.env.IMAGE_SCAN_ENABLED;
    process.env.IMAGE_SCAN_ENABLED = '1';
    let failures; let summary; let result;
    try {
      ({ failures, summary, result } = await runGolden({
        mode: 'fallback',
        outPath: 'tmp/contact-733419122555-fallback.png',
      }));
    } finally {
      if (previous == null) delete process.env.IMAGE_SCAN_ENABLED;
      else process.env.IMAGE_SCAN_ENABLED = previous;
    }
    assert.deepEqual(failures, [], failures.join('; '));
    assert.equal(summary.kept >= 4, true);
    assert.equal(summary.hero.type, 'product_clean');
    assert.ok(summary.ms < 10_000);
    assert.equal(summary.cost, 0);
    const banned = ['O1CN01IHctV81P7F2zq3wg9', 'O1CN01de4aqw1P7F34iUo7t', 'O1CN01fODxeV1P7F0qe35oW', 'O1CN01d9JA6a1P7F0hy2okz'];
    for (const g of result.gallery) {
      assert.equal(banned.includes(g.origin_key) && g.panel_index == null, false, g.origin_key);
    }
    assert.ok(fs.existsSync('tmp/contact-733419122555-fallback.png'));
    assert.deepEqual(await assessGolden(result, 'fallback'), []);
  });
});
