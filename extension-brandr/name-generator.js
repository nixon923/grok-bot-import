// ── Default prompt config ────────────────────────────────────────────────────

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

// ── Helpers ───────────────────────────────────────────────────────────────────

function setStatus(msg, type = '') {
  const el = document.getElementById('status-bar');
  el.textContent = msg;
  el.className = 'status-bar' + (type ? ' ' + type : '');
}

function showResults(names) {
  const grid = document.getElementById('names-grid');
  const section = document.getElementById('results-section');
  document.getElementById('result-count').textContent = names.length;
  grid.innerHTML = '';

  names.forEach(name => {
    const card = document.createElement('div');
    card.className = 'name-card';
    card.innerHTML = `<div class="name-text">${escapeHtml(name)}</div><div class="copy-hint">click to copy</div>`;
    card.addEventListener('click', () => {
      navigator.clipboard.writeText(name).then(() => {
        card.classList.add('copied');
        card.querySelector('.copy-hint').textContent = 'copied!';
        setTimeout(() => {
          card.classList.remove('copied');
          card.querySelector('.copy-hint').textContent = 'click to copy';
        }, 1800);
      });
    });
    grid.appendChild(card);
  });

  section.style.display = 'block';
  section.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function escapeHtml(str) {
  return str.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function buildPrompt(productContext, extra, count, systemPrompt, brandList, examples) {
  const sys = (systemPrompt || DEFAULT_SYSTEM_PROMPT).trim();
  const brands = (brandList || DEFAULT_BRAND_LIST).trim();
  const exs = (examples || DEFAULT_EXAMPLES).trim();

  const parts = [sys, '', brands, '', exs, ''];

  parts.push('────────────────────────────────────');
  parts.push(`PRODUCT CONTEXT:\n${productContext.trim()}`);

  if (extra && extra.trim()) {
    parts.push(`\nADDITIONAL NOTES:\n${extra.trim()}`);
  }

  parts.push('');
  parts.push(`Generate exactly ${count} product name suggestions for the product described above.`);
  parts.push('Mix styles: some using existing brands from the list, some with new brand names in the same style.');
  parts.push('Range from conservative (familiar brand feel) to bold/creative — spread the creativity.');
  parts.push('');
  parts.push('CRITICAL: Return ONLY a valid JSON array of strings. No explanation, no markdown, no extra text.');
  parts.push('Example format: ["Name One", "Name Two", "Name Three"]');

  return parts.join('\n');
}

async function callGemini(apiKey, model, prompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const body = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 1.0,
      maxOutputTokens: 2048,
      topP: 0.95
    }
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => res.statusText);
    throw new Error(`Gemini API error ${res.status}: ${errText}`);
  }

  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  return rawText;
}

function parseNames(rawText) {
  // Strip markdown code fences
  const cleaned = rawText.replace(/```[\w]*\s*/g, '').replace(/```/g, '').trim();

  // Try full JSON array
  const full = cleaned.match(/\[[\s\S]*\]/);
  if (full) {
    try {
      const arr = JSON.parse(full[0]);
      if (Array.isArray(arr)) return arr.filter(n => typeof n === 'string' && n.trim()).map(n => n.trim());
    } catch (_) {}
  }

  // Fallback: extract all quoted strings (handles truncated responses)
  const strings = cleaned.match(/"((?:[^"\\]|\\.)*)"/g);
  if (strings && strings.length) {
    return strings.map(s => { try { return JSON.parse(s); } catch (_) { return s.slice(1, -1); } })
      .filter(s => s && s.trim().length > 0);
  }

  throw new Error('Could not parse names from response. Raw: ' + rawText.slice(0, 200));
}

// ── Main ──────────────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', async () => {
  // Load input text from session storage
  let inputText = '';
  try {
    const session = await chrome.storage.session.get('nameGenInput');
    inputText = session.nameGenInput || '';
  } catch (e) {}

  const contextDisplay = document.getElementById('context-display');
  if (inputText) {
    contextDisplay.textContent = inputText;
    contextDisplay.classList.remove('empty');
  } else {
    contextDisplay.textContent = 'No text selected — you can add context in the notes field below.';
    contextDisplay.classList.add('empty');
  }

  // Count slider
  const slider = document.getElementById('count-slider');
  const countDisplay = document.getElementById('count-display');
  slider.addEventListener('input', () => { countDisplay.textContent = slider.value; });

  // Check API key
  const stored = await chrome.storage.local.get(['geminiApiKey']);
  if (!stored.geminiApiKey) {
    document.getElementById('no-api-warning').style.display = 'block';
    document.getElementById('btn-generate').disabled = true;
  }

  // Open config
  const openConfig = () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('name-config.html') });
  };
  document.getElementById('open-config').addEventListener('click', openConfig);
  document.getElementById('go-config-link')?.addEventListener('click', openConfig);

  // Generate
  const btn = document.getElementById('btn-generate');
  btn.addEventListener('click', async () => {
    const keys = await chrome.storage.local.get(['geminiApiKey', 'geminiModel', 'systemPrompt', 'brandList', 'examples']);
    const apiKey = keys.geminiApiKey;

    if (!apiKey) {
      setStatus('Please add your Gemini API key in Settings first.', 'error');
      return;
    }

    const count = parseInt(slider.value, 10);
    const extra = document.getElementById('extra-context').value;
    const contextText = inputText || '';

    if (!contextText && !extra.trim()) {
      setStatus('Please add some product context or notes first.', 'error');
      return;
    }

    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Generating names…';
    setStatus('Calling Gemini AI…');
    document.getElementById('results-section').style.display = 'none';

    try {
      const prompt = buildPrompt(
        contextText || extra,
        contextText ? extra : '',
        count,
        keys.systemPrompt,
        keys.brandList,
        keys.examples
      );

      const model = keys.geminiModel || 'gemini-1.5-flash';
      const rawText = await callGemini(apiKey, model, prompt);
      const names = parseNames(rawText);

      if (names.length === 0) throw new Error('No names were returned. Try again.');

      showResults(names);
      setStatus(`${names.length} names generated`, 'success');
    } catch (e) {
      setStatus('Error: ' + (e.message || e), 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Generate Names';
    }
  });

  // Copy all as JSON
  document.getElementById('btn-copy-json').addEventListener('click', () => {
    const names = Array.from(document.querySelectorAll('.name-text')).map(el => el.textContent);
    if (!names.length) return;
    navigator.clipboard.writeText(JSON.stringify(names, null, 2)).then(() => {
      const btn = document.getElementById('btn-copy-json');
      btn.textContent = 'Copied!';
      btn.classList.add('copied');
      setTimeout(() => { btn.textContent = 'Copy JSON'; btn.classList.remove('copied'); }, 1800);
    });
  });

  // Copy all as plain list
  document.getElementById('btn-copy-list').addEventListener('click', () => {
    const names = Array.from(document.querySelectorAll('.name-text')).map(el => el.textContent);
    if (!names.length) return;
    navigator.clipboard.writeText(names.join('\n')).then(() => {
      const btn = document.getElementById('btn-copy-list');
      btn.textContent = 'Copied!';
      btn.classList.add('copied');
      setTimeout(() => { btn.textContent = 'Copy List'; btn.classList.remove('copied'); }, 1800);
    });
  });
});
