/**
 * R97 — Tracking coverage: more ad platforms, fresh-click touchpoints, GPC, survey,
 * health diagnostics, Meta-reported purchases.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { openDatabase } from '../server/db.js';
import {
  classifyTouch, attributeOrder, attributeAndStore, orderAuxClick, orderSignals, PAID_CHANNELS,
} from '../server/tracking/attribution.js';
import { handlePixelPost, visitClick, PIXEL_TEMPLATE_TEXT } from '../server/tracking/pixel.js';
import {
  surveySignature, verifySurveySignature, surveyLiquidSnippet, saveSurveyResponse, surveyReport, getSurveyConfig,
} from '../server/tracking/survey.js';
import { summarizeOrders, diagnosticsAlerts, trackingDiagnostics } from '../server/tracking/diagnostics.js';
import { metaReportedPurchases, channelRollups } from '../server/metrics/channels.js';

process.env.NODE_ENV = 'test';

const STORE = { slug: 'adler-house', market: 'US', shopify_domain: 'adler-house.myshopify.com' };
const DAY = 86_400_000;

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r97-'));
  return openDatabase({ dataDir: dir });
}

function fakeRes() {
  return { headers: {}, code: 200, body: null, set(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, end() { return this; } };
}

function pixelPost(db, body) {
  const res = fakeRes();
  handlePixelPost(db, { body: { shop: STORE.shopify_domain, utm_json: '{}', ...body }, headers: {}, ip: '203.0.113.9' }, res,
    { pixelRateLimit: () => true, getStoreByDomain: () => ({ ...STORE }) });
  return res;
}

function touches(db, clientId) {
  return db.prepare('SELECT * FROM tracking_touchpoints WHERE store_slug = ? AND client_id = ? ORDER BY ts').all(STORE.slug, clientId);
}

// ── 1. More ad platforms ─────────────────────────────────────────────────────

describe('classifyTouch: other ad platforms', () => {
  it('maps click ids to their channel', () => {
    assert.equal(classifyTouch({ click_type: 'ttclid', click_id: 'x' }), 'tiktok');
    assert.equal(classifyTouch({ click_type: 'msclkid', click_id: 'x' }), 'microsoft');
    assert.equal(classifyTouch({ click_type: 'epik', click_id: 'x' }), 'pinterest');
    assert.equal(classifyTouch({ click_type: 'sccid', click_id: 'x' }), 'snapchat');
    assert.equal(classifyTouch({ click_type: 'rdt_cid', click_id: 'x' }), 'reddit');
  });
  it('maps paid UTMs; Google and Meta rules unchanged', () => {
    assert.equal(classifyTouch({ utm_source: 'tiktok', utm_medium: 'paid' }), 'tiktok');
    assert.equal(classifyTouch({ utm_source: 'bing', utm_medium: 'cpc' }), 'microsoft');
    assert.equal(classifyTouch({ utm_source: 'google', utm_medium: 'cpc' }), 'google');
    assert.equal(classifyTouch({ utm_source: 'facebook', utm_medium: 'paid' }), 'meta');
    assert.equal(classifyTouch({ utm_source: 'tiktok', utm_medium: 'social' }), 'organic');
    assert.equal(classifyTouch({ utm_source: 'instagram', utm_medium: 'bio' }), 'organic');
    assert.equal(classifyTouch({ utm_source: 'postscript', utm_medium: 'sms' }), 'email');
  });
  it('counts the new channels as paid for last-paid-click', () => {
    assert.ok(PAID_CHANNELS.has('tiktok') && PAID_CHANNELS.has('google') && !PAID_CHANNELS.has('email'));
    const now = Date.parse('2026-12-10T12:00:00Z');
    const path = [
      { ts: now - 2 * DAY, channel: 'tiktok', click_type: 'ttclid', click_id: 'tt1' },
      { ts: now - DAY, channel: 'email', utm_source: 'klaviyo' },
    ];
    const r = attributeOrder({ order: { processedAt: new Date(now).toISOString() }, path, windowDays: 7 });
    assert.equal(r.last_click_channel, 'email');
    assert.equal(r.last_paid_channel, 'tiktok');
  });
  it('falls back to the _moar_aux cart attribute and landing site', () => {
    const order = { processedAt: '2026-12-10T12:00:00Z', customAttributes: [{ key: '_moar_aux', value: 'ttclid:ABC123:1765000000000' }] };
    assert.deepEqual(orderAuxClick(order), { type: 'ttclid', id: 'ABC123', ts: 1765000000000 });
    assert.equal(attributeOrder({ order, path: [] }).last_click_channel, 'tiktok');
    const order2 = { processedAt: '2026-12-10T12:00:00Z', landingSite: '/products/x?msclkid=abc' };
    assert.equal(attributeOrder({ order: order2, path: [] }).last_click_channel, 'microsoft');
  });
  it('rollups give a new channel its own bucket only when used', () => {
    const db = tempDb();
    const empty = channelRollups(db, STORE.slug, '2026-12-01', '2026-12-10', 'UTC');
    assert.equal(empty.last_click.tiktok, undefined);
    db.prepare(`INSERT INTO tracking_order_attribution (store_slug, order_id, order_ts, value, last_click_channel, last_paid_channel)
      VALUES (?, '1', ?, 50, 'tiktok', 'tiktok')`).run(STORE.slug, Date.parse('2026-12-05T12:00:00Z'));
    const r = channelRollups(db, STORE.slug, '2026-12-01', '2026-12-10', 'UTC');
    assert.equal(r.last_paid_click.tiktok.orders, 1);
    assert.equal(r.last_paid_click.other.orders, 0);
  });
});

// ── 2. Fresh-click touchpoints ───────────────────────────────────────────────

describe('touchpoints: a stored click is not this visit\'s source', () => {
  it('visitClick: URL click is fresh, an old stored click is stale', () => {
    const now = Date.now();
    assert.equal(visitClick({ clickId: 'g1', clickIdType: 'gclid', clickTs: String(now - 20 * DAY), pageUrlHasClick: 1 }, now).click.id, 'g1');
    const v = visitClick({ clickId: 'g1', clickIdType: 'gclid', clickTs: String(now - 20 * DAY), pageUrlHasClick: 0 }, now);
    assert.equal(v.click, null);
    assert.equal(v.stale[0].id, 'g1');
    assert.equal(visitClick({ clickId: 'g1', clickIdType: 'gclid', clickTs: String(now - 5 * 60_000) }, now).click.id, 'g1');
  });

  it('a Klaviyo visit after an old Google click is email, and the old click is recorded once at its own time', () => {
    const db = tempDb();
    const clickTs = Date.now() - 20 * DAY;
    const res = pixelPost(db, {
      event: 'page_viewed', client_id: 'c-klav', click_id_type: 'gclid', click_id: 'GCLID_OLD_123', click_ts: String(clickTs),
      page_url_has_click: 0, utm_json: JSON.stringify({ source: 'klaviyo', medium: 'email', campaign: 'winback' }),
    });
    assert.equal(res.code, 200);
    const tps = touches(db, 'c-klav');
    assert.equal(tps.length, 2);
    assert.equal(tps[0].kind, 'click_recovered');
    assert.equal(tps[0].channel, 'google');
    assert.equal(tps[0].ts, clickTs);
    assert.equal(tps[1].kind, 'visit');
    assert.equal(tps[1].channel, 'email');
    assert.equal(tps[1].click_id, '');

    // A second visit does not record the old click again.
    pixelPost(db, {
      event: 'checkout_started', checkout_token: 'tok-k', client_id: 'c-klav', click_id_type: 'gclid', click_id: 'GCLID_OLD_123',
      click_ts: String(clickTs), utm_json: JSON.stringify({ source: 'tiktok', medium: 'paid' }),
    });
    assert.equal(touches(db, 'c-klav').filter((t) => t.kind === 'click_recovered').length, 1);
  });

  it('a click in the page URL is still a Google visit', () => {
    const db = tempDb();
    pixelPost(db, { event: 'page_viewed', client_id: 'c-g', click_id_type: 'gclid', click_id: 'GCLID_NEW', click_ts: String(Date.now()), page_url_has_click: 1 });
    const tps = touches(db, 'c-g');
    assert.equal(tps.length, 1);
    assert.equal(tps[0].channel, 'google');
    assert.equal(tps[0].click_id, 'GCLID_NEW');
  });

  it('a fresh TikTok click beats an old stored Google click and is saved on the pixel row', () => {
    const db = tempDb();
    const now = Date.now();
    pixelPost(db, {
      event: 'checkout_started', checkout_token: 'tok-tt', client_id: 'c-tt',
      click_id_type: 'gclid', click_id: 'GCLID_OLD', click_ts: String(now - 30 * DAY),
      aux_click_type: 'ttclid', aux_click_id: 'TTCLID_1', aux_click_ts: String(now), aux_fresh: 1,
    });
    const visit = touches(db, 'c-tt').find((t) => t.kind === 'visit');
    assert.equal(visit.channel, 'tiktok');
    assert.equal(visit.click_type, 'ttclid');
    const row = db.prepare('SELECT * FROM tracking_pixel_events WHERE checkout_token = ?').get('tok-tt');
    assert.equal(row.aux_click_type, 'ttclid');
    assert.equal(row.aux_click_id, 'TTCLID_1');
    assert.equal(row.click_id, 'GCLID_OLD', 'the Google click is kept for the Google upload');
  });

  it('ignores unknown aux click types', () => {
    const db = tempDb();
    pixelPost(db, { event: 'checkout_started', checkout_token: 'tok-bad', client_id: 'c-bad', aux_click_type: 'evil', aux_click_id: 'x', aux_fresh: 1 });
    const row = db.prepare('SELECT * FROM tracking_pixel_events WHERE checkout_token = ?').get('tok-bad');
    assert.equal(row.aux_click_type, '');
  });
});

// ── 3. US opt-out of sale (GPC) ──────────────────────────────────────────────

describe('GPC / opt-out of sale', () => {
  it('pixel reads saleOfDataAllowed and denies ad data when opted out', () => {
    assert.match(PIXEL_TEMPLATE_TEXT, /saleOfDataAllowed/);
    assert.match(PIXEL_TEMPLATE_TEXT, /_consentState\.sale === '0'\) return \{ ad_user_data: 'DENIED'/);
    assert.match(PIXEL_TEMPLATE_TEXT, /consent_sale_of_data/);
  });
  it('stores the opt-out on the pixel row and in order signals', () => {
    const db = tempDb();
    pixelPost(db, { event: 'checkout_completed', checkout_token: 'tok-gpc', order_id: '777', client_id: 'c-gpc', consent_sale_of_data: '0', consent_ad_user_data: 'DENIED' });
    const row = db.prepare('SELECT * FROM tracking_pixel_events WHERE checkout_token = ?').get('tok-gpc');
    assert.equal(row.consent_sale_of_data, '0');
    assert.equal(orderSignals({}, row).sale_of_data, 'opted_out');
  });
});

// ── 4. Theme snippet ─────────────────────────────────────────────────────────

describe('theme snippet', () => {
  it('writes the _moar_aux cart attribute', () => {
    const src = fs.readFileSync(new URL('../docs/theme/moar-click-capture.liquid', import.meta.url), 'utf8');
    assert.match(src, /_moar_aux/);
    assert.match(src, /ttclid/);
    assert.match(src, /msclkid/);
  });
});

// ── 5. Survey ────────────────────────────────────────────────────────────────

describe('post-purchase survey', () => {
  it('signature matches what Liquid hmac_sha256 produces and rejects tampering', () => {
    const secret = 'abc123';
    const expected = createHmac('sha256', secret).update('adler-bay:5551234').digest('hex');
    assert.equal(surveySignature(secret, 'adler-bay', '5551234'), expected);
    assert.ok(verifySurveySignature(secret, 'adler-bay', '5551234', expected));
    assert.ok(!verifySurveySignature(secret, 'adler-bay', '5551235', expected));
    assert.ok(!verifySurveySignature(secret, 'adler-house', '5551234', expected));
    assert.ok(!verifySurveySignature(secret, 'adler-bay', '5551234', 'short'));
    const liquid = surveyLiquidSnippet(secret, 'adler-bay');
    assert.match(liquid, /hmac_sha256: 'abc123'/);
    assert.match(liquid, /'adler-bay:' \| append: moar_order_id/);
  });

  it('report counts answers and recovered direct orders', () => {
    const db = tempDb();
    const ts = Date.now() - DAY;
    const ins = db.prepare(`INSERT INTO tracking_order_attribution (store_slug, order_id, order_ts, value, last_click_channel, last_paid_channel)
      VALUES (?, ?, ?, 40, ?, ?)`);
    ins.run(STORE.slug, '1', ts, 'direct', 'direct');
    ins.run(STORE.slug, '2', ts, 'meta', 'meta');
    ins.run(STORE.slug, '3', ts, 'organic', 'organic');
    saveSurveyResponse(db, STORE.slug, '1', { answer: 'tiktok' });
    saveSurveyResponse(db, STORE.slug, '2', { answer: 'meta' });
    assert.equal(saveSurveyResponse(db, STORE.slug, '3', { answer: 'nope' }), null);
    const r = surveyReport(db, STORE.slug, ts - DAY);
    assert.equal(r.orders, 3);
    assert.equal(r.answered, 2);
    assert.equal(r.answers.tiktok, 1);
    assert.equal(r.recovered, 1);
    assert.equal(r.recovered_direct, 1);
    assert.equal(r.agreement_pct, 100);
  });

  it('public page: 404 until enabled, then page + answer through the real app', async () => {
    const { createApp } = await import('../server/app.js');
    const db = tempDb();
    const app = createApp(db);
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const { secret } = getSurveyConfig(db, 'adler-bay');
      const sig = surveySignature(secret, 'adler-bay', '9001');
      const url = `${base}/survey/adler-bay/9001/${sig}`;
      assert.equal((await fetch(url)).status, 404, 'off by default');

      const put = await fetch(`${base}/api/tracking/survey/adler-bay`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }) });
      assert.equal(put.status, 200);

      const page = await fetch(url);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /How did you hear about/);
      assert.equal((await fetch(`${base}/survey/adler-bay/9002/${sig}`)).status, 404, 'signature is per order');

      const post = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ answer: 'friend', detail: 'my sister' }) });
      assert.equal(post.status, 200);
      const row = db.prepare('SELECT * FROM tracking_survey_responses WHERE store_slug = ? AND order_id = ?').get('adler-bay', '9001');
      assert.equal(row.answer, 'friend');
      assert.equal(row.channel, 'word_of_mouth');

      const admin = await (await fetch(`${base}/api/tracking/survey/adler-bay`)).json();
      assert.equal(admin.enabled, true);
      assert.match(admin.liquid, /hmac_sha256/);

      const link = await (await fetch(`${base}/api/tracking/survey/adler-bay/link?order_id=9001`)).json();
      assert.ok(link.link.endsWith(`/survey/adler-bay/9001/${sig}`));

      const diag = await fetch(`${base}/api/tracking/diagnostics/adler-bay?days=7`);
      assert.equal(diag.status, 200);
      const d = await diag.json();
      assert.equal(d.survey.enabled, true);
      assert.ok(Array.isArray(d.alerts));
    } finally {
      server.close();
    }
  });
});

// ── 6. Diagnostics ───────────────────────────────────────────────────────────

describe('health diagnostics', () => {
  it('summarizes source, match rule, install coverage and consent', () => {
    const rows = [
      { value: 10, last_paid_channel: 'google', rule: 'click_id', signals_json: JSON.stringify({ snippet: 1, pixel: 1, consent: 'granted' }) },
      { value: 20, last_paid_channel: 'direct', rule: 'direct', signals_json: JSON.stringify({ snippet: 0, pixel: 1, consent: 'denied' }) },
      { value: 30, last_paid_channel: 'tiktok', rule: 'click_id', signals_json: '' },
      { value: 40, last_paid_channel: 'email', rule: 'utm', signals_json: JSON.stringify({ snippet: 1, pixel: 0, consent: 'unknown', sale_of_data: 'opted_out' }) },
    ];
    const s = summarizeOrders(rows);
    assert.equal(s.orders, 4);
    assert.equal(s.revenue, 100);
    assert.equal(s.paid.orders, 2);
    assert.equal(s.direct.share_pct, 25);
    assert.equal(s.attributed_pct, 75);
    assert.equal(s.by_rule.click_id, 2);
    assert.equal(s.install.measured, 3);
    assert.equal(s.install.snippet_pct, 66.7);
    assert.equal(s.consent.denied, 1);
    assert.equal(s.consent.sale_opted_out, 1);
  });

  it('alerts when the snippet is missing and direct is high', () => {
    const rows = Array.from({ length: 12 }, () => ({ value: 1, last_paid_channel: 'direct', rule: 'direct', signals_json: JSON.stringify({ snippet: 0, pixel: 1, consent: 'unknown' }) }));
    const d = { orders_summary: summarizeOrders(rows), capture: null, meta_check: null, survey: { enabled: true } };
    const codes = diagnosticsAlerts(d).map((a) => a.code);
    assert.ok(codes.includes('snippet_missing'));
    assert.ok(codes.includes('direct_high'));
    assert.ok(!codes.includes('pixel_missing'));
  });

  it('attributeAndStore saves signals; diagnostics reads them and Meta-reported data', () => {
    const db = tempDb();
    const now = Date.now();
    for (let i = 0; i < 3; i++) {
      attributeAndStore(db, STORE, {
        id: `gid://shopify/Order/${100 + i}`, name: `#${100 + i}`, processedAt: new Date(now - DAY).toISOString(),
        customAttributes: i === 0 ? [] : [{ key: '_moar_vid', value: 'v' }], customer: null,
      });
    }
    const sig = JSON.parse(db.prepare("SELECT signals_json FROM tracking_order_attribution WHERE order_id = '101'").get().signals_json);
    assert.equal(sig.snippet, 1);
    db.prepare(`INSERT INTO metrics_meta_spend_daily (store_slug, date, spend, reported_purchases, reported_value_store)
      VALUES (?, ?, 10, 4, 200)`).run(STORE.slug, new Date(now - DAY).toISOString().slice(0, 10));
    const d = trackingDiagnostics(db, STORE, { days: 7, nowMs: now });
    assert.equal(d.orders_summary.orders, 3);
    assert.equal(d.orders_summary.install.snippet_pct, 66.7);
    assert.equal(d.meta_check.reported_purchases, 4);
    assert.equal(d.meta_check.server_orders, 0);
  });
});

// ── 7. Meta-reported purchases ───────────────────────────────────────────────

describe('metaReportedPurchases', () => {
  it('uses one purchase type so nothing is double counted', () => {
    const row = {
      actions: [{ action_type: 'offsite_conversion.fb_pixel_purchase', value: '5' }, { action_type: 'omni_purchase', value: '6' }],
      action_values: [{ action_type: 'omni_purchase', value: '312.456' }],
    };
    assert.deepEqual(metaReportedPurchases(row), { purchases: 6, value: 312.46 });
    assert.deepEqual(metaReportedPurchases({ actions: [{ action_type: 'link_click', value: '9' }] }), { purchases: 0, value: null });
    assert.deepEqual(metaReportedPurchases({}), { purchases: null, value: null });
  });
});
