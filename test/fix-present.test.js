import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { encrypt } from '../server/crypto.js';
import { approveIntake, cleanOptionLabel, enqueueIntake, getIntakeJob, listIntake, runIntakeJob, sizeChartRows, variantFacets } from '../server/intake/run.js';

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-fix3-'));
  process.env.DATA_DIR = dir;
  return openDatabase({ dataDir: dir });
}

const copy = async () => ({
  source: 'vertex',
  chosen_title: 'Ines Corvo Wool Coat',
  description_html: '<p>Wool coat.</p><ul><li>a</li><li>b</li><li>c</li><li>d</li></ul>',
  seo_title: "Women's Wool Coat, Long, Belted",
  brand_name: 'Ines Corvo',
  perceived_value: 8,
  variants: [{ color: 'Camel', size: 'S' }, { color: 'Camel', size: 'M' }, { color: 'Black', size: 'M' }],
  size_chart_cm: [{ size: 'S', chest: 96, length: 110 }, { size: 'M', chest: 100, length: 112 }],
  tokens: 10,
});

test('variant facets and size chart fall back across listing and supplier data', () => {
  const facets = variantFacets({ scraped: { variants: [{ name: 'Black / M', stock: 3 }, { name: 'Black / L', stock: 0 }, { name: 'Navy / M', stock: 1 }] } });
  assert.deepEqual(facets.colors, ['Black', 'Navy']);
  assert.deepEqual(facets.sizes, ['M', 'L']);
  assert.deepEqual(facets.oos, ['L']);
  assert.deepEqual(variantFacets({ scraped: { variants: [{ name: 'XL' }, { name: 'Ivory' }] } }), { colors: ['Ivory'], sizes: ['XL'], oos: [] });
  assert.deepEqual(sizeChartRows({ scraped: { size_table: { unit: 'cm', rows: [{ size: 'S', chest: 96 }] } } }), [{ size: 'S', chest: 96 }]);
  // copy.size_chart_cm is ignored (R50 §5 — only supplier-scraped data counts as a valid source)
  assert.deepEqual(sizeChartRows({ copy: { size_chart_cm: [['Size', 'Chest'], ['S', 96]] } }), []);
  assert.deepEqual(sizeChartRows({}), []);
  assert.equal(cleanOptionLabel('MY06-Blue'), 'Blue');
  assert.equal(cleanOptionLabel('A12 Black'), 'Black');
  assert.equal(cleanOptionLabel('Navy Blue'), 'Navy Blue');
  assert.equal(cleanOptionLabel('2XL'), '2XL');
  assert.equal(cleanOptionLabel('Off-White'), 'Off-White');
});

test('present() returns size chart, colors, sizes, and the Shopify draft id and admin URL', async () => {
  const db = freshDb();
  db.prepare("UPDATE stores SET shopify_domain = 'demo-shop.myshopify.com', access_token_enc = ? WHERE slug = 'adler-house'").run(encrypt('test-token'));
  const enq = enqueueIntake(db, {
    url: 'https://detail.1688.com/offer/9888000001.html',
    store_slug: 'adler-house',
    source: 'bot',
    scraped: {
      title: 'Wool coat',
      price: 120,
      currency: 'CNY',
      images: [],
      variants: [{ name: '驼色 / S', stock: 5 }, { name: '驼色 / M', stock: 0 }],
      size_table: { unit: 'cm', rows: [{ size: 'S', chest: 96 }] },
    },
  }, { kind: 'bot', id: 'bot' }, { process: false });
  const job = await runIntakeJob(db, enq.jobs[0].id, { generateCopy: copy, kie: null, client: null });
  assert.deepEqual(job.colors, ['Camel', 'Black']);
  assert.deepEqual(job.sizes, ['S', 'M']);
  // R50 §5: copy.size_chart_cm is ignored; only scraped size_table counts (1 row from scraped)
  assert.equal(job.size_chart.length, 1);
  assert.equal(job.size_chart[0].chest, 96);
  assert.equal(job.shopify_product_id, '');
  assert.equal(job.admin_url, '');

  const result = await approveIntake(db, [job.id], {
    pushDraft: async () => ({ product_id: '777', admin_url: 'https://demo-shop.myshopify.com/admin/products/777', draft: true }),
  });
  const done = result.jobs[0];
  assert.equal(done.stage, 'done');
  assert.equal(done.shopify_product_id, '777');
  assert.equal(done.admin_url, 'https://demo-shop.myshopify.com/admin/products/777');
  assert.equal(done.shopify_status, 'draft');
  const listed = listIntake(db).jobs.find((item) => item.id === job.id);
  assert.equal(listed.admin_url, done.admin_url);

  // Older rows saved only the id: the URL is rebuilt from the shop domain.
  const payload = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(job.id).payload_json);
  delete payload.shopify_admin_url;
  db.prepare('UPDATE intake_jobs SET payload_json = ? WHERE id = ?').run(JSON.stringify(payload), job.id);
  assert.equal(getIntakeJob(db, job.id).admin_url, 'https://demo-shop.myshopify.com/admin/products/777');

  // A done job can never be approved again (no duplicate drafts).
  let pushes = 0;
  const again = await approveIntake(db, [job.id], { pushDraft: async () => { pushes += 1; return { product_id: '778' }; } });
  assert.equal(pushes, 0);
  assert.equal(again.jobs[0].blocked, true);
});
