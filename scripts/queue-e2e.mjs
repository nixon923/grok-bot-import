import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-queue-e2e-'));
const port = 4399;
const key = 'e2e-bot-key';
const base = `http://127.0.0.1:${port}`;
const artifacts = '/opt/cursor/artifacts';
fs.mkdirSync(artifacts, { recursive: true });

const child = spawn(process.execPath, ['server/index.js'], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(port),
    DATA_DIR: dataDir,
    BOT_API_KEY: key,
    NODE_ENV: 'production',
    SPY_CRON: '0',
    PICKS_CRON: '0',
    SPY_PRODUCT_PAGES: '1',
    SPY_BEST_PAGES: '1',
    SPY_DELAY_MS: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
child.stdout.on('data', (chunk) => { logs += chunk; });
child.stderr.on('data', (chunk) => { logs += chunk; });

async function ready() {
  for (let i = 0; i < 50; i += 1) {
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) return;
    } catch { /* booting */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(logs || 'server did not boot');
}

async function api(pathname, options = {}) {
  const response = await fetch(`${base}${pathname}`, {
    ...options,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.key === false ? {} : { authorization: `Bearer ${options.token || key}` }),
      ...(options.headers || {}),
    },
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) : {};
  if (!response.ok) throw new Error(`${pathname} ${response.status} ${data.error || text}`);
  return data;
}

function waitJob(id) {
  return (async () => {
    for (let i = 0; i < 40; i += 1) {
      const queue = await api('/bot/v1/queue');
      const job = queue.jobs.find((item) => item.id === id);
      if (job && !['queued', 'reading', 'cleaning', 'pricing', 'images'].includes(job.stage)) return job;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`job ${id} did not finish`);
  })();
}

try {
  await ready();
  const shopify = await api('/bot/v1/intake', {
    method: 'POST',
    body: JSON.stringify({
      url: 'https://www.allbirds.com/products/mens-tree-runners',
      store_slug: 'adler-house',
      source: 'bot',
    }),
  });
  const scraped = await api('/bot/v1/intake', {
    method: 'POST',
    body: JSON.stringify({
      url: 'https://detail.1688.com/offer/912345678901.html?spm=e2e',
      store_slug: 'adler-bay',
      source: 'ai-plugin',
      scraped: {
        title: 'E2E wool coat',
        price: 52,
        currency: 'CNY',
        images: ['https://example.com/coat.jpg'],
        variants: [{ name: 'Camel / M', sku: 'CAM-M', stock: 8, price: 52 }],
        size_table: { unit: 'cm', rows: [{ size: 'M', chest: 100 }] },
        category_hint: 'women coat',
      },
    }),
  });
  const shopifyJob = await waitJob(shopify.jobs[0].id);
  const scrapedJob = await waitJob(scraped.jobs[0].id);
  const report = {
    shopify: { title: shopifyJob.title, stage: shopifyJob.stage, tokens_used: shopifyJob.tokens_used, stages: shopifyJob.stages },
    scraped: { title: scrapedJob.title, stage: scrapedJob.stage, tokens_used: scrapedJob.tokens_used, stages: scrapedJob.stages },
  };
  if (shopifyJob.stage !== 'ready_for_review') throw new Error(`shopify job ${shopifyJob.stage} ${shopifyJob.error}`);
  if (scrapedJob.stage !== 'ready_for_review') throw new Error(`1688 job ${scrapedJob.stage} ${scrapedJob.error}`);
  fs.writeFileSync(path.join(artifacts, 'intake-e2e.json'), JSON.stringify(report, null, 2));

  await api('/api/spy/stores', {
    key: false,
    method: 'POST',
    body: JSON.stringify({ stores: [
      { domain: 'allbirds.com', name: 'Allbirds', cohort: 'original', category: "Women's Fashion", market: 'US' },
      { domain: 'parachutehome.com', name: 'Parachute', cohort: 'original', category: 'Home', market: 'US' },
      { domain: 'kith.com', name: 'Kith', cohort: 'original', category: "Men's Fashion", market: 'US' },
    ] }),
  });
  const stores = await api('/api/spy/stores', { key: false });
  const wanted = new Set(['ada-portland.com', 'leonboutique.co', 'allbirds.com', 'parachutehome.com', 'kith.com']);
  const crawlIds = stores.stores.filter((store) => wanted.has(store.domain)).map((store) => store.id);
  for (const id of crawlIds) {
    await api(`/api/spy/stores/${id}/refresh`, { key: false, method: 'POST', body: '{}' });
  }
  const home = await api('/api/spy/home', { key: false });
  const rich = [...home.stores].filter((store) => store.product_count > 0).sort((a, b) => b.product_count - a.product_count);
  if (!rich.length) throw new Error('crawl produced no products');
  const storeId = rich[0].id;
  fs.writeFileSync(path.join(artifacts, 'spy-seed.json'), JSON.stringify({
    crawled: rich.map((store) => ({ name: store.name, count: store.product_count, images: store.images?.length || 0, folder_id: store.folder_id })),
    folders: home.folders.map((folder) => ({ id: folder.id, name: folder.name, parent_id: folder.parent_id, stores: folder.store_count })),
  }, null, 2));

  const shots = [
    ['queue', '#queue', 'queue'],
    ['picks', '#picks', 'picks'],
    ['spy', '#spy', 'spy-home'],
    ['spy-store', storeId ? `#spy/store/${storeId}` : '#spy', 'spy-store'],
    ['settings', '#settings', 'settings'],
  ];
  const browser = await chromium.launch({ headless: true });
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    for (const [, hash, name] of shots) {
      await page.goto(`${base}/${hash}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('h1', { timeout: 8000 });
      await page.waitForTimeout(700);
      await page.screenshot({ path: path.join(artifacts, `${name}-${width}-layout.png`) });
    }
    await page.close();
  }
  await browser.close();

  const minted = await api('/api/plugin-tokens', { key: false, method: 'POST', body: JSON.stringify({ name: 'E2E' }) });
  const ext = path.join(root, 'extension');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-ext-'));
  const context = await chromium.launchPersistentContext(profile, {
    headless: false,
    args: [
      `--disable-extensions-except=${ext}`,
      `--load-extension=${ext}`,
    ],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 8000 }).catch(() => null);
  if (!worker) throw new Error('Chrome did not load the extension service worker');
  const page = context.pages()[0] || await context.newPage();
  await page.goto(`${base}/extension/fixture.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#moar-send', { timeout: 8000 });
  await page.evaluate(({ server, token }) => {
    document.body.dataset.moarServer = server;
    document.body.dataset.moarToken = token;
  }, { server: base, token: minted.token });
  await page.click('#moar-send');
  await page.waitForFunction(() => document.getElementById('moar-send')?.dataset.state === 'sent', { timeout: 8000 });
  const queue = await api('/bot/v1/queue', { token: minted.token });
  const sent = queue.jobs.find((job) => job.title === 'Fixture coat');
  if (!sent) throw new Error('extension click did not create a job');
  fs.writeFileSync(path.join(artifacts, 'extension-e2e.json'), JSON.stringify({ id: sent.id, stage: sent.stage, source: sent.source }, null, 2));
  await context.close();
  console.log(JSON.stringify({ report, extension: sent.stage }, null, 2));
} finally {
  child.kill('SIGTERM');
}
