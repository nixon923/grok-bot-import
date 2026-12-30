import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { applySettings, presentSettings } from '../server/settings.js';
import {
  copyQueueWaitMinutes,
  getCopyQueueRow,
  getCopyTask,
  listPendingCopy,
  releaseCopyQueue,
  submitClaudeCopy,
  sweepCopyQueue,
} from '../server/copyQueue.js';
import { enqueueIntake, runIntakeJob } from '../server/intake/run.js';
import { createImportGroup, processV2Job } from '../server/importv2/pipeline.js';

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-copy-queue-'));
  return { db: openDatabase({ dataDir: dir }), dir };
}

async function waitFor(fn, ms = 4000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const value = fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting.');
}

const INTAKE_LISTING = {
  brand_name: 'Penelope Lane',
  title: 'Penelope Lane Wool Hooded Coat',
  perceived_value: 8,
  description: 'A wool hooded coat that blocks the wind and still layers cleanly.',
  bullets: ['Wool blend shell', 'Relaxed fit through the body', 'Full zip with a storm flap', 'Drawcord hood', 'Machine wash cold'],
  seo_title: "Women's Wool Hooded Coat, Full Zip Winter Parka, Relaxed Fit",
  tags: ['wool', 'coat', 'hooded', 'winter'],
};

function intakeJob(db, offer) {
  db.prepare('UPDATE stores SET generate_images = 0 WHERE slug = ?').run('adler-house');
  const { jobs } = enqueueIntake(db, {
    url: `https://detail.1688.com/offer/${offer}.html`,
    store_slug: 'adler-house',
    source: 'finds',
    scraped: {
      title: "Women's wool coat",
      price: 48,
      currency: 'CNY',
      images: ['https://cdn.test/coat.jpg'],
      variants: [{ name: 'Black / M', stock: 3, price: 48 }],
    },
  }, { kind: 'bot', id: 'bot' }, { process: false });
  return jobs[0].id;
}

test('settings: off by default, 24 hour wait, hours are saved, 0 means forever', () => {
  const { db } = tempDb();
  const shown = presentSettings(db);
  assert.equal(shown.claude_copy_queue, false);
  assert.equal(shown.claude_copy_wait_hours, 24);
  applySettings(db, { claude_copy_queue: true, claude_copy_wait_hours: 48 });
  assert.equal(copyQueueWaitMinutes(db), 48 * 60);
  assert.equal(presentSettings(db).claude_copy_queue, true);
  applySettings(db, { claude_copy_wait_hours: 0 });
  assert.equal(copyQueueWaitMinutes(db), 0);
  assert.throws(() => applySettings(db, { claude_copy_wait_hours: -1 }), /0 or more/);
});

test('intake (1688 Finds, bot): parks for Claude, rejects bad copy, finishes with Claude copy', async () => {
  const { db } = tempDb();
  applySettings(db, { claude_copy_queue: true });
  const id = intakeJob(db, '9123000101');
  const parked = await runIntakeJob(db, id, { client: null, vertex: null, gemini: null });
  assert.equal(parked.stage, 'awaiting_claude');

  const pending = listPendingCopy(db);
  assert.equal(pending.total_waiting, 1);
  assert.equal(pending.items[0].job_id, id);
  assert.equal(pending.items[0].pipeline, 'intake');

  const task = getCopyTask(db, id);
  assert.match(task.brief.listing.system, /Shopify listing/);
  assert.deepEqual(task.brief.image_urls, ['https://cdn.test/coat.jpg']);
  assert.ok(getCopyQueueRow(db, id).deadline_at, 'has a fallback deadline');

  await assert.rejects(submitClaudeCopy(db, id, { listing: { title: 'x' } }), /./);
  assert.equal(getCopyQueueRow(db, id).status, 'pending', 'a rejected submit keeps it waiting');

  const saved = await submitClaudeCopy(db, id, { listing: INTAKE_LISTING });
  assert.equal(saved.saved, true);
  assert.equal(getCopyQueueRow(db, id).status, 'submitted');
  const row = await waitFor(() => {
    const r = db.prepare('SELECT stage, payload_json FROM intake_jobs WHERE id = ?').get(id);
    return r.stage === 'ready_for_review' ? r : null;
  });
  const payload = JSON.parse(row.payload_json);
  assert.equal(payload.copy.title, 'Penelope Lane Wool Hooded Coat');
  assert.equal(payload.copy.source, 'claude');
  assert.ok(payload.quote.price > 0, 'price still comes from code');
  db.close();
});

test('intake: past the wait it falls back to Vertex and never parks again', async () => {
  const { db } = tempDb();
  applySettings(db, { claude_copy_queue: true, claude_copy_wait_hours: 1 });
  const id = intakeJob(db, '9123000102');
  await runIntakeJob(db, id, { client: null, vertex: null, gemini: null });
  assert.equal(sweepCopyQueue(db, { now: Date.now() + 30 * 60_000 }), 0, 'not due yet');
  assert.equal(sweepCopyQueue(db, { now: Date.now() + 2 * 3600_000 }), 1);
  assert.equal(getCopyQueueRow(db, id).status, 'fallback');
  // No model is set in this test, so the Vertex fallback fails; it must not park again.
  const stage = await waitFor(() => {
    const s = db.prepare('SELECT stage FROM intake_jobs WHERE id = ?').get(id).stage;
    return s === 'failed' || s === 'ready_for_review' ? s : null;
  });
  assert.notEqual(stage, 'awaiting_claude');
  assert.equal(listPendingCopy(db).total_waiting, 0);
  db.close();
});

test('wait 0 never falls back; turning the toggle off sends waiting imports to Vertex', async () => {
  const { db } = tempDb();
  applySettings(db, { claude_copy_queue: true, claude_copy_wait_hours: 0 });
  const id = intakeJob(db, '9123000103');
  await runIntakeJob(db, id, { client: null, vertex: null, gemini: null });
  assert.equal(getCopyQueueRow(db, id).deadline_at, null);
  assert.equal(sweepCopyQueue(db, { now: Date.now() + 365 * 24 * 3600_000 }), 0);
  const warnings = applySettings(db, { claude_copy_queue: false });
  assert.match(warnings.join(' '), /1 waiting import sent to Vertex/);
  assert.equal(getCopyQueueRow(db, id).status, 'released');
  assert.equal(releaseCopyQueue(db), 0);
  db.close();
});

test('import v2 (Spy, picks, plugin): parks before copy, then reuses Claude copy', async () => {
  const { db } = tempDb();
  applySettings(db, { claude_copy_queue: true });
  const group = createImportGroup(db, {
    url: 'https://detail.1688.com/offer/7001.html',
    offer_id: '7001',
    source: 'plugin',
    stores: ['adler-house'],
    scraped: {
      title: 'Cotton T-Shirt',
      title_en: 'Cotton T-Shirt',
      cost_cny: 35,
      category: 'clothing',
      gender: 'women',
      tags: ['WOMEN', 'CLOTHING'],
      variants: [{ name: 'Black / S' }, { name: 'Black / M' }],
      images: [{ url: 'https://cdn.test/tee.jpg', type: 'gallery' }],
    },
  });
  const jobId = group.jobs[0].id;
  const held = await processV2Job(db, jobId, {});
  assert.equal(held.awaiting_claude, true);
  assert.equal(db.prepare('SELECT stage FROM intake_jobs WHERE id = ?').get(jobId).stage, 'awaiting_claude');

  const task = getCopyTask(db, jobId);
  const brand = task.brief.brand_name;
  assert.ok(brand);
  assert.match(task.brief.understand.system, /CATEGORY IDS/);
  assert.ok(task.brief.listing.system.includes(brand));
  assert.deepEqual(task.brief.image_urls, ['https://cdn.test/tee.jpg']);

  await assert.rejects(
    submitClaudeCopy(db, jobId, { understand: { keyword_phrase: "Women's Cotton Tee" }, listing: { title: 'No titles list', description: 'x' } }),
    /product_titles/,
  );

  const description = `${'A soft cotton tee that keeps its shape through every wash and layers under anything. '.repeat(8)}`.trim();
  const saved = await submitClaudeCopy(db, jobId, {
    understand: {
      gender: 'women',
      department: 'clothing',
      category: 'women-tops',
      features: [{ name: 'Cotton jersey', evidence: 'text', confidence: 0.9 }],
      keyword_phrase: "Women's Cotton Crew Neck T-Shirt",
      variants: [{ color: 'Black', size: 'S' }, { color: 'Black', size: 'M' }],
      confidence: 0.9,
      doubts: [],
    },
    listing: {
      product_titles: [`${brand} Soft Cotton Crew Tee`],
      description,
      bullets: ['Soft cotton jersey', 'Classic crew neck', 'Relaxed fit', 'Machine wash cold'],
      seo_titles: ["Women's Cotton Crew Neck T-Shirt, Soft Jersey Tee, Relaxed Fit"],
      seo_best_index: 0,
    },
  });
  assert.equal(saved.saved, true);
  const payload = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(jobId).payload_json);
  assert.equal(payload.copy.source, 'claude');
  assert.equal(payload.brand_name, brand);

  // The queue runner resumes it with reuseWork; run that step directly here.
  const done = await processV2Job(db, jobId, { mock: true, reuseWork: { stage1: true, copy: true } });
  assert.ok(['ready', 'check', 'doubt'].includes(done.lane));
  const after = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(jobId).payload_json);
  assert.ok(String(after.copy?.title || '').startsWith(brand));
  assert.equal(after.stage1.keyword_phrase, "Women's Cotton Crew Neck T-Shirt");
  db.close();
});

test('queue off: imports never park', async () => {
  const { db } = tempDb();
  const id = intakeJob(db, '9123000104');
  const job = await runIntakeJob(db, id, { client: null, vertex: null, gemini: null });
  assert.notEqual(job.stage, 'awaiting_claude');
  assert.equal(listPendingCopy(db).total_waiting, 0);
  db.close();
});

test('MCP: copy_list_pending, copy_get_task and copy_submit round trip', async () => {
  const { createApp } = await import('../server/app.js');
  const { db } = tempDb();
  const token = 'c'.repeat(40);
  const saved = process.env.MCP_TOKEN;
  process.env.MCP_TOKEN = token;
  const app = createApp(db, { noCopyQueueSweeper: true });
  applySettings(db, { claude_copy_queue: true });
  const id = intakeJob(db, '9123000105');
  await runIntakeJob(db, id, { client: null, vertex: null, gemini: null });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const rpc = async (method, params, rpcId = 1) => {
    const r = await fetch(`${base}/mcp/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, params }),
    });
    const text = await r.text();
    const line = text.split('\n').find((l) => l.startsWith('data:'));
    return line ? JSON.parse(line.slice(5)) : JSON.parse(text);
  };
  try {
    const names = (await rpc('tools/list', {})).result.tools.map((t) => t.name);
    for (const name of ['copy_list_pending', 'copy_get_task', 'copy_submit']) assert.ok(names.includes(name), name);
    const listed = JSON.parse((await rpc('tools/call', { name: 'copy_list_pending', arguments: {} })).result.content[0].text);
    assert.equal(listed.items[0].job_id, id);
    const task = await rpc('tools/call', { name: 'copy_get_task', arguments: { job_id: id, include_images: false } });
    assert.match(JSON.parse(task.result.content[0].text).brief.listing.system, /Shopify listing/);
    const bad = await rpc('tools/call', { name: 'copy_submit', arguments: { job_id: id, listing: { title: 'x' } } });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /^Not saved/);
    const good = await rpc('tools/call', { name: 'copy_submit', arguments: { job_id: id, listing: INTAKE_LISTING } });
    assert.equal(JSON.parse(good.result.content[0].text).saved, true);
  } finally {
    server.close();
    if (saved == null) delete process.env.MCP_TOKEN; else process.env.MCP_TOKEN = saved;
    await waitFor(() => ['ready_for_review', 'failed'].includes(db.prepare('SELECT stage FROM intake_jobs WHERE id = ?').get(id).stage) || null).catch(() => {});
    db.close();
  }
});

async function parkV2(db, { offer, title, tags, chartUrl }) {
  // An earlier test's app started the job queue on its own (closed) db; run the steps directly here.
  const { _resetQueueForTest } = await import('../server/importv2/jobQueue.js');
  _resetQueueForTest();
  applySettings(db, { claude_copy_queue: true });
  const group = createImportGroup(db, {
    url: `https://detail.1688.com/offer/${offer}.html`,
    offer_id: offer,
    source: 'plugin',
    stores: ['adler-house'],
    scraped: {
      title, title_en: title, cost_cny: 35, gender: 'women', tags,
      variants: [{ name: 'Black / S' }, { name: 'Black / M' }],
      images: [{ url: 'https://cdn.test/p.jpg', type: 'gallery' }],
      sizeChartImageUrl: chartUrl,
    },
  });
  const jobId = group.jobs[0].id;
  await processV2Job(db, jobId, {});
  return jobId;
}

function v2Body(brand, extra = {}) {
  return {
    understand: { gender: 'women', department: 'clothing', category: 'women-tops', features: [], keyword_phrase: "Women's Item", variants: [{ color: 'Black', size: 'S' }], confidence: 0.9, doubts: [] },
    listing: {
      product_titles: [`${brand} Soft Everyday Piece`],
      description: `${'A soft everyday piece that keeps its shape through every wash and layers under anything. '.repeat(8)}`.trim(),
      bullets: ['Soft feel', 'Relaxed fit', 'Machine wash cold', 'Everyday wear'],
      seo_titles: ["Women's Soft Everyday Piece, Relaxed Fit, Machine Washable"],
      seo_best_index: 0,
      ...extra,
    },
  };
}

test('import v2: Claude reads the size chart in the same submit (every size kept, no extra call)', async () => {
  const { db } = tempDb();
  const jobId = await parkV2(db, { offer: '7002', title: 'Sport Set', tags: ['WOMEN', 'CLOTHING'], chartUrl: 'https://cdn.test/size.jpg' });
  const task = getCopyTask(db, jobId);
  assert.equal(task.brief.size_chart.kind, 'clothing');
  assert.equal(task.brief.size_chart.image_url, 'https://cdn.test/size.jpg');
  assert.match(task.brief.size_chart.format, /Never drop/);
  assert.ok(!task.brief.image_urls.includes('https://cdn.test/size.jpg'), 'chart is sent on its own, larger');
  const rows = ['S', 'M', 'L', 'XL', '2XL'].map((s, i) => [s, String(84 + 4 * i), String(57 + 2 * i)]);
  const saved = await submitClaudeCopy(db, jobId, v2Body(task.brief.brand_name, {
    size_chart: { tables: [{ unit: 'cm', headers: ['SIZE', 'BUST', 'LENGTH'], rows }] },
  }));
  assert.deepEqual(saved.warnings.filter((w) => /size_chart/.test(w)), []);
  const payload = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(jobId).payload_json);
  assert.equal((payload.ai_size_chart_html.match(/class="label"/g) || []).length, 5);
  assert.equal(payload.ai_size_chart_shift_applied, 0);
  db.close();
});

test('import v2: a bag size chart becomes a Dimensions bullet', async () => {
  const { db } = tempDb();
  const jobId = await parkV2(db, { offer: '7003', title: 'Shoulder Bag', tags: ['WOMEN', 'BAGS'], chartUrl: 'https://cdn.test/bag-size.jpg' });
  const task = getCopyTask(db, jobId);
  assert.equal(task.brief.size_chart.kind, 'bag');
  await submitClaudeCopy(db, jobId, v2Body(task.brief.brand_name, {
    size_chart: { dimensions: { width: 20, depth: 12, height: 15, unit: 'cm' } },
  }));
  await processV2Job(db, jobId, { mock: true, reuseWork: { stage1: true, copy: true } });
  const after = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(jobId).payload_json);
  assert.equal(after.ai_dimensions, '20x12x15cm (Width x Depth x Height)');
  assert.match(after.copy.description_html, /<li><strong>Dimensions:<\/strong> 20x12x15cm \(Width x Depth x Height\)<\/li><\/ul>/);
  db.close();
});
