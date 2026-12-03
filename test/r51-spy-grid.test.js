/**
 * R51 Spy grid fix tests
 * 1. spyCardImageSrc helper — URL normalisation
 * 2. SpyStore.jsx source assertions — helper usage, no draggable, no frame traps
 * 3. styles.css source assertions — circle position, no frame CSS traps, grid minmax
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');

const { spyCardImageSrc } = await import('../src/spyImage.js');

// ── 1. spyCardImageSrc unit tests ──────────────────────────────────────────

describe('spyCardImageSrc: Shopify CDN', () => {
  it('no width param → adds width=900', () => {
    const src = spyCardImageSrc({ remote_image_url: 'https://cdn.shopify.com/s/files/1/0001/product.jpg' });
    assert.match(src, /width=900/);
  });

  it('existing width=480 → replaced with 900', () => {
    const src = spyCardImageSrc({ remote_image_url: 'https://cdn.shopify.com/s/files/1/0001/product.jpg?width=480' });
    assert.match(src, /width=900/);
    assert.doesNotMatch(src, /width=480/);
  });

  it('width=100 → replaced with 900', () => {
    const src = spyCardImageSrc({ image_url: 'https://cdn.shopify.com/s/files/1/0001/product.jpg?width=100' });
    assert.match(src, /width=900/);
  });

  it('_100x path suffix → _900x', () => {
    const src = spyCardImageSrc({ remote_image_url: 'https://cdn.shopify.com/s/files/1/0001/product_100x.jpg' });
    assert.match(src, /_900x/);
    assert.doesNotMatch(src, /_100x/);
  });

  it('_480x480 path suffix → _900x', () => {
    const src = spyCardImageSrc({ remote_image_url: 'https://cdn.shopify.com/s/files/1/0001/product_480x480.jpg' });
    assert.match(src, /_900x/);
    assert.doesNotMatch(src, /_480x/);
  });

  it('/cdn/shop/ path treated as Shopify CDN', () => {
    const src = spyCardImageSrc({ remote_image_url: 'https://mystore.com/cdn/shop/files/product.jpg' });
    assert.match(src, /width=900/);
  });
});

describe('spyCardImageSrc: non-Shopify', () => {
  it('no width param → returned intact', () => {
    const url = 'https://example.com/image.jpg';
    assert.equal(spyCardImageSrc({ remote_image_url: url }), url);
  });

  it('has width param → bumped to 900', () => {
    const src = spyCardImageSrc({ remote_image_url: 'https://example.com/image.jpg?width=200' });
    assert.match(src, /width=900/);
  });
});

describe('spyCardImageSrc: source preference', () => {
  it('prefers remote_image_url over image_url', () => {
    const src = spyCardImageSrc({
      remote_image_url: 'https://cdn.shopify.com/s/files/remote.jpg',
      image_url: 'https://cdn.shopify.com/s/files/display.jpg?width=480',
    });
    assert.match(src, /remote/);
    assert.doesNotMatch(src, /display/);
  });

  it('falls back to image_url when remote absent', () => {
    const src = spyCardImageSrc({
      image_url: 'https://cdn.shopify.com/s/files/display.jpg?width=480',
    });
    assert.match(src, /display/);
    assert.match(src, /width=900/);
  });

  it('null/undefined product → empty string', () => {
    assert.equal(spyCardImageSrc(null), '');
    assert.equal(spyCardImageSrc(undefined), '');
    assert.equal(spyCardImageSrc({}), '');
  });
});

// ── 2. SpyStore.jsx source assertions ──────────────────────────────────────

describe('SpyStore.jsx structure', () => {
  const src = fs.readFileSync(join(root, 'src/SpyStore.jsx'), 'utf8');

  it('imports spyCardImageSrc from spyImage.js', () => {
    assert.match(src, /spyImage\.js/);
    assert.match(src, /spyCardImageSrc/);
  });

  it('calls spyCardImageSrc at least 3 times (bulk, view, modal)', () => {
    const count = (src.match(/spyCardImageSrc/g) || []).length;
    assert.ok(count >= 3, `Expected ≥3 calls, got ${count}`);
  });

  it('no draggable="false" on any img', () => {
    assert.doesNotMatch(src, /draggable="false"/);
  });

  it('Bulk check still calls stopPropagation', () => {
    assert.match(src, /spy2-bulk-check/);
    assert.match(src, /stopPropagation/);
  });

  it('View frame has no long-press pointer handlers', () => {
    // The frame div must not carry onPointerDown inline on the spy2-frame
    // (confirmed by checking the frame block has no onPointerDown/Up/Leave/Cancel)
    assert.doesNotMatch(src, /className="spy2-frame"[^>]*onPointerDown/);
    assert.doesNotMatch(src, /onContextMenu.*preventDefault/);
  });

  it('no raw width replacement on remote_image_url in JSX', () => {
    // The old fragile .replace(/width=\d+/, 'width=900') is gone from card code
    assert.doesNotMatch(src, /remote_image_url.*replace.*width/);
  });
});

// ── 3. styles.css source assertions ────────────────────────────────────────

describe('styles.css structure', () => {
  const css = fs.readFileSync(join(root, 'src/styles.css'), 'utf8');

  it('.spy2-bulk-check uses top + right (not bottom + left)', () => {
    const rule = css.match(/\.spy2-bulk-check\s*\{[^}]+\}/s)?.[0] || '';
    assert.ok(rule, 'Rule .spy2-bulk-check not found');
    assert.match(rule, /top:/);
    assert.match(rule, /right:/);
    assert.doesNotMatch(rule, /bottom:\s*6px/);
    assert.doesNotMatch(rule, /left:\s*6px/);
  });

  it('.spy2-check uses top + right (not bottom + left)', () => {
    const rule = css.match(/\.spy2-check\s*\{[^}]+\}/s)?.[0] || '';
    assert.ok(rule, 'Rule .spy2-check not found');
    assert.match(rule, /top:/);
    assert.match(rule, /right:/);
    assert.doesNotMatch(rule, /bottom:\s*8px/);
    assert.doesNotMatch(rule, /left:\s*8px/);
  });

  it('.spy2-frame has no overflow:hidden, user-select, -webkit-touch-callout, or touch-action', () => {
    // Match the base .spy2-frame rule (not .spy2-frame-bulk or .spy2-frame img)
    const rule = css.match(/(?<![-.#\w])\.spy2-frame\s*\{[^}]+\}/s)?.[0] || '';
    assert.ok(rule, 'Rule .spy2-frame not found');
    assert.doesNotMatch(rule, /overflow:\s*hidden/);
    assert.doesNotMatch(rule, /user-select:\s*none/);
    assert.doesNotMatch(rule, /-webkit-touch-callout/);
    assert.doesNotMatch(rule, /touch-action/);
  });

  it('.spy2-frame has position:relative', () => {
    const rule = css.match(/(?<![-.#\w])\.spy2-frame\s*\{[^}]+\}/s)?.[0] || '';
    assert.match(rule, /position:\s*relative/);
  });

  it('.spy2-frame img has no pointer-events:none', () => {
    assert.doesNotMatch(css, /\.spy2-frame\s+img[^{]*\{[^}]*pointer-events:\s*none/s);
  });

  it('default grid minmax is at least 200px', () => {
    const m = css.match(/\.spy2-grid\s*\{[^}]*minmax\((\d+)px/s);
    assert.ok(m, 'minmax() not found in .spy2-grid');
    assert.ok(Number(m[1]) >= 200, `Expected ≥200px, got ${m[1]}px`);
  });

  it('no scale() on picked spy card rules', () => {
    const pickedRules = css.match(/\.(?:bulk-picked|picked)[^{]*\{[^}]+\}/gs) || [];
    for (const rule of pickedRules) {
      assert.doesNotMatch(rule, /scale\(/, `Unexpected scale() in: ${rule.slice(0, 80)}`);
    }
  });
});
