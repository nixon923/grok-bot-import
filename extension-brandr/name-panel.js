(function () {
  try {
  const HOST_ID = '__name-gen-panel-host__';

  // If already injected, toggle visibility
  const existing = document.getElementById(HOST_ID);
  if (existing) {
    const panel = existing.shadowRoot.getElementById('panel');
    const hidden = panel.style.transform === 'translateX(100%)';
    panel.style.transform = hidden ? 'translateX(0)' : 'translateX(100%)';
    existing.shadowRoot.getElementById('overlay').style.display = hidden ? 'block' : 'none';
    return;
  }

  const inputText = (window.__nameGenInput || '').trim();
  const preloadedImage = window.__nameGenImage || null; // { base64, mimeType }
  delete window.__nameGenInput;
  delete window.__nameGenImage;

  buildPanel(inputText, preloadedImage);

  // ── Build ─────────────────────────────────────────────────────────────────

  function buildPanel(inputText, preloadedImage) {
    const host = document.createElement('div');
    host.id = HOST_ID;
    document.documentElement.appendChild(host);

    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = renderHTML(inputText);

    // Image state for this panel instance
    let currentImage = preloadedImage || null;

    // If pre-loaded image from right-click, show preview
    if (preloadedImage) {
      showImagePreview(shadow, preloadedImage);
    }

    requestAnimationFrame(() => requestAnimationFrame(() => {
      shadow.getElementById('panel').style.transform = 'translateX(0)';
    }));

    wireEvents(shadow, inputText, () => currentImage, (img) => { currentImage = img; });
  }

  function wireEvents(shadow, inputText, getImage, setImage) {
    const close = () => {
      shadow.getElementById('panel').style.transform = 'translateX(100%)';
      shadow.getElementById('overlay').style.display = 'none';
    };

    shadow.getElementById('btn-close').addEventListener('click', close);
    shadow.getElementById('overlay').addEventListener('click', close);

    const slider = shadow.getElementById('count-slider');
    slider.addEventListener('input', () => {
      shadow.getElementById('count-display').textContent = slider.value;
    });

    shadow.getElementById('open-config').addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'openConfig' });
    });

    shadow.getElementById('btn-generate').addEventListener('click', () => {
      generate(shadow, inputText, getImage());
    });

    shadow.getElementById('btn-copy-json').addEventListener('click', () => copyAll(shadow, 'json'));
    shadow.getElementById('btn-copy-list').addEventListener('click', () => copyAll(shadow, 'list'));

    // ── Image upload ────────────────────────────────────────────────────────

    const fileInput = shadow.getElementById('img-input');
    const dropZone = shadow.getElementById('img-drop');

    // Click on drop zone opens file picker
    dropZone.addEventListener('click', (e) => {
      if (e.target.id === 'btn-clear-img') return;
      fileInput.click();
    });

    fileInput.addEventListener('change', () => {
      if (fileInput.files[0]) readImageFile(fileInput.files[0], shadow, setImage);
    });

    // Drag and drop
    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropZone.classList.add('drag-over');
    });
    dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
    dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropZone.classList.remove('drag-over');
      const file = e.dataTransfer.files[0];
      if (file && file.type.startsWith('image/')) readImageFile(file, shadow, setImage);
    });

    // Clear image
    shadow.getElementById('btn-clear-img').addEventListener('click', (e) => {
      e.stopPropagation();
      setImage(null);
      shadow.getElementById('img-preview').style.display = 'none';
      shadow.getElementById('img-placeholder').style.display = 'flex';
      shadow.getElementById('btn-clear-img').style.display = 'none';
      fileInput.value = '';
    });
  }

  function readImageFile(file, shadow, setImage) {
    const reader = new FileReader();
    reader.onload = (e) => {
      const dataUrl = e.target.result;
      const base64 = dataUrl.split(',')[1];
      const mimeType = file.type || 'image/jpeg';
      setImage({ base64, mimeType });
      showImagePreview(shadow, { base64, mimeType, dataUrl });
    };
    reader.readAsDataURL(file);
  }

  function showImagePreview(shadow, imageData) {
    const preview = shadow.getElementById('img-preview');
    const placeholder = shadow.getElementById('img-placeholder');
    const clearBtn = shadow.getElementById('btn-clear-img');

    const dataUrl = imageData.dataUrl || `data:${imageData.mimeType};base64,${imageData.base64}`;
    preview.src = dataUrl;
    preview.style.display = 'block';
    placeholder.style.display = 'none';
    clearBtn.style.display = 'flex';
  }

  // ── Generate ──────────────────────────────────────────────────────────────

  async function generate(shadow, inputText, imageData) {
    const count = parseInt(shadow.getElementById('count-slider').value, 10);
    const extra = shadow.getElementById('extra-context').value.trim();

    if (!inputText && !extra && !imageData) {
      setStatus(shadow, 'Add product context, notes, or an image first.', 'error');
      return;
    }

    const btn = shadow.getElementById('btn-generate');
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Generating…';
    setStatus(shadow, '');
    shadow.getElementById('results-section').style.display = 'none';

    try {
      const result = await new Promise((resolve, reject) => {
        chrome.runtime.sendMessage(
          {
            type: 'callGemini',
            inputText: inputText || extra,
            extra: inputText ? extra : '',
            count,
            imageData: imageData || null
          },
          (res) => {
            if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
            if (res?.error) return reject(new Error(res.error));
            resolve(res);
          }
        );
      });

      const names = parseNames(result.text);
      if (!names.length) throw new Error('No names returned — try again.');
      showResults(shadow, names);
      setStatus(shadow, `${names.length} names — click any to copy`, 'success');
    } catch (e) {
      setStatus(shadow, e.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Generate Names';
    }
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  function parseNames(raw) {
    const cleaned = raw.replace(/```[\w]*\s*/g, '').replace(/```/g, '').trim();
    const full = cleaned.match(/\[[\s\S]*\]/);
    if (full) {
      try {
        const arr = JSON.parse(full[0]);
        if (Array.isArray(arr)) return arr.filter(n => typeof n === 'string' && n.trim()).map(n => n.trim());
      } catch (_) {}
    }
    const strings = cleaned.match(/"((?:[^"\\]|\\.)*)"/g);
    if (strings && strings.length) {
      return strings.map(s => { try { return JSON.parse(s); } catch (_) { return s.slice(1, -1); } })
        .filter(s => s && s.trim().length > 0);
    }
    throw new Error('Could not parse names from response. Try generating again.');
  }

  function showResults(shadow, names) {
    const grid = shadow.getElementById('names-grid');
    shadow.getElementById('result-count').textContent = names.length;
    grid.innerHTML = '';
    names.forEach(name => {
      const card = document.createElement('div');
      card.className = 'name-card';
      card.innerHTML = `<div class="name-text">${esc(name)}</div><div class="hint">click to copy</div>`;
      card.addEventListener('click', () => {
        navigator.clipboard.writeText(name).then(() => {
          card.classList.add('copied');
          card.querySelector('.hint').textContent = 'copied!';
          setTimeout(() => { card.classList.remove('copied'); card.querySelector('.hint').textContent = 'click to copy'; }, 1800);
        });
      });
      grid.appendChild(card);
    });
    shadow.getElementById('results-section').style.display = 'block';
    setTimeout(() => shadow.getElementById('panel-body').scrollTo({ top: 99999, behavior: 'smooth' }), 60);
  }

  function setStatus(shadow, msg, type) {
    const el = shadow.getElementById('status');
    el.textContent = msg;
    el.className = 'status' + (type ? ' ' + type : '');
  }

  function copyAll(shadow, format) {
    const names = [...shadow.querySelectorAll('.name-text')].map(el => el.textContent);
    if (!names.length) return;
    const text = format === 'json' ? JSON.stringify(names, null, 2) : names.join('\n');
    navigator.clipboard.writeText(text).then(() => {
      const btn = shadow.getElementById(format === 'json' ? 'btn-copy-json' : 'btn-copy-list');
      const orig = btn.textContent;
      btn.textContent = 'Copied!';
      btn.classList.add('copied');
      setTimeout(() => { btn.textContent = orig; btn.classList.remove('copied'); }, 1800);
    });
  }

  function esc(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // ── HTML / CSS ────────────────────────────────────────────────────────────

  function renderHTML(inputText) {
    const preview = inputText
      ? `<div class="context-text">${esc(inputText.slice(0, 400))}${inputText.length > 400 ? '…' : ''}</div>`
      : `<div class="context-text empty">No text selected — describe the product in the notes below.</div>`;

    return `
<style>
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

#overlay {
  position: fixed; inset: 0;
  background: rgba(0,0,0,0.45);
  z-index: 2147483646;
  pointer-events: all;
}

#panel {
  position: fixed; top: 0; right: 0;
  width: 420px; max-width: 100vw; height: 100vh;
  background: #0f0f11;
  border-left: 1px solid #252530;
  display: flex; flex-direction: column;
  transform: translateX(100%);
  transition: transform 0.3s cubic-bezier(0.16, 1, 0.3, 1);
  pointer-events: all;
  z-index: 2147483647;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  color: #f0f0f0;
  box-shadow: -12px 0 48px rgba(0,0,0,0.65);
}

#panel-header {
  padding: 14px 16px;
  border-bottom: 1px solid #1c1c24;
  display: flex; align-items: center; gap: 10px;
  flex-shrink: 0;
}
.logo-icon {
  width: 30px; height: 30px;
  background: linear-gradient(135deg, #6366f1, #8b5cf6);
  border-radius: 8px;
  display: flex; align-items: center; justify-content: center;
  font-size: 15px; flex-shrink: 0;
}
.header-title { flex: 1; }
.header-title h2 { font-size: 14px; font-weight: 700; color: #fff; line-height: 1.2; }
.header-title p { font-size: 11px; color: #555; margin-top: 1px; }
.btn-icon {
  background: none; border: 1px solid #252530; color: #555;
  width: 28px; height: 28px; border-radius: 7px;
  cursor: pointer; font-size: 13px;
  display: flex; align-items: center; justify-content: center;
  transition: all 0.16s;
}
.btn-icon:hover { background: #1e1e28; color: #ccc; border-color: #3a3a50; }

#panel-body {
  flex: 1; overflow-y: auto;
  padding: 16px 16px 28px;
  scroll-behavior: smooth;
}
#panel-body::-webkit-scrollbar { width: 4px; }
#panel-body::-webkit-scrollbar-track { background: transparent; }
#panel-body::-webkit-scrollbar-thumb { background: #252530; border-radius: 2px; }

.section { margin-bottom: 14px; }

.label {
  display: block;
  font-size: 10px; font-weight: 700;
  text-transform: uppercase; letter-spacing: 0.09em;
  color: #444; margin-bottom: 7px;
}
.label-opt { font-weight: 400; text-transform: none; letter-spacing: 0; color: #333; }

.context-text {
  background: #111116; border: 1px solid #1e1e28; border-radius: 8px;
  padding: 10px 12px; font-size: 12.5px; color: #999; line-height: 1.55;
  max-height: 80px; overflow-y: auto; word-break: break-word;
}
.context-text.empty { color: #363646; font-style: italic; }

textarea {
  width: 100%; background: #111116; border: 1px solid #1e1e28; border-radius: 8px;
  color: #e0e0f0; font-size: 12.5px; padding: 10px 12px;
  outline: none; font-family: inherit; resize: vertical; min-height: 66px;
  transition: border-color 0.18s; line-height: 1.5;
}
textarea:focus { border-color: #6366f1; }
textarea::placeholder { color: #2e2e42; }

/* Image drop zone */
#img-drop {
  position: relative;
  border: 1.5px dashed #2a2a3a;
  border-radius: 10px;
  background: #111116;
  cursor: pointer;
  transition: border-color 0.18s, background 0.18s;
  overflow: hidden;
  min-height: 80px;
  display: flex; align-items: center; justify-content: center;
}
#img-drop:hover { border-color: #6366f1; background: #14141e; }
#img-drop.drag-over { border-color: #8b5cf6; background: #16102a; }

#img-placeholder {
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 5px; padding: 18px; text-align: center; pointer-events: none;
}
#img-placeholder span { font-size: 22px; }
#img-placeholder p { font-size: 12px; color: #555; line-height: 1.4; }
.img-label { color: #6366f1; cursor: pointer; }
.img-label:hover { text-decoration: underline; }

#img-preview {
  width: 100%; max-height: 180px;
  object-fit: contain;
  display: none;
  border-radius: 8px;
}

#btn-clear-img {
  position: absolute; top: 7px; right: 7px;
  background: rgba(0,0,0,0.7); border: 1px solid #333; color: #ccc;
  width: 24px; height: 24px; border-radius: 50%;
  cursor: pointer; font-size: 12px;
  display: none; align-items: center; justify-content: center;
  transition: all 0.15s; z-index: 2;
}
#btn-clear-img:hover { background: rgba(0,0,0,0.9); color: #fff; border-color: #f87171; }

/* Count */
.count-row { display: flex; align-items: center; gap: 14px; }
.count-big {
  font-size: 30px; font-weight: 800; color: #7c7cf8;
  min-width: 46px; text-align: center; flex-shrink: 0; line-height: 1;
}
.slider-wrap { flex: 1; }
input[type="range"] { width: 100%; accent-color: #6366f1; cursor: pointer; }
.range-labels { display: flex; justify-content: space-between; font-size: 9px; color: #333; margin-top: 4px; }

.btn-generate {
  width: 100%; padding: 13px;
  background: linear-gradient(135deg, #6366f1, #7c3aed);
  color: white; border: none; border-radius: 10px;
  font-size: 14px; font-weight: 700; cursor: pointer;
  transition: all 0.18s; letter-spacing: 0.02em;
  display: flex; align-items: center; justify-content: center; gap: 8px;
}
.btn-generate:hover { opacity: 0.88; }
.btn-generate:active { transform: scale(0.98); }
.btn-generate:disabled { opacity: 0.4; cursor: not-allowed; transform: none; }

.status { font-size: 12px; color: #555; min-height: 18px; text-align: center; margin-top: 8px; line-height: 1.4; }
.status.success { color: #4ade80; }
.status.error { color: #f87171; }

@keyframes spin { to { transform: rotate(360deg); } }
.spinner {
  width: 14px; height: 14px;
  border: 2px solid rgba(255,255,255,0.2); border-top-color: white;
  border-radius: 50%; animation: spin 0.75s linear infinite; display: inline-block;
}

#results-section { display: none; margin-top: 22px; }
.results-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px; }
.results-count { font-size: 12px; color: #555; }
.results-count span { color: #a78bfa; font-weight: 700; }
.copy-btns { display: flex; gap: 6px; }
.btn-copy {
  background: #18181f; border: 1px solid #252530; color: #777;
  padding: 5px 10px; border-radius: 6px; font-size: 11px; font-weight: 600;
  cursor: pointer; transition: all 0.16s;
}
.btn-copy:hover { background: #20202e; color: #ddd; border-color: #6366f1; }
.btn-copy.copied { color: #4ade80; border-color: #4ade80; }

.names-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.name-card {
  background: #18181f; border: 1px solid #252530; border-radius: 9px;
  padding: 12px 14px; cursor: pointer; transition: all 0.15s;
}
.name-card:hover { border-color: #6366f1; background: #1c1c2a; transform: translateY(-1px); }
.name-card.copied { border-color: #4ade80; background: #0c1a10; }
.name-text { font-size: 13px; font-weight: 600; color: #e0e0f0; line-height: 1.4; }
.name-card.copied .name-text { color: #4ade80; }
.hint { font-size: 10px; color: #333; margin-top: 4px; }
.name-card:hover .hint { color: #6366f1; }
.name-card.copied .hint { color: #4ade80; }
</style>

<div id="overlay"></div>
<div id="panel">
  <div id="panel-header">
    <div class="logo-icon">✨</div>
    <div class="header-title">
      <h2>Name Generator</h2>
      <p>Powered by Gemini AI</p>
    </div>
    <button class="btn-icon" id="open-config" title="Settings &amp; Prompts">⚙</button>
    <button class="btn-icon" id="btn-close" title="Close">✕</button>
  </div>

  <div id="panel-body">

    <div class="section">
      <span class="label">Product Context</span>
      ${preview}
    </div>

    <div class="section">
      <span class="label">Product Image <span class="label-opt">(optional — or right-click any image)</span></span>
      <div id="img-drop">
        <div id="img-placeholder">
          <span>🖼</span>
          <p>Drop an image here or click to upload</p>
        </div>
        <img id="img-preview" alt="Product image preview">
        <button id="btn-clear-img" title="Remove image">✕</button>
      </div>
      <input type="file" id="img-input" accept="image/*" style="display:none">
    </div>

    <div class="section">
      <span class="label">Additional Notes <span class="label-opt">(optional)</span></span>
      <textarea id="extra-context" placeholder="e.g. Men's linen polo, summer, urban professionals 25–40…"></textarea>
    </div>

    <div class="section">
      <span class="label">Number of Names</span>
      <div class="count-row">
        <div class="count-big" id="count-display">20</div>
        <div class="slider-wrap">
          <input type="range" id="count-slider" min="10" max="50" value="20" step="5">
          <div class="range-labels"><span>10</span><span>20</span><span>30</span><span>40</span><span>50</span></div>
        </div>
      </div>
    </div>

    <button class="btn-generate" id="btn-generate">Generate Names</button>
    <div class="status" id="status"></div>

    <div id="results-section">
      <div class="results-header">
        <div class="results-count">Generated <span id="result-count">0</span> names</div>
        <div class="copy-btns">
          <button class="btn-copy" id="btn-copy-list">Copy List</button>
          <button class="btn-copy" id="btn-copy-json">Copy JSON</button>
        </div>
      </div>
      <div class="names-grid" id="names-grid"></div>
    </div>

  </div>
</div>`;
  }

  } catch (e) {
    console.error('[Name Generator] Panel error:', e);
  }
})();
