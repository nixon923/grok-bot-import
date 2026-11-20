import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const skip = new Set(['node_modules', 'dist', 'data', 'uploads', '.git', 'handoff']);
const banned = [
  new RegExp(['product', 'import', 'employee'].join('-'), 'i'),
  new RegExp(['nix', 'on923'].join(''), 'i'),
];

function walk(dir, hits) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, hits);
      continue;
    }
    if (!/\.(js|jsx|mjs|cjs|json|md|css|html|yml|yaml|toml|svg|txt|example)$/i.test(entry.name)
      && !entry.name.startsWith('Dockerfile')
      && entry.name !== '.env.example'
      && entry.name !== '.gitignore') {
      continue;
    }
    const text = fs.readFileSync(full, 'utf8');
    for (const pattern of banned) {
      if (pattern.test(text)) hits.push(`${path.relative(root, full)} matches ${pattern}`);
    }
  }
}

test('this repo does not point at the other product', () => {
  const hits = [];
  walk(root, hits);
  assert.deepEqual(hits, []);
});
