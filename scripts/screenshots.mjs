import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { openDatabase } from '../server/db.js';

const dataDir = process.env.DATA_DIR;
const base = process.env.SHOT_BASE || 'http://127.0.0.1:4317';
const out = '/opt/cursor/artifacts/screenshots';
fs.mkdirSync(out, { recursive: true });

if (dataDir) {
  const db = openDatabase({ dataDir });
  const now = new Date().toISOString();
  const payload = {
    copy: {
      title: 'Léa Moreau Wool Hooded Coat',
      seo_title: "Women's Wool Hooded Coat, Full Zip Winter Parka, Relaxed Fit",
      description_html: '<p>A wool hooded coat that blocks the wind.</p>',
      brand_name: 'Léa Moreau',
    },
    quote: { price: 69.99, compare_at: 140, cogs: 21, compare_tier: 'deep', perceived_value: 8 },
    generated_images: [],
  };
  db.prepare(`
    INSERT OR REPLACE INTO intake_jobs (
      id, url, url_key, store_slug, source, stage, title, image_url, payload_json,
      error, tokens_used, stage_ms_json, actor_id, candidate_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, '{}', 'shot', '', ?, ?)
  `).run(
    'job_shot',
    'https://detail.1688.com/offer/7123456789012.html',
    '1688:7123456789012',
    'adler-house',
    'brandr-plugin',
    'ready_for_review',
    'Léa Moreau Wool Hooded Coat',
    '',
    JSON.stringify(payload),
    now,
    now,
  );
  db.close();
  if (process.argv.includes('--seed')) process.exit(0);
}

const browser = await chromium.launch({ headless: true });
const pages = [
  ['imports', '#queue'],
  ['feeds', '#mine'],
  ['finds', '#finds'],
  ['spy-home', '#spy'],
  ['spy-store', '#spy/store/adler-house'],
  ['prompts', '#prompts'],
  ['brand', '#brand'],
  ['settings', '#settings'],
];

for (const width of [1440, 390]) {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await context.newPage();
  for (const [name, hash] of pages) {
    await page.goto(`${base}/${hash}`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800);
    await page.screenshot({ path: path.join(out, `${name}-${width}.png`), fullPage: true });
  }
  await page.goto(`${base}/#queue`, { waitUntil: 'domcontentloaded' });
  const card = page.locator('.pcard').first();
  await card.waitFor({ timeout: 8000 }).catch(() => {});
  if (await card.count()) {
    await card.click();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `product-${width}.png`), fullPage: true });
  }
  await context.close();
}
await browser.close();
console.log(out);
