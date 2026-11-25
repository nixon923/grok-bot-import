/**
 * R18 — extension-brandr: cleanSizeName and predictTagsFromProduct unit tests.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');

function loadVariants() {
  const code = fs.readFileSync(path.join(root, 'extension-brandr/import-dock-variants.js'), 'utf8');
  const sandbox = { console };
  sandbox.global = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: 'import-dock-variants.js' });
  return sandbox.ImportDockVariants;
}

function loadTags() {
  // import-dock-tags.js needs ExtensionTaxonomyDefault and ExtensionClassify stubs
  const code = fs.readFileSync(path.join(root, 'extension-brandr/import-dock-tags.js'), 'utf8');
  const sandbox = {
    console,
    ExtensionTaxonomyDefault: { TAXONOMY: [] },
    ExtensionClassify: { classifyProduct: () => ({ tags: [] }) },
  };
  sandbox.global = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: 'import-dock-tags.js' });
  return sandbox.ImportDockTags;
}

// ── cleanSizeName ─────────────────────────────────────────────────────────────

describe('cleanSizeName', () => {
  let cleanSizeName;
  it('setup', () => {
    const variants = loadVariants();
    // cleanSizeName is not exported — expose it via the variants module's internals
    // We test it indirectly through what setProductData produces, OR we can re-read
    // the file and extract it via a patched sandbox.
    // Easier: re-eval with an extra hook to capture cleanSizeName.
    const code = fs.readFileSync(path.join(root, 'extension-brandr/import-dock-variants.js'), 'utf8');
    const sandbox = { console };
    sandbox.global = sandbox;
    sandbox.globalThis = sandbox;
    // Patch: after IIFE runs, ImportDockVariants is set; cleanSizeName is internal.
    // We inject a capture by wrapping.
    const patched = code.replace(
      'global.ImportDockVariants =',
      'global.__cleanSizeName = cleanSizeName; global.ImportDockVariants ='
    );
    vm.runInNewContext(patched, sandbox, { filename: 'import-dock-variants.js' });
    cleanSizeName = sandbox.__cleanSizeName;
    assert.ok(typeof cleanSizeName === 'function', 'cleanSizeName must be a function');
  });

  it('strips "recommended weight X-Ykg" and uppercases', () => {
    assert.equal(cleanSizeName('M recommended weight 35-50kg'), 'M');
    assert.equal(cleanSizeName('Xl recommended weight 62.5-70kg'), 'XL');
    assert.equal(cleanSizeName('2xl recommended weight 70-77.5kg'), '2XL');
    assert.equal(cleanSizeName('3xl recommended weight 78-85kg'), '3XL');
    assert.equal(cleanSizeName('4xl recommended weight 86-95kg'), '4XL');
  });

  it('leaves plain size labels uppercased', () => {
    assert.equal(cleanSizeName('S'), 'S');
    assert.equal(cleanSizeName('m'), 'M');
    assert.equal(cleanSizeName('xl'), 'XL');
    assert.equal(cleanSizeName('XXL'), 'XXL');
  });

  it('strips Chinese characters', () => {
    assert.equal(cleanSizeName('M 男装'), 'M');
    assert.equal(cleanSizeName('L（建议体重60-70kg）'), 'L');
  });
});

// ── predictTagsFromProduct ────────────────────────────────────────────────────

describe('predictTagsFromProduct', () => {
  let predict;
  it('setup', () => {
    const tags = loadTags();
    predict = tags?.predictTagsFromProduct;
    assert.ok(typeof predict === 'function', 'predictTagsFromProduct must be a function');
  });

  it('detects MEN > SHOES from title + EU shoe sizes', () => {
    const result = predict(
      '男士皮鞋 casual leather shoes',
      '',
      [{ name: 'size', values: [{ value: '39' }, { value: '40' }, { value: '41' }, { value: '42' }] }]
    );
    assert.ok(result.includes('MEN'), `expected MEN, got ${JSON.stringify(result)}`);
    assert.ok(result.includes('SHOES'), `expected SHOES, got ${JSON.stringify(result)}`);
  });

  it('detects WOMEN > CLOTHING from title + weight-range sizes', () => {
    const result = predict(
      'Women summer jacket 女士夹克',
      '',
      [{ name: 'size', values: [
        { value: 'M recommended weight 45-55kg' },
        { value: 'L recommended weight 55-65kg' },
      ]}]
    );
    assert.ok(result.includes('WOMEN'), `expected WOMEN, got ${JSON.stringify(result)}`);
    assert.ok(result.includes('CLOTHING'), `expected CLOTHING, got ${JSON.stringify(result)}`);
  });

  it('detects WOMEN from keyword', () => {
    const result = predict('floral blouse ladies top', '', []);
    assert.ok(result.includes('WOMEN'), `expected WOMEN, got ${JSON.stringify(result)}`);
    assert.ok(result.includes('CLOTHING'), `expected CLOTHING, got ${JSON.stringify(result)}`);
  });

  it('detects MEN from Chinese character 男', () => {
    const result = predict('男款运动鞋 sneakers', '', []);
    assert.ok(result.includes('MEN'), `expected MEN, got ${JSON.stringify(result)}`);
  });

  it('detects BAGS from title', () => {
    const result = predict('women leather handbag crossbody', '', []);
    assert.ok(result.includes('BAGS'), `expected BAGS, got ${JSON.stringify(result)}`);
  });

  it('returns empty array when nothing matches', () => {
    const result = predict('', '', []);
    assert.ok(Array.isArray(result) && result.length === 0, `expected [], got ${JSON.stringify(result)}`);
  });

  it('detects letter sizes → CLOTHING', () => {
    const result = predict('men polo shirt', '', [
      { name: 'size', values: [{ value: 'S' }, { value: 'M' }, { value: 'L' }, { value: 'XL' }] },
    ]);
    assert.ok(result.includes('CLOTHING'), `expected CLOTHING, got ${JSON.stringify(result)}`);
    assert.ok(result.includes('MEN'), `expected MEN, got ${JSON.stringify(result)}`);
  });
});
