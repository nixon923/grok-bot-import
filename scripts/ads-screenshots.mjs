// Ads dashboard screenshots, modelled on scripts/screenshots.mjs.
// Runs the app on a temporary DATA_DIR with ADS_MOCK=1 and drives Chromium.
// Usage: node scripts/ads-screenshots.mjs [m0] [m2] [m3] [m4] [m5] [m7]  (no args = all)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { chromium } from 'playwright';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/db.js';

if (process.env.NODE_ENV === 'production') {
  console.error('ads-screenshots never runs in production.');
  process.exit(1);
}
process.env.ADS_MOCK = '1';

const root = path.resolve(import.meta.dirname, '..');
const dist = path.join(root, 'dist');
if (!fs.existsSync(path.join(dist, 'index.html'))) {
  console.error('dist/ is missing. Run npm run build first.');
  process.exit(1);
}
const out = path.join(root, 'docs', 'screenshots', 'dashboard');
fs.mkdirSync(out, { recursive: true });

const wanted = process.argv.slice(2).filter((arg) => /^m\d/.test(arg));
const take = (tag) => !wanted.length || wanted.includes(tag);

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-ads-shots-'));
const db = openDatabase({ dataDir });

// Mock sync fills the tables once the sync module exists (M1+).
try {
  const { syncStore } = await import('../server/ads/sync.js');
  await syncStore(db, 'adler-house', { backfill: true });
} catch {
  /* M0: sync module not built yet; empty state is the subject */
}

const app = express();
app.use(express.static(dist, { index: false }));
app.get('/', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
app.use(createApp(db));
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ headless: true });

async function openPage(width, height) {
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  return { context, page };
}

async function gotoAds(page) {
  await page.goto(`${base}/#ads`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.spy2-head', { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(500);
}

async function shot(page, name, fullPage = false) {
  await page.screenshot({ path: path.join(out, name), fullPage });
  console.log(name);
}

if (take('m0')) {
  {
    const { context, page } = await openPage(1440, 900);
    await gotoAds(page);
    await shot(page, 'm0-empty-1440.png');
    await context.close();
  }
  {
    const { context, page } = await openPage(390, 844);
    await gotoAds(page);
    await page.click('.icon-btn');
    await page.waitForTimeout(400);
    await shot(page, 'm0-drawer-390.png');
    await context.close();
  }
}

if (take('m2')) {
  const { context, page } = await openPage(1440, 900);
  await gotoAds(page);
  await page.waitForSelector('.ads-table', { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(400);
  await shot(page, 'm2-table-1440.png');
  await page.evaluate(() => {
    const box = document.querySelector('.ads-table');
    if (box) box.scrollLeft = box.scrollWidth;
  });
  await page.waitForTimeout(300);
  await shot(page, 'm2-table-scrolled-1440.png');
  await context.close();
}

if (take('m3')) {
  {
    const { context, page } = await openPage(1440, 900);
    await gotoAds(page);
    await page.click('.spy2-icon[aria-label="Filters"]');
    await page.waitForSelector('.sheet2', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(300);
    await shot(page, 'm3-filters-1440.png');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    await page.click('.ads-presets button:has-text("ROAS < 2")').catch(() => {});
    await page.waitForTimeout(500);
    await shot(page, 'm3-preset-lowroas-1440.png');
    await context.close();
  }
  {
    const { context, page } = await openPage(390, 844);
    await gotoAds(page);
    await page.click('.spy2-icon[aria-label="Filters"]');
    await page.waitForSelector('.sheet2', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(300);
    await shot(page, 'm3-filters-390.png');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    await page.click('.ads-presets button:has-text("CPC check")').catch(() => {});
    await page.waitForTimeout(500);
    await shot(page, 'm3-preset-cpc-390.png');
    await context.close();
  }
}

if (take('m4')) {
  const { context, page } = await openPage(390, 844);
  await gotoAds(page);
  await page.waitForSelector('.ads-card', { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(300);
  await shot(page, 'm4-cards-390.png');
  await page.click('.ads-card').catch(() => {});
  await page.waitForTimeout(400);
  await shot(page, 'm4-card-open-390.png');
  await page.keyboard.press('Escape');
  // long-press selection
  const card = page.locator('.ads-card').first();
  const box = await card.boundingBox().catch(() => null);
  if (box) {
    await page.mouse.move(box.x + box.width / 2, box.y + 20);
    await page.mouse.down();
    await page.waitForTimeout(700);
    await page.mouse.up();
  }
  await page.waitForTimeout(400);
  await shot(page, 'm4-select-390.png');
  await context.close();
}

if (take('m5')) {
  {
    const { context, page } = await openPage(1440, 900);
    await gotoAds(page);
    await page.locator('.ads-table tbody input[type="checkbox"]').first().click().catch(() => {});
    await page.locator('.ads-table tbody input[type="checkbox"]').nth(1).click().catch(() => {});
    await page.click('.spy2-bar .primary').catch(() => {});
    await page.waitForSelector('.sheet2', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(300);
    await shot(page, 'm5-draft-confirm-1440.png');
    await context.close();
  }
  {
    const { context, page } = await openPage(390, 844);
    await gotoAds(page);
    const card = page.locator('.ads-card').first();
    const box = await card.boundingBox().catch(() => null);
    if (box) {
      await page.mouse.move(box.x + box.width / 2, box.y + 20);
      await page.mouse.down();
      await page.waitForTimeout(700);
      await page.mouse.up();
    }
    await page.waitForTimeout(300);
    await page.click('.spy2-bar button:has-text("Exclude")').catch(() => {});
    await page.waitForSelector('.sheet2', { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(400);
    await shot(page, 'm5-exclude-preview-390.png');
    await context.close();
  }
}

if (take('m7')) {
  const { context, page } = await openPage(1440, 900);
  await gotoAds(page);
  await page.click('.spy2-icon[aria-label="More"]').catch(() => {});
  await page.waitForTimeout(200);
  await page.click('button:has-text("Ads settings")').catch(() => {});
  await page.waitForSelector('.sheet2', { timeout: 5000 }).catch(() => {});
  await page.click('button:has-text("Run setup check")').catch(() => {});
  await page.waitForTimeout(600);
  await shot(page, 'm7-settings-1440.png');
  await context.close();
}

await browser.close();
server.close();
console.log(out);
