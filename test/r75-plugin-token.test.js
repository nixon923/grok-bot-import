import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension-brandr/manifest.json'), 'utf8'));

test('r75: 1688 content scripts load brandr-config.js before content.js', () => {
  const cs = manifest.content_scripts.find((c) => (c.js || []).includes('content.js'));
  assert.ok(cs, 'content.js script group exists');
  const i = cs.js.indexOf('brandr-config.js');
  assert.ok(i >= 0, 'brandr-config.js included');
  assert.ok(i < cs.js.indexOf('content.js'));
  assert.ok(i < cs.js.indexOf('brandr-api.js'));
});

test('r75: newest hubPluginToken wins once popup writes both keys', async () => {
  const store = { hubPluginToken: 'new', pluginToken: 'new' };
  const ctx = { chrome: { storage: { local: { get: (_k, cb) => cb({ ...store }) } } } };
  ctx.globalThis = ctx;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'extension-brandr/brandr-config.js'), 'utf8'), ctx);
  const cfg = await ctx.BrandrConfig.read();
  assert.equal(cfg.token, 'new');
});

test('r75: popup save writes the mode-specific token key', () => {
  const src = fs.readFileSync(path.join(root, 'extension-brandr/popup.js'), 'utf8');
  assert.match(src, /hubPluginToken/);
  assert.match(src, /localPluginToken/);
});

test('r75: extension version is 1.9.3', () => {
  assert.equal(manifest.version, '1.9.3');
});
