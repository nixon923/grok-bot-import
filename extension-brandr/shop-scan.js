// R45: Scan this shop — 1688 shop/store/offerlist pages only.
// Injected on https://*.1688.com/page/* and https://*.1688.com/* (excluding /offer/*).
(function () {
  'use strict';

  // Block hostnames that are not shop pages
  const BLOCKED_HOSTS = new Set(['www', 'detail', 'login', 's', 'search', 'air', 'trade', 'member', 'cart', 'buy', 'm']);
  const hostname = location.hostname.replace(/\.1688\.com$/, '');
  const isShopHost = !BLOCKED_HOSTS.has(hostname);
  const pathLower = location.pathname.toLowerCase();
  const isOfferlistPath = /\/(page\/offer.?list|page\/offer_list|winport)/i.test(location.pathname);
  if (!isShopHost && !isOfferlistPath) return;

  // Don't run on product offer pages (dock already handles those)
  if (/^\/offer\//.test(location.pathname)) return;

  // Inject button after DOM ready
  function inject() {
    if (document.getElementById('moar-scan-btn')) return;
    const btn = document.createElement('button');
    btn.id = 'moar-scan-btn';
    btn.textContent = 'Scan this shop';
    btn.style.cssText = [
      'position:fixed',
      'right:16px',
      'top:50%',
      'transform:translateY(-50%)',
      'z-index:2147483647',
      'background:#161618',
      'color:#f5f5f7',
      'border:1px solid rgba(255,255,255,0.15)',
      'border-radius:6px',
      'padding:8px 14px',
      'font:13px/1.4 -apple-system,sans-serif',
      'cursor:pointer',
      'white-space:nowrap',
      'box-shadow:0 2px 8px rgba(0,0,0,0.5)',
    ].join(';');
    btn.addEventListener('click', onScan);
    document.body.appendChild(btn);
  }

  function sortSourceFromPage() {
    const url = location.href.toLowerCase();
    const title = document.title.toLowerCase();
    const combined = url + ' ' + title;
    if (/新品|新到|上新|new|newest/.test(combined)) return 'newest';
    if (/销量|热销|sales|tradenum|sold|bestsell/.test(combined)) return 'sales';
    return 'comprehensive';
  }

  function extractOfferCards() {
    const seen = new Set();
    const finds = [];
    // Find all links pointing to detail.1688.com/offer/<id>
    const links = Array.from(document.querySelectorAll('a[href]'));
    for (const a of links) {
      let href = a.href || '';
      // Normalize: extract canonical offer URL
      let m = href.match(/detail\.1688\.com\/offer\/(\d{8,})\.html/);
      if (!m) {
        // Try relative-style paths
        m = href.match(/\/offer\/(\d{8,})\.html/);
        if (m) href = `https://detail.1688.com/offer/${m[1]}.html`;
        else continue;
      }
      const offerId = m[1];
      if (seen.has(offerId)) continue;
      seen.add(offerId);

      // Find card ancestor
      const card = a.closest('[class*="offer"], [class*="item"], [class*="card"], [class*="product"], li, article') || a;

      // Title
      const titleEl = card.querySelector('[class*="title"], [class*="name"], h3, h4, p') || a;
      const title = (titleEl.textContent || a.textContent || '').trim().slice(0, 300);

      // Image
      const img = card.querySelector('img');
      let image_url = img ? (img.dataset.src || img.src || '') : '';
      if (image_url.startsWith('//')) image_url = 'https:' + image_url;

      // Price — look for a number (possibly with ¥ or 元)
      const priceEl = card.querySelector('[class*="price"], [class*="Price"]');
      const priceText = (priceEl || card).textContent || '';
      const priceMatch = priceText.match(/[\d,]+\.?\d*/);
      const price_cny = priceMatch ? parseFloat(priceMatch[0].replace(/,/g, '')) : null;

      // Sales (成交/付款/已售 + number)
      let sales_30d = null;
      const salesText = card.textContent || '';
      const salesMatch = salesText.match(/(?:成交|付款|已售)[^\d]*(\d[\d,]*)/);
      if (salesMatch) {
        const n = parseInt(salesMatch[1].replace(/,/g, ''), 10);
        if (Number.isFinite(n)) sales_30d = n;
      }

      finds.push({
        offer_url: `https://detail.1688.com/offer/${offerId}.html`,
        title,
        image_url,
        price_cny: Number.isFinite(price_cny) ? price_cny : null,
        sales_30d,
        sort_source: sortSourceFromPage(),
      });
    }
    return finds;
  }

  async function onScan() {
    const btn = document.getElementById('moar-scan-btn');
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    btn.textContent = 'Scanning…';

    const finds = extractOfferCards();
    if (!finds.length) {
      toast('No offer cards found on this page.');
      btn.disabled = false;
      btn.textContent = 'Scan this shop';
      return;
    }

    const shop_url = location.origin + location.pathname;
    const supplier_ref = location.hostname.replace(/^www\./, '');

    // POST in batches of ≤200
    let totalAdded = 0;
    let totalUpdated = 0;
    let hadError = false;
    const batches = [];
    for (let i = 0; i < finds.length; i += 200) batches.push(finds.slice(i, i + 200));

    for (const batch of batches) {
      const res = await BrandrApi.hubFetch('/plugin/v1/spy/finds', {
        method: 'POST',
        body: { shop_url, supplier_ref, finds: batch },
      });
      if (!res.ok) {
        if (res.status === 401) {
          toast('Switch to Hub mode and paste your plugin token from Settings.');
        } else {
          toast(`Error ${res.status}: ${res.error || 'server error'}`);
        }
        hadError = true;
        break;
      }
      const data = await res.json();
      totalAdded += data.added || 0;
      totalUpdated += data.updated || 0;
    }

    btn.disabled = false;
    btn.textContent = 'Scan this shop';
    if (!hadError) {
      if (totalAdded > 0) {
        toast(`${totalAdded} new on Finds${totalUpdated > 0 ? `, ${totalUpdated} already listed` : ''}.`);
      } else {
        toast(`0 new, ${totalUpdated} already listed.`);
      }
    }
  }

  function toast(msg) {
    const el = document.createElement('div');
    el.textContent = msg;
    el.style.cssText = [
      'position:fixed',
      'bottom:24px',
      'right:16px',
      'z-index:2147483647',
      'background:#161618',
      'color:#f5f5f7',
      'border:1px solid rgba(255,255,255,0.15)',
      'border-radius:6px',
      'padding:10px 16px',
      'font:13px/1.4 -apple-system,sans-serif',
      'max-width:320px',
      'box-shadow:0 2px 8px rgba(0,0,0,0.5)',
      'pointer-events:none',
    ].join(';');
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 4000);
  }

  if (document.body) {
    inject();
  } else {
    document.addEventListener('DOMContentLoaded', inject);
  }
})();
