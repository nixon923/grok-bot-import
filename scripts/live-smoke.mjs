// Opt-in. Does not publish. Usage:
// LIVE_SMOKE=1 KIE_API_KEY=... VERTEX_SERVICE_ACCOUNT_JSON=... node scripts/live-smoke.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (process.env.LIVE_SMOKE !== '1') {
  console.log('Set LIVE_SMOKE=1 to run one intake job against Vertex and Kie. Publishing stays off.');
  process.exit(0);
}
if (!(process.env.VERTEX_SERVICE_ACCOUNT_JSON || '').trim() || !(process.env.KIE_API_KEY || '').trim()) {
  console.error('LIVE_SMOKE needs VERTEX_SERVICE_ACCOUNT_JSON and KIE_API_KEY in the environment.');
  process.exit(1);
}

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-live-smoke-'));
const port = 4407;
const key = 'live-smoke-key';
const child = spawn(process.execPath, ['server/index.js'], {
  cwd: root,
  env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, BOT_API_KEY: key, NODE_ENV: 'test', SPY_CRON: '0', PICKS_CRON: '0' },
  stdio: ['ignore', 'inherit', 'inherit'],
});

async function ready() {
  for (let i = 0; i < 50; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return;
    } catch { /* booting */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('server did not boot');
}

try {
  await ready();
  await fetch(`http://127.0.0.1:${port}/bot/v1/stores/adler-house/settings`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ auto_approve: false, generate_images: true, background_key: 'Studio' }),
  });
  const created = await fetch(`http://127.0.0.1:${port}/bot/v1/intake`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      url: 'https://detail.1688.com/offer/7000000000001.html',
      store_slug: 'adler-house',
      source: 'bot',
      scraped: {
        title: "Women's wool coat",
        price: 48,
        currency: 'CNY',
        images: ['https://www.allbirds.com/cdn/shop/files/A10743_25Q3_Tree-Runner-NZ-Natural-White-Blizzard-Sole_PDP_LEFT_1.png'],
        category_hint: 'women coat',
      },
    }),
  });
  const body = await created.json();
  const id = body.jobs?.[0]?.id;
  let job = null;
  for (let i = 0; i < 80; i += 1) {
    const listed = await fetch(`http://127.0.0.1:${port}/bot/v1/queue/${id}`, { headers: { authorization: `Bearer ${key}` } });
    job = (await listed.json()).job;
    if (job && !['queued', 'reading', 'cleaning', 'pricing', 'images'].includes(job.stage)) break;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  console.log(JSON.stringify({
    stage: job?.stage,
    title: job?.copy?.title || job?.title,
    tokens_used: job?.tokens_used,
    credits: job?.credits,
    images: job?.generated_images,
    error: job?.error,
    published: false,
  }, null, 2));
  if (job?.stage !== 'ready_for_review') process.exitCode = 1;
} finally {
  child.kill('SIGTERM');
}
