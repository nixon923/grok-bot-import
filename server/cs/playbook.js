// The owner's support playbook (docs/cs/PLAYBOOK.md), read once and cached by mtime.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'cs', 'PLAYBOOK.md');
let cache = { mtime: -1, text: '' };
let warned = false;

export function loadPlaybook() {
  try {
    const mtime = fs.statSync(FILE).mtimeMs;
    if (mtime !== cache.mtime) cache = { mtime, text: fs.readFileSync(FILE, 'utf8') };
    return cache.text;
  } catch {
    if (!warned) {
      warned = true;
      console.warn('Support playbook not found at docs/cs/PLAYBOOK.md; drafting without it.');
    }
    return '';
  }
}
