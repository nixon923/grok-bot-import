import { isSizeOptionName, translateVariant, normalizeLang } from './locale.js';
/**
 * Clothing size chart utilities for Import v2.
 *
 * - Convert AI-extracted size_chart JSON → sanitized HTML table
 * - Apply sizeShiftDown1/2 to variant size labels (CN runs small vs Western)
 * - Detect if a clothing product needs a size chart and hasn't got one
 */

// Clothing department tags that should have a size chart
const CLOTHING_DEPT_TAGS = new Set([
  'CLOTHING', 'APPAREL', 'TOPS', 'DRESSES', 'BOTTOMS', 'PANTS', 'TROUSERS',
  'JEANS', 'SHORTS', 'JOGGERS', 'SKIRTS', 'SHIRTS', 'BLOUSES', 'TEES',
  'KNITS', 'HOODS', 'SETS', 'OUTERWEAR', 'SWIMWEAR', 'COATS', 'JACKETS',
]);

/**
 * Returns true if the product's tags indicate it's a clothing item that
 * typically needs a size chart.
 * @param {string[]} tags
 */
export function isClothingProduct(tags) {
  if (!Array.isArray(tags)) return false;
  for (const t of tags) {
    if (CLOTHING_DEPT_TAGS.has(String(t).toUpperCase())) return true;
  }
  return false;
}

// Allowed HTML attributes on size chart elements
const ALLOWED_ATTRS = new Set(['style', 'colspan', 'rowspan', 'align', 'valign', 'width']);
const ALLOWED_TAGS = new Set(['table', 'thead', 'tbody', 'tr', 'th', 'td', 'p', 'strong', 'div', 'br', 'h3', 'span']);

/**
 * Sanitize a size chart HTML string to only allow safe tags/attributes.
 * Strips script, style, and event handlers. Safe for Shopify descriptionHtml.
 * @param {string} html
 * @returns {string}
 */
function unwrapSizeChartRaw(html) {
  let s = String(html || '').trim();
  if (!s) return '';
  s = s.replace(/^```[a-z]*\s*/i, '').replace(/\s*```\s*$/i, '');
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') s = parsed;
      else s = s.slice(1, -1);
    } catch {
      s = s.slice(1, -1);
    }
  }
  if (s.includes('\\n') && !s.includes('\n')) {
    s = s.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t').replace(/\\"/g, '"');
  }
  if (s.startsWith('"') || s.startsWith('{')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') s = parsed;
    } catch { /* keep s */ }
  }
  return s;
}

export function sanitizeSizeChartHtml(html) {
  if (!html) return '';
  let out = unwrapSizeChartRaw(html);
  // Strip script and style blocks
  out = String(out)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
  // Strip event handlers (on*)
  out = out.replace(/\s+on\w+\s*=\s*(['"])[^'"]*\1/gi, '');
  out = out.replace(/\s+on\w+\s*=\s*[^\s>]*/gi, '');
  // Strip href javascript:
  out = out.replace(/href\s*=\s*(['"])javascript:[^'"]*\1/gi, '');
  // Strip disallowed tags (keep content)
  out = out.replace(/<\/?([a-z][a-z0-9]*)\b[^>]*>/gi, (match, tag) => {
    if (ALLOWED_TAGS.has(tag.toLowerCase())) return match;
    return ''; // strip tag but keep content
  });
  return out.trim();
}

/**
 * Convert an AI-extracted size_chart object to a sanitized HTML table string.
 * size_chart = { headers: string[], rows: string[][] }
 * Returns '' if the chart is missing or malformed.
 * @param {{ headers: string[], rows: string[][] }|null|undefined} chart
 * @returns {string}
 */
export function sizeChartToHtml(chart) {
  return renderSizeChartHtml(chart);
}

// ---------------------------------------------------------------------------
// Store size chart format
//
//   <h3>Size Chart</h3>
//   <table class="size-chart"><thead><tr><th class="header">SIZE</th>
//   <th class="header">BUST<br><span>(in / cm)</span></th>...</tr></thead>
//   <tbody><tr><td class="label">S</td><td>33 / 84</td>...</tr>...</tbody></table>
//
// The stores style `.size-chart`, `.header` and `.label` with their own CSS, so the markup
// has no inline styles. Every chart that reaches Shopify or the desk goes through here.
// ---------------------------------------------------------------------------

const CM_PER_IN = 2.54;

function escHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function decodeEntities(s) {
  return String(s ?? '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, '&');
}

function cellText(inner) {
  return decodeEntities(String(inner ?? '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

// Columns that hold a size system or an age, not a measurement: shown as printed, no unit.
const RAW_COLUMN_RE = /^(US|UK|EU|AU|CN|JP|IT|FR|DE|INTL|ASIA)\b|\bSIZE\b|\bAGE\b/;
const KG_PER_LB = 0.45359237;

/** "Bust (cm)" -> { name: 'BUST', unit: 'cm' }; "BUST (in / cm)" -> unit 'both'; "WEIGHT (kg)" -> 'kg'. */
function parseChartHeader(raw) {
  const text = cellText(raw);
  const match = text.match(/^(.*?)\s*[(（]([^)）]*)[)）]\s*$/);
  const name = (match ? match[1] : text).trim().toUpperCase();
  const unitText = (match ? match[2] : '').toLowerCase();
  let unit = '';
  const inch = /\bin\b|inch|zoll|pouces?|\bpo\b|pulg|pollici|"|″/;
  const kg = /kg|公斤/;
  const lb = /\blbs?\b/;
  if (RAW_COLUMN_RE.test(name) && !unitText) unit = 'raw';
  else if (kg.test(unitText) && lb.test(unitText)) unit = 'lbkg';
  else if (kg.test(unitText)) unit = 'kg';
  else if (lb.test(unitText)) unit = 'lb';
  else if (inch.test(unitText) && /cm|厘米/.test(unitText)) unit = 'both';
  else if (/cm|厘米/.test(unitText)) unit = 'cm';
  else if (inch.test(unitText)) unit = 'in';
  else if (/WEIGHT|GEWICHT|POIDS|PESO|体重/.test(name)) unit = 'kg';
  return { name, unit };
}

function headerUnitText(unit, inchWord) {
  if (unit === 'raw') return '';
  if (unit === 'kg' || unit === 'lb' || unit === 'lbkg') return '(lb / kg)';
  return `(${inchWord} / cm)`;
}

function trimNumber(n) {
  return String(Number(Number(n).toFixed(1)));
}

/** Show a measurement as "in / cm". cm is assumed when the header names no unit. */
function formatChartValue(raw, unit) {
  const value = cellText(raw);
  if (!value) return '';
  if (unit === 'raw') return value;
  if (unit === 'both' || unit === 'lbkg') return value.replace(/\s*\/\s*/g, ' / ');
  const num = '(\\d+(?:\\.\\d+)?)';
  const bare = value.replace(/\s*(cm|kg|lbs?|in|厘米|公斤)$/i, '');
  const single = bare.match(new RegExp(`^${num}$`));
  const range = bare.match(new RegExp(`^${num}\\s*[-~–]\\s*${num}$`));
  if (unit === 'kg' || unit === 'lb') {
    // Shown as "lb / kg".
    const lbOf = (n) => (unit === 'kg' ? Math.round(Number(n) / KG_PER_LB) : trimNumber(n));
    const kgOf = (n) => (unit === 'kg' ? trimNumber(n) : Math.round(Number(n) * KG_PER_LB));
    if (single) return `${lbOf(single[1])} / ${kgOf(single[1])}`;
    if (range) return `${lbOf(range[1])}-${lbOf(range[2])} / ${kgOf(range[1])}-${kgOf(range[2])}`;
    return value;
  }
  const toIn = (n) => Math.round(Number(n) / CM_PER_IN);
  const toCm = (n) => Math.round(Number(n) * CM_PER_IN);
  if (unit === 'in') {
    if (single) return `${trimNumber(single[1])} / ${toCm(single[1])}`;
    if (range) return `${trimNumber(range[1])}-${trimNumber(range[2])} / ${toCm(range[1])}-${toCm(range[2])}`;
    return value;
  }
  if (single) return `${toIn(single[1])} / ${trimNumber(single[1])}`;
  if (range) return `${toIn(range[1])}-${toIn(range[2])} / ${trimNumber(range[1])}-${trimNumber(range[2])}`;
  return value;
}

/**
 * Render { headers, rows } in the store's size chart format. The first column is the size.
 * Returns '' when the chart is missing or malformed.
 * @param {{ headers: string[], rows: string[][] }|null|undefined} chart
 */
/**
 * Size labels currently sold on the listing (shopifyOptions Size values, after
 * size up/down and deleted sizes). Empty when the listing has no size option.
 */
export function listingSizeLabels(payload = {}) {
  const opts = Array.isArray(payload.shopifyOptions) ? payload.shopifyOptions : [];
  const sizeOpt = opts.find((o) => isSizeOptionName(o.name || ''));
  const labels = [];
  if (sizeOpt) {
    for (const v of sizeOpt.values || []) {
      const label = String(v.name || v.value || '').trim();
      if (label) labels.push(label);
    }
    if (!labels.length && Array.isArray(payload.variantCombinations)) {
      const idx = opts.indexOf(sizeOpt);
      for (const combo of payload.variantCombinations) {
        const label = String(combo?.optionValues?.[idx] || '').trim();
        if (label) labels.push(label);
      }
    }
  }
  return [...new Set(labels)];
}

function canonSizeLabel(s) {
  const upper = String(s || '').toUpperCase().trim().replace(/\s+/g, '');
  return SIZE_ALIASES[upper] || upper;
}

/** True when no allow-list is given, or the row's size is one of the listing sizes (2XL ≡ XXL). */
export function chartRowSizeAllowed(label, allowedSizes) {
  if (!allowedSizes || !allowedSizes.length) return true;
  const wanted = new Set(allowedSizes.map(canonSizeLabel).filter(Boolean));
  return wanted.has(canonSizeLabel(label));
}

// ---------------------------------------------------------------------------
// Size chart words per store language (title, SIZE column, inch unit, measurements).
// English stays the stored form; other languages are applied when the chart is shown or pushed.
// ---------------------------------------------------------------------------

const CHART_TEXT = {
  de: { title: 'Größentabelle', size: 'GRÖSSE', inch: 'Zoll' },
  fr: { title: 'Guide des tailles', size: 'TAILLE', inch: 'po' },
  nl: { title: 'Maattabel', size: 'MAAT', inch: 'inch' },
  es: { title: 'Guía de tallas', size: 'TALLA', inch: 'pulg.' },
  it: { title: 'Tabella taglie', size: 'TAGLIA', inch: 'pollici' },
};

// [English header(s)], de, fr, nl, es, it
const CHART_HEADER_ROWS = [
  [['BUST'], 'BRUST', 'POITRINE', 'BORST', 'BUSTO', 'BUSTO'],
  [['CHEST'], 'BRUST', 'POITRINE', 'BORST', 'PECHO', 'TORACE'],
  [['UNDERBUST', 'UNDER BUST'], 'UNTERBRUST', 'SOUS-POITRINE', 'ONDERBORST', 'BAJO BUSTO', 'SOTTOSENO'],
  [['WAIST', 'WAISTLINE'], 'TAILLE', 'TOUR DE TAILLE', 'TAILLE', 'CINTURA', 'VITA'],
  [['HIP', 'HIPS'], 'HÜFTE', 'HANCHES', 'HEUP', 'CADERA', 'FIANCHI'],
  [['LENGTH', 'TOP LENGTH', 'CLOTHES LENGTH', 'CLOTHING LENGTH', 'BODY LENGTH', 'GARMENT LENGTH', 'TOTAL LENGTH', 'FULL LENGTH'], 'LÄNGE', 'LONGUEUR', 'LENGTE', 'LARGO', 'LUNGHEZZA'],
  [['SHOULDER', 'SHOULDERS', 'SHOULDER WIDTH'], 'SCHULTERBREITE', 'ÉPAULES', 'SCHOUDERBREEDTE', 'HOMBROS', 'SPALLE'],
  [['SLEEVE', 'SLEEVES', 'SLEEVE LENGTH'], 'ÄRMELLÄNGE', 'LONGUEUR DE MANCHE', 'MOUWLENGTE', 'LARGO DE MANGA', 'LUNGHEZZA MANICA'],
  [['UPPER ARM', 'ARM', 'BICEP', 'BICEPS', 'SLEEVE WIDTH'], 'OBERARM', 'TOUR DE BRAS', 'BOVENARM', 'BRAZO', 'BRACCIO'],
  [['CUFF'], 'BÜNDCHEN', 'POIGNET', 'MANCHET', 'PUÑO', 'POLSINO'],
  [['NECK', 'COLLAR'], 'HALS', 'COU', 'NEK', 'CUELLO', 'COLLO'],
  [['HEM', 'HEM WIDTH', 'SWEEP'], 'SAUMWEITE', 'OURLET', 'ZOOMWIJDTE', 'BAJO', 'ORLO'],
  [['INSEAM', 'INSIDE LEG'], 'INNENBEINLÄNGE', 'ENTREJAMBE', 'BINNENBEENLENGTE', 'ENTREPIERNA', 'CAVALLO INTERNO'],
  [['THIGH'], 'OBERSCHENKEL', 'CUISSE', 'DIJ', 'MUSLO', 'COSCIA'],
  [['RISE', 'FRONT RISE'], 'LEIBHÖHE', 'MONTANT', 'KRUISHOOGTE', 'TIRO', 'CAVALLO'],
  [['PANTS LENGTH', 'PANT LENGTH', 'TROUSER LENGTH', 'TROUSERS LENGTH', 'LEG LENGTH', 'OUTSEAM'], 'HOSENLÄNGE', 'LONGUEUR DU PANTALON', 'BROEKLENGTE', 'LARGO DEL PANTALÓN', 'LUNGHEZZA PANTALONI'],
  [['SKIRT LENGTH'], 'ROCKLÄNGE', 'LONGUEUR DE JUPE', 'ROKLENGTE', 'LARGO DE FALDA', 'LUNGHEZZA GONNA'],
  [['DRESS LENGTH'], 'KLEIDLÄNGE', 'LONGUEUR DE ROBE', 'JURKLENGTE', 'LARGO DEL VESTIDO', 'LUNGHEZZA ABITO'],
  [['FOOT LENGTH'], 'FUSSLÄNGE', 'LONGUEUR DU PIED', 'VOETLENGTE', 'LARGO DEL PIE', 'LUNGHEZZA PIEDE'],
  [['HEIGHT'], 'KÖRPERGRÖSSE', 'HAUTEUR', 'LICHAAMSLENGTE', 'ALTURA', 'ALTEZZA'],
  [['WEIGHT'], 'GEWICHT', 'POIDS', 'GEWICHT', 'PESO', 'PESO'],
  [['WIDTH'], 'BREITE', 'LARGEUR', 'BREEDTE', 'ANCHO', 'LARGHEZZA'],
];
const CHART_LANGS = ['de', 'fr', 'nl', 'es', 'it'];
const CHART_HEADER_MAP = new Map();
for (const [ens, ...forms] of CHART_HEADER_ROWS) {
  for (const en of ens) CHART_HEADER_MAP.set(en, forms);
}

function chartLang(lang) {
  const l = normalizeLang(lang || 'en');
  return CHART_TEXT[l] ? l : 'en';
}

/** "BUST" → "BRUST" for de. Unknown headers stay as they are. */
export function translateChartHeader(name, lang = 'en') {
  const l = chartLang(lang);
  const key = String(name || '').trim().toUpperCase().replace(/\s+/g, ' ');
  if (l === 'en') return key;
  const forms = CHART_HEADER_MAP.get(key) || CHART_HEADER_MAP.get(key.replace(/\s*\(.*\)$/, ''));
  return forms ? forms[CHART_LANGS.indexOf(l)] : key;
}

/** Size column cell: codes (S, XL, 38) stay; words (One Size) follow the store language. */
function chartSizeLabel(label, lang) {
  const l = chartLang(lang);
  if (l === 'en' || !/\p{L}{3,}/u.test(label)) return label;
  return translateVariant(label, l) || label;
}

// Names of the extra tables in a multi-table chart (top + pants, fit guide).
const SECTION_NAMES = {
  TOP: { de: 'Oberteil', fr: 'Haut', nl: 'Top', es: 'Parte superior', it: 'Top' },
  PANTS: { de: 'Hose', fr: 'Pantalon', nl: 'Broek', es: 'Pantalón', it: 'Pantaloni' },
  SHORTS: { de: 'Shorts', fr: 'Short', nl: 'Short', es: 'Shorts', it: 'Shorts' },
  SKIRT: { de: 'Rock', fr: 'Jupe', nl: 'Rok', es: 'Falda', it: 'Gonna' },
  'FIT GUIDE': { de: 'Passform', fr: 'Guide de taille', nl: 'Pasvorm', es: 'Guía de ajuste', it: 'Guida alla vestibilità' },
};

function sectionName(name, lang) {
  const l = chartLang(lang);
  const key = String(name || '').trim().toUpperCase();
  if (l === 'en' || !SECTION_NAMES[key]) return String(name || '').trim();
  return SECTION_NAMES[key][l];
}

/** One `<table class="size-chart">`, or '' when the chart is missing or has no rows. */
function renderChartTable(chart, l) {
  if (!chart || !Array.isArray(chart.headers) || !Array.isArray(chart.rows)) return '';
  if (!chart.headers.length || !chart.rows.length) return '';
  const text = CHART_TEXT[l] || { title: 'Size Chart', size: 'SIZE', inch: 'in' };
  const cols = chart.headers.map(parseChartHeader);
  const head = cols
    .map((col, i) => {
      if (i === 0) return `<th class="header">${escHtml(text.size)}</th>`;
      const unit = headerUnitText(col.unit, text.inch);
      return `<th class="header">${escHtml(translateChartHeader(col.name, l))}${unit ? `<br><span>${escHtml(unit)}</span>` : ''}</th>`;
    })
    .join('');
  const body = chart.rows
    .filter((row) => Array.isArray(row) && row.some((c) => cellText(c)))
    .map((row) => {
      const cells = cols.map((col, i) => (i === 0
        ? `<td class="label">${escHtml(chartSizeLabel(cellText(row[i]), l))}</td>`
        : `<td>${escHtml(formatChartValue(row[i], col.unit))}</td>`));
      return `<tr>${cells.join('')}</tr>`;
    });
  if (!body.length) return '';
  return `<table class="size-chart"><thead><tr>${head}</tr></thead>\n<tbody>${body.join('\n')}</tbody></table>`;
}

export function renderSizeChartHtml(chart, { lang = 'en' } = {}) {
  return renderSizeChartsHtml([chart], { lang });
}

/**
 * Several tables under one "Size Chart" title (e.g. top + pants + fit guide).
 * Each table is { name?, headers, rows }. Names are shown only when there is more than one table.
 */
export function renderSizeChartsHtml(tables, { lang = 'en' } = {}) {
  const l = chartLang(lang);
  const text = CHART_TEXT[l] || { title: 'Size Chart' };
  const parts = (tables || [])
    .map((t) => ({ name: t?.name || '', html: renderChartTable(t, l) }))
    .filter((t) => t.html);
  if (!parts.length) return '';
  const named = parts.length > 1;
  const body = parts
    .map((t) => (named && t.name ? `<p><strong>${escHtml(sectionName(t.name, l))}</strong></p>\n${t.html}` : t.html))
    .join('\n');
  return `<h3>${escHtml(text.title)}</h3>\n${body}`;
}

const CHART_TITLE_RE = /^(size\s*(chart|guide)|größentabelle|guide des tailles|maattabel|guía de tallas|tabella taglie)$/i;

/**
 * Every table in pasted / AI html as [{ name, headers, rows }]. The name is the bold text
 * just before a table ("Pants"). Empty when no table can be read.
 */
function parseChartTables(html) {
  const src = String(html || '');
  const blocks = [...src.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)];
  if (!blocks.length) {
    const one = parseChartTable(src);
    return one ? [{ name: '', ...one }] : [];
  }
  const out = [];
  let prevEnd = 0;
  for (const m of blocks) {
    const gap = src.slice(prevEnd, m.index);
    prevEnd = m.index + m[0].length;
    const parsed = parseChartTable(m[0]);
    if (!parsed) continue;
    const labels = [...gap.matchAll(/<(strong|h3|h4|p)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map((x) => cellText(x[2])).filter(Boolean);
    const last = labels[labels.length - 1] || '';
    out.push({ name: CHART_TITLE_RE.test(last) ? '' : last.slice(0, 40), ...parsed });
  }
  return out;
}

/** Read the first table out of pasted / AI html as { headers, rows }, or null. */
function parseChartTable(html) {
  const rows = [...String(html || '').matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
    .map((m) => [...m[1].matchAll(/<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map((c) => ({ tag: c[1].toLowerCase(), inner: c[2] })))
    .filter((cells) => cells.length);
  if (rows.length < 2) return null;
  const first = rows[0];
  const hasHeader = first.some((c) => c.tag === 'th') || /^size$/i.test(cellText(first[0].inner));
  if (!hasHeader) return null;
  const headers = first.map((c) => cellText(c.inner));
  const body = rows.slice(1).map((cells) => headers.map((_, i) => cells[i]?.inner ?? ''));
  return { headers, rows: body };
}

/**
 * Sanitize, then rebuild a pasted or AI-written chart in the canonical store markup.
 * A chart that cannot be read as a table is returned sanitized but otherwise untouched.
 */
/**
 * R107: a size table pasted as plain text (copied from a page, a sheet or typed:
 * tab / | / comma / 2+ spaces between cells) becomes a simple HTML table.
 * Returns the input unchanged when it already looks like HTML or is not tabular.
 */
export function textToSizeTableHtml(text) {
  const raw = String(text || '').trim();
  if (!raw || /<\s*(table|tr|td|th)\b/i.test(raw)) return raw;
  const esc = (v) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const split = (line) => {
    if (line.includes('\t')) return line.split('\t');
    if (line.includes('|')) return line.replace(/^\||\|$/g, '').split('|');
    if (line.includes(',')) return line.split(',');
    if (/\s{2,}/.test(line)) return line.split(/\s{2,}/);
    return line.split(/\s+/);
  };
  const grid = lines.map((l) => split(l).map((c) => c.trim()).filter((c, i, a) => c || i < a.length - 1)).filter((r) => r.length >= 2 && !/^[-:| ]+$/.test(r.join('')));
  if (grid.length < 2 || !grid.slice(1).some((r) => r.some((c) => /\d/.test(c)))) return raw;
  const [head, ...body] = grid;
  return `<table><thead><tr>${head.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}

export function normalizeSizeChartHtml(html) {
  const clean = sanitizeSizeChartHtml(textToSizeTableHtml(html));
  if (!clean) return '';
  const tables = parseChartTables(clean);
  if (!tables.length) return clean;
  return renderSizeChartsHtml(tables) || clean;
}

/**
 * How many shift-down steps are requested by the payload flags.
 */
export function shiftStepsFromPayload(payload = {}) {
  return payload.sizeShiftDown3 ? 3 : payload.sizeShiftDown2 ? 2 : payload.sizeShiftDown1 ? 1 : 0;
}

/**
 * Extract the leading size token from a label like "S (US 4)" -> { token: "S", suffix: " (US 4)" }.
 * Returns null if not on the ladder.
 */
function splitSizeToken(label) {
  const s = String(label || '').trim();
  if (!s) return null;
  // Try exact match first
  const upper = s.toUpperCase();
  const canon = SIZE_ALIASES[upper] || upper;
  if (SIZE_ORDER.includes(canon)) return { token: canon, suffix: '', original: s };
  // Leading token with a bracketed note: "S (US 4)". Combined labels ("M/L", "XL/2XL") are
  // left as printed, like the plugin leaves those variant names.
  const m = s.match(/^([A-Za-z0-9]+)(\s*[(（].*)$/);
  if (m) {
    const tUpper = m[1].toUpperCase();
    const tCanon = SIZE_ALIASES[tUpper] || tUpper;
    if (SIZE_ORDER.includes(tCanon)) return { token: tCanon, suffix: m[2], original: s };
  }
  return null;
}

/**
 * Relabel the SIZE column of a parsed chart { headers, rows } by shifting labels down.
 * Keeps every row and every measurement. Unknown labels stay unchanged.
 * Returns a new chart object (does not mutate).
 */
export function relabelChartSizes(chartOrHtml, steps) {
  if (!steps || steps <= 0) return chartOrHtml;
  // If given HTML, parse it first
  if (typeof chartOrHtml === 'string') {
    const clean = sanitizeSizeChartHtml(chartOrHtml);
    const tables = parseChartTables(clean || chartOrHtml);
    if (!tables.length) return chartOrHtml;
    const relabelled = tables.map((t) => ({ name: t.name, ...relabelParsedChart(t, steps) }));
    return renderSizeChartsHtml(relabelled) || chartOrHtml;
  }
  if (!chartOrHtml || !Array.isArray(chartOrHtml.rows)) return chartOrHtml;
  return relabelParsedChart(chartOrHtml, steps);
}

function relabelParsedChart(chart, steps) {
  const newRows = chart.rows.map((row) => {
    if (!Array.isArray(row) || !row.length) return row;
    const label = cellText(row[0]);
    const parts = splitSizeToken(label);
    if (!parts) return row; // not on the ladder, keep unchanged
    const shifted = shiftSizeDown(parts.token, steps);
    const newLabel = shifted + parts.suffix;
    return [newLabel, ...row.slice(1)];
  });
  return { headers: chart.headers, rows: newRows };
}

/**
 * The stored (English) chart in the store language: title, SIZE, measurement names, inch unit
 * and size words. Numbers and size codes stay. A chart that is not a table is returned as is.
 */
export function localizeSizeChartHtml(html, lang = 'en') {
  if (!html || chartLang(lang) === 'en') return html || '';
  const tables = parseChartTables(sanitizeSizeChartHtml(html));
  if (!tables.length) return html;
  return renderSizeChartsHtml(tables, { lang }) || html;
}

/** The size chart for a listing, in the store language (opts.lang). */
export function sizeChartHtmlForListing(payload, stage1, { lang = 'en' } = {}) {
  return localizeSizeChartHtml(englishSizeChartHtmlForListing(payload, stage1), lang);
}

/** The size chart for a listing: the AI/pasted chart, else a real supplier-supplied chart. Never drops rows. */
function englishSizeChartHtmlForListing(payload, _stage1) {
  const requestedSteps = shiftStepsFromPayload(payload);
  const ai = payload?.ai_size_chart_html;
  if (ai) {
    const normalized = normalizeSizeChartHtml(ai);
    // Determine how many steps are already baked into the stored chart
    const applied = computeAppliedSteps(payload, requestedSteps);
    const remaining = Math.max(0, requestedSteps - applied);
    if (remaining > 0) {
      const relabelled = relabelChartSizes(normalized, remaining);
      return typeof relabelled === 'string' ? relabelled : (renderSizeChartHtml(relabelled) || normalized);
    }
    return normalized;
  }
  // Supplier structured chart: applied = 0, shift by requested steps
  const supplierChart = payload?.size_chart || payload?.stage1?.size_chart;
  if (!supplierChart) return '';
  if (requestedSteps > 0) {
    const relabelled = relabelChartSizes(supplierChart, requestedSteps);
    if (typeof relabelled === 'string') return relabelled;
    return renderSizeChartHtml(relabelled) || '';
  }
  return renderSizeChartHtml(supplierChart) || '';
}

/**
 * Compute applied shift steps for a stored AI chart.
 * - If payload.ai_size_chart_shift_applied is a number, use it.
 * - Legacy (no marker): applied = requested steps, EXCEPT requested 3 where applied = 0.
 */
function computeAppliedSteps(payload, requestedSteps) {
  const marker = payload.ai_size_chart_shift_applied;
  if (marker != null && Number.isFinite(Number(marker))) return Number(marker);
  // Legacy: 1↓ and 2↓ had AI instructions, so applied = requested; 3↓ never had one so applied = 0.
  return requestedSteps === 3 ? 0 : requestedSteps;
}

// Western clothing size order (small → large)
export const SIZE_ORDER = ['XXXS', 'XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL', '4XL', '5XL', '6XL', '7XL', '8XL'];
const SIZE_ALIASES = { '2XL': 'XXL', XXXL: '3XL', '4X': '4XL', '5X': '5XL', '6X': '6XL', '7X': '7XL', '8X': '8XL' };

/**
 * Normalize a size label: uppercase, apply SIZE_ALIASES.
 * Returns the canonical label (e.g. '2XL' → 'XXL', 'xxxl' → '3XL').
 * @param {string} label
 * @returns {string}
 */
export function normalizeSizeLabel(label) {
  const up = String(label || '').trim().toUpperCase();
  return SIZE_ALIASES[up] || up;
}

/**
 * Shift a clothing size label DOWN by `steps` (CN runs large vs Western).
 * M + 1 down = S, L + 2 down = XS, etc.
 * Returns the original label if not found in the order.
 */
export function shiftSizeDown(label, steps) {
  if (!steps || steps <= 0) return label;
  const upper = String(label).toUpperCase().trim();
  const idx = SIZE_ORDER.indexOf(SIZE_ALIASES[upper] || upper);
  if (idx < 0) return label;
  // Same rule as the plugin: a size with no room below keeps its label (never merged into another).
  const newIdx = idx - steps;
  if (newIdx < 0) return label;
  const shifted = SIZE_ORDER[newIdx];
  return label === upper ? shifted : shifted.toLowerCase();
}

// Keep shiftSizeUp as an alias to avoid breaking any other callers
export { shiftSizeDown as shiftSizeUp };

/**
 * Apply sizeShiftDown flags from the plugin payload to a list of variant size labels.
 * sizeShiftDown1 = shift 1 step down (CN M → US S)
 * sizeShiftDown2 = shift 2 steps down (CN L → US S)
 * @param {string[]} sizeLabels
 * @param {{ sizeShiftDown1?: boolean, sizeShiftDown2?: boolean }} payload
 * @returns {string[]}
 */
export function applyShiftDown(sizeLabels, payload = {}) {
  const steps = payload.sizeShiftDown3 ? 3 : payload.sizeShiftDown2 ? 2 : payload.sizeShiftDown1 ? 1 : 0;
  if (!steps) return sizeLabels;
  return sizeLabels.map((s) => shiftSizeDown(s, steps));
}

/**
 * Returns a doubt string if a clothing product is missing its size chart.
 * @param {string[]} tags
 * @param {boolean} sizeChartMissing - from stage1.size_chart_missing
 * @param {{ headers, rows }|null|undefined} sizeChart - from stage1.size_chart
 * @returns {string|null}
 */
export function clothingSizeChartDoubt(tags, sizeChartMissing, sizeChart) {
  if (!isClothingProduct(tags)) return null;
  if (sizeChart?.headers?.length && sizeChart?.rows?.length) return null;
  return 'no_size_chart_apparel';
}

// Ported VERBATIM from the original software (server/prompts/listingManager.js:133-204). Do not edit.
// Size chart from image: convert size chart images (e.g. from Chinese suppliers) to clean HTML table
export const GEMINI_SIZE_CHART_FROM_IMAGE_PROMPT = `
This GPT converts size chart images—commonly from Chinese suppliers like the uploaded file—into accurate, clean, copyable HTML tables. It uses OCR to extract measurement data, identifies key dimensions (e.g., shoulder, chest/bust, length for tops; waist, hip, length for pants), converts centimeters to inches (1 inch = 2.54 cm), and formats results in a fixed HTML layout. Only the three most relevant measurements should be included in the table. Ignore extra notes like tolerances or weights. The HTML format must remain consistent, without extra explanations. The GPT is flexible across clothing types and ensures clarity and accuracy in both inch and cm values.

STRICT HTML FORMAT but flexible on measurements:

<h3>Size Chart</h3>
<table class="size-chart">
<thead>
<tr>
<th class="header">SIZE</th>
<th class="header">SHOULDER<br><span>(in / cm)</span></th>
<th class="header">CHEST<br><span>(in / cm)</span></th>
<th class="header">LENGTH<br><span>(in / cm)</span></th>
</tr>
</thead>
<tbody>
<tr>
<td class="label">S</td>
<td>22 / 57</td>
<td>43 / 108</td>
<td>24 / 62</td>
</tr>
<tr>
<td class="label">M</td>
<td>23 / 58</td>
<td>44 / 112</td>
<td>25 / 63</td>
</tr>
<tr>
<td class="label">L</td>
<td>23 / 59</td>
<td>46 / 116</td>
<td>25 / 64</td>
</tr>
</tbody>
</table>

Respond with ONLY the HTML above (adapt column headers to the three most relevant dimensions for the product, e.g. WAIST, HIP, LENGTH for pants). No markdown, no code fence, no explanation—only the raw HTML table.

{{ADDITIONAL_INSTRUCTIONS}}
`.trim();

/** Extra size-chart instruction when dock “1↓” remapped Asian letter sizes. */
export const SIZE_CHART_SHIFT_DOWN1_INSTRUCTION = `
ADDITIONAL: SIZE labels on this chart are supplier/Asian labels that must be shifted 1 size down for US listing. Remap SIZE column only (keep measurements on the same row): S→XS, M→S, L→M, XL→L, XXL→XL, XXXL/3XL→XXL, 4XL→3XL, 5XL→4XL. Use 3XL not XXXL for remapped labels when applicable.
`.trim();

/** Extra size-chart instruction when dock “2↓” remapped Asian letter sizes. */
export const SIZE_CHART_SHIFT_DOWN2_INSTRUCTION = `
ADDITIONAL: SIZE labels on this chart are supplier/Asian labels that must be shifted 2 sizes down for US listing. Remap SIZE column only (keep measurements on the same row): M→XS, L→S, XL→M, XXL→L, XXXL/3XL→XL, 4XL→XXL, 5XL→3XL. Use 3XL not XXXL for the largest remapped label when applicable.
`.trim();

/** Extra size-chart instruction when dock “3↓” remapped Asian letter sizes. */
export const SIZE_CHART_SHIFT_DOWN3_INSTRUCTION = `
ADDITIONAL: SIZE labels on this chart are supplier/Asian labels that must be shifted 3 sizes down for US listing. Remap SIZE column only (keep measurements on the same row): M→XXS, L→XS, XL→S, XXL→M, XXXL/3XL→L, 4XL→XL, 5XL→XXL. Use 3XL not XXXL for remapped labels when applicable.
`.trim();

/**
 * Apply optional size-chart ADDITIONAL_INSTRUCTIONS (e.g. sizeShiftDown1 / sizeShiftDown2).
 * If both are set, prefer 1↓. If the template has no placeholder, append the extra text when present.
 */
export function applySizeChartAdditionalInstructions(promptText, { sizeShiftDown1, sizeShiftDown2 } = {}) {
  const extra = sizeShiftDown1
    ? SIZE_CHART_SHIFT_DOWN1_INSTRUCTION
    : sizeShiftDown2
      ? SIZE_CHART_SHIFT_DOWN2_INSTRUCTION
      : '';
  const text = String(promptText || '');
  if (text.includes('{{ADDITIONAL_INSTRUCTIONS}}')) {
    return text.replace(/\{\{ADDITIONAL_INSTRUCTIONS\}\}/g, extra).trim();
  }
  return extra ? `${text}\n\n${extra}`.trim() : text.trim();
}

// ---------------------------------------------------------------------------
// Smart size chart (Vertex/Gemini image call and Claude copy queue share this).
//
// The model returns small JSON with the numbers exactly as printed. Code does the
// rest: in/cm and lb/kg, the store markup, size up/down relabels and the bag
// "Dimensions" bullet. Fewer output tokens than HTML, and the model never shifts
// or drops a size.
// ---------------------------------------------------------------------------

/** The size chart answer format, sent to Gemini and given to Claude in the copy brief. */
export const SIZE_CHART_JSON_FORMAT = `SIZE CHART JSON (numbers exactly as printed; code converts units and sizes):
Clothing: {"tables":[{"name":"Top","unit":"cm","headers":["SIZE","BUST","LENGTH","SHOULDER","SLEEVE"],"rows":[["S","84","57","38","59"]]}],"fit":[["S","155-165","40-50"]]}
Bag or object: {"dimensions":{"width":20,"depth":12,"height":15,"unit":"cm"}}
No readable size table: {"none":true}
Rules:
- Keep every size row in the chart, in order. Never drop, merge, rename, shift or invent a size.
- Copy size labels and numbers exactly. Do not convert units. Unsure about a cell: copy it as printed.
- headers[0] is SIZE. Other headers in English: BUST, CHEST, WAIST, HIP, LENGTH, SHOULDER, SLEEVE, INSEAM, THIGH, etc. Up to 5 measurements a shopper needs most; skip tolerance notes.
- One table per garment when the chart has several (e.g. "Top" and "Pants"); otherwise one table.
- "unit" is "cm" or "in", as printed.
- "fit" only when the chart has a height/weight guide: one row per size [size, height cm range, weight kg range].
- Bags and objects: only "dimensions" (leave out any it does not show).`;

/** System text for the Gemini size chart image call. */
export const SIZE_CHART_JSON_PROMPT = `Read the size chart image. Reply with ONLY JSON, no markdown.\n\n${SIZE_CHART_JSON_FORMAT}`;

/** "20x12x15cm (Width x Depth x Height)" from { width, depth, height, unit }, or ''. */
export function formatDimensions(dims) {
  if (!dims || typeof dims !== 'object') return '';
  const unit = /^in/i.test(String(dims.unit || '')) ? 'in' : 'cm';
  const parts = [['width', 'Width'], ['depth', 'Depth'], ['height', 'Height']]
    .map(([key, label]) => ({ label, value: String(dims[key] ?? '').replace(/\s*(cm|in(ch(es)?)?)$/i, '').trim() }))
    .filter((p) => /^\d+(\.\d+)?$/.test(p.value));
  if (parts.length < 2) return '';
  return `${parts.map((p) => p.value).join('x')}${unit} (${parts.map((p) => p.label).join(' x ')})`;
}

function jsonFromReply(raw) {
  if (raw && typeof raw === 'object') return raw;
  const text = String(raw || '').replace(/```json|```/gi, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
}

function chartTablesFromJson(obj) {
  const tables = [];
  for (const t of Array.isArray(obj.tables) ? obj.tables : []) {
    const headers = (Array.isArray(t?.headers) ? t.headers : []).map((h) => String(h ?? '').trim());
    if (headers.length < 2) continue;
    const unit = /^in/i.test(String(t.unit || '')) ? 'in' : 'cm';
    const withUnits = headers.map((h, i) => {
      if (i === 0 || /[(（]/.test(h) || RAW_COLUMN_RE.test(h.toUpperCase())) return i === 0 ? 'SIZE' : h;
      return `${h} (${unit})`;
    });
    const rows = (Array.isArray(t.rows) ? t.rows : [])
      .filter((r) => Array.isArray(r) && String(r[0] ?? '').trim())
      .map((r) => withUnits.map((_, i) => String(r[i] ?? '').trim()));
    if (rows.length) tables.push({ name: String(t.name || '').trim(), headers: withUnits, rows });
  }
  const fitRows = (Array.isArray(obj.fit) ? obj.fit : [])
    .filter((r) => Array.isArray(r) && String(r[0] ?? '').trim() && (r[1] || r[2]))
    .map((r) => [String(r[0]).trim(), String(r[1] ?? '').trim(), String(r[2] ?? '').trim()]);
  if (fitRows.length && tables.length) {
    tables.push({ name: 'Fit guide', headers: ['SIZE', 'HEIGHT (cm)', 'WEIGHT (kg)'], rows: fitRows });
  }
  return tables;
}

/** A chart worth showing: a table with at least two rows and some numbers. */
export function sizeChartLooksReal(html) {
  const s = String(html || '');
  return s.includes('<t') && (s.match(/<tr[\s>]/gi) || []).length >= 2 && /\d/.test(s);
}

/**
 * Read a size chart answer (the JSON above, or legacy HTML) into
 * { html, dimensions, none }. html is the store markup; dimensions the bag bullet text.
 * Anything unreadable gives { html: '', dimensions: '', none: true }: never a guess.
 */
export function parseSizeChartReply(raw) {
  const empty = { html: '', dimensions: '', none: true };
  if (raw == null || raw === '') return empty;
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (/^NO_CHART/i.test(text)) return empty;
  const obj = jsonFromReply(raw);
  if (obj && !Array.isArray(obj)) {
    if (obj.none === true) return empty;
    const dimensions = formatDimensions(obj.dimensions);
    const tables = chartTablesFromJson(obj);
    const html = tables.length ? renderSizeChartsHtml(tables) : '';
    const ok = sizeChartLooksReal(html) ? html : '';
    return { html: ok, dimensions, none: !ok && !dimensions };
  }
  // Legacy: the model (or a person) gave HTML.
  if (/<t(able|r|d|h)\b/i.test(text)) {
    const html = normalizeSizeChartHtml(text);
    return sizeChartLooksReal(html) ? { html, dimensions: '', none: false } : empty;
  }
  return empty;
}

const DIMENSIONS_WORD = {
  en: ['Dimensions', 'Width', 'Depth', 'Height'],
  de: ['Abmessungen', 'Breite', 'Tiefe', 'Höhe'],
  fr: ['Dimensions', 'Largeur', 'Profondeur', 'Hauteur'],
  nl: ['Afmetingen', 'Breedte', 'Diepte', 'Hoogte'],
  es: ['Dimensiones', 'Ancho', 'Fondo', 'Alto'],
  it: ['Dimensioni', 'Larghezza', 'Profondità', 'Altezza'],
};

/**
 * Add "Dimensions: 20x12x15cm (Width x Depth x Height)" as the last bullet of a description.
 * A bullet that already starts with "Dimensions" is replaced, so it is never listed twice.
 */
export function addDimensionsBullet(html, dimensions, { lang = 'en' } = {}) {
  const text = String(dimensions || '').trim();
  const desc = String(html || '');
  if (!text) return desc;
  const words = DIMENSIONS_WORD[chartLang(lang)] || DIMENSIONS_WORD.en;
  const local = text.replace(/\(([^)]*)\)/, (_m, inner) => `(${inner
    .replace(/Width/, words[1]).replace(/Depth/, words[2]).replace(/Height/, words[3])})`);
  const li = `<li><strong>${escHtml(words[0])}:</strong> ${escHtml(local)}</li>`;
  const labels = [...new Set(Object.values(DIMENSIONS_WORD).map((w) => w[0]))].join('|');
  const existing = new RegExp(`<li\\b[^>]*>\\s*(?:<strong>)?\\s*(?:${labels})\\b[\\s\\S]*?<\\/li>`, 'i');
  if (existing.test(desc)) return desc.replace(existing, li);
  const lastUl = desc.lastIndexOf('</ul>');
  if (lastUl !== -1) return `${desc.slice(0, lastUl)}${li}${desc.slice(lastUl)}`;
  return `${desc}<ul>${li}</ul>`;
}

/** Bags, wallets, luggage: products whose size is a dimension, not a size table. */
export function isBagProduct(tags = [], category = '') {
  const blob = [...(Array.isArray(tags) ? tags : []), category].join(' ').toUpperCase();
  return /\bBAGS?\b|HANDBAG|TOTE|BACKPACK|CLUTCH|WALLET|PURSE|LUGGAGE|CROSSBODY/.test(blob);
}
