// Store Kit snippet library: paste-ready Shopify sections and HTML blocks.
// A few starters ship with the desk; the owner adds their own. [[tokens]] are
// filled from the selected brand when copied (see TOKENS).
import { iso, newId } from './repo.js';
import { ensureKitSchema } from './schema.js';
import { canonicalFacts, cleanFacts } from './facts.js';

export const CATEGORIES = ['Home', 'Product page', 'Trust', 'Policies', 'FAQ', 'Utility', 'Other'];

export const TOKENS = [
  ['brand', 'Brand name'],
  ['domain', 'Domain'],
  ['email', 'Support email'],
  ['phone', 'Phone'],
  ['entity', 'Legal entity'],
  ['address', 'Registered address'],
  ['returns_address', 'Returns address'],
  ['hours', 'Support hours'],
  ['processing', 'Processing sentence'],
  ['delivery', 'Delivery sentence'],
  ['shipping_cost', 'Shipping cost sentence'],
  ['returns', 'Returns sentence'],
  ['return_shipping', 'Return shipping sentence'],
  ['refund', 'Refund sentence'],
  ['payments', 'Payments sentence'],
  ['duties', 'Duties sentence'],
  ['return_window', 'Return window (days)'],
];

export function tokenValues(brand) {
  if (!brand) return {};
  const f = cleanFacts(brand.facts || {});
  const c = canonicalFacts(brand);
  return {
    brand: brand.name,
    domain: f.domain,
    email: f.email,
    phone: f.phone,
    entity: f.entity_name,
    address: f.registered_address,
    returns_address: f.returns_address,
    hours: f.hours ? `${f.hours}, ${f.timezone}` : '',
    processing: c.processing || '',
    delivery: c.delivery || '',
    shipping_cost: c.shipping_cost || '',
    returns: c.returns || '',
    return_shipping: c.return_shipping || '',
    refund: c.refund || '',
    payments: c.payments || '',
    duties: c.duties || '',
    return_window: String(f.return_window),
  };
}

const SEEDS = [
  {
    name: 'Trust bar',
    category: 'Trust',
    description: 'Four small icons with one-line promises. Under the hero or above the footer.',
    code: `{%- comment -%} Trust bar — section {%- endcomment -%}
<div class="mk-trust page-width">
  {%- for block in section.blocks -%}
    <div class="mk-trust__item" {{ block.shopify_attributes }}>
      <span class="mk-trust__icon">{{ block.settings.icon }}</span>
      <strong>{{ block.settings.title }}</strong>
      <span>{{ block.settings.text }}</span>
    </div>
  {%- endfor -%}
</div>
{% style %}
  .mk-trust { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 24px; padding: 36px 0; text-align: center; }
  .mk-trust__item { display: grid; gap: 4px; font-size: 14px; }
  .mk-trust__icon { font-size: 22px; }
  .mk-trust__item span:last-child { opacity: .7; }
  @media (max-width: 749px) { .mk-trust { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 18px; } }
{% endstyle %}
{% schema %}
{
  "name": "Trust bar",
  "blocks": [
    { "type": "item", "name": "Item", "settings": [
      { "type": "text", "id": "icon", "label": "Icon (emoji)", "default": "✓" },
      { "type": "text", "id": "title", "label": "Title", "default": "Free shipping" },
      { "type": "text", "id": "text", "label": "Text", "default": "On every order" }
    ] }
  ],
  "presets": [{ "name": "Trust bar", "blocks": [
    { "type": "item", "settings": { "icon": "🚚", "title": "Free shipping", "text": "On every order" } },
    { "type": "item", "settings": { "icon": "↩︎", "title": "[[return_window]]-day returns", "text": "From delivery" } },
    { "type": "item", "settings": { "icon": "🔒", "title": "Secure checkout", "text": "Encrypted payments" } },
    { "type": "item", "settings": { "icon": "✉︎", "title": "Real support", "text": "[[email]]" } }
  ] }]
}
{% endschema %}`,
  },
  {
    name: 'FAQ accordion',
    category: 'FAQ',
    description: 'Question blocks that open and close. No JavaScript.',
    code: `<div class="mk-faq page-width">
  {%- if section.settings.heading != blank -%}<h2>{{ section.settings.heading }}</h2>{%- endif -%}
  {%- for block in section.blocks -%}
    <details class="mk-faq__item" {{ block.shopify_attributes }}>
      <summary>{{ block.settings.question }}</summary>
      <div class="mk-faq__a">{{ block.settings.answer }}</div>
    </details>
  {%- endfor -%}
</div>
{% style %}
  .mk-faq { max-width: 760px; margin: 0 auto; padding: 48px 20px; }
  .mk-faq h2 { text-align: center; margin-bottom: 24px; }
  .mk-faq__item { border-bottom: 1px solid rgba(0,0,0,.12); }
  .mk-faq__item summary { cursor: pointer; list-style: none; padding: 18px 0; font-weight: 600; display: flex; justify-content: space-between; }
  .mk-faq__item summary::after { content: '+'; font-weight: 400; }
  .mk-faq__item[open] summary::after { content: '–'; }
  .mk-faq__a { padding: 0 0 18px; opacity: .8; line-height: 1.6; }
{% endstyle %}
{% schema %}
{
  "name": "FAQ accordion",
  "settings": [{ "type": "text", "id": "heading", "label": "Heading", "default": "Questions" }],
  "blocks": [{ "type": "qa", "name": "Question", "settings": [
    { "type": "text", "id": "question", "label": "Question", "default": "Where do orders ship from?" },
    { "type": "richtext", "id": "answer", "label": "Answer", "default": "<p>Answer</p>" }
  ] }],
  "presets": [{ "name": "FAQ accordion", "blocks": [
    { "type": "qa", "settings": { "question": "How long does delivery take?", "answer": "<p>[[processing]] [[delivery]]</p>" } },
    { "type": "qa", "settings": { "question": "How much is shipping?", "answer": "<p>[[shipping_cost]]</p>" } },
    { "type": "qa", "settings": { "question": "Can I return my order?", "answer": "<p>[[returns]] [[return_shipping]]</p>" } },
    { "type": "qa", "settings": { "question": "When do I get my refund?", "answer": "<p>[[refund]]</p>" } }
  ] }]
}
{% endschema %}`,
  },
  {
    name: 'Who you\u2019re dealing with',
    category: 'Policies',
    description: 'The identity block every policy page should end with. Paste into the page HTML editor.',
    code: `<h3>Who you're dealing with</h3>
<p>[[brand]] is operated by [[entity]].<br>
Registered business address: [[address]].<br>
Returns address (returns only): [[returns_address]]. Neither address is a store.<br>
Email: <a href="mailto:[[email]]">[[email]]</a><br>
Phone: [[phone]]<br>
Support hours: [[hours]].</p>`,
  },
  {
    name: 'Product info tabs',
    category: 'Product page',
    description: 'Shipping, returns and payment rows for the product page (Custom Liquid block).',
    code: `<div class="mk-pinfo">
  <details open><summary>Shipping</summary><p>[[processing]] [[delivery]] [[shipping_cost]]</p></details>
  <details><summary>Returns</summary><p>[[returns]] [[return_shipping]] [[refund]]</p></details>
  <details><summary>Payment</summary><p>[[payments]]</p></details>
</div>
<style>
  .mk-pinfo details { border-top: 1px solid rgba(0,0,0,.1); padding: 12px 0; }
  .mk-pinfo summary { cursor: pointer; font-weight: 600; list-style: none; display: flex; justify-content: space-between; }
  .mk-pinfo summary::after { content: '+'; }
  .mk-pinfo details[open] summary::after { content: '–'; }
  .mk-pinfo p { margin: 10px 0 0; font-size: 14px; line-height: 1.6; opacity: .8; }
</style>`,
  },
  {
    name: 'Image with text',
    category: 'Home',
    description: 'Half image, half text with a button. Image side switches on mobile.',
    code: `<div class="mk-iwt page-width{% if section.settings.flip %} mk-iwt--flip{% endif %}">
  <div class="mk-iwt__media">
    {%- if section.settings.image -%}
      {{ section.settings.image | image_url: width: 1400 | image_tag: loading: 'lazy', sizes: '(min-width: 750px) 50vw, 100vw' }}
    {%- else -%}
      {{ 'lifestyle-1' | placeholder_svg_tag }}
    {%- endif -%}
  </div>
  <div class="mk-iwt__text">
    <h2>{{ section.settings.heading }}</h2>
    <p>{{ section.settings.text }}</p>
    {%- if section.settings.button_label != blank -%}
      <a class="button" href="{{ section.settings.button_link }}">{{ section.settings.button_label }}</a>
    {%- endif -%}
  </div>
</div>
{% style %}
  .mk-iwt { display: grid; grid-template-columns: 1fr 1fr; gap: 48px; align-items: center; padding: 56px 0; }
  .mk-iwt--flip .mk-iwt__media { order: 2; }
  .mk-iwt__media img, .mk-iwt__media svg { width: 100%; height: auto; display: block; }
  .mk-iwt__text h2 { margin: 0 0 12px; }
  .mk-iwt__text p { line-height: 1.7; opacity: .8; margin: 0 0 20px; }
  @media (max-width: 749px) { .mk-iwt { grid-template-columns: 1fr; gap: 20px; padding: 32px 0; } .mk-iwt--flip .mk-iwt__media { order: 0; } }
{% endstyle %}
{% schema %}
{
  "name": "Image with text",
  "settings": [
    { "type": "image_picker", "id": "image", "label": "Image" },
    { "type": "checkbox", "id": "flip", "label": "Image on the right", "default": false },
    { "type": "text", "id": "heading", "label": "Heading", "default": "Made for everyday" },
    { "type": "textarea", "id": "text", "label": "Text", "default": "A short line about the collection." },
    { "type": "text", "id": "button_label", "label": "Button label", "default": "Shop now" },
    { "type": "url", "id": "button_link", "label": "Button link" }
  ],
  "presets": [{ "name": "Image with text" }]
}
{% endschema %}`,
  },
  {
    name: 'Announcement marquee',
    category: 'Utility',
    description: 'Slow scrolling bar of short messages. Pauses on hover.',
    code: `<div class="mk-marquee" style="background: {{ section.settings.bg }}; color: {{ section.settings.fg }};">
  <div class="mk-marquee__track">
    {%- for i in (1..2) -%}
      {%- for block in section.blocks -%}<span {{ block.shopify_attributes }}>{{ block.settings.text }}</span>{%- endfor -%}
    {%- endfor -%}
  </div>
</div>
{% style %}
  .mk-marquee { overflow: hidden; white-space: nowrap; font-size: 13px; letter-spacing: .04em; padding: 10px 0; }
  .mk-marquee__track { display: inline-flex; gap: 56px; animation: mk-scroll 30s linear infinite; padding-left: 56px; }
  .mk-marquee:hover .mk-marquee__track { animation-play-state: paused; }
  @keyframes mk-scroll { to { transform: translateX(-50%); } }
  @media (prefers-reduced-motion: reduce) { .mk-marquee__track { animation: none; } }
{% endstyle %}
{% schema %}
{
  "name": "Announcement marquee",
  "settings": [
    { "type": "color", "id": "bg", "label": "Background", "default": "#111111" },
    { "type": "color", "id": "fg", "label": "Text", "default": "#ffffff" }
  ],
  "blocks": [{ "type": "msg", "name": "Message", "settings": [{ "type": "text", "id": "text", "label": "Text", "default": "Free shipping on every order" }] }],
  "presets": [{ "name": "Announcement marquee", "blocks": [
    { "type": "msg", "settings": { "text": "Free shipping on every order" } },
    { "type": "msg", "settings": { "text": "[[return_window]]-day returns" } },
    { "type": "msg", "settings": { "text": "Questions? [[email]]" } }
  ] }]
}
{% endschema %}`,
  },
  {
    name: 'Size chart (cm / in)',
    category: 'Product page',
    description: 'Table with a cm / inch switch. Edit the rows in cm; inches are worked out.',
    code: `<div class="mk-size">
  <div class="mk-size__toggle">
    <label><input type="radio" name="mk-unit" checked onclick="this.closest('.mk-size').dataset.unit='cm'"> cm</label>
    <label><input type="radio" name="mk-unit" onclick="this.closest('.mk-size').dataset.unit='in'"> in</label>
  </div>
  <table>
    <thead><tr><th>Size</th><th>Bust</th><th>Waist</th><th>Hips</th></tr></thead>
    <tbody>
      <tr><td>S</td><td data-cm="86">86</td><td data-cm="68">68</td><td data-cm="94">94</td></tr>
      <tr><td>M</td><td data-cm="90">90</td><td data-cm="72">72</td><td data-cm="98">98</td></tr>
      <tr><td>L</td><td data-cm="96">96</td><td data-cm="78">78</td><td data-cm="104">104</td></tr>
      <tr><td>XL</td><td data-cm="102">102</td><td data-cm="84">84</td><td data-cm="110">110</td></tr>
    </tbody>
  </table>
</div>
<style>
  .mk-size table { width: 100%; border-collapse: collapse; font-size: 14px; }
  .mk-size th, .mk-size td { padding: 10px; border-bottom: 1px solid rgba(0,0,0,.1); text-align: center; }
  .mk-size__toggle { display: flex; gap: 16px; margin-bottom: 10px; font-size: 14px; }
  .mk-size[data-unit="in"] td[data-cm] { font-size: 0; }
  .mk-size[data-unit="in"] td[data-cm]::after { font-size: 14px; content: attr(data-in); }
</style>
<script>
  document.querySelectorAll('.mk-size td[data-cm]').forEach(function (td) { td.dataset.in = (td.dataset.cm / 2.54).toFixed(1); });
</script>`,
  },
];

export function seedSnippets(db) {
  ensureKitSchema(db);
  const have = db.prepare('SELECT COUNT(*) AS n FROM kit_snippets').get().n;
  if (have) return 0;
  const insert = db.prepare('INSERT INTO kit_snippets (id, name, category, description, code, builtin, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)');
  const stamp = iso();
  SEEDS.forEach((s, i) => insert.run(newId('ks'), s.name, s.category, s.description, s.code, i, stamp, stamp));
  return SEEDS.length;
}

function present(r) {
  return { id: r.id, name: r.name, category: r.category, description: r.description, code: r.code, builtin: Boolean(r.builtin), updated_at: r.updated_at };
}

export function listSnippets(db) {
  seedSnippets(db);
  return db.prepare('SELECT * FROM kit_snippets ORDER BY position, created_at').all().map(present);
}

function cleanSnippet(input, base = {}) {
  const name = String(input.name ?? base.name ?? '').trim().slice(0, 120);
  if (!name) throw new Error('Name is required.');
  const code = String(input.code ?? base.code ?? '');
  if (!code.trim()) throw new Error('Paste the code.');
  if (code.length > 200000) throw new Error('Snippet is too large.');
  const category = CATEGORIES.includes(input.category) ? input.category : (base.category || 'Other');
  return { name, code, category, description: String(input.description ?? base.description ?? '').trim().slice(0, 300) };
}

export function createSnippet(db, input) {
  ensureKitSchema(db);
  const s = cleanSnippet(input);
  const id = newId('ks');
  const pos = db.prepare('SELECT COALESCE(MIN(position), 0) - 1 AS p FROM kit_snippets').get().p;
  const stamp = iso();
  db.prepare('INSERT INTO kit_snippets (id, name, category, description, code, builtin, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)')
    .run(id, s.name, s.category, s.description, s.code, pos, stamp, stamp);
  return present(db.prepare('SELECT * FROM kit_snippets WHERE id = ?').get(id));
}

export function updateSnippet(db, id, input) {
  const row = db.prepare('SELECT * FROM kit_snippets WHERE id = ?').get(id);
  if (!row) throw new Error('Snippet not found.');
  const s = cleanSnippet(input, row);
  db.prepare('UPDATE kit_snippets SET name = ?, category = ?, description = ?, code = ?, updated_at = ? WHERE id = ?')
    .run(s.name, s.category, s.description, s.code, iso(), id);
  return present(db.prepare('SELECT * FROM kit_snippets WHERE id = ?').get(id));
}

export function deleteSnippet(db, id) {
  return db.prepare('DELETE FROM kit_snippets WHERE id = ?').run(id).changes > 0;
}
