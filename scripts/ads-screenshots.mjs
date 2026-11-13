// Ads dashboard screenshots, modelled on scripts/screenshots.mjs.
// Runs the app on a temporary DATA_DIR with ADS_MOCK=1 and drives Chromium.
// Usage: node scripts/ads-screenshots.mjs [m0] [m2] [m3] [m4] [m5] [m7]  (no args = all)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fsZlib from 'node:zlib';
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

function startApp(db) {
  const app = express();
  app.use(express.static(dist, { index: false }));
  app.get('/', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
  app.use(createApp(db));
  return new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-ads-shots-'));
const db = openDatabase({ dataDir });
const { syncStore } = await import('../server/ads/sync.js');
await syncStore(db, 'adler-house', { backfill: true });
const server = await startApp(db);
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

// Keep committed PNGs small without extra dependencies: posterize in-page,
// then re-encode as an indexed-palette PNG with node:zlib. Invisible on this UI.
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
  // Try an indexed palette first (max 256 colours after posterize).
  const palette = new Map();
  const indexed = Buffer.alloc((width + 1) * height);
  let overflow = false;
  let pos = 0;
  for (let y = 0; y < height && !overflow; y += 1) {
    indexed[pos] = 0; // filter: none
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
  ihdr[8] = 8; // bit depth
  ihdr[9] = paletted ? 3 : 2; // palette / truecolour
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

async function shot(page, name, fullPage = false) {
  const raw = await page.screenshot({ fullPage });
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
      if (i % 4 !== 3) data[i] = (data[i] & 0xf0) | (data[i] >> 4); // 4 bits/channel
    }
    let text = '';
    const bytes = new Uint8Array(data.buffer);
    for (let i = 0; i < bytes.length; i += 0x8000) {
      text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return { width: canvas.width, height: canvas.height, pixels: btoa(text) };
  }, raw.toString('base64'));
  const rgba = Buffer.from(pixels, 'base64');
  fs.writeFileSync(path.join(out, name), encodePng(width, height, rgba));
  console.log(name);
}

if (take('m0')) {
  // m0's subject is the empty state, so it runs against a fresh, unsynced db.
  const emptyDb = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-ads-shots-empty-')) });
  const emptyServer = await startApp(emptyDb);
  const emptyBase = `http://127.0.0.1:${emptyServer.address().port}`;
  {
    const { context, page } = await openPage(1440, 900);
    await page.goto(`${emptyBase}/#ads`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.spy2-head', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(500);
    await shot(page, 'm0-empty-1440.png');
    await context.close();
  }
  {
    const { context, page } = await openPage(390, 844);
    await page.goto(`${emptyBase}/#ads`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.spy2-head', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(500);
    await page.click('.icon-btn');
    await page.waitForTimeout(400);
    await shot(page, 'm0-drawer-390.png');
    await context.close();
  }
  emptyServer.close();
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
