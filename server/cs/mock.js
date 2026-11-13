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

// Same shape as the real Gmail adapter in gmail.js.
export function mockGmailAdapter(storeSlug) {
  const scenarios = loadScenarios().filter((s) => s.store_slug === storeSlug);
  return {
    mock: true,
    async listThreads() {
      return scenarios.map((s) => ({ id: s.thread.id }));
    },
    async getThread(threadId) {
      const scenario = scenarios.find((s) => s.thread.id === threadId);
      if (!scenario) return null;
      return {
        id: scenario.thread.id,
        messages: scenario.thread.messages.map((m) => ({
          id: m.id,
          threadId: scenario.thread.id,
          from: m.from,
          subject: m.subject,
          date: m.date,
          headers: m.headers || {},
          bodyText: m.body,
        })),
      };
    },
    async send() {
      throw new Error('Mock Gmail never sends. Record sent_mock instead.');
    },
  };
}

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
