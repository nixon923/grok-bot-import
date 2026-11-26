/**
 * Round 19: tray add (no pre-crop, proxied URLs), no ratio pre-crop,
 * selected colours only, gallery drop commits and clears the placeholder.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { unwrapProxiedUrl } from '../server/importv2/imageProxy.js';
import { sourceKey, deriveSupplierTray } from '../server/importv2/colourMatch.js';
import { findTrayEntry, galleryHasTrayImage, traySourceUrl } from '../server/importv2/supplierTray.js';
import { importCropAspect } from '../server/importv2/pipeline.js';
import { filterPayloadToSelectedVariants } from '../server/importv2/selectedVariants.js';
import { computeGallerySlots, reorderImageIds, stableImageKey } from '../server/importv2/galleryReorder.js';

const RAW = 'https://cbu01.alicdn.com/img/ibank/O1CN01abc123_!!600000000.jpg';
const PROXY = `/img?u=${encodeURIComponent(RAW)}`;

describe('tray add uses real URLs and does not pre-crop', () => {
  it('unwraps /img?u= and matches tray rows to the gallery by source, then leaves the tray', () => {
    assert.equal(unwrapProxiedUrl(PROXY), RAW);
    assert.equal(sourceKey(PROXY), sourceKey(RAW));
    assert.equal(traySourceUrl({ url: PROXY, source_url: RAW }), RAW);

    const tray = [
      { id: 'img_1', url: PROXY, source_url: RAW },
      { id: 'img_2', url: '/img?u=' + encodeURIComponent('https://cbu01.alicdn.com/img/O1CN01other_!!1.jpg'), source_url: 'https://cbu01.alicdn.com/img/O1CN01other_!!1.jpg' },
    ];
    const hit = findTrayEntry(tray, { sourceUrl: PROXY });
    assert.equal(hit.id, 'img_1');
    assert.equal(findTrayEntry(tray, { imageId: 'img_2' }).id, 'img_2');

    const gallery = [{ id: 'img_1', url: '/m/pipeline/j1/img_1-tray.jpg', source_url: RAW }];
    assert.equal(galleryHasTrayImage(gallery, tray[0]), true);
    const remaining = deriveSupplierTray(tray, gallery);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].id, 'img_2');

    const routes = fs.readFileSync(new URL('../server/importv2/routes.js', import.meta.url), 'utf8');
    const addBlock = routes.split("action === 'add_from_tray'")[1].split("} else {")[0];
    assert.doesNotMatch(addBlock, /smartCrop/);
  });
});

describe('aspect ratio never pre-crops', () => {
  it('import and the plugin keep the ratio as a generation setting only', () => {
    assert.equal(importCropAspect({ shape_locked: true, shape: '4:5', imageAspectRatio: '4:5' }), 'none');
    const dock = fs.readFileSync(new URL('../extension-brandr/import-dock.js', import.meta.url), 'utf8');
    assert.match(dock, /photoShapeLocked = false/);
    assert.doesNotMatch(dock, /photoShapeLocked = !!value/);
    const manifest = JSON.parse(fs.readFileSync(new URL('../extension-brandr/manifest.json', import.meta.url), 'utf8'));
    assert.equal(manifest.version, '1.7.14');
  });
});

describe('only selected colours generate and push', () => {
  it('4 colours with 2 selected leaves 2 generated images and 2 pushed variants', async () => {
    const payload = {
      shopifyOptions: [
        {
          name: 'Color',
          values: [
            { id: 'c1', value: 'Black' },
            { id: 'c2', value: 'White' },
            { id: 'c3', value: 'Red' },
            { id: 'c4', value: 'Blue' },
          ],
        },
        { name: 'Size', values: [{ id: 's1', value: 'M' }] },
      ],
      variantCombinations: ['Black', 'White', 'Red', 'Blue'].map((c) => ({
        optionValues: [c, 'M'],
        label: `${c} / M`,
      })),
      _cleanedColours: ['Black', 'White', 'Red', 'Blue'],
      generated_images: ['Black', 'White', 'Red', 'Blue'].map((c) => ({ url: `/m/${c}`, type: 'generated', colour: c })),
      excluded_colours: ['Red', 'Blue'],
    };
    filterPayloadToSelectedVariants(payload);
    assert.deepEqual(payload.shopifyOptions[0].values.map((v) => v.value), ['Black', 'White']);
    assert.deepEqual(payload.variantCombinations.map((c) => c.optionValues[0]), ['Black', 'White']);
    assert.deepEqual(payload._cleanedColours, ['Black', 'White']);
    assert.equal(payload.generated_images.length, 2);

    const { buildProductSetInput } = (await import('../server/importv2/shopifyPush.js'))._test;
    const { input } = buildProductSetInput(
      payload,
      {},
      { title: 'Tee', description_html: '<p>Cotton tee.</p>' },
      'offer19',
      'Color',
      'Size',
      { market: 'US', name: 'Adler House' },
    );
    const colours = [...new Set(input.variants.map((v) => v.optionValues.find((o) => o.optionName === 'Color')?.name))];
    assert.deepEqual(colours, ['Black', 'White']);
    assert.equal(input.variants.length, 2);
  });
});

describe('gallery drop commits and clears the placeholder', () => {
  it('after drop the image is in the new spot and no placeholder remains', () => {
    const images = [
      { id: 'a', url: '/m/a' },
      { id: 'b', url: '/m/b' },
      { id: 'c', url: '/m/c' },
    ];
    const preview = computeGallerySlots(images, 'a', 'c');
    assert.equal(preview.filter((s) => s.kind === 'placeholder').length, 1);

    const ids = reorderImageIds(images, 'a', 'c', stableImageKey);
    assert.deepEqual(ids, ['b', 'c', 'a']);
    const moved = ids.map((id) => images.find((im) => im.id === id));
    const after = computeGallerySlots(moved, null, null);
    assert.ok(after.every((s) => s.kind === 'tile'));
    assert.deepEqual(after.map((s) => s.id), ['b', 'c', 'a']);
  });
});
