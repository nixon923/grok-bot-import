// Shared BRANDR connection settings (background, popup/options, content scripts).
(function (global) {
  const DEFAULTS = {
    importMode: 'hub',
    hubBaseUrl: 'https://moarbrands.com',
    localBaseUrl: 'http://localhost:3002',
    localAgentUrl: 'http://localhost:5174/agent'
  };

  function cleanBase(value, fallback) {
    const text = String(value || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s/]+/i.test(text)) return fallback;
    return text;
  }

  function normalize(stored) {
    const s = stored || {};
    return {
      mode: s.importMode === 'local' ? 'local' : 'hub',
      hubBaseUrl: cleanBase(s.hubBaseUrl, DEFAULTS.hubBaseUrl),
      localBaseUrl: cleanBase(s.localBaseUrl, DEFAULTS.localBaseUrl),
      localAgentUrl: cleanBase(s.localAgentUrl, DEFAULTS.localAgentUrl),
      token: String(s.pluginToken || '').trim()
    };
  }

  const KEYS = ['importMode', 'hubBaseUrl', 'localBaseUrl', 'localAgentUrl', 'pluginToken'];

  function read() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(KEYS, (stored) => resolve(normalize(stored)));
      } catch (_) {
        resolve(normalize({}));
      }
    });
  }

  global.BrandrConfig = { DEFAULTS, KEYS, normalize, read, cleanBase };
})(typeof globalThis !== 'undefined' ? globalThis : self);
