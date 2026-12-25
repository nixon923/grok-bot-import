/**
 * R114 — tracking signal fixes: the summary counts stored email / phone hashes (keys
 * `email` / `phone`), and cart_data uses the Labelizer's Merchant Center ID and the
 * store's market as feed country when the tracking config has none.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ensureTrackingSchema } from '../server/tracking/schema.js';
import { effectiveMerchant } from '../server/tracking/queue.js';
import { trackingSummary } from '../server/tracking/summary.js';
import { buildConversionPayload } from '../server/tracking/composio.js';

process.env.NODE_ENV = 'test';

function makeDb({ merchant = '', labelMerchant = '', market = 'UK', feed = '' } = {}) {
  const db = new DatabaseSync(':memory:');
  ensureTrackingSchema(db);
  db.exec(`CREATE TABLE IF NOT EXISTS stores (slug TEXT PRIMARY KEY, name TEXT, market TEXT, currency TEXT);
           CREATE TABLE IF NOT EXISTS label_settings (store TEXT PRIMARY KEY, merchant_id TEXT);`);
  db.prepare("INSERT INTO stores VALUES ('adler-bay', 'Adler Bay', ?, 'GBP')").run(market);
  if (labelMerchant) db.prepare("INSERT INTO label_settings VALUES ('adler-bay', ?)").run(labelMerchant);
  const now = new Date().toISOString();
  db.prepare(`INSERT OR REPLACE INTO tracking_config (store_slug, enabled, live, kill_switch, ads_customer_id, conversion_action_id,
    merchant_id, feed_country_code, send_cart_data, created_at, updated_at)
    VALUES ('adler-bay', 1, 1, 0, '123', 'ca', ?, ?, 1, ?, ?)`).run(merchant, feed, now, now);
  return db;
}

function addRow(db, hashes) {
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO tracking_upload_queue (store_slug, order_id, order_name, event_type, click_id, click_id_type,
    conversion_time, value, currency, status, user_data_hash_json, consent_ad_user_data, consent_ad_personalization,
    cart_json, created_at, updated_at)
    VALUES ('adler-bay', ?, '#1', 'conversion', '', '', '2026-12-20 10:00:00+00:00', 50, 'GBP', 'accepted', ?, 'GRANTED',
    'GRANTED', '', ?, ?)`).run(String(Math.random()), JSON.stringify(hashes), now, now);
}

describe('R114 tracking signals', () => {
  it('summary counts orders whose stored hashes carry email or phone', () => {
    const db = makeDb();
    addRow(db, { email: 'a'.repeat(64) });
    addRow(db, { phone: 'b'.repeat(64) });
    addRow(db, { country: 'GB' });
    addRow(db, {});
    const s = trackingSummary(db, 'adler-bay');
    assert.equal(s.google.orders, 4);
    assert.equal(s.google.with_email_or_phone_pct, 50);
  });

  it('falls back to the Labelizer Merchant Center ID and the market country (UK → GB)', () => {
    const db = makeDb({ labelMerchant: '987654' });
    assert.deepEqual(effectiveMerchant(db, 'adler-bay', { merchant_id: '' }),
      { merchant_id: '987654', feed_country_code: 'GB', source: 'labelizer' });
    const s = trackingSummary(db, 'adler-bay');
    assert.equal(s.google.merchant_center, true);
    assert.ok(!s.fixes.some((f) => /Merchant Center/.test(f)));
  });

  it('own tracking settings win', () => {
    const db = makeDb({ merchant: '111', labelMerchant: '987654', feed: 'IE' });
    const m = effectiveMerchant(db, 'adler-bay', { merchant_id: '111', feed_country_code: 'IE' });
    assert.deepEqual(m, { merchant_id: '111', feed_country_code: 'IE', source: 'tracking' });
  });

  it('cart_data product ids use the GB feed for a UK store', () => {
    const db = makeDb({ labelMerchant: '987654' });
    const m = effectiveMerchant(db, 'adler-bay', {});
    const row = { click_id: 'g1', click_id_type: 'gclid', value: 60, currency: 'GBP', order_id: '1',
      conversion_time: 't', user_data_hash_json: '{}', consent_ad_user_data: 'GRANTED',
      consent_ad_personalization: 'GRANTED', cart_json: JSON.stringify([{ product_id: '5', variant_id: '6', quantity: 1, unit_price: 50 }]) };
    const p = buildConversionPayload(row, { ads_customer_id: '1', conversion_action_id: '2', send_cart_data: 1, ...m });
    assert.equal(p.conversions[0].cart_data.items[0].product_id, 'shopify_GB_5_6');
    assert.equal(p.conversions[0].cart_data.merchant_id, 987654);
  });
});
