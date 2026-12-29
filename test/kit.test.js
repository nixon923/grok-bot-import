// Store Kit: facts, audit, appeal, Claude writer queue, images, snippets, routes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-kit-'));
process.env.DATA_DIR = dir;

const { openDatabase } = await import('../server/db.js');
const { canonicalFacts, cleanFacts, missingFacts } = await import('../server/kit/facts.js');
const { auditBrand } = await import('../server/kit/audit.js');
const { buildAppeal } = await import('../server/kit/appeal.js');
const { createBrand, listDocs, updateBrand } = await import('../server/kit/repo.js');
const writer = await import('../server/kit/writer.js');
const prompts = await import('../server/kit/prompts.js');
const images = await import('../server/kit/images.js');
const snippets = await import('../server/kit/snippets.js');
const { createApp } = await import('../server/app.js');
const { cleanCountries, spellingFor } = await import('../server/kit/countries.js');
const { listStudioStores, studioStore } = await import('../server/kit/stores.js');

const db = openDatabase({ dataDir: dir });
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const FACTS = {
  domain: 'adlerbay.com',
  entity_name: 'MOAR Brands Corp.',
  reg_number: '1234567',
  city_country: 'Toronto, Canada',
  registered_address: '100 King St W, Toronto, ON M5X 1A9, Canada',
  returns_address: '5 Return Way, Leeds LS1 1AA, UK',
  email: 'hello@adlerbay.com',
  phone: '+1 416 555 0100',
  return_window: 30,
  payments: ['Visa', 'Mastercard', 'PayPal'],
  gmc_id: '987654',
  owner_name: 'Tony',
};

describe('countries', () => {
  it('cleans and maps UK to GB; spelling follows markets', () => {
    assert.deepEqual(cleanCountries(['uk', 'US', 'ZZ', 'US']), ['GB', 'US']);
    assert.deepEqual(cleanCountries([]), ['US']);
    assert.equal(spellingFor(['US']), 'American English');
    assert.equal(spellingFor(['US', 'GB']), 'British English');
  });
});

describe('facts', () => {
  it('drops unknown fields and bad payment methods', () => {
    const f = cleanFacts({ email: ' a@b.co ', payments: ['Visa', 'Bitcoin'], hack: 1, return_window: 'x' });
    assert.equal(f.email, 'a@b.co');
    assert.deepEqual(f.payments, ['Visa']);
    assert.equal(f.hack, undefined);
    assert.equal(f.return_window, 30);
  });

  it('builds one canonical sentence per fact, statutory note for UK', () => {
    const lines = canonicalFacts({ name: 'Adler Bay', countries: ['US', 'GB'], facts: FACTS });
    assert.match(lines.operator, /operated by MOAR Brands Corp\. \(registration no\. 1234567\)/);
    assert.match(lines.returns, /within 30 days of delivery/);
    assert.match(lines.payments, /Visa, Mastercard and PayPal/);
    assert.match(lines.statutory, /14-day/);
    assert.match(lines.currency, /USD and GBP/);
  });

  it('lists missing must-have facts', () => {
    assert.deepEqual(missingFacts(cleanFacts({})).map((m) => m.key), ['entity_name', 'registered_address', 'returns_address', 'email', 'phone', 'city_country', 'domain']);
    assert.equal(missingFacts(cleanFacts(FACTS)).length, 0);
  });
});

describe('addresses', () => {
  it('builds addresses from parts, derives "based in", and can reuse the registered address for returns', () => {
    const f = cleanFacts({
      entity_name: 'Adler Bay LLC',
      registered_in: 'Wyoming, USA',
      registered: { street: '30 N Gould St', street2: 'Ste R', city: 'Sheridan', region: 'WY', postcode: '82801', country: 'USA', junk: 'x' },
      returns_same: true,
    });
    assert.equal(f.registered_address, '30 N Gould St, Ste R, Sheridan, WY 82801, USA');
    assert.equal(f.registered.junk, undefined);
    assert.equal(f.returns_address, f.registered_address);
    const lines = canonicalFacts({ name: 'Adler Bay', countries: ['US'], facts: f });
    assert.match(lines.operator, /operated by Adler Bay LLC, registered in Wyoming, USA\./);
    assert.match(lines.based, /^We're a Sheridan company/);
    assert.match(lines.returns_address, /registered business address above/);
    assert.ok(!missingFacts(f).some((m) => m.key === 'city_country' || m.key === 'returns_address'));

    const g = cleanFacts({ returns_same: false, returns: { street: '5 Return Way', city: 'Leeds', postcode: 'LS1 1AA', country: 'UK' } }, f);
    assert.equal(g.returns_address, '5 Return Way, Leeds, LS1 1AA, UK');
    assert.match(canonicalFacts({ name: 'Adler Bay', countries: ['US'], facts: g }).returns_address, /^Returns address \(returns only\): 5 Return Way/);
  });
});

describe('audit', () => {
  const brand = { name: 'Adler Bay', countries: ['US', 'GB'], facts: cleanFacts(FACTS) };

  it('flags contradictions and risky claims, accepts canonical text', () => {
    const lines = canonicalFacts(brand);
    const clean = `<p>${Object.values(lines).join(' ')}</p><h3>Who you're dealing with</h3>`;
    const bad = '<p>Orders arrive in 5 to 7 days. We offer a 60-day return policy. Email support@other.com. We accept Klarna. Handmade luxury pieces from our warehouse.</p>';
    const result = auditBrand(brand, [{ key: 'shipping', html: clean }, { key: 'faq', html: bad }]);
    const faq = result.issues.filter((i) => i.doc === 'faq').map((i) => i.message).join('\n');
    assert.match(faq, /5 to 7 days/);
    assert.match(faq, /60 days/);
    assert.match(faq, /support@other\.com/);
    assert.match(faq, /Klarna/);
    assert.match(faq, /handmade/i);
    assert.match(faq, /warehouse/i);
    assert.equal(result.issues.filter((i) => i.doc === 'shipping' && i.severity === 'must').length, 0);
  });

  it('allows the 14-day statutory window when UK/EU is a market', () => {
    const result = auditBrand(brand, [{ key: 'refund', html: '<p>You may cancel within 14 days under UK law. Returns: you have 30-day returns.</p>' }]);
    assert.equal(result.issues.filter((i) => /Return window/.test(i.message)).length, 0);
  });

  it('does not read dates as phone numbers, and lists unwritten pages apart', () => {
    const result = auditBrand(brand, [{ key: 'privacy', html: '<p>Last updated: 2026-12-29. Also 29.12.2026.</p>' }]);
    assert.equal(result.issues.filter((i) => /^Phone/.test(i.message)).length, 0);
    assert.ok(Array.isArray(result.unwritten));
    assert.equal(result.issues.filter((i) => /written yet/.test(i.message)).length, 0);
  });
});

describe('appeal', () => {
  it('fills the templates and keeps the summary under 1000 characters', () => {
    const brand = { name: 'Adler Bay', countries: ['US'], facts: cleanFacts(FACTS) };
    const pack = buildAppeal(brand, { docs: [{ key: 'payments', html: '<p>x</p>' }] });
    assert.ok(pack.summary_chars <= 1000, `summary is ${pack.summary_chars}`);
    assert.match(pack.email, /ID: 987654/);
    assert.match(pack.email, /Consistent Payment Information/);
    assert.doesNotMatch(pack.email, /physical address/i);
    assert.match(pack.followup, /Merchant Center 987654/);
  });
});

describe('writer queue (session mode)', () => {
  it('queues pages, serves the brief, saves submissions and reports issues', () => {
    const brand = createBrand(db, { name: 'Adler Bay', countries: ['US', 'GB'], facts: FACTS });
    const task = writer.requestWrite(db, brand.id, ['shipping', 'refund', 'nope']);
    assert.deepEqual(task.keys, ['shipping', 'refund']);
    assert.equal(task.mode, 'session');
    assert.equal(writer.listPendingTasks(db).count, 1);

    const brief = writer.taskBrief(db, task.id);
    assert.equal(brief.pages.length, 2);
    assert.match(brief.pages[0].prompt, /FACTS/);
    assert.match(brief.pages[0].prompt, /hello@adlerbay\.com/);
    assert.match(brief.system, /British English/);
    assert.equal(listDocs(db, brand.id).find((d) => d.key === 'shipping').status, 'writing');

    const lines = canonicalFacts(brand);
    const good = `<h2>Shipping</h2><p>${lines.processing} ${lines.delivery} ${lines.shipping_cost}</p><h3>Who you're dealing with</h3><p>${lines.operator}</p>`;
    const first = writer.submitTask(db, task.id, { shipping: good, refund: '<script>x</script><p>Returns accepted within 60 days of delivery, sent to our returns address.</p>' });
    assert.deepEqual(first.saved, ['shipping', 'refund']);
    assert.ok(first.issues.some((i) => i.page === 'refund' && /60 days/.test(i.message)));
    const refund = listDocs(db, brand.id).find((d) => d.key === 'refund');
    assert.doesNotMatch(refund.html, /script/);
    assert.equal(writer.getTask(db, task.id).status, 'done');
  });

  it('a newer request takes over waiting pages; cancel restores status', () => {
    const brand = createBrand(db, { name: 'Ava', facts: FACTS });
    const a = writer.requestWrite(db, brand.id, ['faq', 'about']);
    const b = writer.requestWrite(db, brand.id, ['faq']);
    assert.deepEqual(writer.getTask(db, a.id).keys, ['about']);
    writer.cancelTask(db, b.id);
    assert.equal(listDocs(db, brand.id).find((d) => d.key === 'faq').status, 'empty');
  });

  it('campaign pages carry the season', () => {
    const brand = createBrand(db, { name: 'Urban', facts: FACTS });
    const task = writer.requestWrite(db, brand.id, ['campaign:holiday'], { params: { note: '20% off' } });
    const brief = writer.taskBrief(db, task.id);
    assert.match(brief.pages[0].title, /Holiday/);
    assert.match(brief.pages[0].prompt, /20% off/);
  });

  it('api mode writes through Claude and saves', async () => {
    const brand = createBrand(db, { name: 'Api Co', facts: FACTS });
    const task = writer.requestWrite(db, brand.id, ['contact']);
    db.prepare("UPDATE kit_tasks SET mode = 'api' WHERE id = ?").run(task.id);
    await writer.runApiTask(db, task.id, {
      generate: async () => ({ text: JSON.stringify({ html: `<p>Contact us. ${canonicalFacts(brand).email}. We reply quickly to every message sent.</p>` }) }),
    });
    const doc = listDocs(db, brand.id).find((d) => d.key === 'contact');
    assert.equal(doc.status, 'written');
    assert.equal(doc.source, 'claude-api');
  });
});

describe('prompts', () => {
  it('saves an override and resets when cleared', () => {
    const saved = prompts.savePrompt(db, 'page:faq', 'Custom FAQ for {{brand}}');
    assert.equal(saved.edited, true);
    assert.equal(prompts.getPrompt(db, 'page:faq'), 'Custom FAQ for {{brand}}');
    const reset = prompts.savePrompt(db, 'page:faq', '');
    assert.equal(reset.edited, false);
    assert.throws(() => prompts.savePrompt(db, 'page:nope', 'x'));
  });

  it('fill removes unknown placeholders', () => {
    assert.equal(prompts.fill('Hi {{brand}} {{secret}}', { brand: 'A' }), 'Hi A');
  });
});

describe('images', () => {
  it('fans out per product × count, spreads countries, saves files', async () => {
    let calls = 0;
    images.setKitImageClient(() => ({
      async generateImage({ prompt, reference }) {
        calls += 1;
        assert.match(prompt, /Linen Dress/);
        assert.equal(reference.url, 'https://cdn.shopify.com/a.jpg');
        const sharp = (await import('sharp')).default;
        const bytes = await sharp({ create: { width: 40, height: 50, channels: 3, background: '#888' } }).jpeg().toBuffer();
        return { bytes, cost: { credits: 4 } };
      },
    }));
    assert.throws(() => images.requestImages(db, 'adler-bay', { preset: 'ugc-mirror' }), /product/);
    assert.throws(() => images.requestImages(db, 'no-such-store', { preset: 'ugc-mirror' }), /Store not found/);
    const out = images.requestImages(db, 'adler-bay', {
      preset: 'ugc-mirror',
      count: 2,
      countries: ['US', 'GB'],
      products: [{ id: '1', title: 'Linen Dress', image_url: 'https://cdn.shopify.com/a.jpg' }],
    });
    assert.equal(out.queued, 2);
    await images.drainImages();
    const list = images.listImages(db, 'adler-bay');
    assert.equal(images.listImages(db, 'adler-house').length, 0);
    assert.ok(list.every((i) => i.store === 'adler-bay'));
    assert.equal(calls, 2);
    assert.deepEqual(list.map((i) => i.status), ['done', 'done']);
    assert.deepEqual(new Set(list.map((i) => i.country)), new Set(['US', 'GB']));
    assert.match(list[0].prompt, /British setting|American setting/);
    assert.ok(list[0].url.startsWith('/m/'));
    assert.ok(images.deleteImage(db, list[0].id));
    images.setKitImageClient(null);
  });

  it('defaults markets to the store, and uses a linked brand for the niche', () => {
    let store = studioStore(db, 'adler-bay');
    assert.deepEqual(store.countries, ['GB']);
    assert.equal(store.connected, false);
    createBrand(db, { name: 'Adler Bay', countries: ['GB', 'IE'], store_slug: 'adler-bay', facts: { niche: 'linen dresses' } });
    store = studioStore(db, 'adler-bay');
    assert.deepEqual(store.countries, ['GB', 'IE']);
    assert.equal(store.niche, 'linen dresses');
    assert.ok(store.brand_id);
    assert.deepEqual(listStudioStores(db).map((s) => s.slug).sort(), ['adler-bay', 'adler-house']);
  });
});

describe('sample reviews', () => {
  it('queues per product, needs the review markup, stays out of the page check, and is flagged on pages', () => {
    const brand = createBrand(db, { name: 'Rev', countries: ['US'], facts: FACTS });
    assert.throws(() => writer.requestReviews(db, brand.id, { product: {} }), /Pick a product/);
    const task = writer.requestReviews(db, brand.id, { product: { id: 'gid://shopify/Product/123', title: 'Linen Dress', material: 'Linen blend' }, count: 6 });
    assert.deepEqual(task.keys, ['reviews:123']);
    const brief = writer.taskBrief(db, task.id);
    assert.match(brief.pages[0].prompt, /6 sample customer reviews for the product page of Linen Dress/);
    assert.match(brief.pages[0].prompt, /Linen blend/);
    assert.match(brief.system, /exception to the ratings and reviews rule/);
    const bad = writer.submitTask(db, task.id, { 'reviews:123': '<p>Lovely dress, fits well and the colour is great in person.</p>' });
    assert.ok(JSON.stringify(bad).includes('data-rating'));
    writer.submitTask(db, task.id, { 'reviews:123': '<article data-rating="5" data-name="Sarah M." data-date="2026-10-14"><h4>Great</h4><p>Fits true to size and the linen is soft. Wore it to a wedding.</p></article>' });
    const docs = listDocs(db, brand.id);
    const audit = auditBrand(brand, docs);
    assert.ok(!audit.issues.some((i) => i.doc === 'reviews:123'));
    const flagged = auditBrand(brand, [{ key: 'faq', html: '<section data-kit-placeholder="reviews"><p>Five stars, love it, fits great.</p></section>' }]);
    assert.ok(flagged.issues.some((i) => i.severity === 'must' && /Sample reviews/.test(i.message)));
    assert.ok(buildAppeal(brand, { docs, audit }).warnings.some((w) => /Sample reviews/.test(w)));
  });
});

describe('snippets', () => {
  it('seeds starters once and supports CRUD', () => {
    const first = snippets.listSnippets(db);
    assert.ok(first.length >= 5);
    assert.equal(snippets.listSnippets(db).length, first.length);
    const made = snippets.createSnippet(db, { name: 'Mine', category: 'Home', code: '<div>[[brand]]</div>' });
    assert.equal(snippets.listSnippets(db)[0].id, made.id);
    const edited = snippets.updateSnippet(db, made.id, { name: 'Mine 2' });
    assert.equal(edited.name, 'Mine 2');
    assert.ok(snippets.deleteSnippet(db, made.id));
    assert.throws(() => snippets.createSnippet(db, { name: '', code: 'x' }));
  });

  it('token values come from the brand facts', () => {
    const v = snippets.tokenValues({ name: 'Adler Bay', countries: ['US'], facts: cleanFacts(FACTS) });
    assert.equal(v.email, 'hello@adlerbay.com');
    assert.match(v.returns, /30 days/);
  });
});

describe('routes', () => {
  it('serves config, brand state and saves edits', async () => {
    const app = createApp(db);
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}/api`;
    try {
      const config = await (await fetch(`${base}/kit/config`)).json();
      assert.ok(config.sections.length >= 10);
      assert.ok(config.presets.some((p) => p.kind === 'ugc'));
      const made = await (await fetch(`${base}/kit/brands`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Route Co', countries: ['GB'] }),
      })).json();
      assert.equal(made.brand.name, 'Route Co');
      assert.ok(made.missing.length > 0);
      const patched = await (await fetch(`${base}/kit/brands/${made.brand.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ facts: FACTS }),
      })).json();
      assert.equal(patched.missing.length, 0);
      const saved = await (await fetch(`${base}/kit/brands/${made.brand.id}/docs/about`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ html: '<p>About us, handmade with love.</p>' }),
      })).json();
      assert.equal(saved.docs.find((d) => d.key === 'about').source, 'manual');
      assert.ok(saved.audit.issues.some((i) => i.doc === 'about' && /handmade/i.test(i.message)));
      const missing = await fetch(`${base}/kit/brands/kb_missing`);
      assert.equal(missing.status, 404);
      const stores = await (await fetch(`${base}/kit/stores`)).json();
      assert.ok(stores.stores.some((s) => s.slug === 'adler-house' && 'connected' in s && 'products' in s));
      const imgs = await (await fetch(`${base}/kit/stores/adler-house/images`)).json();
      assert.equal(imgs.store.slug, 'adler-house');
      assert.deepEqual(imgs.images, []);
      assert.equal((await fetch(`${base}/kit/stores/nope/images`)).status, 404);
    } finally {
      server.close();
    }
  });

  it('updateBrand keeps facts merged', () => {
    const brand = createBrand(db, { name: 'Merge', facts: { email: 'a@b.co' } });
    const next = updateBrand(db, brand.id, { facts: { phone: '123' } });
    assert.equal(next.facts.email, 'a@b.co');
    assert.equal(next.facts.phone, '123');
  });
});
