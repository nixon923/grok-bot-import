/**
 * content-start.js — runs at document_start on 1688.com
 * Intercepts XHR/fetch BEFORE page scripts run, captures product API responses.
 * Results stored in window.__SI_CAPTURED_RESPONSES__ for content.js to consume.
 */
(function () {
  'use strict';

  window.__SI_CAPTURED_RESPONSES__ = [];

  const RELEVANT = [
    /\/offer\//,
    /\/sku\//,
    /\/detail\//,
    /offerDetail/,
    /skuModel/,
    /imageList/,
    /detailData/,
    /getOfferDetail/,
    /tradeComponent/
  ];

  function isRelevantUrl(url) {
    if (!url) return false;
    return RELEVANT.some(p => p.test(url));
  }

  function tryCapture(text, url) {
    if (!text || text.length < 100) return;
    try {
      // Handle JSONP wrappers like "callback({...})"
      const stripped = text.replace(/^\s*\w+\s*\(/, '').replace(/\)\s*;?\s*$/, '');
      const json = JSON.parse(stripped);
      if (!json || typeof json !== 'object') return;

      // Only store if it looks like product data
      const hasProductShape = (
        json.skuModel ||
        json.offerDetail ||
        json.imageList ||
        json.result?.skuModel ||
        json.data?.skuModel ||
        json.result?.data?.Root ||
        json.module?.skuInfoMap ||
        json.resultCode === 200
      );
      if (!hasProductShape) return;

      window.__SI_CAPTURED_RESPONSES__.push({ url, data: json, ts: Date.now() });
      // Keep last 8
      if (window.__SI_CAPTURED_RESPONSES__.length > 8) {
        window.__SI_CAPTURED_RESPONSES__.shift();
      }
    } catch (e) {
      // not JSON, skip
    }
  }

  // ── XHR Interceptor ──────────────────────────────────────────────────────────
  const OrigXHR = window.XMLHttpRequest;

  function InterceptedXHR() {
    const xhr = new OrigXHR();
    let _url = '';

    const origOpen = xhr.open.bind(xhr);
    xhr.open = function (method, url) {
      _url = String(url || '');
      return origOpen.apply(this, arguments);
    };

    const origSend = xhr.send.bind(xhr);
    xhr.send = function (body) {
      if (isRelevantUrl(_url)) {
        xhr.addEventListener('load', function () {
          tryCapture(xhr.responseText, _url);
        });
      }
      return origSend.apply(this, arguments);
    };

    return xhr;
  }

  // Preserve prototype chain
  InterceptedXHR.prototype = OrigXHR.prototype;
  window.XMLHttpRequest = InterceptedXHR;

  // ── Fetch Interceptor ────────────────────────────────────────────────────────
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : (input?.url || '');
    const promise = origFetch.apply(this, arguments);
    if (isRelevantUrl(url)) {
      promise.then(res => {
        const clone = res.clone();
        clone.text().then(text => tryCapture(text, url)).catch(() => {});
      }).catch(() => {});
    }
    return promise;
  };
})();
