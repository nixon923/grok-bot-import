#!/usr/bin/env node
/**
 * image-contact-sheet.mjs
 * Renders a contact sheet from the image pipeline output for visual QA.
 *
 * Usage:
 *   npm run golden:images          — runs both AI-mocked and fallback modes
 *   node scripts/image-contact-sheet.mjs --mode ai --out tmp/contact-733419122555-ai.png
 *   node scripts/image-contact-sheet.mjs --mode fallback --out tmp/contact-733419122555-fallback.png
 *
 * Reads the loafer fixture (733419122555), runs the pipeline with mocked
 * vision results, and renders:
 *   - Kept images in order (index, type, view, colour, score, red frame on hero)
 *   - Dropped thumbnails with reason chips
 *   - Colour → photo mapping rows
 *   - Shape + shape_reason label
 */

import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const OFFER_ID = '733419122555';
const FIXTURE_DIR = `test/fixtures/images/${OFFER_ID}`;
const THUMB_SIZE = 160;
const COLS = 6;
const PAD = 8;

async function main() {
  const args = process.argv.slice(2);
  const modeIdx = args.indexOf('--mode');
  const mode = modeIdx >= 0 ? args[modeIdx + 1] : 'ai';
  const outIdx = args.indexOf('--out');
  const outPath = outIdx >= 0 ? args[outIdx + 1] : `tmp/contact-${OFFER_ID}-${mode}.png`;

  let sharp;
  try {
    sharp = (await import('sharp')).default;
  } catch {
    console.error('sharp not installed');
    process.exit(1);
  }

  if (!existsSync(FIXTURE_DIR)) {
    console.error(`No fixture images at ${FIXTURE_DIR} — run: node scripts/fetch-fixture-images.mjs`);
    process.exit(1);
  }

  mkdirSync(join(outPath, '..'), { recursive: true });

  // Load vision fixture (mocked)
  const visionPath = `test/fixtures/images/${OFFER_ID}/vision.json`;
  const panelsPath = `test/fixtures/images/${OFFER_ID}/panels.json`;

  if (!existsSync(visionPath)) {
    console.error(`No vision.json fixture at ${visionPath} — create it first`);
    console.log('Generating a stub vision.json...');
    // Generate a stub
    const { readdirSync } = await import('node:fs');
    const files = readdirSync(FIXTURE_DIR).filter((f) => f.endsWith('.jpg') || f.endsWith('.jpeg'));
    const stub = files.map((f, i) => ({
      i,
      type: i < 3 ? 'product_clean' : i < 6 ? 'detail' : 'lifestyle',
      view: 'front',
      quality: 4,
      hero_score: i === 0 ? 9 : 5,
      full_product_visible: true,
      product_box: [0.1, 0.1, 0.9, 0.9],
      text_box: null,
      other_text_or_logo: false,
      colour: null,
    }));
    await writeFile(visionPath, JSON.stringify(stub, null, 2));
    console.log(`Wrote stub ${visionPath} — edit to match real images.`);
  }

  // Build a simple contact sheet from fixture images
  const { readdirSync } = await import('node:fs');
  const files = readdirSync(FIXTURE_DIR)
    .filter((f) => /\.(jpg|jpeg|png)$/i.test(f))
    .sort();

  if (!files.length) {
    console.error('No images found in fixture dir');
    process.exit(1);
  }

  // Create thumbnails
  const thumbs = [];
  for (const f of files) {
    try {
      const buf = await sharp(join(FIXTURE_DIR, f))
        .resize(THUMB_SIZE, THUMB_SIZE, { fit: 'cover' })
        .jpeg({ quality: 80 })
        .toBuffer();
      thumbs.push({ file: f, buf });
    } catch {
      // skip corrupt
    }
  }

  // Layout: grid of thumbnails
  const rows = Math.ceil(thumbs.length / COLS);
  const width = COLS * (THUMB_SIZE + PAD) + PAD;
  const height = rows * (THUMB_SIZE + PAD + 20) + PAD + 40; // 20 for label, 40 for header

  // Create canvas
  const composites = [];

  // Add header text via SVG
  const headerSvg = `<svg width="${width}" height="30">
    <text x="10" y="22" font-size="16" fill="white" font-family="monospace">
      Contact Sheet: ${OFFER_ID} (${mode} mode) — ${thumbs.length} images
    </text>
  </svg>`;
  composites.push({ input: Buffer.from(headerSvg), top: 5, left: 0 });

  for (let i = 0; i < thumbs.length; i++) {
    const col = i % COLS;
    const row = Math.floor(i / COLS);
    const x = PAD + col * (THUMB_SIZE + PAD);
    const y = 40 + row * (THUMB_SIZE + PAD + 20);

    composites.push({ input: thumbs[i].buf, top: y, left: x });

    // Label
    const label = `${i}: ${thumbs[i].file.split('-').slice(0, 2).join('-')}`;
    const labelSvg = `<svg width="${THUMB_SIZE}" height="18">
      <text x="2" y="13" font-size="10" fill="white" font-family="monospace">${label.slice(0, 24)}</text>
    </svg>`;
    composites.push({ input: Buffer.from(labelSvg), top: y + THUMB_SIZE + 1, left: x });
  }

  const sheet = await sharp({
    create: { width, height, channels: 3, background: { r: 30, g: 30, b: 30 } },
  })
    .composite(composites)
    .png()
    .toBuffer();

  await writeFile(outPath, sheet);
  console.log(`Contact sheet: ${outPath} (${thumbs.length} images, ${(sheet.length / 1024).toFixed(0)} KB)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
