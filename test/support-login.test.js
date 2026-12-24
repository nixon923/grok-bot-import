import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { createApp } from '../server/app.js';
import { hashPassword, supportAllowed, verifyPassword } from '../server/deskAuth.js';

process.env.SUPPORT_MOCK = '1';

const ADMIN = 'owner-secret-pw';
const SUPPORT = 'va-secret-pw';

async function serve() {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-support-login-')) });
  const app = createApp(db);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, pathname, password, body) => {
    const headers = {};
    if (password) headers['X-Admin-Password'] = password;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(base + pathname, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : {} };
  };
  return { db, server, call };
}

function withEnv(vars, fn) {
  return async () => {
    const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await fn(); } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  };
}

test('hash: scrypt round trip, wrong password fails', () => {
  const stored = hashPassword(SUPPORT);
  assert.match(stored, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.ok(!stored.includes(SUPPORT));
  assert.equal(verifyPassword(SUPPORT, stored), true);
  assert.equal(verifyPassword('nope-nope', stored), false);
  assert.equal(verifyPassword('', stored), false);
});

test('supportAllowed: /cs only, owner-only cs routes blocked, case and trailing slash normalised', () => {
  assert.equal(supportAllowed('GET', '/cs/tickets'), true);
  assert.equal(supportAllowed('POST', '/cs/agents'), false);
  assert.equal(supportAllowed('PUT', '/cs/agents/2'), false);
  assert.equal(supportAllowed('POST', '/cs/tickets/5/approve-send'), true);
  assert.equal(supportAllowed('GET', '/desk-session'), true);
  assert.equal(supportAllowed('GET', '/cs/stores'), true);
  for (const [m, p] of [
    ['GET', '/feeds'], ['GET', '/stores'], ['PUT', '/support-password'],
    ['PUT', '/cs/stores/adler-house'], ['PUT', '/CS/Stores/adler-house/'], ['POST', '/cs/stores'],
    ['POST', '/cs/stores/adler-house/pick-name'], ['PUT', '/cs/desk/settings'], ['POST', '/cs/playbook'],
    ['POST', '/cs/changes/3/undo'], ['GET', '/cs/gmail/start'], ['GET', '/cs//gmail/status'],
  ]) assert.equal(supportAllowed(m, p), false, `${m} ${p}`);
});

test('support password: queue only; admin keeps full access', withEnv({ ADMIN_PASSWORD: ADMIN, SUPPORT_PASSWORD: undefined }, async () => {
  const { server, call } = await serve();
  try {
    // Not set yet: support password does nothing.
    assert.equal((await call('GET', '/api/cs/tickets', SUPPORT)).status, 401);
    assert.equal((await call('GET', '/api/desk-session')).status, 401);

    const owner = await call('GET', '/api/desk-session', ADMIN);
    assert.deepEqual(owner.body, { role: 'owner', support_password_set: false });

    assert.equal((await call('PUT', '/api/support-password', ADMIN, { password: 'short' })).status, 400);
    assert.equal((await call('PUT', '/api/support-password', ADMIN, { password: ADMIN })).status, 400);
    const set = await call('PUT', '/api/support-password', ADMIN, { password: SUPPORT });
    assert.deepEqual(set.body, { ok: true, set: true });
    assert.equal((await call('GET', '/api/desk-session', ADMIN)).body.support_password_set, true);

    // Support role.
    assert.deepEqual((await call('GET', '/api/desk-session', SUPPORT)).body, { role: 'support' });
    const tickets = await call('GET', '/api/cs/tickets', SUPPORT);
    assert.equal(tickets.status, 200, JSON.stringify(tickets.body));
    assert.ok([401, 403].includes((await call('GET', '/api/feeds', SUPPORT)).status));
    assert.equal((await call('GET', '/api/stores', SUPPORT)).status, 403);
    const blocked = await call('PUT', '/api/cs/desk/settings', SUPPORT, { autopilot: true });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.error, 'Owner only.');
    assert.equal((await call('PUT', '/api/cs/stores/adler-house', SUPPORT, {})).status, 403);
    assert.equal((await call('GET', '/api/cs/gmail/start?store=adler-house', SUPPORT)).status, 403);
    assert.equal((await call('PUT', '/api/support-password', SUPPORT, { password: 'another-one' })).status, 403);
    assert.equal((await call('GET', '/api/cs/tickets', 'wrong-password')).status, 401);

    // Admin: full access.
    assert.equal((await call('GET', '/api/cs/tickets', ADMIN)).status, 200);
    assert.equal((await call('GET', '/api/feeds', ADMIN)).status, 200);
    assert.notEqual((await call('PUT', '/api/cs/desk/settings', ADMIN, {})).status, 403);

    // Clear.
    assert.deepEqual((await call('PUT', '/api/support-password', ADMIN, { password: '' })).body, { ok: true, set: false });
    assert.equal((await call('GET', '/api/cs/tickets', SUPPORT)).status, 401);
  } finally {
    server.close();
  }
}));

test('env SUPPORT_PASSWORD is a fallback; no ADMIN_PASSWORD keeps the desk open as owner', withEnv({ ADMIN_PASSWORD: ADMIN, SUPPORT_PASSWORD: SUPPORT }, async () => {
  const { server, call } = await serve();
  try {
    assert.deepEqual((await call('GET', '/api/desk-session', SUPPORT)).body, { role: 'support' });
    assert.equal((await call('GET', '/api/cs/tickets', SUPPORT)).status, 200);
    assert.equal((await call('GET', '/api/feeds', SUPPORT)).status, 403);
    delete process.env.ADMIN_PASSWORD;
    delete process.env.SUPPORT_PASSWORD;
    assert.equal((await call('GET', '/api/desk-session')).body.role, 'owner');
    assert.equal((await call('GET', '/api/feeds')).status, 200);
  } finally {
    server.close();
  }
}));
