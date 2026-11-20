#!/usr/bin/env node
/**
 * fetch-fixture-images.mjs
 * Downloads the loafer fixture's gallery, SKU and description images
 * at <= 900px to test/fixtures/images/733419122555/.
 *
 * Usage: node scripts/fetch-fixture-images.mjs
 *
 * Safe to re-run — skips already-downloaded files.
 * Uses sharp to resize and strip EXIF.
 */

import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join, basename } from 'node:path';

const OFFER_ID = '733419122555';
const FIXTURE_PATH = `test/fixtures/offer-${OFFER_ID}.scraped.json`;
const OUT_DIR = `test/fixtures/images/${OFFER_ID}`;
const MAX_EDGE = 900;

async function main() {
  let sharp;
  try {
    sharp = (await import('sharp')).default;
  } catch {
    console.error('sharp not installed — run npm install first');
    process.exit(1);
  }

  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
  mkdirSync(OUT_DIR, { recursive: true });

  // Collect all unique URLs with source tag
  const entries = [];
  const seen = new Set();

  function add(url, source, index) {
    const u = typeof url === 'string' ? url : url?.url;
    if (!u || seen.has(u)) return;
    seen.add(u);
    entries.push({ url: u, source, index });
  }

  (fixture.images || []).forEach((img, i) => add(img, 'gallery', i));
  for (const opt of fixture.shopifyOptions || []) {
    for (const v of opt.values || []) {
      if (v.imageUrl) add(v.imageUrl, 'sku', entries.length);
    }
  }
  (fixture.descriptionImages || []).forEach((img, i) => add(img, 'desc', i));

  console.log(`Fetching ${entries.length} images to ${OUT_DIR}/`);

  let fetched = 0;
  let skipped = 0;

  for (const entry of entries) {
    // Derive a stable filename from the URL
    const urlObj = new URL(entry.url);
    const name = basename(urlObj.pathname).replace(/[^a-zA-Z0-9._-]/g, '_');
    const outFile = join(OUT_DIR, `${entry.source}-${String(entry.index).padStart(2, '0')}-${name}`);

    if (existsSync(outFile)) {
      skipped++;
      continue;
    }

    try {
      const res = await fetch(entry.url, {
        signal: AbortSignal.timeout(15_000),
        headers: { 'User-Agent': 'Mozilla/5.0' },
      });
      if (!res.ok) {
        console.warn(`  SKIP ${entry.source}-${entry.index}: HTTP ${res.status}`);
        continue;
      }

      const buf = Buffer.from(await res.arrayBuffer());
      const img = sharp(buf);
      const meta = await img.metadata();
      const longest = Math.max(meta.width || 0, meta.height || 0);

      let processed = img.rotate(); // auto-orient
      if (longest > MAX_EDGE) {
        processed = processed.resize({
          width: meta.width >= meta.height ? MAX_EDGE : undefined,
          height: meta.height > meta.width ? MAX_EDGE : undefined,
          fit: 'inside',
        });
      }

      const jpeg = await processed.jpeg({ quality: 85, mozjpeg: true }).toBuffer();
      await writeFile(outFile, jpeg);
      fetched++;
      process.stdout.write(`  ${fetched}/${entries.length - skipped}\r`);
    } catch (err) {
      console.warn(`  SKIP ${entry.source}-${entry.index}: ${err.message}`);
    }
  }

  console.log(`\nDone: ${fetched} fetched, ${skipped} already existed`);
}

main().catch((e) => { console.error(e); process.exit(1); });
