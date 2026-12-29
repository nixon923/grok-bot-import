// Rough preview for a Shopify section: fills section/block settings from the
// schema defaults and presets, drops the rest of the Liquid. Good enough to
// see the layout; Shopify renders the real thing.

function parseSchema(code) {
  const m = String(code).match(/\{%-?\s*schema\s*-?%\}([\s\S]*?)\{%-?\s*endschema\s*-?%\}/);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

function defaults(settings = []) {
  const out = {};
  for (const s of settings) if (s && s.id) out[s.id] = s.default ?? '';
  return out;
}

function fillVars(text, scope) {
  return text.replace(/\{\{-?\s*([\w.]+)([^}]*)-?\}\}/g, (_, path) => {
    const parts = path.split('.');
    let v = scope;
    for (const p of parts) v = v == null ? undefined : v[p];
    if (v == null || typeof v === 'object') return '';
    return String(v);
  });
}

export function liquidPreview(code) {
  const source = String(code || '');
  const schema = parseSchema(source);
  let body = source.replace(/\{%-?\s*schema\s*-?%\}[\s\S]*?\{%-?\s*endschema\s*-?%\}/, '');
  body = body.replace(/\{%-?\s*comment\s*-?%\}[\s\S]*?\{%-?\s*endcomment\s*-?%\}/g, '');
  body = body.replace(/\{%-?\s*style\s*-?%\}/g, '<style>').replace(/\{%-?\s*endstyle\s*-?%\}/g, '</style>');

  const sectionSettings = defaults(schema?.settings);
  const blockDefs = Object.fromEntries((schema?.blocks || []).map((b) => [b.type, defaults(b.settings)]));
  const preset = schema?.presets?.[0] || {};
  Object.assign(sectionSettings, preset.settings || {});
  const blocks = (preset.blocks || []).map((b) => ({ settings: { ...(blockDefs[b.type] || {}), ...(b.settings || {}) }, shopify_attributes: '' }));

  // Loop over section.blocks (one level).
  body = body.replace(/\{%-?\s*for\s+block\s+in\s+section\.blocks\s*-?%\}([\s\S]*?)\{%-?\s*endfor\s*-?%\}/g, (_, inner) => blocks.map((block) => fillVars(inner, { block, section: { settings: sectionSettings } })).join(''));
  // Simple numeric loops render twice.
  body = body.replace(/\{%-?\s*for\s+\w+\s+in\s+\(\d+\.\.(\d+)\)\s*-?%\}([\s\S]*?)\{%-?\s*endfor\s*-?%\}/g, (_, n, inner) => inner.repeat(Math.min(3, Number(n) || 1)));
  // Placeholder images.
  body = body.replace(/\{\{-?\s*'[\w-]+'\s*\|\s*placeholder_svg_tag[^}]*\}\}/g, '<div style="aspect-ratio:4/3;background:linear-gradient(135deg,#e9e6e1,#cfc9c0)"></div>');
  body = fillVars(body, { section: { settings: sectionSettings, id: 'preview' } });
  // Drop remaining tags, keep their content.
  body = body.replace(/\{%-?[\s\S]*?-?%\}/g, '');
  return body;
}

export function previewDoc(code) {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>
body{margin:0;font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1d1d1f;background:#fff}
.page-width{max-width:1100px;margin:0 auto;padding:0 24px}
.button{display:inline-block;background:#111;color:#fff;padding:12px 22px;text-decoration:none;font-size:14px}
h2{font-size:26px;letter-spacing:-.01em;margin:0 0 10px}
img{max-width:100%}
</style>${liquidPreview(code)}`;
}
