/**
 * Paid API guard — blocks fetch to Gemini, Vertex, Claude, Kie, and Shopify hosts
 * unless ALLOW_PAID_TESTS=1 is set.
 *
 * Loaded via `node --test --import ./test/paid-guard.js`.
 */

if (process.env.ALLOW_PAID_TESTS === '1') {
  // Allow all calls
} else {
  const BLOCKED_HOSTS = [
    'generativelanguage.googleapis.com',
    'aiplatform.googleapis.com',
    'us-central1-aiplatform.googleapis.com',
    'kie.ai',
    'api.kie.ai',
    'myshopify.com',
    'shopify.com',
    'api.anthropic.com',
  ];

  const originalFetch = globalThis.fetch;

  globalThis.fetch = function paidGuardFetch(input, init) {
    const url = typeof input === 'string' ? input : input?.url || String(input);
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      if (BLOCKED_HOSTS.some((b) => host === b || host.endsWith(`.${b}`))) {
        throw new Error(
          `[paid-guard] Blocked fetch to ${host} — set ALLOW_PAID_TESTS=1 to allow paid API calls in tests`
        );
      }
    } catch (e) {
      if (e.message.startsWith('[paid-guard]')) throw e;
      // Not a valid URL (relative path etc.) — allow
    }
    return originalFetch.call(this, input, init);
  };
}
