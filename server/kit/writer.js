// Store Kit writer: pages are written by Claude.
//
// Two ways, same prompts:
// - session (default): the request parks in kit_tasks. A Claude session on the
//   owner's plan picks it up through the MOAR Desk MCP tools kit_list_pending →
//   kit_get_task → kit_submit. Nothing is billed to an API key.
// - api: when an Anthropic key is set, the desk calls Claude directly, one page
//   at a time, in the background.
// Text only. Nothing here publishes anything.
import { getSetting, setSetting } from '../db.js';
import { claudeGenerate, DEFAULT_CLAUDE_MODEL, safeClaudeError } from '../claude.js';
import { resolveClaudeKey, resolveClaudeModel } from '../settings.js';
import { auditBrand, htmlToText } from './audit.js';
import { brandContext } from './facts.js';
import { fill, getPrompt, RULES_ID, sectionByKey, seasonName } from './prompts.js';
import { getBrand, getDoc, iso, listDocs, newId, requireBrand, upsertDoc } from './repo.js';

const running = new Set();

export function writerStatus(db) {
  const key = resolveClaudeKey(db).value;
  const saved = getSetting(db, 'kit_writer');
  const mode = saved === 'api' && key ? 'api' : 'session';
  return {
    mode,
    api_available: Boolean(key),
    model: resolveClaudeModel(db) || DEFAULT_CLAUDE_MODEL,
    waiting: countWaiting(db),
  };
}

export function setWriterMode(db, mode) {
  if (mode === 'api' && !resolveClaudeKey(db).value) throw new Error('Add an Anthropic API key in Store Settings first.');
  setSetting(db, 'kit_writer', mode === 'api' ? 'api' : 'session');
  return writerStatus(db);
}

function countWaiting(db) {
  return db.prepare("SELECT COUNT(*) AS n FROM kit_tasks WHERE status IN ('pending', 'claimed') AND mode = 'session'").get().n;
}

export function validKey(key) {
  const k = String(key || '');
  const section = sectionByKey(k);
  if (!section) return false;
  if (section.key === 'campaign') return /^campaign:[a-z0-9-]{2,30}$/.test(k);
  if (section.key === 'reviews') return /^reviews:[a-z0-9-]{1,40}$/.test(k);
  return k === section.key;
}

/** The exact prompt pair Claude gets for one page. */
export function pagePrompt(db, brand, key, params = {}) {
  const section = sectionByKey(key);
  if (!section) throw new Error(`Unknown page ${key}.`);
  const ctx = brandContext(brand);
  const values = {
    ...ctx,
    today: new Date().toISOString().slice(0, 10),
    season: params.season ? seasonName(params.season) : '',
    note: params.note || '(none)',
    product: params.product?.title || 'the product',
    product_notes: params.product?.material || 'as described on the product page',
    count: String(params.count || 8),
  };
  let system = fill(getPrompt(db, RULES_ID), values);
  if (section.key === 'reviews') {
    system += '\n\nThis task is the exception to the ratings and reviews rule: write sample reviews as design placeholders, exactly in the HTML format asked.';
  }
  const body = fill(getPrompt(db, `page:${section.key}`), values);
  const user = `FACTS (authoritative — reuse word for word):\n${ctx.facts}\n\n${body}${params.extra ? `\n\nOwner note for this rewrite: ${params.extra}` : ''}`;
  const suffix = params.season ? ` — ${seasonName(params.season)}` : params.product?.title ? ` — ${params.product.title}` : '';
  return { title: section.title + suffix, system, user };
}

function otherPages(db, brand, exclude) {
  return listDocs(db, brand.id)
    .filter((d) => d.status === 'written' && !exclude.includes(d.key) && d.html)
    .map((d) => ({ key: d.key, excerpt: htmlToText(d.html).slice(0, 600) }));
}

/** reviews:<id> for one product. Same in the desk. */
export function reviewsKey(product) {
  const raw = String(product?.id || product?.title || 'product').toLowerCase();
  const slug = raw.replace(/^gid:\/\/shopify\/product\//, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return `reviews:${slug || 'product'}`;
}

/** Queue sample reviews for one product (design placeholders). */
export function requestReviews(db, brandId, { product, count = 8, note = '' } = {}) {
  const clean = {
    id: String(product?.id || '').slice(0, 80),
    title: String(product?.title || '').replace(/\s+/g, ' ').trim().slice(0, 200),
    material: String(product?.material || '').slice(0, 200),
  };
  if (!clean.title) throw new Error('Pick a product.');
  const n = Math.min(20, Math.max(3, Math.round(Number(count) || 8)));
  return requestWrite(db, brandId, [reviewsKey(clean)], { params: { product: clean, count: n, note: String(note || '').slice(0, 400) } });
}

/** Queue pages to write. Returns the task. */
export function requestWrite(db, brandId, keys, { params = {}, extra = '' } = {}) {
  const brand = requireBrand(db, brandId);
  const list = [...new Set((Array.isArray(keys) ? keys : [keys]).map(String))].filter(validKey);
  if (!list.length) throw new Error('Pick at least one page.');
  // A page already waiting moves into this task.
  const open = db.prepare("SELECT id, keys_json FROM kit_tasks WHERE brand_id = ? AND status IN ('pending', 'claimed')").all(brand.id);
  for (const t of open) {
    const left = JSON.parse(t.keys_json).filter((k) => !list.includes(k));
    if (!left.length) db.prepare("UPDATE kit_tasks SET status = 'cancelled', finished_at = ?, note = 'Replaced by a newer request.' WHERE id = ?").run(iso(), t.id);
    else db.prepare('UPDATE kit_tasks SET keys_json = ? WHERE id = ?').run(JSON.stringify(left), t.id);
  }
  const { mode } = writerStatus(db);
  const id = newId('kt');
  db.prepare('INSERT INTO kit_tasks (id, brand_id, keys_json, mode, status, note, requested_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, brand.id, JSON.stringify(list), mode, 'pending', String(extra || '').slice(0, 800), iso());
  for (const key of list) {
    const prev = getDoc(db, brand.id, key);
    const keyParams = key.startsWith('campaign:') ? { season: key.split(':')[1], note: params.note || '' }
      : key.startsWith('reviews:') && params.product ? { product: params.product, count: params.count, note: params.note || '' }
        : (prev?.params || {});
    upsertDoc(db, brand.id, key, { status: 'queued', task_id: id, error: '', params: keyParams });
  }
  if (mode === 'api') runApiTask(db, id).catch(() => {});
  return getTask(db, id);
}

export function getTask(db, id) {
  const row = db.prepare('SELECT * FROM kit_tasks WHERE id = ?').get(String(id || ''));
  if (!row) return null;
  return { ...row, keys: JSON.parse(row.keys_json) };
}

export function cancelTask(db, id) {
  const task = getTask(db, id);
  if (!task || !['pending', 'claimed'].includes(task.status)) return null;
  db.prepare("UPDATE kit_tasks SET status = 'cancelled', finished_at = ?, note = 'Cancelled.' WHERE id = ?").run(iso(), id);
  for (const key of task.keys) {
    const doc = getDoc(db, task.brand_id, key);
    if (doc?.task_id === id && ['queued', 'writing'].includes(doc.status)) {
      upsertDoc(db, task.brand_id, key, { status: doc.html ? 'written' : 'empty', task_id: '' });
    }
  }
  return getTask(db, id);
}

/** MCP: pending session tasks, oldest first. */
export function listPendingTasks(db, { limit = 20 } = {}) {
  const rows = db.prepare("SELECT * FROM kit_tasks WHERE status IN ('pending', 'claimed') AND mode = 'session' ORDER BY requested_at LIMIT ?").all(Math.min(50, Math.max(1, Number(limit) || 20)));
  return {
    count: rows.length,
    tasks: rows.map((r) => {
      const brand = getBrand(db, r.brand_id);
      return {
        task_id: r.id,
        brand: brand?.name || '(deleted)',
        pages: JSON.parse(r.keys_json).map((k) => pagePromptTitle(k)),
        keys: JSON.parse(r.keys_json),
        requested_at: r.requested_at,
        status: r.status,
      };
    }),
    next: rows.length ? 'Call kit_get_task with a task_id, write every page, then kit_submit.' : 'Nothing waiting.',
  };
}

function pagePromptTitle(key) {
  const s = sectionByKey(key);
  return s ? s.title + (key.includes(':') ? ` (${seasonName(key.split(':')[1])})` : '') : key;
}

/** MCP: the full brief for one task. Marks it claimed. */
export function taskBrief(db, id) {
  const task = getTask(db, id);
  if (!task) throw new Error('Task not found.');
  if (!['pending', 'claimed'].includes(task.status)) throw new Error(`Task is ${task.status}.`);
  const brand = requireBrand(db, task.brand_id);
  db.prepare("UPDATE kit_tasks SET status = 'claimed', claimed_at = ? WHERE id = ?").run(iso(), id);
  for (const key of task.keys) {
    const doc = getDoc(db, brand.id, key);
    if (doc?.task_id === id) upsertDoc(db, brand.id, key, { status: 'writing' });
  }
  const pages = task.keys.map((key) => {
    const doc = getDoc(db, brand.id, key);
    const p = pagePrompt(db, brand, key, { ...(doc?.params || {}), extra: task.note });
    return { key, title: p.title, prompt: p.user, current_html: doc?.html || '' };
  });
  return {
    task_id: id,
    brand: brand.name,
    countries: brand.countries,
    system: pages.length ? pagePrompt(db, brand, task.keys[0], {}).system : '',
    pages,
    other_pages: otherPages(db, brand, task.keys),
    instructions: [
      'Follow `system` for every page. Treat the FACTS block in each prompt as the only source of truth.',
      'Write all pages in one go so wording stays identical across them. Keep each fact sentence exactly as given.',
      'Return HTML only (no markdown fences) for each page, keyed by `key`.',
      'Call kit_submit with { task_id, pages: { <key>: "<html>" } }. It runs the consistency check and returns any issues; fix and resubmit the affected pages.',
    ],
  };
}

export function cleanHtml(raw) {
  let html = String(raw || '').trim();
  html = html.replace(/^```(?:html)?\s*/i, '').replace(/```\s*$/i, '');
  html = html.replace(/<(script|style|iframe|object|embed|form)[\s\S]*?<\/\1>/gi, '');
  html = html.replace(/<(script|iframe|object|embed)[^>]*\/?>/gi, '');
  html = html.replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  html = html.replace(/(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, '$1="#"');
  html = html.replace(/<\/?(html|head|body)[^>]*>/gi, '');
  return html.trim().slice(0, 200000);
}

/** Save pages for a task (session or API). Returns the audit for those pages. */
export function submitTask(db, id, pages = {}, { source = 'claude-session' } = {}) {
  const task = getTask(db, id);
  if (!task) throw new Error('Task not found.');
  if (task.status === 'cancelled') throw new Error('This task was cancelled in the desk.');
  const brand = requireBrand(db, task.brand_id);
  const entries = Object.entries(pages && typeof pages === 'object' ? pages : {});
  if (!entries.length) throw new Error('pages is empty. Send { "<key>": "<html>" }.');
  const saved = [];
  const problems = [];
  for (const [key, raw] of entries) {
    if (!task.keys.includes(key)) { problems.push(`${key} is not part of this task.`); continue; }
    const html = cleanHtml(raw);
    if (htmlToText(html).length < 40) { problems.push(`${key} is too short.`); continue; }
    if (key.startsWith('reviews:') && !/<article[^>]*data-rating=/i.test(html)) { problems.push(`${key}: return <article data-rating=… data-name=…> elements.`); continue; }
    upsertDoc(db, brand.id, key, { html, status: 'written', source, task_id: '', error: '' });
    saved.push(key);
  }
  const docs = listDocs(db, brand.id);
  const remaining = task.keys.filter((k) => {
    const d = docs.find((x) => x.key === k);
    return !(d && d.status === 'written' && (saved.includes(k) || d.task_id !== id));
  });
  if (!remaining.length) db.prepare("UPDATE kit_tasks SET status = 'done', finished_at = ? WHERE id = ?").run(iso(), id);
  const audit = auditBrand(brand, docs);
  const mine = audit.issues.filter((i) => saved.includes(i.doc) && i.severity !== 'minor');
  return {
    saved,
    problems,
    remaining,
    issues: mine.map((i) => ({ page: i.doc, severity: i.severity, message: i.message, quote: i.quote, fix: i.fix })),
    next: mine.length ? 'Fix these and call kit_submit again with only the affected pages.' : remaining.length ? `Still to write: ${remaining.join(', ')}.` : 'All pages saved. The owner reviews them in the desk.',
  };
}

function parseJsonHtml(text) {
  const raw = String(text || '').trim();
  try {
    const obj = JSON.parse(raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, ''));
    if (obj && typeof obj.html === 'string') return obj.html;
  } catch { /* fall through */ }
  const m = raw.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      const obj = JSON.parse(m[0]);
      if (typeof obj.html === 'string') return obj.html;
    } catch { /* ignore */ }
  }
  return raw;
}

/** API mode: write each page with a direct Claude call. */
export async function runApiTask(db, id, { generate = claudeGenerate } = {}) {
  if (running.has(id)) return;
  running.add(id);
  try {
    const task = getTask(db, id);
    if (!task) return;
    const brand = requireBrand(db, task.brand_id);
    const config = { apiKey: resolveClaudeKey(db).value, model: resolveClaudeModel(db) || DEFAULT_CLAUDE_MODEL };
    db.prepare("UPDATE kit_tasks SET status = 'claimed', claimed_at = ? WHERE id = ?").run(iso(), id);
    for (const key of task.keys) {
      if (getTask(db, id)?.status === 'cancelled') return;
      const doc = getDoc(db, brand.id, key);
      upsertDoc(db, brand.id, key, { status: 'writing' });
      try {
        const p = pagePrompt(db, brand, key, { ...(doc?.params || {}), extra: task.note });
        const others = otherPages(db, brand, [key]);
        const context = others.length ? `\n\nAlready written (keep wording consistent):\n${others.map((o) => `[${o.key}] ${o.excerpt.slice(0, 300)}`).join('\n')}` : '';
        const result = await generate({
          config,
          system: `${p.system}\n\nReturn JSON: {"html": "<the page HTML>"}.`,
          parts: [{ text: p.user + context }],
        });
        submitTask(db, id, { [key]: parseJsonHtml(result.text) }, { source: 'claude-api' });
      } catch (error) {
        upsertDoc(db, brand.id, key, { status: doc?.html ? 'written' : 'failed', error: safeClaudeError(error), task_id: '' });
      }
    }
    const t = getTask(db, id);
    if (t && t.status === 'claimed') db.prepare("UPDATE kit_tasks SET status = 'done', finished_at = ? WHERE id = ?").run(iso(), id);
  } finally {
    running.delete(id);
  }
}
