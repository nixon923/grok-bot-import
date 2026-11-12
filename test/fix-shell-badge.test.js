import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/db.js';

test('nav badge polls /api/queue/summary through api() so the admin header is sent', async () => {
  const shell = fs.readFileSync(new URL('../src/Shell.jsx', import.meta.url), 'utf8');
  assert.match(shell, /import \{ api \} from '\.\/api\.js'/);
  assert.match(shell, /api\('\/api\/queue\/summary'\)/);
  assert.doesNotMatch(shell, /fetch\('\/api\//);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-fix5-'));
  const previous = process.env.ADMIN_PASSWORD;
  process.env.ADMIN_PASSWORD = 'badge-test';
  const db = openDatabase({ dataDir: dir });
  const app = createApp(db);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const bare = await fetch(`${base}/api/queue/summary`);
    assert.equal(bare.status, 401);
    const authed = await fetch(`${base}/api/queue/summary`, { headers: { 'X-Admin-Password': 'badge-test' } });
    assert.equal(authed.status, 200);
    assert.equal(typeof (await authed.json()).needs_you, 'number');
  } finally {
    server.close();
    if (previous === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = previous;
  }
});
