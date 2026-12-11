document.addEventListener('DOMContentLoaded', function () {
  const C = globalThis.BrandrConfig;
  const $ = (id) => document.getElementById(id);
  const storeSelect = $('store-select');
  const statusEl = $('status');
  const healthDot = $('health-dot');
  const tokenInput = $('plugin-token');
  const hubUrl = $('hub-url');
  const localUrl = $('local-url');
  const openLink = $('open-link');
  let cfg = C.normalize({});

  if (location.search.includes('page') || window.innerWidth > 420) document.body.classList.add('is-page');

  // Background worker owns the network calls (same code path as the panel).
  function api(target, path) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'BRANDR_FETCH', target, path, method: 'GET', timeoutMs: 8000 }, (res) => {
        if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
        else resolve(res || { ok: false, error: 'No response' });
      });
    });
  }

  function setStatus(ok, text) {
    healthDot.className = 'dot ' + (ok === null ? '' : ok ? 'ok' : 'err');
    statusEl.textContent = text;
  }

  function renderMode() {
    document.querySelectorAll('#mode-seg button').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.mode === cfg.mode);
    });
    $('hub-card').hidden = cfg.mode !== 'hub';
    $('local-card').hidden = cfg.mode !== 'local';
    if (cfg.mode === 'hub') {
      openLink.href = cfg.hubBaseUrl;
      openLink.textContent = 'Open hub →';
    } else {
      openLink.href = cfg.localAgentUrl;
      openLink.textContent = 'Open local agent →';
    }
  }

  async function load() {
    cfg = await C.read();
    tokenInput.value = cfg.token;
    hubUrl.value = cfg.hubBaseUrl;
    localUrl.value = cfg.localBaseUrl;
    renderMode();
    await refresh();
  }

  function fillStores(stores, savedId) {
    storeSelect.replaceChildren();
    if (!stores.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No stores';
      storeSelect.appendChild(opt);
      storeSelect.disabled = true;
      return;
    }
    stores.forEach((s) => {
      const opt = document.createElement('option');
      opt.value = String(s.id);
      opt.textContent = s.name || s.id;
      storeSelect.appendChild(opt);
    });
    const has = stores.some((s) => String(s.id) === savedId);
    storeSelect.value = has ? savedId : String(stores[0].id);
    storeSelect.disabled = false;
    chrome.storage.local.set({ storeId: storeSelect.value });
  }

  async function refresh() {
    setStatus(null, 'Checking…');
    const { storeId = '' } = await chrome.storage.local.get(['storeId']);
    if (cfg.mode === 'hub') {
      if (!cfg.token) {
        setStatus(false, 'Add your plugin token above, then Save & test.');
        fillStores([], storeId);
        return;
      }
      const r = await api('hub', '/plugin/v1/stores');
      if (!r.ok) {
        setStatus(false, r.error || 'Hub check failed');
        fillStores([], storeId);
        return;
      }
      const stores = (r.data?.stores || []).map((s) => ({ id: s.slug, name: s.name || s.slug }));
      chrome.storage.local.set({ storesCacheHub: stores });
      fillStores(stores, String(storeId));
      setStatus(true, `Connected to ${cfg.hubBaseUrl} · ${stores.length} store${stores.length === 1 ? '' : 's'}`);
    } else {
      const health = await api('local', '/api/health');
      if (!health.ok) {
        setStatus(false, health.error || `Local app not reachable at ${cfg.localBaseUrl} — is it running?`);
        const { storesCache = [] } = await chrome.storage.local.get(['storesCache']);
        fillStores(Array.isArray(storesCache) ? storesCache : [], String(storeId));
        storeSelect.disabled = true;
        return;
      }
      const r = await api('local', '/api/stores');
      const stores = r.ok && Array.isArray(r.data) ? r.data : [];
      if (stores.length) chrome.storage.local.set({ storesCache: stores });
      fillStores(stores, String(storeId));
      setStatus(true, `Connected to local app at ${cfg.localBaseUrl}`);
    }
  }

  // Custom URLs outside the built-in host list need a one-time permission.
  async function ensureOrigin(url) {
    try {
      const origin = new URL(url).origin + '/*';
      const has = await chrome.permissions.contains({ origins: [origin] });
      if (has) return true;
      return await chrome.permissions.request({ origins: [origin] });
    } catch (_) {
      return false;
    }
  }

  document.querySelectorAll('#mode-seg button').forEach((b) => {
    b.addEventListener('click', async () => {
      cfg.mode = b.dataset.mode === 'local' ? 'local' : 'hub';
      await chrome.storage.local.set({ importMode: cfg.mode });
      renderMode();
      await refresh();
    });
  });

  $('save').addEventListener('click', async () => {
    const nextHub = C.cleanBase(hubUrl.value, C.DEFAULTS.hubBaseUrl);
    const nextLocal = C.cleanBase(localUrl.value, C.DEFAULTS.localBaseUrl);
    const target = cfg.mode === 'hub' ? nextHub : nextLocal;
    const granted = await ensureOrigin(target);
    const newToken = tokenInput.value.trim();
    await chrome.storage.local.set({
      pluginToken: newToken,
      // Write the mode-specific key too so an older saved token can't override this one.
      [cfg.mode === 'local' ? 'localPluginToken' : 'hubPluginToken']: newToken,
      hubBaseUrl: nextHub,
      localBaseUrl: nextLocal
    });
    cfg = await C.read();
    hubUrl.value = cfg.hubBaseUrl;
    localUrl.value = cfg.localBaseUrl;
    renderMode();
    if (!granted) {
      setStatus(false, `Chrome did not allow access to ${target}.`);
      return;
    }
    await refresh();
  });

  storeSelect.addEventListener('change', () => {
    if (storeSelect.value) chrome.storage.local.set({ storeId: storeSelect.value });
  });

  void load();
});
