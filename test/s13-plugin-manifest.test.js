import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension-brandr/manifest.json'), 'utf8'));
const variantsJs = fs.readFileSync(path.join(root, 'extension-brandr/import-dock-variants.js'), 'utf8');

describe('plugin 1.7.9 side panel', () => {
  it('manifest is 1.7.9 and loads shoe-eu-parse.js', () => {
    assert.equal(manifest.version, '1.7.9');
    assert.equal(manifest.side_panel.default_path, 'popup.html');
    assert.ok(manifest.permissions.includes('sidePanel'));
    assert.ok(manifest.content_scripts[1].js.includes('shoe-eu-parse.js'));
  });

  it('hides clothing shift buttons in shoe mode', () => {
    assert.match(variantsJs, /isShoeSizeOption/);
    assert.match(variantsJs, /renderShoeEuChipRow/);
    assert.doesNotMatch(variantsJs, /looksLikeShoeEuSizes/);
  });
});