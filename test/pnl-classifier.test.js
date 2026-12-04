import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyOrder } from '../server/pnl/shopify.js';

function makeOrder(lastVisit, firstVisit) {
  return {
    customerJourneySummary: {
      lastVisit: lastVisit ?? null,
      firstVisit: firstVisit ?? null,
    },
  };
}

function utmVisit(source, medium = '') {
  return { utmParameters: { source, medium }, landingPage: '', referrerUrl: '' };
}

function referrerVisit(referrerUrl) {
  return { utmParameters: {}, landingPage: '', referrerUrl };
}

function landingVisit(landingPage) {
  return { utmParameters: {}, landingPage, referrerUrl: '' };
}

// ── Google signals ────────────────────────────────────────────────────────────

test('utm_source google → google', () => {
  const order = makeOrder(utmVisit('google'));
  assert.equal(classifyOrder(order), 'google');
});

test('utm_source cpc → google', () => {
  const order = makeOrder(utmVisit('cpc'));
  assert.equal(classifyOrder(order), 'google');
});

test('utm_medium cpc → google', () => {
  const order = makeOrder({ utmParameters: { source: '', medium: 'cpc' }, landingPage: '', referrerUrl: '' });
  assert.equal(classifyOrder(order), 'google');
});

test('gclid in landing page URL → google', () => {
  const order = makeOrder(landingVisit('/products/item?gclid=abc123'));
  assert.equal(classifyOrder(order), 'google');
});

test('gclid in referrer URL → google', () => {
  const order = makeOrder(referrerVisit('https://google.com?gclid=abc'));
  assert.equal(classifyOrder(order), 'google');
});

// ── Meta signals ──────────────────────────────────────────────────────────────

test('utm_source facebook → meta', () => {
  const order = makeOrder(utmVisit('facebook'));
  assert.equal(classifyOrder(order), 'meta');
});

test('utm_source instagram → meta', () => {
  const order = makeOrder(utmVisit('instagram'));
  assert.equal(classifyOrder(order), 'meta');
});

test('utm_source ig → meta', () => {
  const order = makeOrder(utmVisit('ig'));
  assert.equal(classifyOrder(order), 'meta');
});

test('utm_source fb → meta', () => {
  const order = makeOrder(utmVisit('fb'));
  assert.equal(classifyOrder(order), 'meta');
});

test('fbclid in landing page URL → meta', () => {
  const order = makeOrder(landingVisit('/products/item?fbclid=xyz'));
  assert.equal(classifyOrder(order), 'meta');
});

test('referrer facebook.com → meta', () => {
  const order = makeOrder(referrerVisit('https://facebook.com/ads'));
  assert.equal(classifyOrder(order), 'meta');
});

test('referrer l.facebook.com → meta', () => {
  const order = makeOrder(referrerVisit('https://l.facebook.com/l.php?u=...'));
  assert.equal(classifyOrder(order), 'meta');
});

test('referrer instagram.com → meta', () => {
  const order = makeOrder(referrerVisit('https://instagram.com/stories'));
  assert.equal(classifyOrder(order), 'meta');
});

// ── Google wins tie (gclid + fbclid) ─────────────────────────────────────────

test('gclid wins over fbclid on the same landing page', () => {
  const order = makeOrder(landingVisit('/product?gclid=abc&fbclid=xyz'));
  assert.equal(classifyOrder(order), 'google');
});

// ── Fallback to firstVisit when lastVisit is direct ──────────────────────────

test('direct lastVisit → firstVisit used for classification', () => {
  const last = { utmParameters: { source: 'direct', medium: '' }, landingPage: '', referrerUrl: '' };
  const first = utmVisit('facebook');
  const order = makeOrder(last, first);
  assert.equal(classifyOrder(order), 'meta');
});

test('null lastVisit → firstVisit used', () => {
  const order = makeOrder(null, utmVisit('google'));
  assert.equal(classifyOrder(order), 'google');
});

test('empty source lastVisit falls back to firstVisit', () => {
  const last = { utmParameters: { source: '', medium: '' }, landingPage: '', referrerUrl: '' };
  const first = utmVisit('instagram');
  const order = makeOrder(last, first);
  assert.equal(classifyOrder(order), 'meta');
});

// ── Other / organic ───────────────────────────────────────────────────────────

test('no journey → other', () => {
  const order = { customerJourneySummary: null };
  assert.equal(classifyOrder(order), 'other');
});

test('missing customerJourneySummary → other', () => {
  const order = {};
  assert.equal(classifyOrder(order), 'other');
});

test('organic visit (no UTM, no known referrer) → other', () => {
  const order = makeOrder({ utmParameters: {}, landingPage: '/collections/all', referrerUrl: '' });
  assert.equal(classifyOrder(order), 'other');
});

test('utm_source email → other', () => {
  const order = makeOrder(utmVisit('email', 'email'));
  assert.equal(classifyOrder(order), 'other');
});

test('both firstVisit and lastVisit null → other', () => {
  const order = makeOrder(null, null);
  assert.equal(classifyOrder(order), 'other');
});
