import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { nextSeoDraft, shouldHoldSeoDraft } from '../src/importv2/seoDraft.js';

describe('shouldHoldSeoDraft', () => {
  it('releases when idle', () => {
    assert.equal(shouldHoldSeoDraft({ focused: false, saving: false }), false);
  });
  it('holds while the SEO title input is focused', () => {
    assert.equal(shouldHoldSeoDraft({ focused: true, saving: false }), true);
  });
  it('holds while a blur save is in flight', () => {
    assert.equal(shouldHoldSeoDraft({ focused: false, saving: true }), true);
  });
});

describe('nextSeoDraft — typing is not overwritten, blur save persists', () => {
  it('keeps the in-progress draft while typing (focused), even if a poll returns the old title', () => {
    assert.equal(
      nextSeoDraft('Original SEO Title', 'My new SEO title I am typ', { focused: true, saving: false }),
      'My new SEO title I am typ',
    );
  });
  it('keeps the edited draft while a blur save is in flight (stale refresh cannot revert it)', () => {
    assert.equal(
      nextSeoDraft('Original SEO Title', 'Saved SEO Title After Edit', { focused: false, saving: true }),
      'Saved SEO Title After Edit',
    );
  });
  it('applies the remote title once the input is idle', () => {
    assert.equal(
      nextSeoDraft('Saved SEO Title After Edit', 'Saved SEO Title After Edit', { focused: false, saving: false }),
      'Saved SEO Title After Edit',
    );
  });
  it('uses the remote value when idle and they differ (job switch / successful refresh)', () => {
    assert.equal(nextSeoDraft('Fresh From Server', 'stale', { focused: false, saving: false }), 'Fresh From Server');
  });
});

describe('SEO title input — no mid-typing save', () => {
  const src = fs.readFileSync(new URL('../src/importv2/ImportsPage.jsx', import.meta.url), 'utf8');
  const start = src.indexOf('className="iv2-seo-input"');
  assert.ok(start >= 0, 'SEO title textarea should exist');
  const snippet = src.slice(start, src.indexOf('aria-label="SEO title"', start) + 40);

  it('does not debounce or persist on every keystroke', () => {
    assert.equal(snippet.includes('setTimeout'), false, 'onChange must not debounce-save');
    assert.equal(snippet.includes('persistFields'), false, 'onChange must not persist');
    assert.match(snippet, /onChange=\{\(e\) => setDraftSeo\(e\.target\.value\)\}/);
  });

  it('saves on blur and blurs (then saves) on Enter', () => {
    assert.match(snippet, /onBlur=\{\(\) => \{/);
    assert.match(snippet, /persistSeo\(draftSeo\)/);
    assert.match(snippet, /e\.key === 'Enter'/);
    assert.match(snippet, /e\.currentTarget\.blur\(\)/);
    const enterIdx = snippet.indexOf("e.key === 'Enter'");
    const enterBlock = enterIdx >= 0 ? snippet.slice(enterIdx) : '';
    assert.equal(enterBlock.includes('persistSeo'), false, 'Enter should blur, not save directly (avoids a double save)');
  });

  it('locks the draft against polling while focused or while a blur save is in flight', () => {
    assert.match(src, /seoFocusedRef/);
    assert.match(src, /seoSavingRef/);
    assert.match(src, /nextSeoDraft/);
    assert.match(src, /persistSeo/);
    assert.equal(src.includes('seoDebounceRef'), false);
  });
});
