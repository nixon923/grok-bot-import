import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getSetting, listStores, openDatabase, setSetting } from '../server/db.js';
import { isCharmPrice, cogsPctOfGrossOrder } from '../server/charmPricing.js';
import { provisionalQuote, quoteFromCogs } from '../server/pricing.js';
import { compareForTier } from '../server/compareTiers.js';
import {
  approveIntake,
  enqueueIntake,
  getIntakeJob,
  intakeQuote,
  repriceIntakeJobs,
  repriceProvisionalJobs,
  runIntakeJob,
  runIntakeMigrations,
  setJobCost,
  storefrontPrice,
} from '../server/intake/run.js';

function fakeCopy() {
  return async () => ({
    source: 'vertex',
    chosen_title: 'Mara Quill Ribbed Knit Cardigan',
    description_html: '<p>Soft rib knit.</p><ul><li>a</li><li>b</li><li>c</li><li>d</li></ul>',
    seo_title: "Women's Knit Cardigan, Ribbed, Button Front",
    tags: ['knit'],
    brand_name: 'Mara Quill',
    perceived_value: 7,
    variants: [{ color: 'Cream', size: 'S' }, { color: 'Cream', size: 'M' }, { color: 'Black', size: 'S' }],
    size_chart_cm: [{ size: 'S', chest: 92 }, { size: 'M', chest: 98 }],
    tokens: 100,
  });
}

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-fix1-'));
  process.env.DATA_DIR = dir;
  return openDatabase({ dataDir: dir });
}

test('storefront .js cents become dollars; decimal strings stay', () => {
  assert.equal(storefrontPrice(4999), 49.99);
  assert.equal(storefrontPrice('49.99'), 49.99);
  assert.equal(storefrontPrice('128.00'), 128);
  assert.equal(storefrontPrice(null), null);
});

test('charm pricing: ~33.5% COGS of sale + $7.99, never under ~32%, $29.99 under $12', () => {
  for (const cogs of [12, 16.5, 18.06, 18.84, 25, 40, 61.2]) {
    const quote = quoteFromCogs(cogs, {});
    assert.equal(isCharmPrice(quote.price), true, `charm for ${cogs}`);
    const pct = cogsPctOfGrossOrder(quote.price, cogs);
    const ideal = cogs / 0.335 - 7.99;
    // Rounded UP: at or above the 33.5% price, and the next charm down would be under it.
    assert.ok(quote.price + 0.001 >= ideal, `${cogs} -> ${quote.price} is below ideal ${ideal}`);
    assert.ok(quote.price - 5 < ideal, `${cogs} -> ${quote.price} skipped a closer charm`);
    assert.ok(pct >= 30.5 && pct <= 33.5, `${cogs} -> ${quote.price} at ${pct}%`);
    assert.equal(quote.actual_cogs_pct, Math.round(pct * 10) / 10);
  }
  assert.equal(quoteFromCogs(8, {}).price, 29.99);
  assert.equal(quoteFromCogs(11.99, {}).price, 29.99);
  assert.equal(quoteFromCogs(0, {}).price, null);
});

test('competitor price is snapped to store ending (default .99) and is provisional', () => {
  // No store ending → default .99; charmPrice rounds up to next X.99
  assert.equal(provisionalQuote(48, {}).price, 48.99);
  assert.equal(provisionalQuote(64.95, {}).price, 64.99);
  assert.equal(provisionalQuote(54.99, {}).price, 54.99); // already .99
  assert.equal(provisionalQuote(0, {}), null);
  const quote = intakeQuote({ price: 62, currency: '' }, 'shopify', {});
  assert.equal(quote.price, 62.99);
  assert.equal(quote.needs_cost, true);
  assert.equal(quote.provisional, true);
  const cny = intakeQuote({ price: 48, currency: 'CNY' }, '1688', {});
  assert.equal(cny.provisional, undefined);
  assert.ok(cny.price > 0 && cny.cogs > 0);
});

test('migration turns the stale 45% COGS target into auto (null)', () => {
  const db = freshDb();
  db.prepare('UPDATE stores SET cogs_target_pct = 45').run();
  db.prepare("UPDATE stores SET cogs_target_pct = 34 WHERE slug = 'adler-bay'").run();
  setSetting(db, 'migration_cogs_target_null', '');
  db.close();
  const again = openDatabase({ dataDir: process.env.DATA_DIR });
  const stores = listStores(again);
  assert.equal(stores.find((s) => s.slug === 'adler-house').cogs_target_pct, null);
  assert.equal(stores.find((s) => s.slug === 'adler-bay').cogs_target_pct, 34);
  assert.equal(getSetting(again, 'migration_cogs_target_null'), 'done');
});

test('competitor job gets the competitor price, Needs cost reprices, approve blocks at $0', async () => {
  const db = freshDb();
  const enq = enqueueIntake(db, {
    url: 'https://competitor.test/products/knit',
    store_slug: 'adler-house',
    source: 'bot',
    scraped: { title: 'Knit cardigan', price: '58.00', currency: 'USD', images: [] },
  }, { kind: 'bot', id: 'bot' }, { process: false });
  const job = await runIntakeJob(db, enq.jobs[0].id, { generateCopy: fakeCopy(), kie: null, client: null });
  assert.equal(job.stage, 'ready_for_review');
  assert.equal(job.quote.price, 58.99); // $58 → charmPrice → $58.99
  assert.equal(job.quote.needs_cost, true);
  assert.ok(job.quote.compare_tier);
  assert.equal(job.quote.compare_at, compareForTier(58.99, job.quote.compare_tier));

  const costed = setJobCost(db, job.id, 18.84);
  assert.equal(costed.quote.needs_cost, false);
  assert.equal(costed.quote.cogs, 18.84);
  assert.equal(isCharmPrice(costed.quote.price), true);
  assert.equal(costed.quote.compare_tier, job.quote.compare_tier);
  assert.throws(() => setJobCost(db, job.id, 0), /COGS/);
  const cleared = setJobCost(db, job.id, null);
  assert.equal(cleared.quote.price, 58.99);
  assert.equal(cleared.quote.needs_cost, true);
  assert.equal(cleared.quote.compare_tier, job.quote.compare_tier);

  let sent = 0;
  const ok = await approveIntake(db, [job.id], { pushDraft: async () => { sent += 1; return { product_id: '1' }; } });
  assert.notEqual(ok.jobs[0].blocked, true);

  const zero = enqueueIntake(db, {
    url: 'https://competitor.test/products/free',
    store_slug: 'adler-house',
    source: 'bot',
    scraped: { title: 'No price', price: 0, currency: 'USD', images: [] },
  }, { kind: 'bot', id: 'bot' }, { process: false });
  const free = await runIntakeJob(db, zero.jobs[0].id, { generateCopy: fakeCopy(), kie: null, client: null });
  assert.equal(free.quote, null);
  let pushed = 0;
  const result = await approveIntake(db, [free.id], { pushDraft: async () => { pushed += 1; return { product_id: '1' }; } });
  assert.equal(pushed, 0);
  assert.equal(result.jobs[0].blocked, true);
  assert.match(result.jobs[0].blocked_reason, /Needs cost/);
  assert.equal(getIntakeJob(db, free.id).stage, 'ready_for_review');
});

test('reprice migration moves old 45% jobs onto charm pricing once', async () => {
  const db = freshDb();
  const enq = enqueueIntake(db, {
    url: 'https://detail.1688.com/offer/9999000001.html',
    store_slug: 'adler-house',
    source: 'bot',
    scraped: { title: 'Vest', price: 60, currency: 'CNY', images: [] },
  }, { kind: 'bot', id: 'bot' }, { process: false });
  const job = await runIntakeJob(db, enq.jobs[0].id, { generateCopy: fakeCopy(), kie: null, client: null });
  const payload = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(job.id).payload_json);
  payload.quote = { cogs: 18.84, price: 41.87, compare_at: null, cogs_pct: 45, launch: false };
  db.prepare('UPDATE intake_jobs SET payload_json = ? WHERE id = ?').run(JSON.stringify(payload), job.id);
  setSetting(db, 'migration_reprice_charm_v1', '');
  runIntakeMigrations(db);
  const after = getIntakeJob(db, job.id);
  assert.equal(isCharmPrice(after.quote.price), true);
  assert.notEqual(after.quote.price, 41.87);
  assert.ok(after.quote.compare_tier);
  const pct = cogsPctOfGrossOrder(after.quote.price, 18.84);
  assert.ok(pct >= 30.5 && pct <= 33.5, String(pct));
  assert.equal(repriceIntakeJobs(db, [job.id]).jobs[0].after, after.quote.price);
});

test('competitor price migration moves provisional jobs to the snapped competitor price', async () => {
  const db = freshDb();
  const enq = enqueueIntake(db, {
    url: 'https://competitor.test/products/zip',
    store_slug: 'adler-house',
    source: 'bot',
    scraped: { title: 'Quarter zip', price: '64.95', currency: 'USD', images: [] },
  }, { kind: 'bot', id: 'bot' }, { process: false });
  const job = await runIntakeJob(db, enq.jobs[0].id, { generateCopy: fakeCopy(), kie: null, client: null });
  const tier = job.quote.compare_tier;
  const payload = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(job.id).payload_json);
  payload.quote = { ...payload.quote, price: 64.99, compare_at: compareForTier(64.99, tier) };
  db.prepare('UPDATE intake_jobs SET payload_json = ? WHERE id = ?').run(JSON.stringify(payload), job.id);
  const enq2 = enqueueIntake(db, {
    url: 'https://competitor.test/products/old',
    store_slug: 'adler-house',
    source: 'bot',
    scraped: { title: 'Old', price: '39.50', currency: '', images: [] },
  }, { kind: 'bot', id: 'bot' }, { process: false });
  const job2 = await runIntakeJob(db, enq2.jobs[0].id, { generateCopy: fakeCopy(), kie: null, client: null });
  const p2 = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(job2.id).payload_json);
  p2.quote = null;
  db.prepare('UPDATE intake_jobs SET payload_json = ? WHERE id = ?').run(JSON.stringify(p2), job2.id);
  const result = repriceProvisionalJobs(db);
  assert.equal(result.jobs.length, 2);
  const a = getIntakeJob(db, job.id);
  assert.equal(a.quote.price, 64.99); // 64.95 → charmPrice → 64.99
  assert.equal(a.quote.compare_tier, tier);
  assert.equal(a.quote.compare_at, compareForTier(64.99, tier));
  assert.equal(getIntakeJob(db, job2.id).quote.price, 39.99); // 39.50 → charmPrice → 39.99
  assert.equal(getIntakeJob(db, job2.id).quote.needs_cost, true);
});
