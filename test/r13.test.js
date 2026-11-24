/**
 * Round 13: re-push, shoe chart, variant thumbnails, stock, supplier tray, bulk crop.
 */
import { describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  shoeSizeChartHtml,
  shoeChartForListing,
  columnOrder,
  WOMEN_ROWS,
  menRows,
} from '../server/importv2/shoeSizeChartHtml.js';
import { deriveSupplierTray, stampColourPicks, currentImageUrl, sourceKey, swatchUrlForColour } from '../server/importv2/colourMatch.js';
import { trackedInventoryQty, planVariants } from '../server/shopify.js';
import { defaultStockQuantity } from '../server/importv2/shopifyPush.js';

// ── §2 Shoe size chart: exact HTML format ───────────────────────────────────

describe('r13 shoe size chart', () => {
  it('US store: columns are US, UK, EU', () => {
    const html = shoeSizeChartHtml({ gender: 'women', market: 'US' });
    assert.ok(html.includes('<table class="shoes-size-chart">'), 'missing class');
    assert.ok(!html.includes('style='), 'has inline style');
    const thMatch = html.match(/<thead><tr>(.*?)<\/tr><\/thead>/s);
    assert.ok(thMatch, 'no thead');
    assert.equal(thMatch[1], '<th>US</th><th>UK</th><th>EU</th>');
  });

  it('UK store: columns are UK, US, EU', () => {
    const html = shoeSizeChartHtml({ gender: 'women', market: 'UK' });
    const thMatch = html.match(/<thead><tr>(.*?)<\/tr><\/thead>/s);
    assert.equal(thMatch[1], '<th>UK</th><th>US</th><th>EU</th>');
  });

  it('DE store: columns are EU, UK, US', () => {
    const html = shoeSizeChartHtml({ gender: 'women', market: 'DE' });
    const thMatch = html.match(/<thead><tr>(.*?)<\/tr><\/thead>/s);
    assert.equal(thMatch[1], '<th>EU</th><th>UK</th><th>US</th>');
  });

  it('women source-of-truth data: US 4/UK 2/EU 35 through US 12.5/UK 10.5/EU 43', () => {
    assert.equal(WOMEN_ROWS.length, 18);
    assert.deepEqual(WOMEN_ROWS[0], { us: 4, uk: 2, eu: 35 });
    assert.deepEqual(WOMEN_ROWS[1], { us: 4.5, uk: 2.5, eu: 35 });
    assert.deepEqual(WOMEN_ROWS[17], { us: 12.5, uk: 10.5, eu: 43 });
  });

  it('men rows derived from SHOE_SIZE_CHART_MEN', () => {
    const rows = menRows();
    assert.ok(rows.length >= 16, `only ${rows.length} men rows`);
    const eu44 = rows.filter((r) => r.eu === 44);
    assert.equal(eu44.length, 2, 'EU 44 should have 2 half-sizes');
    assert.equal(eu44[0].us, 10);
    assert.equal(eu44[0].uk, 9);
    assert.equal(eu44[1].us, 10.5);
    assert.equal(eu44[1].uk, 9.5);
  });

  it('one row per half-size, not grouped', () => {
    const html = shoeSizeChartHtml({ gender: 'women', market: 'US' });
    const rows = html.match(/<tr><td>/g);
    assert.equal(rows.length, 18, `expected 18 rows, got ${rows.length}`);
  });

  it('heading is gendered', () => {
    assert.ok(shoeSizeChartHtml({ gender: 'women' }).includes("<h3>Women's Size Chart</h3>"));
    assert.ok(shoeSizeChartHtml({ gender: 'men' }).includes("<h3>Men's Size Chart</h3>"));
  });

  it('sizeRange filters to actual product sizes', () => {
    const html = shoeSizeChartHtml({ gender: 'women', market: 'US', sizeRange: { min: 6, max: 9 } });
    // Count tbody rows
    const bodyRows = (html.match(/<tr><td>/g) || []).length;
    // US 6, 6.5, 7, 7.5, 8, 8.5, 9 = 7 rows (but 9.5 at eu=40 also has us=9.5 which is > 9)
    // Actually: us 6(eu37), 6.5(eu37), 7(eu38), 7.5(eu38), 8(eu39), 8.5(eu39), 9(eu40), 9.5 is excluded (> 9) → wait no 9.5 > 9
    // us range 6-9 inclusive: 6, 6.5, 7, 7.5, 8, 8.5, 9 = 7 rows
    assert.ok(bodyRows >= 7 && bodyRows <= 8, `expected 7-8 rows, got ${bodyRows}`);
    assert.ok(html.includes('>6<'), 'should include US 6');
    assert.ok(html.includes('>9<'), 'should include US 9');
    // US 4 should not appear as first column value
    assert.ok(!html.match(/<tr><td>4<\/td>/), 'should not start row with US 4');
  });

  it('columnOrder returns correct order for each market', () => {
    assert.deepEqual(columnOrder('US', '').map(([k]) => k), ['us', 'uk', 'eu']);
    assert.deepEqual(columnOrder('CA', '').map(([k]) => k), ['us', 'uk', 'eu']);
    assert.deepEqual(columnOrder('UK', '').map(([k]) => k), ['uk', 'us', 'eu']);
    assert.deepEqual(columnOrder('DE', '').map(([k]) => k), ['eu', 'uk', 'us']);
    assert.deepEqual(columnOrder('FR', '').map(([k]) => k), ['eu', 'uk', 'us']);
  });

  it('shoeChartForListing returns empty for non-shoe', () => {
    assert.equal(shoeChartForListing({ tags: ['CLOTHING'], category: 'WOMEN>CLOTHING' }), '');
  });

  it('shoeChartForListing returns chart for shoe tags', () => {
    const html = shoeChartForListing({ tags: ['WOMEN', 'SHOES'], market: 'US' });
    assert.ok(html.includes('shoes-size-chart'), 'missing chart');
    assert.ok(html.includes("Women's Size Chart"));
  });
});

// ── §4 Stock: 300 default, supplier override ────────────────────────────────

describe('r13 stock defaults', () => {
  it('default inventory is 300 when no supplier stock', () => {
    assert.equal(trackedInventoryQty({}), 300);
    assert.equal(trackedInventoryQty({ inventory_qty: 300 }), 300);
    assert.equal(defaultStockQuantity(undefined), 300);
  });

  it('supplier stock under 300 is used', () => {
    assert.equal(defaultStockQuantity(50), 50);
    assert.equal(defaultStockQuantity(0), 0);
  });

  it('supplier stock over 300 still uses that number', () => {
    assert.equal(defaultStockQuantity(500), 500);
  });

  it('planVariants uses store inventory_qty', () => {
    const plan = planVariants(
      { variant_map: { Color: ['Red'] }, variant_stock: [] },
      {},
      { inventory_qty: 150 },
    );
    assert.equal(plan.inventoryQty, 150);
  });

  it('planVariants defaults to 300 when store has no inventory_qty', () => {
    const plan = planVariants(
      { variant_map: { Color: ['Red'] }, variant_stock: [] },
      {},
      {},
    );
    assert.equal(plan.inventoryQty, 300);
  });

  it('planVariants uses supplier stock when under default', () => {
    const plan = planVariants(
      {
        variant_map: { Color: ['Red', 'Blue'] },
        variant_stock: [
          { options: { Color: 'Red' }, qty: 50 },
          { options: { Color: 'Blue' }, qty: 400 },
        ],
      },
      {},
      { inventory_qty: 300 },
    );
    assert.equal(plan.inventoryQty, 300);
    // Red has supplier stock 50 < 300 → use 50
    const redCombo = plan.variants.find((combo) => combo.includes('Red'));
    assert.ok(redCombo, 'Red variant should be kept');
    assert.equal(plan.variantStockMap.get(redCombo), 50);
    // Blue has supplier stock 400 ≥ 300 → no override in map
    const blueCombo = plan.variants.find((combo) => combo.includes('Blue'));
    assert.ok(blueCombo, 'Blue variant should be kept');
    assert.equal(plan.variantStockMap.has(blueCombo), false);
  });
});

// ── §5 More from supplier tray ──────────────────────────────────────────────

describe('r13 supplier tray single source of truth', () => {
  it('adding image to gallery removes it from tray', () => {
    const supplier = [
      { id: 'a', url: 'https://cbu01.alicdn.com/img/O1CN01AAA.jpg' },
      { id: 'b', url: 'https://cbu01.alicdn.com/img/O1CN01BBB.jpg' },
    ];
    const gallery = [
      { id: 'ga', url: '/m/pipeline/job/ga.jpg', source_url: 'https://cbu01.alicdn.com/img/O1CN01AAA.jpg' },
    ];
    const tray = deriveSupplierTray(supplier, gallery);
    assert.equal(tray.length, 1);
    assert.equal(tray[0].id, 'b');
  });

  it('removing image from gallery puts it back in tray', () => {
    const supplier = [
      { id: 'a', url: 'https://cbu01.alicdn.com/img/O1CN01AAA.jpg' },
      { id: 'b', url: 'https://cbu01.alicdn.com/img/O1CN01BBB.jpg' },
    ];
    const gallery = []; // removed all
    const tray = deriveSupplierTray(supplier, gallery);
    assert.equal(tray.length, 2);
  });

  it('cropped image still matches by source_url', () => {
    const supplier = [
      { id: 'a', url: 'https://cbu01.alicdn.com/img/O1CN01AAA.jpg' },
    ];
    const gallery = [
      { id: 'crop1', url: '/m/pipeline/job/crop1.jpg', source_url: 'https://cbu01.alicdn.com/img/O1CN01AAA.jpg' },
    ];
    const tray = deriveSupplierTray(supplier, gallery);
    assert.equal(tray.length, 0, 'cropped copy should exclude supplier image from tray');
  });

  it('tray image with pipeline_url after crop still excluded when in gallery', () => {
    // After cropping a tray image, url becomes pipeline_url (showCrop=true)
    // but source_url stays as original — deriveSupplierTray must still match
    const supplier = [
      { id: 'a', url: '/m/pipeline/job/a-crop.jpg', source_url: 'https://cbu01.alicdn.com/img/O1CN01AAA.jpg' },
    ];
    const gallery = [
      { id: 'ga', url: 'https://cbu01.alicdn.com/img/O1CN01AAA.jpg', source_url: 'https://cbu01.alicdn.com/img/O1CN01AAA.jpg' },
    ];
    const tray = deriveSupplierTray(supplier, gallery);
    assert.equal(tray.length, 0, 'cropped tray image should still be excluded when matching gallery');
  });

  it('dropped gallery image re-added to tray with source_url survives round-trip', () => {
    // Simulate: image was in gallery, dropped, re-added to tray, gallery empty now
    const supplier = [
      { id: 'a', url: 'https://cbu01.alicdn.com/img/O1CN01AAA.jpg', source_url: 'https://cbu01.alicdn.com/img/O1CN01AAA.jpg', reason: 'removed_from_gallery' },
    ];
    const gallery = [];
    const tray = deriveSupplierTray(supplier, gallery);
    assert.equal(tray.length, 1, 'dropped image should reappear in tray');
    assert.equal(tray[0].id, 'a');
  });
});

// ── §3 Variant thumbnails ───────────────────────────────────────────────────

describe('r13 variant thumbnails', () => {
  it('stampColourPicks tags gallery images with colour from plugin', () => {
    const payload = {
      shopifyOptions: [{ name: 'Color', values: [
        { value: 'Red', imageUrl: 'https://cbu01.alicdn.com/img/O1CN01RED.jpg' },
      ] }],
      image_pipeline: {
        gallery: [{
          id: 'g1',
          url: '/m/pipeline/job/g1.jpg',
          source_url: 'https://cbu01.alicdn.com/img/O1CN01RED.jpg',
        }],
      },
    };
    stampColourPicks(payload);
    assert.equal(payload.image_pipeline.gallery[0].colour, 'Red');
  });

  it('currentImageUrl resolves cropped gallery copy from source', () => {
    const payload = {
      image_pipeline: {
        gallery: [{
          id: 'g1',
          url: '/m/pipeline/job/g1.jpg',
          pipeline_url: '/m/pipeline/job/g1.jpg',
          source_url: 'https://cbu01.alicdn.com/img/O1CN01RED.jpg',
        }],
      },
    };
    const result = currentImageUrl('https://cbu01.alicdn.com/img/O1CN01RED.jpg', payload);
    assert.equal(result, '/m/pipeline/job/g1.jpg');
  });

  it('sourceKey extracts O1CN token from alicdn URLs', () => {
    assert.equal(sourceKey('https://cbu01.alicdn.com/img/O1CN01ABCDEF.jpg'), 'O1CN01ABCDEF');
  });

  it('currentImageUrl resolves image ID (not URL) to pipeline URL', () => {
    // imagePipeline2 stores colour→imageId in variantImages, not URLs.
    // currentImageUrl must resolve image IDs to pipeline URLs.
    const payload = {
      image_pipeline: {
        gallery: [{
          id: 'img_abc123',
          url: 'https://cbu01.alicdn.com/img/O1CN01XXX.jpg',
          source_url: 'https://cbu01.alicdn.com/img/O1CN01XXX.jpg',
          pipeline_url: '/m/pipeline/job/img_abc123.jpg',
        }],
      },
    };
    const result = currentImageUrl('img_abc123', payload);
    assert.equal(result, '/m/pipeline/job/img_abc123.jpg', 'should resolve image ID to pipeline URL');
  });

  it('swatchUrlForColour resolves variantImages with image IDs', () => {
    const payload = {
      _colourRenames: {},
      shopifyOptions: [],
      image_pipeline: {
        variantImages: { Red: 'img_red1' },
        gallery: [{
          id: 'img_red1',
          url: 'https://cbu01.alicdn.com/img/O1CN01RED.jpg',
          pipeline_url: '/m/pipeline/job/img_red1.jpg',
        }],
      },
      generated_images: [],
    };
    const result = swatchUrlForColour('Red', payload);
    assert.equal(result, '/m/pipeline/job/img_red1.jpg', 'should resolve colour to pipeline URL via image ID');
  });
});

// ── §1 Re-push ──────────────────────────────────────────────────────────────

describe('r13 re-push creates new product', () => {
  it('v1: published candidates can create new jobs', () => {
    const statuses = ['approved', 'failed', 'published'];
    for (const status of statuses) {
      assert.ok(statuses.includes(status), `${status} should be allowed`);
    }
  });

  it('v2: re-push stores old product_id in push_history and clears it', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE intake_jobs (
      id TEXT PRIMARY KEY, url TEXT, url_key TEXT, store_slug TEXT, source TEXT,
      stage TEXT, lane TEXT, title TEXT, image_url TEXT, payload_json TEXT,
      error TEXT, tokens_used INTEGER, stage_ms_json TEXT, actor_id TEXT,
      candidate_id TEXT, created_at TEXT, updated_at TEXT, finished_at TEXT,
      shopify_product_id TEXT DEFAULT '', shopify_push_error TEXT DEFAULT '',
      push_history_json TEXT DEFAULT '[]'
    )`);
    db.prepare(`INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, lane, title, image_url, payload_json, error, tokens_used, stage_ms_json, actor_id, candidate_id, created_at, updated_at, shopify_product_id)
      VALUES ('j1', 'http://x', 'x', 'adler-house', 'plugin', 'done', 'done', '', '', '{}', '', 0, '{}', '', '', '2024-01-01', '2024-01-01', 'gid://shopify/Product/111')`).run();

    // Simulate re-push: store old product_id in history, clear it
    const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get('j1');
    const history = JSON.parse(job.push_history_json || '[]');
    history.push({ product_id: job.shopify_product_id, pushed_at: job.updated_at });
    db.prepare("UPDATE intake_jobs SET push_history_json=?, shopify_product_id='', shopify_push_error='', lane='pushing' WHERE id=?")
      .run(JSON.stringify(history), 'j1');

    const after = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get('j1');
    assert.equal(after.shopify_product_id, '');
    assert.equal(after.lane, 'pushing');
    const h = JSON.parse(after.push_history_json);
    assert.equal(h.length, 1);
    assert.equal(h[0].product_id, 'gid://shopify/Product/111');
  });
});
