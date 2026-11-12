import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { openDatabase } from '../server/db.js';
import { screenshotFixturesAllowed } from './fixtureGuard.js';

const dataDir = process.env.DATA_DIR;
const base = process.env.SHOT_BASE || 'http://127.0.0.1:4317';
const out = '/opt/cursor/artifacts/screenshots';
fs.mkdirSync(out, { recursive: true });

const cdn = (url) => `${url}?width=900`;
const CATALOG = [
  {
    title: "Men's Wool Field Jacket",
    seo: "Men's Wool Field Jacket, Stand Collar, Burnt Olive, Relaxed Fit",
    price: 189.99, compare: 370, cogs: 62, tier: 'deep',
    gender: 'men',
    colors: [{ name: 'Olive', hex: '#4e5536' }, { name: 'Navy', hex: '#1d2a44' }, { name: 'Khaki', hex: '#c2b280' }],
    images: [
      'https://cdn.shopify.com/s/files/1/0070/1922/files/Q426_The_Field_Jacket_in_Burnt_Olive_Ripstop_PDP_001.jpg',
      'https://cdn.shopify.com/s/files/1/0070/1922/files/Q426_The_Field_Jacket_in_Burnt_Olive_Ripstop_PDP_002.jpg',
      'https://cdn.shopify.com/s/files/1/0070/1922/files/Q426_The_Field_Jacket_in_Burnt_Olive_Ripstop_PDP_003.jpg',
      'https://cdn.shopify.com/s/files/1/0070/1922/files/Q426_The_Field_Jacket_in_Burnt_Olive_Ripstop_PDP_004.jpg',
    ],
  },
  {
    title: "Men's Suede Drover Jacket",
    seo: "Men's Suede Drover Jacket, Bourbon, Full Zip, Unlined",
    price: 249.99, compare: 490, cogs: 81, tier: 'deep',
    gender: 'men',
    colors: [{ name: 'Brown', hex: '#6b4226' }, { name: 'Black', hex: '#1a1a1a' }],
    images: [
      'https://cdn.shopify.com/s/files/1/0070/1922/files/Q426_TheDroverJacketinBourbonSuede_PDP_001.jpg',
      'https://cdn.shopify.com/s/files/1/0070/1922/files/Q426_TheDroverJacketinBourbonSuede_PDP_002.jpg',
      'https://cdn.shopify.com/s/files/1/0070/1922/files/Q426_TheDroverJacketinBourbonSuede_PDP_003.jpg',
    ],
  },
  {
    title: "Men's Down Vest",
    seo: "Men's Down Vest, Khaki Waxed Ripstop, Packable, Light Fill",
    price: 129.99, compare: 160, cogs: 41, tier: 'light',
    gender: 'men',
    colors: [{ name: 'Khaki', hex: '#c2b280' }, { name: 'Navy', hex: '#1d2a44' }],
    images: [
      'https://cdn.shopify.com/s/files/1/0070/1922/files/Q426_The_Down_Vest_in_Khaki_Waxed_Ripstop_PDP_001.jpg',
      'https://cdn.shopify.com/s/files/1/0070/1922/files/Q426_The_Down_Vest_in_Khaki_Waxed_Ripstop_PDP_002.jpg',
      'https://cdn.shopify.com/s/files/1/0070/1922/files/Q426_The_Down_Vest_in_Khaki_Waxed_Ripstop_PDP_003.jpg',
    ],
  },
  {
    title: "Women's Down Hooded Coat",
    seo: "Women's Down Hooded Coat, Cream Stripe, Quilted, Hip Length",
    price: 219.99, compare: 430, cogs: 71, tier: 'deep',
    gender: 'women',
    colors: [{ name: 'Cream', hex: '#f3efe6' }, { name: 'Navy', hex: '#1d2a44' }],
    images: [
      'https://cdn.shopify.com/s/files/1/0281/7544/files/s26-w-fuego-down-hooded-jacket-in-cream-stripes-2577_da647911-e78f-4dfc-9777-f1b81faa38d5.png',
      'https://cdn.shopify.com/s/files/1/0281/7544/files/s26-w-fuego-down-hooded-jacket-in-cream-stripes-2497_a80e7726-2422-4498-a9e2-ff1b28ddc8be.png',
      'https://cdn.shopify.com/s/files/1/0281/7544/files/s26-w-fuego-down-hooded-jacket-in-cream-stripes-2587_c0400403-a3a3-4c58-bcdd-b649d3808070.png',
    ],
  },
  {
    title: "Women's Rain Coat",
    seo: "Women's Rain Coat, Husk and Honeydew, Packable Shell",
    price: 149.99, compare: null, cogs: 48, tier: 'none',
    gender: 'women',
    colors: [{ name: 'Bone', hex: '#e6e0d4' }, { name: 'Olive', hex: '#4e5536' }],
    images: [
      'https://cdn.shopify.com/s/files/1/0281/7544/files/1200x1200png-S26WRayuRainJacketHuskandHoneydew_2634.png',
      'https://cdn.shopify.com/s/files/1/0281/7544/files/1200x1200png-S26WRayuRainJacketHuskandHoneydew_2555.png',
      'https://cdn.shopify.com/s/files/1/0281/7544/files/1200x1200png-S26WRayuRainJacketHuskandHoneydew_2569.png',
    ],
  },
  {
    title: "Women's Fleece Cocoon Jacket",
    seo: "Women's Fleece Cocoon Jacket, Coffee Bean, Reversible, Soft Pile",
    price: 168.99, compare: 240, cogs: 54, tier: 'mid',
    gender: 'women',
    colors: [{ name: 'Brown', hex: '#6b4226' }, { name: 'Bone', hex: '#e6e0d4' }],
    images: [
      'https://cdn.shopify.com/s/files/1/0623/7916/3734/files/2026-11-15_F-OTWR-RET-COC-JKT-BRN_01.jpg',
      'https://cdn.shopify.com/s/files/1/0623/7916/3734/files/2026-11-15_F-OTWR-RET-COC-JKT-BRN_02.jpg',
      'https://cdn.shopify.com/s/files/1/0623/7916/3734/files/2026-11-15_F-OTWR-RET-COC-JKT-BRN_04.jpg',
    ],
  },
  {
    title: "Women's Alpaca Vest",
    seo: "Women's Alpaca Vest, Coffee Bean, Crew Neck, Soft Hand",
    price: 98.99, compare: 140, cogs: 32, tier: 'mid',
    gender: 'women',
    colors: [{ name: 'Brown', hex: '#6b4226' }, { name: 'Blue', hex: '#3d5a80' }],
    images: [
      'https://cdn.shopify.com/s/files/1/0623/7916/3734/files/Reshoot_2026-11-01_F-SWTR-APC-PLUSH-VEST-BRN_01.jpg',
      'https://cdn.shopify.com/s/files/1/0623/7916/3734/files/2026-11-01_F-SWTR-APC-PLUSH-VEST-BRN_flat.jpg',
      'https://cdn.shopify.com/s/files/1/0623/7916/3734/files/Reshoot_2026-11-01_F-SWTR-APC-PLUSH-VEST-BRN_02.jpg',
    ],
  },
  {
    title: "Men's Rain Jacket",
    seo: "Men's Rain Jacket, Steel Blue, Taped Seams, Packable",
    price: 159.99, compare: 220, cogs: 51, tier: 'mid',
    gender: 'men',
    colors: [{ name: 'Blue', hex: '#3d5a80' }, { name: 'Olive', hex: '#4e5536' }],
    images: [
      'https://cdn.shopify.com/s/files/1/0281/7544/files/1200x1200png-S26MRayuRainJacketSteelBlueandEverglade_01.png',
      'https://cdn.shopify.com/s/files/1/0281/7544/files/1200x1200png-S26MRayuRainJacketSteelBlueandEverglade_03.png',
      'https://cdn.shopify.com/s/files/1/0281/7544/files/1200x1200png-S26MRayuRainJacketSteelBlueandEverglade_02.png',
    ],
  },
];

const SIZES = ['XS', 'S', 'M', 'L', 'XL'];
const CHART = [
  { size: 'S', chest: '96 cm', length: '68 cm', shoulder: '44 cm' },
  { size: 'M', chest: '102 cm', length: '70 cm', shoulder: '46 cm' },
  { size: 'L', chest: '108 cm', length: '72 cm', shoulder: '48 cm' },
  { size: 'XL', chest: '114 cm', length: '74 cm', shoulder: '50 cm' },
];

function blurb(title) {
  return `<p>${title.replace(/'/g, '’')} is cut a little long, with a collar that stands up and a zip that sits under the placket.</p><ul><li>Dry wool or shell with a soft hand</li><li>Two lower pockets and one chest pocket</li><li>Relaxed through the chest, straight through the hip</li><li>Ships with a centimetre size chart</li></ul>`;
}

function seed(db) {
  const now = new Date().toISOString();
  db.prepare('DELETE FROM intake_jobs').run();
  CATALOG.forEach((item, index) => {
    const payload = {
      copy: {
        title: item.title,
        seo_title: item.seo,
        description_html: blurb(item.title),
        brand_name: item.gender === 'women' ? 'Léa Moreau' : 'Blake Holloway',
      },
      quote: { price: item.price, compare_at: item.compare, cogs: item.cogs, compare_tier: item.tier, perceived_value: 8 },
      generated_images: item.images.slice(1).map(cdn),
      colors: item.colors,
      sizes: SIZES,
      oos: ['XL'],
      size_chart: CHART,
    };
    db.prepare(`
      INSERT INTO intake_jobs (
        id, url, url_key, store_slug, source, stage, title, image_url, payload_json,
        error, tokens_used, stage_ms_json, actor_id, candidate_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'brandr-plugin', 'ready_for_review', ?, ?, ?, '', 0, '{}', 'shot', '', ?, ?)
    `).run(
      `job_${index}`,
      `https://detail.1688.com/offer/71234567890${index}.html`,
      `1688:71234567890${index}`,
      index % 2 ? 'adler-bay' : 'adler-house',
      item.title,
      cdn(item.images[0]),
      JSON.stringify(payload),
      now,
      now,
    );
  });

  const insertProduct = db.prepare(`
    INSERT INTO spy_products (
      store_id, handle, title, product_url, price, compare_at_price, vendor, product_type, tags_json,
      created_at_shop, published_at, image_url, image_filename, title_signature, season, audience,
      category_path, available, first_seen_at, updated_at,
      class_season, class_department, class_confidence, class_version
    ) VALUES (?, ?, ?, ?, ?, ?, '', ?, '[]', ?, ?, ?, ?, ?, 'fw', ?, ?, 1, ?, ?, 'winter', ?, 'high', 1)
  `);
  const stores = db.prepare(`SELECT id, name FROM spy_stores WHERE cohort != 'own' ORDER BY id`).all();
  stores.forEach((store, storeIndex) => {
    const picks = CATALOG;
    picks.forEach((item, index) => {
      const handle = `${store.id}-${index}-${item.title.toLowerCase().replace(/[^a-z]+/g, '-').slice(0, 40)}`;
      insertProduct.run(
        store.id,
        handle,
        item.title,
        `https://${store.name || 'shop'}.example/products/${handle}`,
        String(item.price),
        item.compare ? String(item.compare) : '',
        item.title.includes('Vest') ? 'Vest' : 'Jacket',
        now,
        now,
        cdn(item.images[index % item.images.length]),
        `${handle}.jpg`,
        handle,
        item.gender,
        item.gender === 'women' ? 'WOMEN>CLOTHING' : 'MEN>CLOTHING',
        now,
        now,
        item.gender,
      );
    });
    const run = db.prepare(
      `INSERT INTO spy_runs (store_id, started_at, finished_at, health, best_sellers, request_count, duration_ms, error)
       VALUES (?, ?, ?, 'ok', 'best-selling', 4, 800, '')`,
    ).run(store.id, now, now);
    const runId = Number(run.lastInsertRowid);
    const products = db.prepare('SELECT id FROM spy_products WHERE store_id = ? ORDER BY id').all(store.id);
    products.forEach((product, rank) => {
      db.prepare('INSERT INTO spy_ranks (run_id, product_id, list, rank) VALUES (?, ?, ?, ?)').run(runId, product.id, 'best', rank + 1);
    });
    db.prepare(`UPDATE spy_stores SET health = 'ok', last_fetch_at = ?, catalog_fetches = 2, baseline_at = ? WHERE id = ?`).run(now, '2020-01-01T00:00:00.000Z', store.id);
  });

  const own = [
    ['adler-house.myshopify.com', 'Adler House', 'adler-house', 'US'],
    ['adler-bay.myshopify.com', 'Adler Bay', 'adler-bay', 'UK'],
  ];
  for (const [domain, name, slug, market] of own) {
    db.prepare(
      `INSERT INTO spy_stores (domain, name, cohort, market, own_slug, enabled, health, created_at, updated_at, last_fetch_at, catalog_fetches)
       VALUES (?, ?, 'own', ?, ?, 1, 'ok', ?, ?, ?, 2)`,
    ).run(domain, name, market, slug, now, now, now);
    const id = db.prepare('SELECT id FROM spy_stores WHERE domain = ?').get(domain).id;
    CATALOG.filter((item) => (slug === 'adler-house' ? item.gender === 'women' : item.gender === 'men')).forEach((item, index) => {
      const handle = `${slug}-${index}`;
      insertProduct.run(
        id, handle, item.title, `https://${domain}/products/${handle}`, String(item.price), item.compare ? String(item.compare) : '',
        'Jacket', now, now, cdn(item.images[0]), `${handle}.jpg`, handle, item.gender,
        item.gender === 'women' ? 'WOMEN>CLOTHING' : 'MEN>CLOTHING', now, now, item.gender,
      );
    });
  }

  const supplier = db.prepare(
    `INSERT INTO spy_suppliers (shop_url, host, note, created_at) VALUES (?, 'detail.1688.com', 'Outerwear', ?)`,
  ).run('https://shop.1688.com/outerwear', now);
  const supplierId = Number(supplier.lastInsertRowid);
  CATALOG.forEach((item, index) => {
    db.prepare(
      `INSERT INTO spy_finds (
        supplier_id, offer_url, image_url, price_cny, title, season, department, confidence, status, created_at, sizing_ok
      ) VALUES (?, ?, ?, ?, ?, 'winter', ?, 'high', 'new', ?, 1)`,
    ).run(
      supplierId,
      `https://detail.1688.com/offer/900000000${index}.html`,
      cdn(item.images[0]),
      Math.round(item.cogs * 7),
      item.title,
      item.gender,
      now,
    );
  });
}

let storeId = '';
if (dataDir && process.argv.includes('--seed')) {
  if (!screenshotFixturesAllowed()) {
    console.error('Screenshot fixtures were not loaded. They require SCREENSHOT_FIXTURES=1 and NODE_ENV other than production.');
    process.exit(process.env.NODE_ENV === 'production' ? 1 : 0);
  }
  const db = openDatabase({ dataDir });
  seed(db);
  storeId = String(db.prepare(`SELECT id FROM spy_stores WHERE cohort != 'own' ORDER BY id LIMIT 1`).get()?.id || '');
  fs.writeFileSync(path.join(dataDir, 'shot-store.txt'), storeId);
  db.close();
  process.exit(0);
}
if (dataDir && fs.existsSync(path.join(dataDir, 'shot-store.txt'))) {
  storeId = fs.readFileSync(path.join(dataDir, 'shot-store.txt'), 'utf8').trim();
}

const browser = await chromium.launch({ headless: true });
const pages = [
  ['imports', '#queue'],
  ['feeds', '#mine'],
  ['finds', '#finds'],
  ['spy-home', '#spy'],
  ['spy-store', `#spy/store/${storeId || '1'}`],
  ['prompts', '#prompts'],
  ['brand', '#brand'],
  ['settings', '#settings'],
];

for (const width of [1440, 390]) {
  const context = await browser.newContext({
    viewport: { width, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();
  for (const [name, hash] of pages) {
    await page.goto(`${base}/${hash}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => [...document.images].some((img) => img.complete && img.naturalWidth > 40), { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(out, `${name}-${width}.png`), fullPage: true });
  }
  await page.goto(`${base}/#queue`, { waitUntil: 'domcontentloaded' });
  const card = page.locator('.pcard').first();
  await card.waitFor({ timeout: 8000 }).catch(() => {});
  if (await card.count()) {
    await card.click();
    await page.waitForSelector('.pdp-title', { timeout: 5000 });
    await page.waitForFunction(() => {
      const imgs = [...document.querySelectorAll('.pdp-main, .pdp-thumbs img')];
      return imgs.length >= 4 && imgs.every((img) => img.complete && img.naturalWidth > 40);
    }, { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `product-${width}.png`), fullPage: width > 500 });
  }
  await context.close();
}
await browser.close();
console.log(out);
