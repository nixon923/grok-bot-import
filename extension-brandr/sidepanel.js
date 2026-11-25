/**
 * Side-panel bridge: talks to the content script on the active tab via
 * chrome.runtime messages. The content script owns the dock state; the side
 * panel mirrors its UI and forwards user actions back.
 */
(function () {
  'use strict';

  const root = document.getElementById('sp-root');
  const dot = document.getElementById('sp-dot');
  const status = document.getElementById('sp-status');

  let activeTabId = null;

  async function getActiveTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab;
  }

  async function init() {
    const tab = await getActiveTab();
    if (!tab?.id) {
      status.textContent = 'No active tab.';
      return;
    }
    activeTabId = tab.id;

    // Ask content script for state
    try {
      const res = await chrome.tabs.sendMessage(activeTabId, { type: 'SIDEPANEL_INIT' });
      if (res?.ok) {
        dot.classList.add('ok');
        status.textContent = 'Connected — use the import dock on the page.';
      } else {
        status.textContent = 'Open a supported product page (1688, AliExpress, Temu).';
      }
    } catch {
      status.textContent = 'Open a supported product page, then reopen the sidebar.';
    }
  }

  // Listen for content-script pushes (product data, dock UI state, etc.)
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'SIDEPANEL_STATE' && msg.tabId === activeTabId) {
      dot.classList.add('ok');
      status.textContent = msg.status || 'Connected';
    }
  });

  init();
})();
