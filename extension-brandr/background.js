// Background service worker

const DEFAULT_SYSTEM_PROMPT = `You are a world-class product naming specialist for a premium lifestyle e-commerce brand.

NAMING PHILOSOPHY:
- Names feel like household brands (Nike, Ralph Lauren, Nordstrom, Lululemon)
- Short and memorable — typically 2–5 words total
- Evoke emotion, aspiration, status, or lifestyle
- Sound Western, polished, and self-confident
- Never generic or descriptive in a boring way — the name should ELEVATE the product

NAME STRUCTURE PATTERNS (mix these):
1. Person brand + descriptor: "Grant Parker Vintage Polo", "Roma Faloni Sandal"
2. Person brand alone: "Luca Lombardi", "Marco Carlotti"
3. Place/concept brand + descriptor: "East End Classic", "Summit Supply Fleece"
4. Compound invented word: "Trailforge", "Landstrider", "VectorX"
5. Brand + evocative subtitle: "Saint Ridge Serpent", "Wes Parker Vacay", "Adorá Banquet Rose"

QUALITY RULES:
- Person names should sound real and aspirational (Italian, Anglo-Saxon, Spanish tones work well)
- Avoid anything that sounds cheap, generic, or over-literal
- Avoid buzzwords like "Pro", "Ultra", "Max" unless they are stylized (e.g. "X1")
- A single strong word can be the entire name if it lands right`;

const DEFAULT_BRAND_LIST = `EXISTING BRANDS BY CATEGORY (use these when a match feels right, or invent new ones in the same style):

Men's Fashion: Jack Dean, Tom Parker, Grant Parker, Alex Ford, East End, Urban Theory, Axel Ridge, Roma Faloni, Luca Lombardi, Jack Hemingway
Men's Shoes (European/High-End): Marco Carlotti, Nico Lombardi, Roma Faloni, Giorgio, Jack Dean, Grant Parker, Mark Lusso
Men's Shoes (Streetwear/Casual): Axel Ridge, Castello Sports
Outdoor/Trail: Santo Ridge, Landstrider, Highcountry & Co., Backcountry Co., Highcountry Supply, Summit Supply, Trailforge
Women's Fashion: Ava Lane, Avéra, Rossi Faloni, Vionna, Madison Rose, Scarlet Taylor, Ruth Rose, Carlos, Chloé Moore
Sunglasses: Wes Parker, Saint Ridge, Vionna
Jewelry/Accessories: Adoré, Adorá, Bella Artisans
iPhone Accessories: Parker Studio, VectorX, Urban Studio
Home/Living: Modo Home, Sierra Home, Baldwin, Terrawoods, Terrá Home, Oakridge Home
Kitchen: Titanware, Sterling Kitchen
Fitness: Foundry Fitness
Art/Studio: Ava Studio, Mason Arts, Madison Arts
Other: Holly & Pine, Serena, Relexa, Penelope`;

const DEFAULT_EXAMPLES = `EXAMPLE NAMES (study these — they define the standard):
Lennox Ray Halos, Boston Bay Rays, David Dune Perform Polo, Carson Ace Vacay Polo,
Selena Spring Sundress, Melanie Strawgrace Hat, Forden Lane Classic Button-Up,
Wes Parker Vintage Mahogany Shades, Saint Ridge Serpent Shades, Saint Ridge Teardrop Aviator,
Trailforge 360 V1 Ultrawide Cycling Shades, Mark Lusso Leather Loafer,
Grant Parker Cowhide All-Day Loafers, Roma Faloni Leather Sandals,
Adorá Banquet Rose Pearl Earrings, Axel Ridge Industrial Cargos X1,
Luca Lombardi Old Money Polo, Luca Lombardi Tuscany Hoodie Shirt, VectorX Hex-Armor Industrial Case`;

function buildPrompt(inputText, extra, count, systemPrompt, brandList, examples) {
  const sys = (systemPrompt || DEFAULT_SYSTEM_PROMPT).trim();
  const brands = (brandList || DEFAULT_BRAND_LIST).trim();
  const exs = (examples || DEFAULT_EXAMPLES).trim();

  const lines = [sys, '', brands, '', exs, '', '─'.repeat(40)];
  lines.push(`PRODUCT CONTEXT:\n${inputText.trim()}`);
  if (extra && extra.trim()) lines.push(`\nADDITIONAL NOTES:\n${extra.trim()}`);
  lines.push('');
  lines.push(`Generate exactly ${count} product name suggestions for the product described above.`);
  lines.push('Mix: some using existing brands from the list, some with new brand names in the same style.');
  lines.push('Range from conservative to bold/creative — spread the creativity.');
  lines.push('');
  lines.push('CRITICAL: Return ONLY a raw JSON array of strings. No markdown, no code fences, no explanation.');
  lines.push('Example: ["Name One", "Name Two", "Name Three"]');

  return lines.join('\n');
}

// ── Context menu ──────────────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'generate-names',
    title: '✨ Generate Product Names',
    contexts: ['selection']
  });
  chrome.contextMenus.create({
    id: 'generate-names-image',
    title: '✨ Generate Product Names from Image',
    contexts: ['image']
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab?.id) return;

  if (info.menuItemId === 'generate-names') {
    const text = (info.selectionText || '').trim();
    chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (t) => { window.__nameGenInput = t; window.__nameGenImage = null; },
      args: [text]
    }).then(() => chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['name-panel.js'] }))
      .catch(err => console.error('[Name Generator] Injection failed:', err));
  }

  if (info.menuItemId === 'generate-names-image' && info.srcUrl) {
    injectPanelWithImage(tab.id, info.srcUrl);
  }
});

async function injectPanelWithImage(tabId, imageUrl) {
  try {
    const resp = await fetch(imageUrl);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const arrayBuffer = await resp.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);
    // Convert to base64 in chunks to avoid stack overflow on large images
    let binary = '';
    const chunk = 8192;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    const base64 = btoa(binary);
    const mimeType = resp.headers.get('content-type')?.split(';')[0] || 'image/jpeg';

    await chrome.scripting.executeScript({
      target: { tabId },
      func: (img) => { window.__nameGenInput = ''; window.__nameGenImage = img; },
      args: [{ base64, mimeType }]
    });
  } catch (err) {
    console.error('[Name Generator] Image fetch failed, injecting without image:', err);
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => { window.__nameGenInput = ''; window.__nameGenImage = null; },
      args: []
    });
  }
  chrome.scripting.executeScript({ target: { tabId }, files: ['name-panel.js'] })
    .catch(err => console.error('[Name Generator] Injection failed:', err));
}

// ── Message handler ───────────────────────────────────────────────────────────

const LOCAL_IMPORT_API = 'http://localhost:3002/api/pipeline/listings/from-extension-product';
const MOAR_IMPORT_API = 'https://moarbrands.com/bot/v1/intake';
const LOCAL_V2_IMPORT_API = 'http://localhost:4317/api/v2/import';
const MOAR_V2_IMPORT_API = 'https://moarbrands.com/api/v2/import';

function readDestination() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(['importDestination', 'pluginToken'], (stored) => {
        resolve({
          destination: stored?.importDestination === 'moar' ? 'moar' : 'local',
          token: stored?.pluginToken || ''
        });
      });
    } catch (_) {
      resolve({ destination: 'local', token: '' });
    }
  });
}

async function handleSpeedImportQueue(msg) {
  const { destination, token } = await readDestination();
  const payload = msg.payload || {};
  const moar = destination === 'moar';
  const url = moar ? MOAR_IMPORT_API : LOCAL_IMPORT_API;
  const headers = { 'Content-Type': 'application/json' };
  if (moar && token) headers.Authorization = `Bearer ${token}`;
  const body = moar
    ? { source: 'brandr-plugin', url: payload.url, store_slug: payload.storeId, brandr: payload }
    : payload;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });
  } catch (e) {
    const detail = String(e?.message || e);
    if (/failed to fetch|networkerror|econnrefused/i.test(detail)) {
      throw new Error('Import server not running — start with: npm run server');
    }
    throw e;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || res.statusText || `HTTP ${res.status}`);
  }
  return { ok: true, listingId: data.listing?.id ?? null };
}

async function handleV2Import(msg) {
  const { destination, token } = await readDestination();
  const payload = msg.payload || {};
  const moar = destination === 'moar';
  const url = moar ? MOAR_V2_IMPORT_API : LOCAL_V2_IMPORT_API;
  const headers = { 'Content-Type': 'application/json' };
  if (moar && token) headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
  } catch (e) {
    const detail = String(e?.message || e);
    if (/failed to fetch|networkerror|econnrefused/i.test(detail)) {
      throw new Error('Import server not running — start with: npm run dev');
    }
    throw e;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || res.statusText || `HTTP ${res.status}`);
  }
  return { ok: true, group_id: data.group_id ?? null, jobs: data.jobs ?? [] };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'QUEUE_SPEED_IMPORT') {
    handleSpeedImportQueue(msg)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }
  if (msg.type === 'V2_IMPORT') {
    handleV2Import(msg)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }
  if (msg.type === 'callGemini') {
    handleGeminiCall(msg).then(sendResponse).catch(e => sendResponse({ error: e.message }));
    return true; // keep channel open for async response
  }
  if (msg.type === 'openConfig') {
    chrome.tabs.create({ url: chrome.runtime.getURL('name-config.html') });
  }
});

async function handleGeminiCall(msg) {
  const stored = await chrome.storage.local.get(['geminiApiKey', 'geminiModel', 'systemPrompt', 'brandList', 'examples']);
  const apiKey = stored.geminiApiKey;
  if (!apiKey) throw new Error('No API key set. Open Settings (⚙) to add your Gemini API key.');

  const model = stored.geminiModel || 'gemini-1.5-flash';
  const prompt = buildPrompt(msg.inputText, msg.extra, msg.count, stored.systemPrompt, stored.brandList, stored.examples);

  // Build parts: image first (if provided), then text prompt
  const parts = [];
  if (msg.imageData?.base64) {
    parts.push({ inline_data: { mime_type: msg.imageData.mimeType || 'image/jpeg', data: msg.imageData.base64 } });
  }
  parts.push({ text: prompt });

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts }],
      generationConfig: { temperature: 1.0, maxOutputTokens: 2048, topP: 0.95 }
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => res.statusText);
    throw new Error(`Gemini API error ${res.status}: ${errText}`);
  }

  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  if (!text) throw new Error('Empty response from Gemini.');
  return { text };
}
