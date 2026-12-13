// Support desk screenshots (CS-V2: 3-pane command center), modelled on scripts/ads-screenshots.mjs.
// Runs the app on a temporary DATA_DIR with SUPPORT_MOCK=1 and drives Chromium.
// Usage: npm run build && node scripts/cs-screenshots.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fsZlib from 'node:zlib';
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

const overflowAt = async (page, label) => {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (overflow > 0) console.warn(`WARNING: ${overflow}px horizontal overflow (${label})`);
};

// 1. Desktop 3-pane, Adler House ticket selected.
{
  const { context, page } = await openPage(1440, 900, 'support');
  await page.waitForSelector('.cs3-row', { timeout: 10000 }).catch(() => {});
  await page.locator('.cs3-row:has-text("Priya")').first().click({ timeout: 5000 }).catch(async (e) => { await page.screenshot({ path: '/tmp/claude-0/s/133624539171/scratchpad/dbg.png' }); throw e; });
  await page.waitForSelector('.cs3-composer textarea', { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(600);
  await shot(page, 'desk-3pane-adler-house.png');
  await context.close();
}
// 2. Adler Bay UK ticket: the From line shows support@adlerbay.com.
{
  const { context, page } = await openPage(1440, 900, 'support');
  await page.waitForSelector('.cs3-row', { timeout: 10000 }).catch(() => {});
  await page.locator('.cs3-row:has-text("Sophie")').first().click();
  await page.waitForSelector('.cs3-from', { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(600);
  await shot(page, 'desk-adler-bay-uk.png');
  await context.close();
}
// 3. QA hold: Approve & Send on a money ticket holds it; the second step asks to confirm.
{
  const { context, page } = await openPage(1440, 900, 'support');
  await page.waitForSelector('.cs3-row', { timeout: 10000 }).catch(() => {});
  await page.locator('.cs3-row:has-text("Priya")').first().click();
  await page.waitForSelector('.cs3-primary', { timeout: 10000 }).catch(() => {});
  await page.locator('.cs3-primary').click();
  await page.waitForSelector('.cs3-primary:has-text("QA approve")', { timeout: 10000 }).catch(() => {});
  await page.locator('.cs3-primary').click();
  await page.waitForSelector('.cs3-confirm', { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(400);
  await shot(page, 'desk-qa-confirm.png');
  await context.close();
}
// 4. Settings: mailbox, send-as table, stores, macros.
{
  const { context, page } = await openPage(1440, 3000, 'support-settings');
  await page.waitForSelector('.cs-mailbox', { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(500);
  await shot(page, 'settings-mailbox-macros.png');
  await context.close();
}
// 5. Mobile: list, then conversation. No horizontal scroll at 390px.
{
  const { context, page } = await openPage(390, 844, 'support');
  await page.waitForSelector('.cs3-row', { timeout: 10000 }).catch(() => {});
  await overflowAt(page, 'list 390px');
  await shot(page, 'mobile-list.png');
  await page.locator('.cs3-row:has-text("Sophie")').first().click();
  await page.waitForSelector('.cs3-composer textarea', { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(500);
  await overflowAt(page, 'conversation 390px');
  await shot(page, 'mobile-conversation.png');
  await context.close();
}
await browser.close();
server.close();
console.log(out);
