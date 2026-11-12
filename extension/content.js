function text(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function shopifyHandle() {
  const match = location.pathname.match(/\/products\/([^/?#.]+)/i);
  return match ? match[1] : '';
}

async function scrapeShopify() {
  const handle = shopifyHandle();
  if (!handle) return null;
  const response = await fetch(`${location.origin}/products/${handle}.js`);
  if (!response.ok) return null;
  const product = await response.json();
  return {
    title: product.title || '',
    price: product.variants?.[0]?.price ?? null,
    currency: '',
    images: (product.images || []).map((image) => (typeof image === 'string' ? image : image.src)).filter(Boolean),
    variants: (product.variants || []).map((variant) => ({
      name: variant.title || '',
      sku: variant.sku || '',
      stock: variant.available === false ? 0 : null,
      price: variant.price ?? null,
    })),
    category_hint: product.type || product.product_type || '',
  };
}

function scrapeEmbedded() {
  const bag = window.__INIT_DATA__ || window.__NEXT_DATA__ || window.context || null;
  const title = text(document.querySelector('h1')?.textContent) || text(document.querySelector('meta[property="og:title"]')?.content);
  const image = document.querySelector('meta[property="og:image"]')?.content || '';
  const priceText = text(document.querySelector('[class*="price"], .price')?.textContent);
  const price = Number(String(priceText).replace(/[^0-9.]/g, ''));
  if (!title && !bag) return null;
  return {
    title: bag?.title || bag?.productTitle || title,
    price: Number.isFinite(price) ? price : null,
    currency: /1688\.com|aliexpress|temu/i.test(location.hostname) ? 'CNY' : '',
    images: image ? [image] : [],
    variants: [],
    category_hint: '',
    embedded: Boolean(bag),
  };
}

async function scrape() {
  if (document.body?.dataset.moarFixture) {
    return JSON.parse(document.body.dataset.moarFixture);
  }
  if (shopifyHandle()) return scrapeShopify();
  return scrapeEmbedded();
}

function button() {
  if (!shopifyHandle() && !/1688\.com|aliexpress\.|temu\./i.test(location.hostname) && !document.body?.dataset.moarFixture) return;
  if (document.getElementById('moar-send')) return;
  const el = document.createElement('button');
  el.id = 'moar-send';
  el.type = 'button';
  el.textContent = '♡';
  el.title = 'Send to MOAR';
  el.addEventListener('click', send);
  document.documentElement.appendChild(el);
}

async function send() {
  const el = document.getElementById('moar-send');
  const stored = await chrome.storage.sync.get(['server', 'token', 'store']);
  stored.server = stored.server || document.body?.dataset.moarServer || '';
  stored.token = stored.token || document.body?.dataset.moarToken || '';
  if (!stored.server || !stored.token) {
    el.title = 'Add the server and token in extension options';
    return;
  }
  const scraped = await scrape();
  const response = await fetch(`${stored.server.replace(/\/$/, '')}/bot/v1/intake`, {
    method: 'POST',
    headers: { authorization: `Bearer ${stored.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      url: location.href,
      store_slug: stored.store || '',
      source: 'ai-plugin',
      scraped,
    }),
  });
  if (!response.ok) {
    el.title = 'Send failed';
    return;
  }
  el.dataset.state = 'sent';
  el.textContent = '♥';
  const queue = await fetch(`${stored.server.replace(/\/$/, '')}/bot/v1/queue`, { headers: { authorization: `Bearer ${stored.token}` } });
  if (queue.ok) {
    const data = await queue.json();
    chrome.runtime.sendMessage({ type: 'count', count: data.needs_you || data.jobs?.length || 0 });
  }
}

button();
