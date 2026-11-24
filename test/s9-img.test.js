/**
 * FIX_S9 A3 — description-image extract, leftover tray coverage, amateur filter.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { isAmateurSupplierShot, mergeSupplierTray } from '../server/importv2/supplierTray.js';
import { collectCandidates, _test as pipeTest } from '../server/importv2/imagePipeline2.js';

const here = path.dirname(fileURLToPath(import.meta.url));

function loadExtract() {
  const file = path.join(here, '../extension-brandr/1688-extract.js');
  const code = fs.readFileSync(file, 'utf8');
  const sandbox = {
    console,
    location: { href: 'https://detail.1688.com/offer/838990749713.html' },
    document: {
      body: { innerText: '' },
      querySelector() { return null; },
      querySelectorAll() { return []; },
    },
  };
  sandbox.window = sandbox;
  sandbox.global = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: '1688-extract.js' });
  return sandbox.Extract1688;
}

function collectFromHtml(E, html) {
  const urls = [];
  const seen = new Set();
  E.extractImagesFromHtml(html, (raw) => {
    const norm = E.normalize1688ImageUrl(raw) || raw;
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    urls.push(norm);
  }, E.DEFAULT_RULES);
  return urls;
}

describe('s9 A3 description extract', () => {
  const E = loadExtract();

  it('exports extract helpers', () => {
    assert.equal(typeof E.extractImagesFromHtml, 'function');
    assert.equal(typeof E.imageUrlsFromElement, 'function');
    assert.equal(typeof E.needsDescriptionRefresh, 'function');
  });

  it('pulls every image from offer 838990749713 detail HTML', () => {
    const html = fs.readFileSync(path.join(here, 'fixtures/1688-offer-838990749713-desc.js'), 'utf8');
    const urls = collectFromHtml(E, html);
    assert.equal(urls.length, 24);
    assert.ok(urls.every((u) => /cbu01\.alicdn\.com\/img\/ibank\/O1CN01/.test(u)));
    assert.ok(urls[0].includes('O1CN01pfsBno2Ne6T44MIIV'));
    assert.ok(urls[23].includes('O1CN01YRS7Wd2Ne6T27gtTM'));
  });

  it('reads lazy data-src, data-lazy-src and srcset from HTML', () => {
    const html = `
      <div id="desc-lazyload-container">
        <img data-src="https://cbu01.alicdn.com/img/ibank/O1CN01LazySrc_!!1-0-cib.jpg">
        <img data-lazy-src="//cbu01.alicdn.com/img/ibank/O1CN01LazyTwo_!!1-0-cib.jpg">
        <img data-ks-lazyload="https://cbu01.alicdn.com/img/ibank/O1CN01KsLazy_!!1-0-cib.png">
        <img srcset="https://cbu01.alicdn.com/img/ibank/O1CN01SrcSet_!!1-0-cib.jpg 790w, https://cbu01.alicdn.com/img/ibank/O1CN01SrcSet_!!1-0-cib.jpg 1200w">
      </div>`;
    const urls = collectFromHtml(E, html);
    const joined = urls.join('\n');
    assert.match(joined, /O1CN01LazySrc_/);
    assert.match(joined, /O1CN01LazyTwo_/);
    assert.match(joined, /O1CN01KsLazy_/);
    assert.match(joined, /O1CN01SrcSet_/);
  });

  it('imageUrlsFromElement reads data-lazyload-src and srcset', () => {
    const attrs = {
      'data-lazyload-src': 'https://cbu01.alicdn.com/img/ibank/O1CN01ElLazy_!!1-0-cib.jpg',
      srcset: 'https://cbu01.alicdn.com/img/ibank/O1CN01ElSet_!!1-0-cib.jpg 2x',
    };
    const img = { getAttribute: (name) => attrs[name] || '' };
    const urls = E.imageUrlsFromElement(img);
    assert.ok(urls.some((u) => u.includes('O1CN01ElLazy_')));
    assert.ok(urls.some((u) => u.includes('O1CN01ElSet_')));
  });

  it('keeps retrying until detail HTML is complete, not after 10 images', () => {
    const ten = Array.from({ length: 10 }, (_, i) => `https://cbu01.alicdn.com/img/ibank/img${i}.jpg`);
    assert.equal(E.needsDescriptionRefresh({ descriptionImages: ten }), true);
    assert.equal(E.needsDescriptionRefresh({ descriptionImages: ten, _detailHtmlComplete: true }), false);
    assert.equal(E.TARGET_DESC_URLS, 10);
    assert.equal(E.MAX_DESC_URLS, 80);
  });
});

describe('s9 A3 collect + leftover tray', () => {
  it('collects more than 40 description images', () => {
    const descriptionImages = Array.from(
      { length: 45 },
      (_, i) => `https://cbu01.alicdn.com/img/ibank/O1CN01Desc${String(i).padStart(2, '0')}_!!1-0-cib.jpg`,
    );
    const candidates = collectCandidates({ descriptionImages, images: [] });
    assert.equal(candidates.length, 45);
    assert.equal(pipeTest.MAX_DESCRIPTION_IMAGES, 80);
  });

  it('31 candidates all land in gallery, tray, or size charts with a URL', () => {
    const candidates = Array.from({ length: 31 }, (_, i) => ({
      id: `img_${i}`,
      url: `https://cdn.example/img_${i}.jpg`,
    }));
    const gallery = candidates.slice(0, 10);
    const sizeCharts = [{ id: 'img_8', url: '' }]; // missing URL should be filled from candidates
    // Leave img_8 in gallery too? coverage is by id — if gallery has img_8, size chart URL hole is separate.
    // Force leftovers: gallery 0-9, no tray, img_8 also a chart.
    const tray = pipeTest.ensureTrayCoverage({
      candidates,
      afterCheap: candidates,
      gallery,
      sizeCharts: [{ id: 'img_30', url: candidates[30].url }],
      supplierTray: [],
    });
    const covered = new Set([
      ...gallery.map((g) => g.id),
      'img_30',
      ...tray.map((t) => t.id),
    ]);
    for (const c of candidates) {
      assert.ok(covered.has(c.id), `missing ${c.id}`);
    }
    assert.ok(tray.every((t) => t.url), 'tray rows must keep a url');
    assert.ok(tray.length >= 20);
  });

  it('mergeSupplierTray drops rows without a url', () => {
    const merged = mergeSupplierTray([
      { id: 'img_8', url: '', reason: 'size_chart' },
      { id: 'img_8b', url: 'https://cdn.example/chart.jpg', reason: 'size_chart' },
    ]);
    assert.deepEqual(merged.map((r) => r.id), ['img_8b']);
  });
});

describe('s9 A3 amateur / raw photo filter', () => {
  const colours = { supplierColours: ['Black', 'Brown'], colourRenames: { Coffee: 'Brown' } };

  it('keeps a strong clean supplier-colour shot', () => {
    assert.equal(isAmateurSupplierShot(
      { type: 'product_clean', colour: 'Brown', full_product_visible: true, quality: 5 },
      colours,
    ), false);
    assert.equal(isAmateurSupplierShot(
      { type: 'product_clean', colour: 'Coffee', full_product_visible: true, quality: 5 },
      colours,
    ), false);
  });

  it('trays an Orange product_clean when options are Black/Brown', () => {
    assert.equal(isAmateurSupplierShot(
      { type: 'product_clean', colour: 'Orange', full_product_visible: true, quality: 4 },
      colours,
    ), true);
  });

  it('keeps a decent product_clean and trays incomplete frames', () => {
    assert.equal(isAmateurSupplierShot(
      { type: 'product_clean', colour: 'Brown', full_product_visible: true, quality: 3 },
      colours,
    ), false);
    assert.equal(isAmateurSupplierShot(
      { type: 'product_clean', colour: 'Black', full_product_visible: false, quality: 5 },
      colours,
    ), true);
  });

  it('trays hanger, phone, packaging and other raw types', () => {
    assert.equal(isAmateurSupplierShot({ type: 'product_clean', hanger_shot: true, quality: 5 }, colours), true);
    assert.equal(isAmateurSupplierShot({ type: 'product_clean', phone_shot: true, quality: 5 }, colours), true);
    assert.equal(isAmateurSupplierShot({ type: 'packaging', quality: 5 }, colours), true);
    assert.equal(isAmateurSupplierShot({ type: 'other', quality: 4 }, colours), true);
    assert.equal(isAmateurSupplierShot({ type: 'on_model', mannequin: true }, colours), true);
  });
});
