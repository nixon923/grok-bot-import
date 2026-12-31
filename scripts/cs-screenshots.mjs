// Support desk screenshots (R119 to R121 help desk), modelled on scripts/ads-screenshots.mjs.
// Runs the app on a temporary DATA_DIR with SUPPORT_MOCK=1 and drives Chromium.
// Usage: npm run build && node scripts/cs-screenshots.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createRequire } from 'node:module';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/db.js';
import { runAllStores } from '../server/cs/run.js';

// Playwright is installed with `npm i --no-save playwright` or lives on NODE_PATH.
const { chromium } = await import('playwright').catch(() => createRequire(import.meta.url)('playwright'));

if (process.env.NODE_ENV === 'production') {
  console.error('cs-screenshots never runs in production.');
  process.exit(1);
}
process.env.SUPPORT_MOCK = '1';
process.env.SUPPORT_MOCK_DEMO = '1';
// The sample emails are from November 2026: run the server and the page on that day.
const SHIFT = Date.parse('2026-11-13T12:00:00Z') - Date.now();
function shiftClock(ms) {
  const Real = Date;
  globalThis.Date = class extends Real {
    constructor(...args) { if (args.length) super(...args); else super(Real.now() + ms); }
    static now() { return Real.now() + ms; }
  };
}
shiftClock(SHIFT);

const root = path.resolve(import.meta.dirname, '..');
const dist = path.join(root, 'dist');
if (!fs.existsSync(path.join(dist, 'index.html'))) {
  console.error('dist/ is missing. Run npm run build first.');
  process.exit(1);
}
const out = path.join(root, 'docs', 'screenshots', 'support');
fs.mkdirSync(out, { recursive: true });

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-cs-shots-'));
const db = openDatabase({ dataDir });
await runAllStores(db, { now: Date.parse('2026-11-13T12:00:00Z') });
// A manual note so the thread shows an internal note. Nothing is ever sent (mock mode).
db.prepare(`INSERT INTO cs_notes (ticket_id, author, body, created_at) SELECT id, 'desk', 'Supplier confirmed dispatch on 2 Nov.', '2026-11-13T09:00:00Z' FROM cs_tickets WHERE gmail_thread_id = 'thr-wismo-1'`).run();

const app = express();
app.use(express.static(dist, { index: false }));
app.get('/', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
app.use(createApp(db));
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ headless: true });

async function openPage(width, height, hash) {
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  await page.addInitScript(shiftClock, SHIFT);
  await page.goto(`${base}/#${hash}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.hd-inbox, .cs-settings', { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(700);
  return { context, page };
}

async function shot(page, name) {
  await page.screenshot({ path: path.join(out, name) });
  console.log(name);
}

const overflowAt = async (page, label) => {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (overflow > 0) console.warn(`WARNING: ${overflow}px horizontal overflow (${label})`);
};

async function openTicket(page, store, title) {
  await page.locator('.hd-store-head', { hasText: store }).click({ timeout: 5000 });
  await page.waitForTimeout(400);
  await page.locator('.hd-row', { hasText: title }).first().click({ timeout: 5000 });
  await page.waitForSelector('.hd-strip', { timeout: 5000 });
  await page.waitForTimeout(500);
}

// 1. Desktop: folders, the thread and reply, the order and supplier message.
{
  const { context, page } = await openPage(1440, 900, 'support');
  await openTicket(page, 'Adler Bay', 'Wrong size sent');
  await overflowAt(page, 'desk 1440px');
  await shot(page, 'r119-desk.png');
  await context.close();
}
// 2. Settings.
{
  const { context, page } = await openPage(1440, 3000, 'support-settings');
  await shot(page, 'r119-settings.png');
  await context.close();
}
// 3. Phone: folders, then one ticket. No sideways scroll at 390px.
{
  const { context, page } = await openPage(390, 844, 'support');
  await page.locator('.hd-store-head', { hasText: 'Adler Bay' }).click({ timeout: 5000 });
  await page.waitForTimeout(400);
  await overflowAt(page, 'inbox 390px');
  await shot(page, 'r119-phone-inbox.png');
  await page.locator('.hd-row', { hasText: 'Wrong size sent' }).first().click({ timeout: 5000 });
  await page.waitForTimeout(600);
  await overflowAt(page, 'ticket 390px');
  await shot(page, 'r119-phone-ticket.png');
  await context.close();
}
// 4. Review all: a store open, one line open, phone.
for (const [width, height, name] of [[1440, 900, 'r121-review.png'], [390, 844, 'r121-phone-review.png']]) {
  const { context, page } = await openPage(width, height, 'support');
  await page.locator('.hd-review').click({ timeout: 5000 });
  await page.locator('.rv .hd-store-head', { hasText: 'Adler House' }).click({ timeout: 5000 });
  await page.waitForTimeout(500);
  await overflowAt(page, `review ${width}px`);
  await shot(page, name);
  if (width > 1000) {
    await page.locator('.rv-main', { hasText: 'Broken zip' }).click();
    await page.waitForTimeout(900);
    await shot(page, 'r121-review-open.png');
  }
  await context.close();
}
await browser.close();
server.close();
console.log(out);
