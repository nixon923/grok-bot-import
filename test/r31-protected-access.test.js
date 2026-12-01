import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  analyzeProtectedAccess,
  describeProtectedAccess,
  hasScope,
  parseGrantedScopes,
} from '../server/tracking/protectedAccess.js';

const scopesData = {
  currentAppInstallation: {
    accessScopes: [
      { handle: 'write_orders' },
      { handle: 'write_products' },
      { handle: 'read_analytics' },
    ],
  },
};

describe('hasScope / parseGrantedScopes', () => {
  it('treats write_orders as covering read_orders', () => {
    assert.equal(hasScope(['write_orders'], 'read_orders'), true);
    assert.equal(hasScope(['read_products'], 'read_orders'), false);
  });

  it('reads live installation scopes', () => {
    assert.deepEqual(parseGrantedScopes(scopesData), ['write_orders', 'write_products', 'read_analytics']);
  });
});

describe('analyzeProtectedAccess', () => {
  it('is ok when email and journey come back, even without a protected_customer_data scope name', () => {
    const analysis = analyzeProtectedAccess({
      data: {
        ...scopesData,
        orders: {
          nodes: [
            {
              email: 'hidden-in-tests@example.com',
              phone: null,
              customer: { email: 'hidden-in-tests@example.com', phone: null, firstName: 'A', lastName: 'B' },
              billingAddress: { address1: '1 Test St', zip: 'SW1A 1AA', city: 'London' },
              customerJourneySummary: { lastVisit: { landingPage: 'https://example.com/?gclid=x' }, firstVisit: null },
            },
          ],
        },
      },
      errors: [],
    });
    assert.equal(analysis.access_ok, true);
    assert.equal(analysis.email_visible, true);
    assert.equal(analysis.address_visible, true);
    assert.equal(analysis.journey_returned, true);
    assert.equal(analysis.has_read_customers, false);
    assert.equal(describeProtectedAccess(analysis).state, 'ok');
    assert.match(describeProtectedAccess(analysis).detail, /Customer data is available/);
  });

  it('is ok when fields are empty but Shopify did not redact them', () => {
    const analysis = analyzeProtectedAccess({
      data: {
        ...scopesData,
        orders: { nodes: [{ email: null, phone: null, customer: null, billingAddress: null, customerJourneySummary: { lastVisit: null, firstVisit: null } }] },
      },
      errors: [],
    });
    assert.equal(analysis.access_ok, true);
    assert.equal(analysis.email_visible, false);
    assert.equal(analysis.journey_returned, true);
    assert.equal(describeProtectedAccess(analysis).state, 'ok');
  });

  it('is not ok when Shopify redacts email and phone', () => {
    const analysis = analyzeProtectedAccess({
      data: {
        ...scopesData,
        orders: { nodes: [{ email: null, phone: null, customer: { email: null, phone: null }, billingAddress: null, customerJourneySummary: null }] },
      },
      errors: [
        { message: 'This app is not approved to use the email field. See https://partners.shopify.com/123/apps/456/customer_data', path: ['orders', 'nodes', 0, 'email'] },
        { message: 'This app is not approved to use the phone field.', path: ['orders', 'nodes', 0, 'phone'] },
      ],
    });
    assert.equal(analysis.access_ok, false);
    assert.equal(analysis.email_redacted, true);
    assert.equal(analysis.phone_redacted, true);
    assert.equal(describeProtectedAccess(analysis).state, 'warn');
  });

  it('flags a missing read_customers approval when Shopify asks for that scope', () => {
    const analysis = analyzeProtectedAccess({
      data: { ...scopesData, orders: { nodes: [] } },
      errors: [{ message: "This action requires merchant approval for read_customers scope", path: ['orders', 'nodes', 0, 'customer'] }],
    });
    assert.equal(analysis.access_ok, false);
    assert.equal(analysis.needs_read_customers, true);
    assert.match(describeProtectedAccess(analysis).detail, /read_customers/);
    assert.match(describeProtectedAccess(analysis).detail, /Versions/);
  });

  it('does not treat a fake protected_customer_data scope name as required', () => {
    const analysis = analyzeProtectedAccess({
      data: {
        currentAppInstallation: { accessScopes: [{ handle: 'write_orders' }] },
        orders: { nodes: [{ email: 'a@b.c', customerJourneySummary: { lastVisit: null } }] },
      },
      errors: [],
    }, { fallbackScopes: 'write_orders' });
    assert.equal(analysis.access_ok, true);
    assert.equal(analysis.granted.includes('read_customer_data_access'), false);
  });
});
