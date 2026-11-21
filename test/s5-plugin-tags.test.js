/**
 * Plugin 1.7.1 — compact tag pills, readable dropdown, background scene pill.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const css = fs.readFileSync(path.join(root, 'extension-brandr/styles.css'), 'utf8');
const tagsJs = fs.readFileSync(path.join(root, 'extension-brandr/import-dock-tags.js'), 'utf8');
const dockJs = fs.readFileSync(path.join(root, 'extension-brandr/import-dock.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension-brandr/manifest.json'), 'utf8'));

describe('plugin 1.7.1 tag pills', () => {
  it('manifest is 1.7.1', () => {
    assert.equal(manifest.version, '1.7.1');
  });

  it('tag pills use their own classes, not the Import button class', () => {
    assert.match(tagsJs, /className = 'agent-import-tag-pill'/);
    assert.match(tagsJs, /agent-import-tag-pill-btn/);
    assert.match(tagsJs, /agent-import-tag-pill-menu/);
    assert.doesNotMatch(tagsJs, /wrap\.className = 'agent-import-pill'/);
    assert.doesNotMatch(tagsJs, /btn\.className = 'agent-import-pill-btn'/);
  });

  it('pills sit in one compact row', () => {
    assert.match(css, /\.agent-import-pill-tags\s*\{[^}]*flex-wrap:\s*nowrap/s);
    assert.match(css, /\.agent-import-tag-pill-btn\s*\{[^}]*height:\s*22px/s);
    assert.match(css, /\.agent-import-tag-pill-btn\s*\{[^}]*border-radius:\s*6px/s);
  });

  it('dropdown has light text on a dark panel, plus hover and selected states', () => {
    assert.match(css, /\.agent-import-tag-pill-menu\s*\{[^}]*background:\s*#2c2c2e/s);
    assert.match(css, /\.agent-import-tag-pill-menu button\s*\{[^}]*color:\s*#f5f5f7/s);
    assert.doesNotMatch(css, /\.agent-import-tag-pill-menu button\s*\{[^}]*color:\s*inherit/s);
    assert.match(css, /\.agent-import-tag-pill-menu button:hover\s*\{[^}]*color:\s*#fff/s);
    assert.match(css, /\.agent-import-tag-pill-menu button\.is-selected\s*\{[^}]*background:\s*#6366f1/s);
    assert.match(css, /\.agent-import-tag-pill-menu\s*\{[^}]*z-index:\s*1000001/s);
    assert.match(css, /\.agent-import-tag-pill-menu\[hidden\]\s*\{[^}]*display:\s*none/s);
  });

  it('third pill is BACKGROUND, optional, with AI decides, wired to prompt scenes', () => {
    assert.match(tagsJs, /pill\('BACKGROUND'/);
    assert.match(tagsJs, /AI decides/);
    assert.match(tagsJs, /setScenes\(/);
    assert.match(tagsJs, /empty = AI decides|Empty = AI decides/);
    assert.match(dockJs, /tagEditor\?\.setScenes/);
    assert.match(dockJs, /getLabels\?\.\(\)\?\.background/);
    assert.match(dockJs, /meta\?\.category/);
  });
});
