import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension-brandr/manifest.json'), 'utf8'));
const variantsJs = fs.readFileSync(path.join(root, 'extension-brandr/import-dock-variants.js'), 'utf8');

describe('plugin 1.9.1 layout + size support', () => {
  it('manifest is 1.9.1, no side_panel, loads shoe-eu-parse.js, shop-scan.js listed', () => {
    assert.equal(manifest.version, '1.9.1');
    assert.equal(manifest.action.default_popup, 'popup.html');
    assert.ok(!manifest.side_panel, 'side_panel key must be absent');
    assert.ok(!manifest.permissions?.includes('sidePanel'), 'sidePanel permission must be absent');
    assert.ok(manifest.content_scripts[1].js.includes('shoe-eu-parse.js'));
    assert.ok(manifest.content_scripts.some((cs) => cs.js && cs.js.includes('shop-scan.js')), 'shop-scan.js must be in a content_scripts entry');
  });

  it('hides clothing shift buttons in shoe mode', () => {
    assert.match(variantsJs, /isShoeSizeOption/);
    assert.match(variantsJs, /renderShoeEuChipRow/);
    assert.doesNotMatch(variantsJs, /looksLikeShoeEuSizes/);
  });
});
