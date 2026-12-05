// R57 Step 6 tests: click-less orders — hashed_only_fallback.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildConversionPayload } from '../server/tracking/composio.js';

// Isolate from host env
process.env.COMPOSIO_TRANSPORT = 'rest';
delete process.env.COMPOSIO_API_KEY;

function makeRow(overrides = {}) {
  return {
    click_id_type: '',
    click_id: '',
    value: 100,
    currency: 'USD',
    conversion_time: '2026-12-03 10:00:00-08:00',
    order_id: '12345',
    user_data_hash_json: JSON.stringify({ email: 'abc123hash', phone: 'def456hash' }),
    consent_ad_user_data: 'GRANTED',
    consent_ad_personalization: 'UNSPECIFIED',
    cart_json: '',
    new_customer: null,
    ...overrides,
  };
}

function makeConfig(overrides = {}) {
  return {
    ads_customer_id: '5957841942',
    conversion_action_id: '123456789',
    store_currency: 'USD',
    ...overrides,
  };
}

// ── hashed-only payload: no gclid/gbraid/wbraid, has user_identifiers ──

test('hashed-only payload omits click IDs and includes user_identifiers', () => {
  const row = makeRow();
  const config = makeConfig();
  const payload = buildConversionPayload(row, config);
  const conv = payload.conversions[0];

  assert.equal(conv.gclid, undefined, 'no gclid');
  assert.equal(conv.gbraid, undefined, 'no gbraid');
  assert.equal(conv.wbraid, undefined, 'no wbraid');

  assert.ok(conv.user_identifiers, 'user_identifiers present');
  assert.equal(conv.user_identifiers.length, 2);
  assert.equal(conv.user_identifiers[0].hashed_email, 'abc123hash');
  assert.equal(conv.user_identifiers[1].hashed_phone_number, 'def456hash');
  assert.equal(conv.user_identifier_source, 'FIRST_PARTY');
});

// ── hashed-only with DENIED consent → no user_identifiers ──

test('hashed-only with DENIED consent omits user_identifiers', () => {
  const row = makeRow({ consent_ad_user_data: 'DENIED' });
  const config = makeConfig();
  const payload = buildConversionPayload(row, config);
  const conv = payload.conversions[0];

  assert.equal(conv.user_identifiers, undefined, 'no identifiers when DENIED');
});

// ── hashed-only with no hashes → empty payload (no identifiers) ──

test('hashed-only with empty hashes has no user_identifiers', () => {
  const row = makeRow({ user_data_hash_json: '{}' });
  const config = makeConfig();
  const payload = buildConversionPayload(row, config);
  const conv = payload.conversions[0];

  assert.equal(conv.user_identifiers, undefined, 'no identifiers with empty hashes');
});

// ── gclid still gets identifiers (existing behavior preserved) ──

test('gclid row still gets user_identifiers', () => {
  const row = makeRow({
    click_id_type: 'gclid',
    click_id: 'CjABC123def456789012345678901234',
  });
  const config = makeConfig();
  const payload = buildConversionPayload(row, config);
  const conv = payload.conversions[0];

  assert.equal(conv.gclid, 'CjABC123def456789012345678901234');
  assert.ok(conv.user_identifiers, 'identifiers present with gclid');
  assert.equal(conv.user_identifiers.length, 2);
});

// ── gbraid still does NOT get identifiers ──

test('gbraid row still omits user_identifiers', () => {
  const row = makeRow({
    click_id_type: 'gbraid',
    click_id: 'GbraidABC1234567890123456',
  });
  const config = makeConfig();
  const payload = buildConversionPayload(row, config);
  const conv = payload.conversions[0];

  assert.equal(conv.gbraid, 'GbraidABC1234567890123456');
  assert.equal(conv.user_identifiers, undefined, 'no identifiers for gbraid');
});

// ── email-only hash (no phone) works ──

test('email-only hash produces single identifier', () => {
  const row = makeRow({ user_data_hash_json: JSON.stringify({ email: 'emailhash' }) });
  const config = makeConfig();
  const payload = buildConversionPayload(row, config);
  const conv = payload.conversions[0];

  assert.equal(conv.user_identifiers.length, 1);
  assert.equal(conv.user_identifiers[0].hashed_email, 'emailhash');
});
