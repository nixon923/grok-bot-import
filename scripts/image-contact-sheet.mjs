#!/usr/bin/env node
/**
 * Run the real image pipeline on the loafer fixtures and draw a contact sheet.
 *
 *   npm run golden:images
 *   node scripts/image-contact-sheet.mjs --mode ai --out tmp/contact-733419122555-ai.png
 *   node scripts/image-contact-sheet.mjs --mode fallback --out tmp/contact-733419122555-fallback.png
 *
 * --mode ai uses the hand-written vision.json / panels.json (no network, no model).
 * --mode fallback uses the no-AI detector. Exits non-zero when acceptance fails
 * or when vision.json is missing.
 */

import { readFileSync, mkdirSync, existsSync, readdirSync, copyFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const OFFER_ID = '733419122555';
const FIXTURE_DIR = `test/fixtures/images/${OFFER_ID}`;
const VISION_PATH = `${FIXTURE_DIR}/vision.json`;
const PANELS_PATH = `${FIXTURE_DIR}/panels.json`;
const SCRAPED_PATH = `test/fixtures/offer-${OFFER_ID}.scraped.json`;
const HERO_KEY = 'O1CN01VdjPlT1P7F0rifCZZ';
const CLEAN_STUDIO_KEYS = new Set([
  'O1CN01tVPPKH1P7F0hxfFwR',
  'O1CN01Rw42eV1P7F0hxh02D',
  HERO_KEY,
  'O1CN01hyclXN1P7F0u2xc8t',
]);
const TEXT_OR_BAD_WHOLE = new Set([
  'O1CN01IHctV81P7F2zq3wg9',
  'O1CN01de4aqw1P7F34iUo7t',
  'O1CN01CJh33x1P7F0meYdnK',
  'O1CN01QkZF651P7F0wVOw8v',
]);

export async function assessGolden(result, mode) {
  const failures = [];
  const gallery = result.gallery || [];
  const colours = ['Glossy Black', 'Matte Black', 'Glossy Black Fleece-Lined', 'Matte Black Fleece-Lined'];
  const minKept = mode === 'ai' ? 5 : 4;
  if (gallery.length < minKept) failures.push(`kept ${gallery.length} < ${minKept}`);
  if (gallery.length > 10) failures.push(`kept ${gallery.length} > 10`);

  const hero = gallery[0];
  if (!hero || hero.type !== 'product_clean') failures.push(`hero is ${hero?.type || 'missing'}, want product_clean`);
  if (hero && (hero.panel_index == null) && TEXT_OR_BAD_WHOLE.has(hero.origin_key)) {
    failures.push(`hero is a banned whole frame (${hero.origin_key})`);
  }
  if (mode === 'ai' && hero?.origin_key !== HERO_KEY) {
    failures.push(`AI hero key ${hero?.origin_key} is not the glossy 3/4`);
  }
  if (mode === 'fallback' && hero && !CLEAN_STUDIO_KEYS.has(hero.origin_key)) {
    failures.push(`fallback hero ${hero.origin_key} is not a clean studio shoe`);
  }

  if (mode === 'ai') {
    const required = [
      ['O1CN01l5Dwfp1P7F0vXEshB', 0],
      ['O1CN01l5Dwfp1P7F0vXEshB', 1],
      ['O1CN01l7tkA81P7F0noSMkL', 0],
      ['O1CN01l7tkA81P7F0noSMkL', 1],
      ['O1CN01nHBlPB1P7F0rnq6vC', 0],
      ['O1CN01nHBlPB1P7F0rnq6vC', 1],
      ['O1CN017hkIut1P7F0oTLUoD', null],
    ];
    const tray = result.supplier_tray || [];
    const dropped = result.dropped || [];
    const rowMatches = (row, key, panel) => {
      const id = String(row.id || '');
      const url = String(row.url || '');
      const okKey = row.origin_key === key || url.includes(key) || id.includes(key);
      if (!okKey) return false;
      if (panel == null) return row.panel_index == null && !/_p\d+/i.test(id);
      return row.panel_index === panel || id.includes(`_p${panel}`);
    };
    for (const [key, panel] of required) {
      const pools = [...gallery, ...tray, ...dropped];
      const hit = pools.some((row) => rowMatches(row, key, panel));
      if (!hit) failures.push(`missing owner pick ${key}${panel == null ? '' : ` panel ${panel}`}`);
    }
  }

  const lifestyle = gallery.filter((g) => g.type === 'lifestyle' || g.type === 'on_model');
  if (lifestyle.length > 1) failures.push(`${lifestyle.length} on-model/lifestyle shots`);

  for (const g of gallery) {
    if (g.chinese_text) failures.push(`${g.id} has chinese_text in the kept set`);
    if (g.other_text_or_logo) failures.push(`${g.id} has other text in the kept set`);
    if (g.frameContainsProduct === false) failures.push(`${g.id} cuts the product`);
    if (g.panel_index == null && TEXT_OR_BAD_WHOLE.has(g.origin_key)) {
      failures.push(`kept whole banned frame ${g.origin_key}`);
    }
  }

  for (const colour of colours) {
    if (!result.variantImages?.[colour]) failures.push(`no photo for ${colour}`);
  }
  const fleeceG = result.variantImages?.['Glossy Black Fleece-Lined'];
  const fleeceM = result.variantImages?.['Matte Black Fleece-Lined'];
  if (fleeceG && fleeceG !== result.variantImages?.['Glossy Black']) {
    failures.push('Glossy fleece did not reuse the glossy photo');
  }
  if (fleeceM && fleeceM !== result.variantImages?.['Matte Black']) {
    failures.push('Matte fleece did not reuse the matte photo');
  }
  if ((result.timings?.total || 0) >= 10_000) failures.push(`took ${result.timings.total}ms`);
  if ((result.cost_usd || 0) > 0) failures.push(`cost ${result.cost_usd} (paid call)`);

  const { frameStats } = await import('../server/importv2/imageCrop.js');
  const sharp = (await import('sharp')).default;
  for (const g of gallery) {
    if (!g.file || !existsSync(g.file)) continue;
    const stats = await frameStats(readFileSync(g.file), sharp);
    if (stats.fill < 0.55) failures.push(`${g.id} product fill ${(stats.fill * 100).toFixed(0)}% < 55%`);
    if (stats.seam) failures.push(`${g.id} border seam on the ${stats.seam.side}`);
    const meta = await sharp(readFileSync(g.file)).metadata();
    if (Math.min(meta.width || 0, meta.height || 0) < 1080) {
      failures.push(`${g.id} is ${meta.width}×${meta.height}, under 1080`);
    }
    if (g.upscale != null && g.upscale > 1.6) failures.push(`${g.id} upscale ${g.upscale.toFixed(2)} > 1.6`);
  }
  return failures;
}

function localFetchFactory(files) {
  return async function localFetch(url) {
    const key = String(url).match(/O1CN[0-9A-Za-z]+/)?.[0] || '';
    const file = files.find((f) => f.includes(key));
    if (!file) {
      return { ok: false, status: 404, headers: { get: () => '' }, arrayBuffer: async () => Buffer.alloc(0) };
    }
    const buf = readFileSync(join(FIXTURE_DIR, file));
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'image/jpeg' : '') },
      arrayBuffer: async () => buf,
    };
  };
}

function fileForKey(files, key) {
  if (!key) return null;
  return files.find((f) => f.includes(key)) || null;
}

async function drawSheet(sharp, { mode, result, files, outPath }) {
  const THUMB = 150;
  const PAD = 8;
  const COLS = 5;
  const gallery = result.gallery || [];
  const dropped = (result.dropped || []).filter((d) => d.reason !== 'fetch_failed' || d.url);
  const keptN = gallery.length;
  const dropN = Math.min(dropped.length, 15);
  const colourEntries = Object.entries(result.variantImages || {});
  const headerH = 78;
  const rowH = THUMB + 46;
  const keptRows = Math.max(1, Math.ceil(keptN / COLS));
  const dropRows = Math.max(1, Math.ceil(dropN / COLS));
  const colourH = 22 + colourEntries.length * 18;
  const width = COLS * (THUMB + PAD) + PAD;
  const height = headerH + 22 + keptRows * rowH + 28 + dropRows * rowH + colourH + 16;

  const composites = [];
  const svg = (w, h, body) => Buffer.from(`<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg">${body}</svg>`);
  const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

  const header = svg(width, headerH, `
    <rect width="100%" height="100%" fill="#1c1c1e"/>
    <text x="12" y="22" fill="#f5f5f7" font-family="ui-monospace,monospace" font-size="15">${esc(OFFER_ID)} · ${esc(mode)} · ${keptN} kept</text>
    <text x="12" y="42" fill="#c7c7cc" font-family="ui-monospace,monospace" font-size="12">${esc(result.shape || '')} ${esc(result.shape_reason || '')}</text>
    <text x="12" y="62" fill="#c7c7cc" font-family="ui-monospace,monospace" font-size="12">${result.timings?.total || 0} ms · $${Number(result.cost_usd || 0).toFixed(4)} · hero ${esc(gallery[0]?.origin_key || gallery[0]?.id || '')}</text>
  `);
  composites.push({ input: header, top: 0, left: 0 });

  async function place(items, top0, labelFor) {
    for (let i = 0; i < items.length; i++) {
      const col = i % COLS;
      const row = Math.floor(i / COLS);
      const x = PAD + col * (THUMB + PAD);
      const y = top0 + row * rowH;
      const cropped = items[i].file && existsSync(items[i].file) ? items[i].file : null;
      const source = fileForKey(files, items[i].origin_key || urlKey(items[i].url));
      const srcPath = cropped || (source ? join(FIXTURE_DIR, source) : null);
      if (srcPath) {
        const isHero = i === 0 && items === gallery;
        const buf = readFileSync(srcPath);
        let img = await sharp(buf).resize(THUMB, THUMB, { fit: 'contain', background: { r: 28, g: 28, b: 30 } }).png().toBuffer();
        if (isHero) {
          img = await sharp(img).composite([{
            input: svg(THUMB, THUMB, `<rect x="2" y="2" width="${THUMB - 4}" height="${THUMB - 4}" fill="none" stroke="#ff453a" stroke-width="4"/>`),
            top: 0, left: 0,
          }]).png().toBuffer();
        }
        composites.push({ input: img, top: y, left: x });
      }
      const caption = labelFor(items[i], i);
      composites.push({
        input: svg(THUMB, 42, `<text x="2" y="14" fill="#f5f5f7" font-family="ui-monospace,monospace" font-size="10">${esc(caption[0])}</text><text x="2" y="28" fill="#aeaeb2" font-family="ui-monospace,monospace" font-size="10">${esc(caption[1])}</text>`),
        top: y + THUMB + 2,
        left: x,
      });
    }
  }

  const keptTop = headerH + 8;
  await place(gallery, keptTop, (img, i) => [
    `${i} ${img.type || ''} ${img.view || ''}`.slice(0, 28),
    `${img.colour || '—'} · ${img.hero_score ?? ''} ${img.panel_index != null ? 'panel' : ''}`.slice(0, 28),
  ]);

  const dropTop = keptTop + keptRows * rowH + 8;
  composites.push({
    input: svg(width, 18, `<text x="12" y="14" fill="#ffd60a" font-family="ui-monospace,monospace" font-size="12">Dropped ${dropped.length}</text>`),
    top: dropTop,
    left: 0,
  });
  await place(dropped.slice(0, dropN), dropTop + 20, (img) => [
    String(img.reason || 'dropped').slice(0, 28),
    String(img.origin_key || img.id || '').slice(0, 22),
  ]);

  const colourTop = dropTop + 20 + dropRows * rowH;
  const lines = colourEntries.map(([colour, id], i) => {
    const g = gallery.find((item) => item.id === id);
    return `<text x="12" y="${16 + i * 18}" fill="#f5f5f7" font-family="ui-monospace,monospace" font-size="12">${esc(colour)} → ${esc(g?.origin_key || id)}</text>`;
  }).join('');
  composites.push({ input: svg(width, colourH, lines), top: colourTop, left: 0 });

  const sheet = await sharp({
    create: { width, height, channels: 3, background: { r: 28, g: 28, b: 30 } },
  }).composite(composites).png().toBuffer();

  mkdirSync(dirname(outPath), { recursive: true });
  await writeFile(outPath, sheet);
  const artifactDir = '/opt/cursor/artifacts';
  if (existsSync(artifactDir) || process.env.WRITE_ARTIFACTS === '1') {
    try {
      mkdirSync(artifactDir, { recursive: true });
      const artifactPath = join(artifactDir, `contact-${OFFER_ID}-${mode}.png`);
      await writeFile(artifactPath, sheet);
    } catch { /* artifact dir is optional */ }
  }
  return sheet;
}

function urlKey(url) {
  return String(url || '').match(/O1CN[0-9A-Za-z]+/)?.[0] || '';
}

export async function runGolden({ mode = 'ai', outPath } = {}) {
  if (!existsSync(FIXTURE_DIR)) {
    throw new Error(`No fixture images at ${FIXTURE_DIR}`);
  }
  if (!existsSync(VISION_PATH)) {
    throw new Error(`No vision.json at ${VISION_PATH}`);
  }
  if (!existsSync(PANELS_PATH)) {
    throw new Error(`No panels.json at ${PANELS_PATH}`);
  }
  const sharp = (await import('sharp')).default;
  const { runImagePipeline2, deriveColourOptions } = await import('../server/importv2/imagePipeline2.js');
  const files = readdirSync(FIXTURE_DIR).filter((f) => /\.(jpe?g|gif|png)$/i.test(f));
  const payload = JSON.parse(readFileSync(SCRAPED_PATH, 'utf8'));
  const visionDoc = JSON.parse(readFileSync(VISION_PATH, 'utf8'));
  const panelDoc = JSON.parse(readFileSync(PANELS_PATH, 'utf8'));
  const colourOptions = deriveColourOptions(payload);
  const outputDir = `tmp/golden-${OFFER_ID}-${mode}`;
  mkdirSync(outputDir, { recursive: true });

  const result = await runImagePipeline2({
    payload,
    title: 'Elise Platform Loafer',
    gender: 'women',
    department: 'shoes',
    colourOptions,
    offerId: OFFER_ID,
    outputDir,
    aspect: '1:1',
    isShoeOrBag: true,
    sharpFn: sharp,
    fetchImpl: localFetchFactory(files),
    mockVision: mode === 'ai' ? visionDoc.images : null,
    mockPanels: mode === 'ai' ? panelDoc : null,
    shapeReason: 'Shoes: category default 1:1',
  });

  const sheetPath = outPath || `tmp/contact-${OFFER_ID}-${mode}.png`;
  await drawSheet(sharp, { mode, result, files, outPath: sheetPath });
  const failures = await assessGolden(result, mode);
  const counts = {};
  for (const d of result.dropped || []) counts[d.reason || 'unknown'] = (counts[d.reason || 'unknown'] || 0) + 1;
  const summary = {
    mode,
    kept: result.gallery.length,
    hero: result.gallery[0] ? { id: result.gallery[0].id, file: result.gallery[0].filename, key: result.gallery[0].origin_key, type: result.gallery[0].type, view: result.gallery[0].view } : null,
    colours: result.variantImages,
    droppedByReason: counts,
    ms: result.timings?.total || 0,
    cost: result.cost_usd || 0,
    shape: result.shape,
    shape_reason: result.shape_reason,
    sheet: sheetPath,
    failures,
    gallery: result.gallery.map((g) => ({ id: g.id, type: g.type, view: g.view, colour: g.colour, key: g.origin_key, score: g.hero_score, panel: g.panel_index })),
  };
  return { result, summary, failures };
}

async function main() {
  const args = process.argv.slice(2);
  const modeIdx = args.indexOf('--mode');
  const mode = modeIdx >= 0 ? args[modeIdx + 1] : 'ai';
  const outIdx = args.indexOf('--out');
  const outPath = outIdx >= 0 ? args[outIdx + 1] : `tmp/contact-${OFFER_ID}-${mode}.png`;
  const { summary, failures } = await runGolden({ mode, outPath });
  console.log(JSON.stringify({ ...summary, sha256: createHash('sha256').update(JSON.stringify(summary.gallery)).digest('hex').slice(0, 12) }, null, 2));
  if (failures.length) {
    console.error(`Acceptance failed (${mode}):`);
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  const artifact = `/opt/cursor/artifacts/contact-${OFFER_ID}-${mode}.png`;
  if (existsSync(outPath) && existsSync('/opt/cursor/artifacts')) {
    try { copyFileSync(outPath, artifact); } catch { /* already written by drawSheet */ }
  }
  console.log(`Contact sheet: ${outPath}`);
}

const invoked = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invoked) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
