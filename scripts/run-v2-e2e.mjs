/**
 * Real end-to-end test for the import v2 pipeline.
 * Usage:
 *   GEMINI_API_KEY=<key> node scripts/test-v2-pipeline.mjs
 *   GEMINI_API_KEY=<key> KIE_API_KEY=<key> node scripts/test-v2-pipeline.mjs --generate
 *
 * Runs Stage 1 (Understand) and Stage 2 (Write) with the mock-product fixture.
 * Prints the generated title, description, and image URLs.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

// Load .env if present
try {
  const envPath = path.join(root, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
    }
  }
} catch {}

const { createGeminiPool, createKiePool } = await import('../server/importv2/keyPool.js');
const { runUnderstand, runWrite } = await import('../server/importv2/copyV2.js');
const { openDatabase } = await import('../server/db.js');

const geminiPool = createGeminiPool();
const kiePool = createKiePool();

if (!geminiPool) {
  console.error('No GEMINI_API_KEY set. Run with GEMINI_API_KEY=<your_key> node scripts/test-v2-pipeline.mjs');
  process.exit(1);
}

console.log(`Gemini pool: ${geminiPool.size} key(s)`);
console.log(`Kie pool: ${kiePool ? kiePool.size + ' key(s)' : 'none'}`);

// Load fixture
const fixture = JSON.parse(fs.readFileSync(
  path.join(root, 'test/fixtures/importv2/mock-product.json'), 'utf8',
));

// Set up a temp DB
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-v2-test-'));
const db = openDatabase({ dataDir: tmpDir });

const storeRules = db.prepare('SELECT * FROM store_rules WHERE store_slug = ?').get('adler-house') || {
  language: 'en', size_system: 'US', default_aspect: '4:5',
};

const store = db.prepare('SELECT * FROM stores WHERE slug = ?').get('adler-house') || {
  name: 'Adler House', market: 'US', currency: 'USD',
};

console.log('\n--- Stage 1: Understand ---');
console.log('Input: Autumn Winter Women Fleece Lined Warm Coat');
console.log('Images: hero + detail from fixture (1688 CDN URLs)');
console.log('Sending to gemini-2.5-flash...\n');

const galleryImages = fixture.images.filter((img) => img.type === 'gallery').map((img) => img.url);
const imageUrls = galleryImages.slice(0, 2);

let stage1;
try {
  stage1 = await runUnderstand({
    imageUrls,
    product: fixture,
    storeRules,
    examples: [],
    keyPool: geminiPool,
  });
  console.log('Stage 1 result:');
  console.log(JSON.stringify(stage1, null, 2));
} catch (err) {
  console.error('Stage 1 failed:', err.message);
  // Fall back to synthetic stage1 for the write test
  stage1 = {
    gender: 'women',
    department: 'clothing',
    category: 'women-outerwear',
    features: [
      { name: 'Fleece-Lined', evidence: 'text', confidence: 0.9 },
      { name: 'Warm', evidence: 'text', confidence: 0.9 },
    ],
    keyword_phrase: "Women's Autumn Winter Fleece-Lined Warm Coat",
    variants: [
      { color: 'Black', size: 'S' },
      { color: 'Black', size: 'M' },
      { color: 'Black', size: 'L' },
      { color: 'Green', size: 'S' },
    ],
    size_chart: fixture.size_chart,
    size_chart_missing: false,
    confidence: 0.78,
    doubts: [],
    _fallback: true,
  };
}

console.log('\n--- Stage 2: Write ---');
console.log('Sending to gemini-2.5-flash-lite...\n');

const brandName = 'Velory';
let copyResult;
try {
  copyResult = await runWrite({
    stage1,
    store,
    storeRules,
    brandName,
    learnRules: [],
    examples: [],
    toneStats: {},
    houseRules: '',
    keyPool: geminiPool,
  });

  console.log('=== GENERATED COPY ===');
  console.log('\nTITLE:');
  console.log(copyResult.title);
  console.log('\nSEO TITLE:');
  console.log(copyResult.seo_title);
  console.log('\nDESCRIPTION TONE:', copyResult.description_tone);
  console.log('\nDESCRIPTION HTML:');
  console.log(copyResult.description_html);
  console.log('\nHOOKS:');
  for (const h of copyResult.hooks || []) {
    console.log(`  [${h.tone}] ${h.hook}`);
  }
  console.log('\nKEYWORD PHRASE:', copyResult.keyword_phrase);
  console.log('CONFIDENCE:', copyResult.confidence);
} catch (err) {
  console.error('Stage 2 failed:', err.message);
}

// Kie test (only if KIE_API_KEY and --generate flag)
if (kiePool && process.argv.includes('--generate')) {
  console.log('\n--- Kie Image Generation ---');
  const { generateV2Images } = await import('../server/importv2/imageGen.js');
  try {
    const kieResult = await generateV2Images({
      db,
      stage1,
      payload: fixture,
      kiePool,
      storeRules,
      storeSlug: 'adler-house',
    });
    console.log('Generated image URLs:', kieResult.urls);
    if (kieResult.errors.length) console.error('Errors:', kieResult.errors);
  } catch (err) {
    console.error('Kie failed:', err.message);
  }
} else if (kiePool) {
  console.log('\n(Kie generation available — pass --generate to test it)');
} else {
  console.log('\n(No KIE_API_KEY — skipping image generation)');
}

// Cleanup
try { db.close(); } catch {}
try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}

console.log('\nDONE');
