document.addEventListener('DOMContentLoaded', function () {
  const storeSelect = document.getElementById('store-select');
  const statusEl = document.getElementById('status');
  const healthDot = document.getElementById('health-dot');
  const destination = document.getElementById('destination');
  const tokenInput = document.getElementById('plugin-token');

  function hostFor(which) {
    return which === 'moar' ? 'https://moarbrands.com' : 'http://localhost:3002';
  }

  chrome.storage.local.get(['importDestination', 'pluginToken'], (stored) => {
    destination.value = stored?.importDestination === 'moar' ? 'moar' : 'local';
    tokenInput.value = stored?.pluginToken || '';
  });
  destination.addEventListener('change', () => {
    chrome.storage.local.set({ importDestination: destination.value });
    loadStores();
  });
  tokenInput.addEventListener('change', () => {
    chrome.storage.local.set({ pluginToken: tokenInput.value });
  });

  function getSavedStoreId() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(['storeId', 'storesCache'], (r) => {
          const stores = Array.isArray(r?.storesCache) ? r.storesCache : [];
          const fallback = stores[0]?.id || '';
          const saved = r?.storeId || fallback;
          resolve(saved);
        });
      } catch (_) {
        resolve('');
      }
    });
  }

  function persistStoreId(storeId) {
    try {
      chrome.storage.local.set({ storeId });
    } catch (_) {}
  }

  function persistStoresCache(stores) {
    try {
      chrome.storage.local.set({ storesCache: stores });
    } catch (_) {}
  }

  async function loadStores() {
    const savedStoreId = await getSavedStoreId();
    try {
      const which = destination?.value === 'moar' ? 'moar' : 'local';
      const res = await fetch(`${hostFor(which)}/api/stores`);
      if (!res.ok) throw new Error(res.statusText);
      const stores = await res.json();
      if (!Array.isArray(stores) || !stores.length) throw new Error('No stores');

      persistStoresCache(stores);
      storeSelect.replaceChildren();
      stores.forEach((s) => {
        const opt = document.createElement('option');
        opt.value = String(s.id);
        opt.textContent = s.name || s.id;
        storeSelect.appendChild(opt);
      });

      const hasSaved = stores.some((s) => String(s.id) === savedStoreId);
      storeSelect.value = hasSaved ? savedStoreId : String(stores[0].id);
      persistStoreId(storeSelect.value);
      storeSelect.disabled = false;
    } catch (_) {
      // Server unreachable — show cached store, keep select disabled.
      chrome.storage.local.get(['storesCache'], (r) => {
        const cached = Array.isArray(r?.storesCache) ? r.storesCache : [];
        storeSelect.replaceChildren();
        if (cached.length) {
          cached.forEach((s) => {
            const opt = document.createElement('option');
            opt.value = String(s.id);
            opt.textContent = s.name || s.id;
            storeSelect.appendChild(opt);
          });
          const hasSaved = cached.some((s) => String(s.id) === savedStoreId);
          storeSelect.value = hasSaved ? savedStoreId : String(cached[0].id);
        } else {
          const opt = document.createElement('option');
          opt.value = savedStoreId || 'adler-house';
          opt.textContent = savedStoreId || 'No stores';
          storeSelect.appendChild(opt);
          storeSelect.value = opt.value;
        }
        storeSelect.disabled = true;
        if (storeSelect.value) persistStoreId(storeSelect.value);
      });
    }
  }

  storeSelect.addEventListener('change', () => {
    if (storeSelect.value) persistStoreId(storeSelect.value);
  });

  async function checkHealth() {
    try {
      const res = await fetch('http://localhost:3002/api/health');
      if (res.ok) {
        healthDot.className = 'dot ok';
        statusEl.textContent = 'Connected';
      } else throw new Error('not ok');
    } catch (_) {
      healthDot.className = 'dot err';
      statusEl.textContent = 'Start server (port 3002)';
    }
  }

  void loadStores();
  void checkHealth();
});
