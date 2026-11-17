// Support queue screenshots (spec §11), modelled on scripts/ads-screenshots.mjs.
// Runs the app on a temporary DATA_DIR with SUPPORT_MOCK=1 and drives Chromium.
// Usage: npm run build && node scripts/cs-screenshots.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fsZlib from 'node:zlib';
import express from 'express';
import { chromium } from 'playwright';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/db.js';
import { runAllStores } from '../server/cs/run.js';

if (process.env.NODE_ENV === 'production') {
  console.error('cs-screenshots never runs in production.');
  process.exit(1);
}
process.env.SUPPORT_MOCK = '1';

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
// One ticket pre-approved so "Send approved" is enabled — still never sent.
db.prepare(`UPDATE cs_tickets SET status = 'approved' WHERE gmail_thread_id = 'thr-currency-1'`).run();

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
  await page.goto(`${base}/#${hash}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.cs, .cs-settings', { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(700);
  return { context, page };
}

// Same small-PNG trick as ads-screenshots: posterize, then indexed-palette PNG.
const crcTable = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(buf) {
  let c = -1;
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}
function encodePng(width, height, rgba) {
  const palette = new Map();
  const indexed = Buffer.alloc((width + 1) * height);
  let overflow = false;
  let pos = 0;
  for (let y = 0; y < height && !overflow; y += 1) {
    indexed[pos] = 0;
    pos += 1;
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const key = (rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2];
      let idx = palette.get(key);
      if (idx === undefined) {
        if (palette.size >= 256) { overflow = true; break; }
        idx = palette.size;
        palette.set(key, idx);
      }
      indexed[pos] = idx;
      pos += 1;
    }
  }
  const paletted = !overflow;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = paletted ? 3 : 2;
  const parts = [Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr)];
  let raw;
  if (paletted) {
    const plte = Buffer.alloc(palette.size * 3);
    for (const [key, idx] of palette) {
      plte[idx * 3] = (key >> 16) & 0xff;
      plte[idx * 3 + 1] = (key >> 8) & 0xff;
      plte[idx * 3 + 2] = key & 0xff;
    }
    parts.push(chunk('PLTE', plte));
    raw = indexed;
  } else {
    raw = Buffer.alloc((width * 3 + 1) * height);
    let o = 0;
    for (let y = 0; y < height; y += 1) {
      raw[o] = 0;
      o += 1;
      for (let x = 0; x < width; x += 1) {
        const i = (y * width + x) * 4;
        raw[o] = rgba[i]; raw[o + 1] = rgba[i + 1]; raw[o + 2] = rgba[i + 2];
        o += 3;
      }
    }
  }
  const zlib = fsZlib.deflateSync(raw, { level: 9 });
  parts.push(chunk('IDAT', zlib), chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

async function shot(page, name) {
  const raw = await page.screenshot();
  const { width, height, pixels } = await page.evaluate(async (base64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${base64}`;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    for (let i = 0; i < data.length; i += 1) {
      if (i % 4 !== 3) data[i] = (data[i] & 0xf0) | (data[i] >> 4);
    }
    let text = '';
    const bytes = new Uint8Array(data.buffer);
    for (let i = 0; i < bytes.length; i += 0x8000) {
      text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return { width: canvas.width, height: canvas.height, pixels: btoa(text) };
  }, raw.toString('base64'));
  fs.writeFileSync(path.join(out, name), encodePng(width, height, Buffer.from(pixels, 'base64')));
  console.log(name);
}

// 1. Queue, desktop
{
  const { context, page } = await openPage(1280, 800, 'support');
  await page.waitForSelector('.cs-table tbody tr', { timeout: 10000 }).catch(() => {});
  await shot(page, 'queue-desktop.png');
  await context.close();
}

// 2. Queue, mobile — must have no horizontal scroll at 390px.
{
  const { context, page } = await openPage(390, 844, 'support');
  await page.waitForSelector('.cs-card', { timeout: 10000 }).catch(() => {});
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (overflow > 0) console.warn(`WARNING: ${overflow}px horizontal overflow at 390px`);
  await shot(page, 'queue-mobile.png');
  await context.close();
}

// 3. Return ticket detail with the 30% offer and the return address.
{
  const { context, page } = await openPage(1280, 800, 'support');
  await page.locator('.cs-table tbody tr:has-text("RETURN_COM")').first().click();
  await page.waitForSelector('.cs-pane textarea', { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(400);
  await shot(page, 'detail-return-desktop.png');
  await context.close();
}

// 4. WISMO ticket on mobile with a tracking link.
{
  const { context, page } = await openPage(390, 844, 'support');
  // Maria Lopez is thr-wismo-1 — the shipped order with a tracking number.
  await page.locator('.cs-card:has-text("Maria Lopez")').first().click();
  await page.waitForSelector('.cs-pane textarea', { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(400);
  await shot(page, 'detail-wismo-mobile.png');
  await context.close();
}

// 5. Spam preset.
{
  const { context, page } = await openPage(1280, 800, 'support');
  await page.locator('.ads-presets button:has-text("Spam")').click().catch(() => {});
  await page.waitForTimeout(600);
  await shot(page, 'spam-filter-desktop.png');
  await context.close();
}

// 6. Settings with Connect Gmail and the random-name button.
{
  const { context, page } = await openPage(1280, 800, 'support-settings');
  await page.waitForSelector('.cs-store', { timeout: 10000 }).catch(() => {});
  await shot(page, 'settings-desktop.png');
  await context.close();
}

// 7. After approve: Send approved enabled, nothing actually sent (mock).
{
  const { context, page } = await openPage(1280, 800, 'support');
  await page.locator('.ads-presets button:has-text("Ready to send")').click().catch(() => {});
  await page.waitForTimeout(600);
  await shot(page, 'after-approve-desktop.png');
  await context.close();
}

await browser.close();
server.close();
console.log(out);
