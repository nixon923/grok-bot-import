import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function request(base, pathname, { method = 'GET', key, body } = {}) {
  return fetch(`${base}${pathname}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).then(async (res) => {
    const text = await res.text();
    let data = {};
    if (text) data = JSON.parse(text);
    if (!res.ok) {
      const error = new Error(data.error || `${res.status} ${pathname}`);
      error.status = res.status;
      error.data = data;
      throw error;
    }
    return data;
  });
}

async function waitFor(fn, ms = 8000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < ms) {
    try {
      return await fn();
    } catch (error) {
      last = error;
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
  }
  throw last || new Error('timed out');
}

async function pollJob(base, key, id) {
  const start = Date.now();
  while (Date.now() - start < 8000) {
    const job = await request(base, `/bot/v1/jobs/${id}`, { key });
    if (job.status === 'published' || job.status === 'failed') return job;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`job ${id} did not finish`);
}

test('candidate to job fails clearly when Shopify is not connected', async () => {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-import-'));
  const env = {
    ...process.env,
    PORT: String(port),
    DATA_DIR: dataDir,
    NODE_ENV: 'test',
  };
  for (const name of [
    'BOT_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GEMINI_MODEL',
    'VERTEX_API_KEY',
    'VERTEX_PROJECT',
    'VERTEX_LOCATION',
    'OPENAI_API_KEY',
    'ADMIN_PASSWORD',
    'ENCRYPTION_KEY',
  ]) {
    delete env[name];
  }

  let logs = '';
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => { logs += chunk; });
  child.stderr.on('data', (chunk) => { logs += chunk; });

  const base = `http://127.0.0.1:${port}`;
  const stop = async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 1000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
  };

  try {
    const health = await waitFor(async () => {
      const res = await fetch(`${base}/health`);
      if (!res.ok) throw new Error('health not ready');
      return res.json();
    });
    assert.equal(health.ok, true);

    const open = await fetch(`${base}/bot/v1/stores`);
    assert.equal(open.status, 401);

    const docs = await fetch(`${base}/docs`);
    assert.equal(docs.status, 200);
    assert.match(await docs.text(), /Bearer/);
    const spec = await request(base, '/openapi.json');
    assert.ok(spec.paths['/bot/v1/candidates']);

    const settings = await request(base, '/api/settings');
    assert.equal(settings.settings.bot_api_key_source, 'settings');
    assert.equal(settings.settings.gemini_api_key_set, false);
    assert.equal(settings.settings.openai_api_key_set, false);
    assert.equal('gemini_api_key' in settings.settings, false);
    const key = settings.settings.bot_api_key;
    assert.ok(key.length >= 16);

    const stores = await request(base, '/bot/v1/stores', { key });
    assert.equal(JSON.stringify(stores).includes('"access_token":'), false);
    const house = stores.stores.find((store) => store.slug === 'adler-house');
    const bay = stores.stores.find((store) => store.slug === 'adler-bay');
    assert.equal(house.name, 'Adler House');
    assert.equal(house.market, 'US');
    assert.equal(house.language, 'en');
    assert.equal(house.currency, 'USD');
    assert.equal(house.shopify_connected, false);
    assert.match(house.niche, /Fashion/);
    assert.equal(bay.name, 'Adler Bay');
    assert.equal(bay.market, 'UK');
    assert.equal(bay.language, 'en-GB');
    assert.equal(bay.currency, 'GBP');
    assert.equal(bay.currency_symbol, '£');

    const houseBrand = await request(base, '/api/brands/adler-house');
    const tops = houseBrand.brand.contexts.find((ctx) => ctx.contextKey === 'women:tops:All:All');
    assert.deepEqual(tops.brandNames, ['LAca', 'Penelope', 'AvAcra', 'Luciel', 'Rosella', 'Odessa']);
    assert.ok(houseBrand.brand.contexts.some((ctx) => ctx.brandNames.includes('A%lise')));
    assert.ok(houseBrand.brand.names.includes('Blake Holloway'));
    const bayBrand = await request(base, '/api/brands/adler-bay');
    assert.ok(bayBrand.brand.contexts.some((ctx) => ctx.contextKey === 'men:tops:All:All'));
    const copySets = await request(base, '/api/copy-prompts');
    assert.match(copySets.listing.system_prompt, /You write complete product listings/);
    assert.match(copySets.seo.system_prompt, /ONLY job is seo_title/);
    assert.match(copySets.listing.user_prompt, /\{\{BRAND_NAME\}\}/);

    const badKey = await fetch(`${base}/bot/v1/stores`, { headers: { Authorization: 'Bearer nope' } });
    assert.equal(badKey.status, 401);

    await assert.rejects(
      request(base, '/bot/v1/candidates', {
        method: 'POST',
        key,
        body: { store: 'no-such-shop', keyword_title: 'Coat', supplier_url: 'https://detail.1688.com/x' },
      }),
      (error) => {
        assert.equal(error.status, 400);
        assert.match(error.message, /adler-house/);
        assert.match(error.message, /adler-bay/);
        return true;
      },
    );

    const jacket = await runCandidate(base, key, {
      store: 'adler-house',
      supplier_url: 'https://detail.1688.com/offer/10001.html',
      supplier_image_url: '/placeholders/jacket.svg',
      cost_cny: 45,
      currency: 'CNY',
      keyword_title: "Women's Fleeced Hooded Cinched Waterproof Winter Jacket",
      variant_map: { Color: ['Black', 'Gray'], Size: ['S', 'M', 'L'] },
      aspect_ratio: '1:1',
      margin_pct: 55,
      keyword_volume: 12000,
      trend_score: 0.8,
    });
    assert.match(jacket.result.copy.chosen_title, /Jacket/);
    assert.doesNotMatch(jacket.result.copy.chosen_title, /Jumper/);
    assert.equal(jacket.result.copy.source, 'stub');
    assert.equal(jacket.result.pricing.currency, 'USD');
    assert.ok(jacket.result.pricing.retail > jacket.result.pricing.landed);
    assert.ok(jacket.logs.some((line) => /market US/.test(line.message)));
    assert.match(jacket.result.copy.prompts_used.listing_system, /You write complete product listings/);
    assert.match(jacket.result.copy.prompts_used.seo_system, /seo_title/);
    assert.ok(jacket.result.prompts.some((prompt) => prompt.id === 'listing'));
    assert.ok(jacket.result.prompts.some((prompt) => prompt.id === 'seo'));
    assert.ok(jacket.result.prompts.some((prompt) => prompt.name === 'Square product photo'));
    assert.equal(jacket.result.prompts.some((prompt) => prompt.name === 'Adler Bay British spelling'), false);

    const knit = await runCandidate(base, key, {
      store: 'adler-bay',
      supplier_url: 'https://detail.1688.com/offer/10003.html',
      cost_cny: 38,
      currency: 'CNY',
      keyword_title: "Women's Wool Blend Crewneck Sweater",
      variant_map: { Color: ['Black', 'Gray'], Size: ['S', 'M', 'L'] },
      margin_pct: 55,
    });
    assert.match(knit.result.copy.chosen_title, /Jumper/);
    assert.doesNotMatch(knit.result.copy.chosen_title, /Sweater/);
    assert.match(knit.result.copy.description_html, /Colour: Black, Grey/);
    assert.equal(knit.result.pricing.currency, 'GBP');
    assert.ok(knit.logs.some((line) => /market UK/.test(line.message)));
    assert.match(knit.result.copy.prompts_used.listing_system, /British English|United Kingdom|UK/);
    assert.equal(knit.result.copy.brand_context, 'women:tops:All:All');
    assert.ok(['LAca', 'Penelope', 'AvAcra', 'Luciel', 'Rosella', 'Odessa'].includes(knit.result.copy.brand_name));

    const rejected = await request(base, '/bot/v1/candidates', {
      method: 'POST',
      key,
      body: {
        store: 'adler-house',
        supplier_url: 'https://detail.1688.com/offer/9.html',
        keyword_title: 'Reject me',
        cost_cny: 10,
      },
    });
    const no = await request(base, `/bot/v1/candidates/${rejected.id}/reject`, { method: 'POST', key });
    assert.equal(no.status, 'rejected');
    await assert.rejects(
      request(base, '/bot/v1/jobs', { method: 'POST', key, body: { candidate_id: rejected.id } }),
      (error) => {
        assert.equal(error.status, 409);
        return true;
      },
    );

    const listed = await request(base, '/bot/v1/candidates?status=failed&store=adler-bay', { key });
    assert.ok(listed.candidates.every((row) => row.store === 'adler-bay' && row.status === 'failed'));

    const preview = await request(base, '/api/stores/adler-bay/preview', {
      method: 'POST',
      body: { keyword_title: "Women's Wool Blend Crewneck Sweater", force_stub: true },
    });
    assert.match(preview.copy.chosen_title, /Jumper/);
    const current = await request(base, '/api/brands/adler-bay');
    await request(base, '/api/brands/adler-bay', {
      method: 'PUT',
      body: { ...current.brand, description_tone: 'TONETOKEN calm British cloth.' },
    });
    const toned = await request(base, '/api/stores/adler-bay/preview', {
      method: 'POST',
      body: { keyword_title: "Women's Wool Blend Crewneck Sweater", force_stub: true },
    });
    assert.match(toned.copy.description_html, /TONETOKEN/);

    const extra = await request(base, '/api/prompts', {
      method: 'POST',
      body: {
        name: 'Bay extra',
        kind: 'image',
        store: 'adler-bay',
        tags: ['extra'],
        body: 'Mention the hem.',
        active: true,
      },
    });
    const withExtra = await request(base, '/api/stores/adler-bay/preview', {
      method: 'POST',
      body: { force_stub: true },
    });
    assert.ok(withExtra.prompts.some((prompt) => prompt.name === 'Bay extra'));
    const housePreview = await request(base, '/api/stores/adler-house/preview', {
      method: 'POST',
      body: { force_stub: true, keyword_title: 'Wool coat' },
    });
    assert.equal(housePreview.prompts.some((prompt) => prompt.name === 'Bay extra'), false);
    await request(base, `/api/prompts/${extra.prompt.id}`, {
      method: 'PUT',
      body: { ...extra.prompt, active: false },
    });
    const without = await request(base, '/api/stores/adler-bay/preview', {
      method: 'POST',
      body: { force_stub: true },
    });
    assert.equal(without.prompts.some((prompt) => prompt.name === 'Bay extra'), false);

    const nord = await request(base, '/api/stores', {
      method: 'POST',
      body: { slug: 'adler-nord', name: 'Adler Nord', market: 'DE' },
    });
    assert.equal(nord.store.language, 'de');
    assert.equal(nord.store.currency, 'EUR');
    assert.equal(nord.store.currency_symbol, '€');

    const duplicate = await request(base, '/bot/v1/candidates', {
      method: 'POST',
      key,
      body: {
        store: 'adler-house',
        supplier_url: 'https://detail.1688.com/offer/10001.html?spm=repeat',
        keyword_title: "Women's Fleeced Hooded Cinched Waterproof Winter Jacket",
        cost_cny: 45,
      },
    });
    assert.equal(duplicate.idempotent, true);
    assert.equal(duplicate.supplier_url, 'https://detail.1688.com/offer/10001.html');

    const page = await startPage();
    try {
      const imported = await request(base, '/bot/v1/candidates/from-url', {
        method: 'POST',
        key,
        body: { store: 'adler-house', supplier_url: page.url },
      });
      assert.equal(imported.idempotent, false);
      assert.equal(imported.cache, 'miss');
      assert.equal(imported.keyword_title, 'Stonewashed Linen Cushion');
      assert.equal(imported.cost_cny, 18.5);
      assert.equal(imported.supplier_image_url, 'https://cdn.example.com/cushion.jpg');
      assert.equal(page.hits(), 1);

      const again = await request(base, '/bot/v1/candidates/from-url', {
        method: 'POST',
        key,
        body: { store: 'adler-house', supplier_url: page.url, keyword_title: 'ignored because it already exists' },
      });
      assert.equal(again.idempotent, true);
      assert.equal(again.id, imported.id);
      assert.equal(again.cache, 'hit');
      assert.equal(page.hits(), 1);

      const otherShop = await request(base, '/bot/v1/candidates/from-url', {
        method: 'POST',
        key,
        body: { store: 'adler-bay', supplier_url: page.url },
      });
      assert.notEqual(otherShop.id, imported.id);
      assert.equal(otherShop.store, 'adler-bay');
      assert.equal(otherShop.cache, 'hit');
      assert.equal(page.hits(), 1);
    } finally {
      await page.close();
    }

    const offline = await request(base, '/bot/v1/candidates/from-url', {
      method: 'POST',
      key,
      body: {
        store: 'adler-bay',
        supplier_url: 'http://127.0.0.1:1/not-a-product',
        keyword_title: 'Offline supplier jacket',
      },
    });
    assert.equal(offline.keyword_title, 'Offline supplier jacket');
    assert.ok(offline.fetch_error);
    const offlineAgain = await request(base, '/bot/v1/candidates/from-url', {
      method: 'POST',
      key,
      body: { store: 'adler-bay', supplier_url: 'http://127.0.0.1:1/not-a-product' },
    });
    assert.equal(offlineAgain.id, offline.id);
    assert.equal(offlineAgain.cache, 'hit');

    await assert.rejects(
      request(base, '/bot/v1/candidates/from-url', {
        method: 'POST',
        key,
        body: { store: 'adler-house', supplier_url: 'http://127.0.0.1:1/untitled' },
      }),
      (error) => {
        assert.equal(error.status, 422);
        return true;
      },
    );

    const batchA = await request(base, '/bot/v1/candidates', {
      method: 'POST',
      key,
      body: {
        store: 'adler-house',
        supplier_url: 'https://detail.1688.com/offer/501.html',
        keyword_title: 'Batch coat one',
        cost_cny: 20,
      },
    });
    const batchB = await request(base, '/bot/v1/candidates', {
      method: 'POST',
      key,
      body: {
        store: 'adler-house',
        supplier_url: 'https://detail.1688.com/offer/502.html',
        keyword_title: 'Batch coat two',
        cost_cny: 22,
      },
    });
    const approved = await request(base, '/bot/v1/candidates/batch', {
      method: 'POST',
      key,
      body: { action: 'approve', ids: [batchA.id, batchB.id] },
    });
    assert.equal(approved.updated, 2);
    const queued = await request(base, '/bot/v1/jobs', {
      method: 'POST',
      key,
      body: { candidate_ids: [batchA.id, batchB.id] },
    });
    assert.equal(queued.jobs.length, 2);
    const finished = await Promise.all(queued.jobs.map((job) => pollJob(base, key, job.job_id)));
    assert.ok(finished.every((job) => job.status === 'failed' && /Shopify credentials missing/.test(job.error)));
  } catch (error) {
    console.error(logs);
    throw error;
  } finally {
    await stop();
  }
});

function startPage() {
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<html><head>
      <meta property="og:title" content="Stonewashed Linen Cushion" />
      <meta property="og:image" content="https://cdn.example.com/cushion.jpg" />
    </head><body><script>{"price":"18.5"}</script></body></html>`);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/item/cushion`,
        hits: () => hits,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

async function runCandidate(base, key, body) {
  const created = await request(base, '/bot/v1/candidates', { method: 'POST', key, body });
  assert.equal(created.status, 'candidate');
  assert.equal(created.store, body.store);
  const approved = await request(base, `/bot/v1/candidates/${created.id}/approve`, { method: 'POST', key });
  assert.equal(approved.status, 'approved');
  const queued = await request(base, '/bot/v1/jobs', {
    method: 'POST',
    key,
    body: { candidate_id: created.id },
  });
  assert.equal(queued.store, body.store);
  const job = await pollJob(base, key, queued.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.store, body.store);
  assert.match(job.error, /Shopify credentials missing/);
  assert.match(job.error, new RegExp(body.store));
  const after = await request(base, `/bot/v1/candidates?status=failed&store=${body.store}`, { key });
  assert.ok(after.candidates.some((row) => row.id === created.id && row.status === 'failed'));
  return job;
}
