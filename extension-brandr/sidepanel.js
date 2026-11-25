/**
 * Side-panel page: creates a full ImportDock instance and feeds it
 * product data pushed by the content script on the active tab.
 */
(function () {
  'use strict';

  const spRoot = document.getElementById('sp-root');
  let importDock = null;
  let activeTabId = null;

  async function getActiveTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab;
  }

  function createDock() {
    if (importDock) return;
    if (typeof globalThis.ImportDock?.createImportDock !== 'function') return;
    spRoot.remove(); // remove loading placeholder
    importDock = globalThis.ImportDock.createImportDock({
      onImport: async () => {
        // Relay import click to the content script on the active tab
        try {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (tab?.id) {
            await chrome.tabs.sendMessage(tab.id, { type: 'SIDEPANEL_IMPORT' });
          }
        } catch (_) {}
      },
    });
  }

  function applyProductState(msg) {
    if (!msg) return;
    createDock();
    if (!importDock) return;
    if (msg.productData) {
      importDock.notifyProductReady?.(msg.productData);
    }
    if (msg.context) {
      importDock.updateContext?.(msg.context);
    }
  }

  async function init() {
    const tab = await getActiveTab();
    if (!tab?.id) return;
    activeTabId = tab.id;

    // Request current state from content script
    try {
      const res = await chrome.tabs.sendMessage(activeTabId, { type: 'SIDEPANEL_GET_STATE' });
      if (res?.productData) {
        applyProductState(res);
      } else {
        // No product data yet — create dock anyway so panel isn't empty
        createDock();
      }
    } catch (_) {
      createDock();
    }
  }

  // Listen for state pushes from content script (via background relay)
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'SIDEPANEL_STATE') {
      if (msg.tabId == null || msg.tabId === activeTabId) {
        applyProductState(msg);
      }
    }
  });

  init();
})();
