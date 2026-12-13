// Fixture-backed Gmail, Shopify and Vertex for SUPPORT_MOCK=1. No network, ever.
import fs from 'node:fs';
import path from 'node:path';

export function supportMockEnabled() {
  return process.env.SUPPORT_MOCK === '1' || process.env.NODE_ENV === 'test';
}

let cache = null;

export function loadScenarios() {
  if (cache) return cache;
  const file = path.join(process.cwd(), 'test', 'fixtures', 'cs', 'threads.json');
  cache = JSON.parse(fs.readFileSync(file, 'utf8')).scenarios;
  return cache;
}

function scenarioMessage(scenario, m) {
  return {
    id: m.id,
    threadId: scenario.thread.id,
    from: m.from,
    to: m.to || '',
    subject: m.subject,
    date: m.date,
    headers: { ...(m.to ? { To: m.to } : {}), ...(m.headers || {}) },
    labelIds: m.labelIds || [],
    bodyText: m.body,
  };
}

// Same shape as the real Gmail adapter in gmail.js. One adapter can serve every
// store that shares a mailbox: pass a slug or a list of slugs.
export function mockGmailAdapter(storeSlugs) {
  const slugs = Array.isArray(storeSlugs) ? storeSlugs : [storeSlugs];
  const scenarios = loadScenarios().filter((s) => slugs.includes(s.store_slug));
  return {
    mock: true,
    async listThreads() {
      return scenarios.map((s) => ({ id: s.thread.id }));
    },
    async getThread(threadId) {
      const scenario = scenarios.find((s) => s.thread.id === threadId);
      if (!scenario) return null;
      return { id: scenario.thread.id, messages: scenario.thread.messages.map((m) => scenarioMessage(scenario, m)) };
    },
    async send() {
      throw new Error('Mock Gmail never sends. Record sent_mock instead.');
    },
  };
}

export const mockMailboxAdapter = mockGmailAdapter;

// Same shape as the real order lookup in cs/shopify.js.
export function mockOrderLookup(storeSlug) {
  const scenarios = loadScenarios().filter((s) => s.store_slug === storeSlug);
  return async ({ orderNumber, trackingNumber, email, threadId }) => {
    const byThread = threadId ? scenarios.find((s) => s.thread.id === threadId) : null;
    if (byThread) return byThread.order ? { ...byThread.order } : { found: false };
    const hit = scenarios.find((s) => {
      if (!s.order) return false;
      if (orderNumber && s.order.order_number === orderNumber) return true;
      if (trackingNumber && s.order.tracking?.number === trackingNumber) return true;
      if (email && s.thread.messages.some((m) => m.from.toLowerCase().includes(email))) return true;
      return false;
    });
    return hit ? { ...hit.order } : { found: false };
  };
}

// Fixture orders for the context sidebar: the ticket's own order plus a short history.
export function mockCustomerOrders(storeSlug, email) {
  const target = String(email || '').toLowerCase();
  if (!target) return [];
  return loadScenarios()
    .filter((s) => s.store_slug === storeSlug && s.order?.found && s.thread.messages.some((m) => m.from.toLowerCase().includes(target)))
    .map((s) => ({
      name: s.order.order_number,
      createdAt: s.order.created_at,
      total: s.order.paid_total,
      currency: s.order.currency,
      financialStatus: s.order.financial_status,
      fulfillmentStatus: s.order.fulfillment_status,
    }))
    .slice(0, 5);
}
