import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase as openDb } from '../server/db.js';
// These tests cover the refund ladder itself, so v7 push-back-first is off here (see r115).
const openDatabase = (opts) => { const d = openDb(opts); d.prepare('UPDATE cs_stores SET pushback_first = 0').run(); return d; };
import { runAllStores, runStore } from '../server/cs/run.js';

process.env.SUPPORT_MOCK = '1';

const NOW = Date.parse('2026-11-13T12:00:00Z');
const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-cs-run-')) });

const count = (sql, ...args) => db.prepare(sql).get(...args).n;
const ticket = (threadId) => db.prepare('SELECT * FROM cs_tickets WHERE gmail_thread_id = ?').get(threadId);

test('runStore ingests every fixture thread once with correct stats (shared mailbox: Adler Bay rides along)', async () => {
  const result = await runStore(db, 'adler-house', { now: NOW });
  assert.equal(result.status, 'ok');
  assert.equal(result.pulled, 13); // 12 Adler House + 1 Adler Bay, one mailbox run
  assert.equal(result.spam, 3); // spam-bounce, vendor-pitch, thanks-only
  assert.equal(result.drafted, 10);
  assert.equal(result.errors, 0);
  assert.equal(result.vertex_calls, 0); // mock never calls out

  assert.equal(count(`SELECT COUNT(*) AS n FROM cs_tickets WHERE store_slug = 'adler-house'`), 12);
  assert.equal(count(`SELECT COUNT(*) AS n FROM cs_drafts`), 10);
  assert.equal(count(`SELECT COUNT(*) AS n FROM cs_tickets WHERE store_slug = 'adler-bay'`), 1);
  const run = db.prepare('SELECT * FROM cs_runs WHERE id = ?').get(result.id);
  assert.equal(run.status, 'ok');
  assert.ok(run.finished_at);
});

test('statuses: escalated, needs_info, spam, closed, drafted', async () => {
  assert.equal(ticket('thr-dispute-1').status, 'escalated');
  assert.equal(ticket('thr-dispute-1').risk, 'dispute');
  assert.equal(ticket('thr-processing-1').status, 'drafted');
  assert.equal(ticket('thr-bounce-1').status, 'spam');
  assert.equal(ticket('thr-pitch-1').status, 'spam');
  assert.equal(ticket('thr-thanks-1').status, 'closed'); // thank-you closes, not spam
  assert.equal(ticket('thr-thanks-1').intent, 'NOISE');
  assert.equal(ticket('thr-return-1').status, 'drafted');
  assert.equal(ticket('thr-return-1').intent, 'RETURN_COM');
  const action = JSON.parse(ticket('thr-return-1').action_json);
  assert.equal(action.amount, 27.0);
});

test('every draft is mock and QA-clean', () => {
  const drafts = db.prepare('SELECT * FROM cs_drafts').all();
  assert.equal(drafts.length, 10);
  for (const draft of drafts) {
    assert.equal(draft.model, 'mock');
    assert.equal(draft.is_mock, 1);
    assert.equal(draft.qa_ok, 1, `draft ${draft.id} failed QA: ${draft.qa_reasons}`);
  }
});

test('second run is idempotent: nothing new, nothing duplicated', async () => {
  const before = {
    tickets: count('SELECT COUNT(*) AS n FROM cs_tickets'),
    messages: count('SELECT COUNT(*) AS n FROM cs_messages'),
    drafts: count('SELECT COUNT(*) AS n FROM cs_drafts'),
  };
  const result = await runStore(db, 'adler-house', { now: NOW });
  assert.equal(result.status, 'ok');
  assert.equal(result.pulled, 0);
  assert.equal(result.drafted, 0);
  assert.equal(result.spam, 0);
  assert.equal(count('SELECT COUNT(*) AS n FROM cs_tickets'), before.tickets);
  assert.equal(count('SELECT COUNT(*) AS n FROM cs_messages'), before.messages);
  assert.equal(count('SELECT COUNT(*) AS n FROM cs_drafts'), before.drafts);
});

test('runAllStores covers adler-bay and drafts the UK return with full-return option', async () => {
  const results = await runAllStores(db, { now: NOW });
  assert.ok(results['adler-bay']);
  assert.equal(results['adler-bay'].status, 'ok');
  assert.equal(results['adler-bay'].pulled, 0); // already ingested by the shared-mailbox run above
  const uk = ticket('thr-ukreturn-1');
  assert.equal(uk.status, 'drafted');
  const action = JSON.parse(uk.action_json);
  assert.equal(action.include_full_return, true);
  assert.equal(action.currency, 'GBP');
});

test('disabled store is skipped', async () => {
  db.prepare(`UPDATE cs_stores SET enabled = 0 WHERE store_slug = 'adler-bay'`).run();
  const result = await runStore(db, 'adler-bay', { now: NOW });
  assert.equal(result.skipped, 'disabled');
  db.prepare(`UPDATE cs_stores SET enabled = 1 WHERE store_slug = 'adler-bay'`).run();
});

test('a reply on a closed ticket within 14 days reopens it', async () => {
  const closed = ticket('thr-thanks-1');
  assert.equal(closed.status, 'closed');
  // Simulate a new inbound message landing on the same thread via a custom adapter.
  const gmail = {
    mock: true,
    async listThreads() { return [{ id: 'thr-thanks-1' }]; },
    async getThread() {
      return {
        id: 'thr-thanks-1',
        messages: [{
          id: 'm-thanks-followup', threadId: 'thr-thanks-1',
          from: 'Rosa Marin <rosa.marin@example.com>', subject: 'Re: Thank you!',
          date: '2026-11-13T11:00:00Z', headers: {},
          bodyText: 'Actually, where is my order #1012? It has been two weeks.',
        }],
      };
    },
  };
  const lookup = async () => ({ found: false });
  const result = await runStore(db, 'adler-house', { now: NOW, gmail, lookup });
  assert.equal(result.status, 'ok');
  assert.equal(result.pulled, 1);
  const reopened = ticket('thr-thanks-1');
  assert.notEqual(reopened.status, 'closed');
  assert.equal(count(`SELECT COUNT(*) AS n FROM cs_tickets WHERE gmail_thread_id = 'thr-thanks-1'`), 1);
  const events = db.prepare(`SELECT kind FROM cs_events WHERE ticket_id = ?`).all(reopened.id).map((e) => e.kind);
  assert.ok(events.includes('reopened'));
});
