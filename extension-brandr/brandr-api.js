// Content-script side of the BRANDR connection. Every network call to the hub or
// the local app goes through the background worker (it holds the host permissions
// and the token; the token never touches the page).
(function (global) {
  function send(message) {
    return new Promise((resolve) => {
      try {
        if (!chrome?.runtime?.sendMessage) {
          resolve({ ok: false, status: 0, error: 'Extension runtime unavailable' });
          return;
        }
        chrome.runtime.sendMessage(message, (res) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, status: 0, error: 'Extension connection lost — reload the page.' });
            return;
          }
          resolve(res || { ok: false, status: 0, error: 'No response' });
        });
      } catch (e) {
        resolve({ ok: false, status: 0, error: String(e?.message || e) });
      }
    });
  }

  function asResponse(r) {
    return {
      ok: !!r?.ok,
      status: r?.status || 0,
      error: r?.error || '',
      json: async () => r?.data ?? {}
    };
  }

  let modeCache = null;
  function getMode() {
    if (modeCache) return Promise.resolve(modeCache);
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(['importMode'], (r) => {
          modeCache = r?.importMode === 'local' ? 'local' : 'hub';
          resolve(modeCache);
        });
      } catch (_) {
        resolve('hub');
      }
    });
  }
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.importMode) {
        modeCache = changes.importMode.newValue === 'local' ? 'local' : 'hub';
      }
    });
  } catch (_) {}

  /** Call the original local app (Local mode only). Resolves a fetch-like response; never throws. */
  async function localFetch(path, init) {
    if ((await getMode()) !== 'local') return asResponse({ ok: false, status: 0, error: 'hub mode' });
    const i = init || {};
    return asResponse(await send({ type: 'BRANDR_FETCH', target: 'local', path, method: i.method || 'GET', body: i.body, timeoutMs: i.timeoutMs }));
  }

  /** Call the hub (Hub mode only). */
  async function hubFetch(path, init) {
    if ((await getMode()) !== 'hub') return asResponse({ ok: false, status: 0, error: 'local mode' });
    const i = init || {};
    return asResponse(await send({ type: 'BRANDR_FETCH', target: 'hub', path, method: i.method || 'GET', body: i.body, timeoutMs: i.timeoutMs }));
  }

  async function setMode(mode) {
    modeCache = mode === 'local' ? 'local' : 'hub';
    try { await chrome.storage.local.set({ importMode: modeCache }); } catch (_) {}
    return modeCache;
  }

  global.BrandrApi = { getMode, setMode, localFetch, hubFetch, send };
})(typeof globalThis !== 'undefined' ? globalThis : window);
