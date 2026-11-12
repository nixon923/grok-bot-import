// Defaults — keep in sync with name-generator.js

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

// ── UI ────────────────────────────────────────────────────────────────────────

function setStatus(msg, type = '') {
  const el = document.getElementById('status-bar');
  el.textContent = msg;
  el.className = 'status-bar' + (type ? ' ' + type : '');
}

document.addEventListener('DOMContentLoaded', async () => {
  // Load saved values (fall back to defaults)
  const stored = await chrome.storage.local.get(['geminiApiKey', 'geminiModel', 'systemPrompt', 'brandList', 'examples']);

  document.getElementById('api-key').value = stored.geminiApiKey || '';
  document.getElementById('gemini-model').value = stored.geminiModel || 'gemini-1.5-flash';
  document.getElementById('system-prompt').value = stored.systemPrompt || DEFAULT_SYSTEM_PROMPT;
  document.getElementById('brand-list').value = stored.brandList || DEFAULT_BRAND_LIST;
  document.getElementById('examples').value = stored.examples || DEFAULT_EXAMPLES;

  // Show/hide API key
  const keyInput = document.getElementById('api-key');
  document.getElementById('btn-show-key').addEventListener('click', (e) => {
    const isPassword = keyInput.type === 'password';
    keyInput.type = isPassword ? 'text' : 'password';
    e.target.textContent = isPassword ? 'Hide' : 'Show';
  });

  // Reset individual fields
  document.querySelectorAll('.btn-reset').forEach(btn => {
    btn.addEventListener('click', () => {
      const field = btn.dataset.field;
      if (field === 'systemPrompt') document.getElementById('system-prompt').value = DEFAULT_SYSTEM_PROMPT;
      if (field === 'brandList') document.getElementById('brand-list').value = DEFAULT_BRAND_LIST;
      if (field === 'examples') document.getElementById('examples').value = DEFAULT_EXAMPLES;
      setStatus('Reset to default.', 'success');
    });
  });

  // Save
  document.getElementById('btn-save').addEventListener('click', async () => {
    const apiKey = document.getElementById('api-key').value.trim();
    const geminiModel = document.getElementById('gemini-model').value.trim() || 'gemini-1.5-flash';
    const systemPrompt = document.getElementById('system-prompt').value.trim();
    const brandList = document.getElementById('brand-list').value.trim();
    const examples = document.getElementById('examples').value.trim();

    if (!apiKey) {
      setStatus('API key is required.', 'error');
      return;
    }

    await chrome.storage.local.set({ geminiApiKey: apiKey, geminiModel, systemPrompt, brandList, examples });
    setStatus('Settings saved!', 'success');
    setTimeout(() => setStatus(''), 3000);
  });
});
