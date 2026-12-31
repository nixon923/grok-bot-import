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
  // Demo-only extras (screenshots, local walkthroughs): never loaded by the test suite.
  if (process.env.SUPPORT_MOCK_DEMO === '1') {
    const demo = path.join(process.cwd(), 'test', 'fixtures', 'cs', 'demo.json');
    if (fs.existsSync(demo)) cache = [...cache, ...JSON.parse(fs.readFileSync(demo, 'utf8')).scenarios];
  }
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
    bodyHtml: m.html || '',
    attachments: (m.attachments || []).map((a, index) => ({ attachment_id: `mock-att-${index}`, size: 2048, ...a })),
  };
}

// A small placeholder picture for mock attachments (no network, no real customer data).
export function mockAttachmentBytes(filename = 'photo') {
  const label = String(filename).replace(/[<>&"]/g, '').slice(0, 40);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect width="480" height="360" fill="#2a2d33"/><rect x="150" y="70" width="180" height="200" rx="18" fill="#8d7a63"/><rect x="190" y="110" width="100" height="10" rx="5" fill="#b9a68e"/><path d="M215 200l50 40" stroke="#e5484d" stroke-width="8" stroke-linecap="round"/><text x="240" y="320" fill="#c7c9ce" font-family="sans-serif" font-size="18" text-anchor="middle">${label}</text></svg>`;
  return { bytes: Buffer.from(svg, 'utf8'), mime: 'image/svg+xml' };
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
    async searchThreads(query) {
      const q = String(query || '').toLowerCase().replace(/^from:/, '').trim();
      return scenarios.filter((s) => !q || s.thread.messages.some((m) => `${m.from} ${m.subject}`.toLowerCase().includes(q))).map((s) => ({ id: s.thread.id }));
    },
    async getMessage(messageId) {
      for (const scenario of scenarios) {
        const m = scenario.thread.messages.find((x) => x.id === messageId);
        if (m) return scenarioMessage(scenario, m);
      }
      return null;
    },
    async getAttachment(messageId, attachmentId) {
      const message = await this.getMessage(messageId);
      const att = message?.attachments?.find((a) => a.attachment_id === attachmentId);
      return mockAttachmentBytes(att?.filename).bytes;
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
  const suggest = (name) => {
    const want = String(name || '').trim().toLowerCase();
    const hit = want.includes(' ') ? scenarios.find((s) => s.name_match && String(s.name_match.name || '').toLowerCase() === want) : null;
    return hit ? { suggestion: { ...hit.name_match } } : {};
  };
  return async ({ orderNumber, trackingNumber, email, name, threadId }) => {
    const byThread = threadId ? scenarios.find((s) => s.thread.id === threadId) : null;
    if (byThread) return byThread.order ? { ...byThread.order } : { found: false, ...suggest(name) };
    const hit = scenarios.find((s) => {
      if (!s.order) return false;
      if (orderNumber && s.order.order_number === orderNumber) return true;
      if (trackingNumber && s.order.tracking?.number === trackingNumber) return true;
      if (email && s.thread.messages.some((m) => m.from.toLowerCase().includes(email))) return true;
      return false;
    });
    return hit ? { ...hit.order } : { found: false, ...suggest(name) };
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
