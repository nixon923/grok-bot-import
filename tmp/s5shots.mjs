/**
 * Local mock Review-panel screenshots for S5 (no paid APIs, no secrets).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { chromium } from '/workspace/review-shots-tool/node_modules/playwright-core/index.mjs';

const root = '/workspace/origin-push';
process.chdir(root);
for (const k of Object.keys(process.env)) {
  if (/COMPOSIO|SHOPIFY|VERTEX|KIE|GEMINI|SECRET|API_KEY|ADMIN_PASSWORD|GOOGLE_API_KEY/.test(k)) delete process.env[k];
}

const { createApp } = await import(pathToFileURL(path.join(root, 'server/app.js')).href);
const { openDatabase } = await import(pathToFileURL(path.join(root, 'server/db.js')).href);

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 's5shots-'));
process.env.DATA_DIR = dataDir;
process.env.NODE_ENV = 'production';
const db = openDatabase({ dataDir });

async function swatch(file, color, w = 600, h = 600, label = '') {
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <rect width="100%" height="100%" fill="${color}"/>
    <text x="50%" y="50%" text-anchor="middle" dominant-baseline="middle"
      font-family="sans-serif" font-size="36" fill="#fff">${label}</text>
  </svg>`);
  await sharp(svg).jpeg({ quality: 80 }).toFile(file);
}

const jobId = 'ij_s5rev';
const pipeDir = path.join(dataDir, 'pipeline-images', jobId);
fs.mkdirSync(pipeDir, { recursive: true });
await swatch(path.join(pipeDir, 'gen-1.jpg'), '#3b4a6b', 800, 800, 'GEN 1');
await swatch(path.join(pipeDir, 'gen-2.jpg'), '#6b4a3b', 800, 800, 'GEN 2');
await swatch(path.join(pipeDir, 'kept.jpg'), '#4a3728', 800, 800, 'KEPT');
await swatch(path.join(pipeDir, 'supplier-1.jpg'), '#7a7a72', 800, 800, 'SUP 1');
await swatch(path.join(pipeDir, 'supplier-2.jpg'), '#8a8a82', 800, 800, 'SUP 2');
await swatch(path.join(pipeDir, 'chart.jpg'), '#f3f0ea', 800, 500, 'SIZE CHART');

const u = (name) => `/m/pipeline/${jobId}/${name}`;
const now = new Date().toISOString();
const payload = {
  title: '仿毛领羊毛大衣',
  title_en: "Women's Faux Fur Collar Wool-Blend Coat",
  cost_cny: 89,
  weight_g: 680,
  tags: ['WOMEN', 'CLOTHING'],
  copy: {
    title: 'Lunel Faux Fur Collar Wool-Blend Coat',
    seo_title: 'Lunel Faux Fur Collar Wool-Blend Winter Coat for Women',
    brand_name: 'Lunel',
    price: 49.9,
    compare_at: 79.9,
    description_html: '<p>A mid-length wool-blend coat with a detachable faux fur collar and clean hidden-zip placket.</p><ul><li>Wool-blend shell with a soft hand</li><li>Detachable faux fur collar</li><li>Two lower pockets</li><li>Ships with a centimetre size chart</li></ul>',
    keyword_phrase: "Women's Faux Fur Collar Wool-Blend Coat",
  },
  generated_images: [{ url: u('gen-1.jpg') }, { url: u('gen-2.jpg') }],
  image_pipeline: {
    gallery: [
      { id: 'img_17', filename: 'kept.jpg', pipeline_url: u('kept.jpg'), alt: 'Front', type: 'product_clean' },
    ],
    dropped: [
      { id: 'img_02', url: u('supplier-2.jpg'), reason: 'chinese_text' },
    ],
    shape: '1:1',
    shape_reason: 'auto:majority-1:1',
  },
  images: [u('supplier-1.jpg'), u('supplier-2.jpg')],
  ai_size_chart_html: '<table><thead><tr><th>Size</th><th>Bust</th><th>Length</th></tr></thead><tbody><tr><td>XS</td><td>92</td><td>96</td></tr><tr><td>S</td><td>96</td><td>98</td></tr><tr><td>M</td><td>100</td><td>100</td></tr><tr><td>L</td><td>104</td><td>102</td></tr></tbody></table>',
  size_chart_image_url: u('chart.jpg'),
  shopifyOptions: [
    { name: 'Color', values: [{ value: 'Dark Brown' }, { value: 'Ivory' }] },
    { name: 'Size', values: [{ value: 'XS' }, { value: 'S' }, { value: 'M' }, { value: 'L' }] },
  ],
  _cleanedColours: ['Dark Brown', 'Ivory'],
  _colourRenames: { 'Picture color': 'Ivory' },
};

const flags = [
  { type: 'soft', code: 'few_images_kept', message: 'Only 1 image(s) kept' },
];

db.prepare(`
  INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, title, image_url, payload_json, flags_json, confidence, created_at, updated_at)
  VALUES (?, ?, ?, 'adler-house', 'plugin', 'processed', 'ig_s5', 'check', ?, ?, ?, ?, 0.86, ?, ?)
`).run(
  jobId,
  'https://detail.1688.com/offer/999049651986.html',
  'offer:999049651986',
  payload.copy.title,
  u('kept.jpg'),
  JSON.stringify(payload),
  JSON.stringify(flags),
  now,
  now,
);

db.prepare(`
  INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, title, image_url, payload_json, flags_json, confidence, created_at, updated_at)
  VALUES ('ij_s5prog', 'https://detail.1688.com/offer/999049651987.html', 'offer:999049651987', 'adler-house', 'plugin', 'cropping', 'ig_s5b', '', 'Quilted Hooded Jacket', '', '{}', '[]', 0, ?, ?)
`).run(now, now);

const app = createApp(db);
const server = await new Promise((res) => {
  const s = app.listen(0, '127.0.0.1', () => res(s));
});
const base = `http://127.0.0.1:${server.address().port}`;

// Confirm pipeline image route is not SPA HTML
const probe = await fetch(`${base}/m/pipeline/${jobId}/kept.jpg`);
const ct = probe.headers.get('content-type') || '';
const buf = Buffer.from(await probe.arrayBuffer());
console.log('pipeline probe', probe.status, ct, buf.length, buf.slice(0, 3).toString('hex'));

const browser = await chromium.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: true,
  args: ['--no-sandbox'],
});
const out = '/workspace/review-shots/s5';
fs.mkdirSync(out, { recursive: true });

async function shot(name, vp, fullPage = false) {
  const ctx = await browser.newContext({ viewport: vp });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  await page.goto(`${base}/#imports`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: path.join(out, `review-lane-${name}.png`) });
  const cards = page.locator('.iv2-card');
  const n = await cards.count();
  console.log(name, 'cards', n);
  if (n) {
    // Open the processed coat (first card may be the newer cropping job)
    const coat = page.locator('.iv2-card', { hasText: 'Lunel' });
    if (await coat.count()) await coat.first().click();
    else await cards.first().click();
    await page.waitForTimeout(1200);
    const t = page.locator('.iv2-strip-toggle');
    if (await t.count()) {
      await t.first().click({ timeout: 3000 }).catch((e) => console.log('toggle', e.message.split('\n')[0]));
      await page.waitForTimeout(400);
    }
    await page.screenshot({ path: path.join(out, `review-panel-${name}.png`), fullPage });
  }
  if (errs.length) console.log(name, 'page errors:', errs.slice(0, 5));
  await ctx.close();
}

await shot('desktop', { width: 1440, height: 900 }, true);
await shot('mobile', { width: 390, height: 844 }, false);

await browser.close();
server.close();
db.close();
console.log('wrote', out);
process.exit(0);
