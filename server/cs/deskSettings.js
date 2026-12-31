// R99: desk settings, playbook rules as data, and the change log.
// Every settings or playbook change made here (desk or MCP) is logged with the old
// and new value and can be undone from the log. Nothing here sends mail or moves money.
import { PLAYBOOK_R119 } from './playbookR119.js';
import { EXCHANGE_MACRO_R122, PLAYBOOK_R122 } from './playbookR122.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPlaybook } from './playbook.js';
import { getCsStore } from './schema.js';

const PLAYBOOK_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'cs', 'PLAYBOOK.md');
const iso = (ms = Date.now()) => new Date(ms).toISOString();

// ---- Global settings ---------------------------------------------------------

// claude / grok: an agent session (your Claude plan, or Grok Bot) drains the queue over the
// MOAR Desk connector. claude_api: Anthropic key. api: Vertex/Gemini. auto: agent if one is working.
export const DRAFTING_SOURCES = ['claude', 'grok', 'claude_api', 'api', 'auto'];
export const WAIT_CHOICES = [15, 30, 60, 120, 240, 480, 720];
export const POLL_CHOICES = [0, 15, 30, 60, 180, 360, 720];

const DEFAULTS = {
  drafting_source: 'claude',
  poll_minutes: null, // null = SUPPORT_POLL_MINUTES env, else 15 minutes
  agent_wait_minutes: null, // null = SUPPORT_CLAUDE_FALLBACK_MINUTES env, else 30
  autopilot_kinds: 'tracking', // v5: what Autopilot may answer (per-store switch turns it on)
  autopilot_hold_minutes: '10',
  autopilot_daily_cap: '150',
};
export const AUTOPILOT_KIND_KEYS = ['tracking', 'order_check', 'confirm', 'info'];

const SETTING_RULES = {
  drafting_source: (v) => (DRAFTING_SOURCES.includes(String(v)) ? String(v) : null),
  poll_minutes: (v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return null;
    if (n === 0) return '0';
    return String(Math.min(1440, Math.max(5, Math.floor(n))));
  },
  autopilot_kinds: (v) => {
    const list = (Array.isArray(v) ? v : String(v ?? '').split(',')).map((k) => String(k).trim()).filter(Boolean);
    if (list.some((k) => !AUTOPILOT_KIND_KEYS.includes(k))) return null; // a typo must not silently switch a kind off
    return [...new Set(list)].join(',');
  },
  autopilot_hold_minutes: (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 && n <= 1440 ? String(Math.floor(n)) : null;
  },
  autopilot_daily_cap: (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 && n <= 2000 ? String(Math.floor(n)) : null;
  },
  agent_wait_minutes: (v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 5 || n > 1440) return null;
    return String(Math.floor(n));
  },
};

export function getSetting(db, key) {
  const row = db.prepare('SELECT value FROM cs_settings WHERE key = ?').get(key);
  return row ? row.value : DEFAULTS[key] ?? null;
}

export function getSettings(db) {
  const out = {};
  for (const key of Object.keys(SETTING_RULES)) out[key] = getSetting(db, key);
  out.poll_minutes = pollMinutes(db);
  return out;
}

function writeSetting(db, key, value, now) {
  db.prepare(`INSERT INTO cs_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(key, value, iso(now));
}

// The effective inbox check interval in minutes (0 = off). Setting > env > 180.
export function pollMinutes(db) {
  const stored = db.prepare(`SELECT value FROM cs_settings WHERE key = 'poll_minutes'`).get();
  if (stored && stored.value !== null && stored.value !== '') return Number(stored.value) || 0;
  const raw = String(process.env.SUPPORT_POLL_MINUTES ?? '').trim();
  if (raw === '') return 15; // v4: every 15 minutes (was 3 hours: new mail sat unseen)
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(5, Math.floor(n));
}

// claude | api | auto for a store: its override, else the global setting.
export function draftingSourceFor(db, store) {
  const own = String(store?.drafting_source || '').trim();
  if (DRAFTING_SOURCES.includes(own)) return own;
  const global = String(getSetting(db, 'drafting_source') || 'claude');
  return DRAFTING_SOURCES.includes(global) ? global : 'claude';
}

// ---- Change log ----------------------------------------------------------------

export function logChange(db, { actor = null, source = 'desk', entity, entityKey = null, field, oldValue, newValue, undoOf = null, now = Date.now() }) {
  const text = (v) => (v === undefined || v === null ? null : String(v).slice(0, 30000));
  return Number(db.prepare(`INSERT INTO cs_changes (actor, source, entity, entity_key, field, old_value, new_value, undo_of, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(actor ? String(actor).slice(0, 80) : null, source, entity, entityKey, field, text(oldValue), text(newValue), undoOf, iso(now)).lastInsertRowid);
}

export function listChanges(db, { limit = 50, entity } = {}) {
  const cap = Math.min(200, Math.max(1, Math.floor(Number(limit)) || 50));
  const rows = entity
    ? db.prepare('SELECT * FROM cs_changes WHERE entity = ? ORDER BY id DESC LIMIT ?').all(entity, cap)
    : db.prepare('SELECT * FROM cs_changes ORDER BY id DESC LIMIT ?').all(cap);
  return rows.map((row) => ({ ...row }));
}

// Global settings update. Returns { settings, changed: [field...] } or { error }.
export function updateSettings(db, patch = {}, { actor, source = 'desk', now = Date.now() } = {}) {
  const changed = [];
  for (const [key, raw] of Object.entries(patch)) {
    const rule = SETTING_RULES[key];
    if (!rule) continue;
    const value = rule(raw);
    if (value === null) return { error: `Invalid value for ${key}.` };
    const before = key === 'poll_minutes' ? String(pollMinutes(db)) : getSetting(db, key);
    if (String(before) === value) continue;
    writeSetting(db, key, value, now);
    logChange(db, { actor, source, entity: 'setting', field: key, oldValue: before, newValue: value, now });
    changed.push(key);
  }
  return { settings: getSettings(db), changed };
}

// Store fields the CS manager (desk or MCP) may change, with light validation.
export const MANAGER_STORE_FIELDS = {
  locale: (v) => (['en-US', 'en-GB', 'de-DE', 'fr-FR', 'es-ES', 'nl-NL', 'it-IT'].includes(String(v)) ? String(v) : undefined),
  agent_name: (v) => (String(v || '').trim() ? String(v).trim().slice(0, 40) : undefined),
  signature: (v) => (String(v || '').trim() ? String(v).trim().slice(0, 200) : undefined),
  return_address: (v) => String(v ?? '').trim().slice(0, 300),
  refund_policy_url: (v) => String(v ?? '').trim().slice(0, 300),
  support_email: (v) => String(v ?? '').trim().slice(0, 200),
  currency: (v) => (/^[A-Za-z]{3}$/.test(String(v || '')) ? String(v).toUpperCase() : undefined),
  sla_hours: (v) => (Number(v) > 0 ? Math.round(Number(v)) : undefined),
  drafting_source: (v) => (v === null || v === '' ? null : DRAFTING_SOURCES.includes(String(v)) ? String(v) : undefined),
  ladder_first_pct: (v) => (Number(v) > 0 && Number(v) < 100 ? Math.round(Number(v)) : undefined),
  ladder_label_pct: (v) => (Number(v) > 0 && Number(v) < 100 ? Math.round(Number(v)) : undefined),
  va_refund_max_pct: (v) => (Number(v) >= 0 && Number(v) <= 100 ? Math.round(Number(v)) : undefined),
  return_window_days: (v) => (Number(v) > 0 ? Math.round(Number(v)) : undefined),
  vip_order_value: (v) => (Number(v) >= 0 ? Number(v) : undefined),
  supplier_whatsapp: (v) => String(v ?? '').replace(/[^\d+]/g, '').slice(0, 20) || null,
  supplier_contact: (v) => String(v ?? '').trim().slice(0, 200) || null,
  tone_profile: (v) => (String(v || '').trim() ? String(v).trim().slice(0, 200) : undefined),
  enabled: (v) => (v ? 1 : 0),
  pushback_first: (v) => (v ? 1 : 0),
};

// Per-store update that logs every changed field. `fields` limits what may change.
export function updateStoreLogged(db, slug, patch = {}, { actor, source = 'desk', fields = MANAGER_STORE_FIELDS, now = Date.now() } = {}) {
  const store = getCsStore(db, slug);
  if (!store) return { error: 'Unknown store.' };
  const changed = [];
  for (const [field, raw] of Object.entries(patch)) {
    const rule = fields[field];
    if (!rule) continue;
    const value = rule(raw);
    if (value === undefined) return { error: `Invalid value for ${field}.` };
    const before = store[field] ?? null;
    if (String(before ?? '') === String(value ?? '')) continue;
    db.prepare(`UPDATE cs_stores SET ${field} = ?, updated_at = ? WHERE store_slug = ?`).run(value, iso(now), slug);
    logChange(db, { actor, source, entity: 'store', entityKey: slug, field, oldValue: before, newValue: value, now });
    changed.push(field);
  }
  return { store: getCsStore(db, slug), changed };
}

// Log a raw store update made by the existing PUT /cs/stores/:slug route.
export function logStoreDiff(db, before, after, { actor, source = 'desk', now = Date.now() } = {}) {
  if (!before || !after) return;
  for (const field of Object.keys(after)) {
    if (field === 'updated_at' || field === 'created_at') continue;
    if (String(before[field] ?? '') === String(after[field] ?? '')) continue;
    logChange(db, { actor, source, entity: 'store', entityKey: after.store_slug, field, oldValue: before[field], newValue: after[field], now });
  }
}

// Undo a logged change: write the old value back and log the undo itself.
export function undoChange(db, id, { actor, source = 'desk', now = Date.now() } = {}) {
  const row = db.prepare('SELECT * FROM cs_changes WHERE id = ?').get(Number(id));
  if (!row) return { error: 'Change not found.', status: 404 };
  if (row.undone_at) return { error: 'Already undone.', status: 409 };
  if (row.entity === 'setting') {
    if (!SETTING_RULES[row.field]) return { error: 'Unknown setting.', status: 400 };
    writeSetting(db, row.field, row.old_value, now);
  } else if (row.entity === 'store') {
    const store = getCsStore(db, row.entity_key);
    if (!store || !(row.field in store)) return { error: 'Unknown store field.', status: 400 };
    const numeric = typeof store[row.field] === 'number' && row.old_value !== null ? Number(row.old_value) : row.old_value;
    db.prepare(`UPDATE cs_stores SET ${row.field} = ?, updated_at = ? WHERE store_slug = ?`).run(numeric, iso(now), row.entity_key);
  } else if (row.entity === 'rule') {
    const rule = db.prepare('SELECT * FROM cs_playbook_rules WHERE id = ?').get(Number(row.entity_key));
    if (row.field === 'created') {
      if (rule) db.prepare('UPDATE cs_playbook_rules SET enabled = 0, updated_at = ? WHERE id = ?').run(iso(now), rule.id);
    } else {
      if (!rule || !['title', 'body', 'enabled', 'sort'].includes(row.field)) return { error: 'Unknown rule field.', status: 400 };
      const value = ['enabled', 'sort'].includes(row.field) ? Number(row.old_value) : row.old_value;
      db.prepare(`UPDATE cs_playbook_rules SET ${row.field} = ?, updated_at = ? WHERE id = ?`).run(value, iso(now), rule.id);
    }
  } else {
    return { error: 'Cannot undo this change.', status: 400 };
  }
  db.prepare('UPDATE cs_changes SET undone_at = ? WHERE id = ?').run(iso(now), row.id);
  const undoId = logChange(db, { actor, source, entity: row.entity, entityKey: row.entity_key, field: row.field, oldValue: row.new_value, newValue: row.old_value, undoOf: row.id, now });
  return { ok: true, change: { ...db.prepare('SELECT * FROM cs_changes WHERE id = ?').get(undoId) } };
}

// ---- Playbook rules ------------------------------------------------------------

function slugify(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 60) || 'rule';
}

// Split the markdown playbook on level-2 headings: one rule per section.
export function parsePlaybookSections(text) {
  const sections = [];
  let current = null;
  for (const line of String(text || '').split('\n')) {
    const match = line.match(/^##\s+(.+?)\s*$/);
    if (match) {
      if (current) sections.push(current);
      current = { title: match[1].trim(), lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) sections.push(current);
  return sections.map((s, index) => ({ rule_key: slugify(s.title), title: s.title, body: s.lines.join('\n').trim(), sort: index }));
}

// Seed global rules from docs/cs/PLAYBOOK.md once (marker event); later edits are never overwritten.
export function ensurePlaybookSeeded(db, { text, now = Date.now() } = {}) {
  if (db.prepare(`SELECT 1 FROM cs_events WHERE kind = 'playbook_seeded'`).get()) return false;
  if (db.prepare('SELECT 1 FROM cs_playbook_rules LIMIT 1').get()) return false;
  let source = text;
  if (source === undefined) {
    try { source = fs.readFileSync(PLAYBOOK_FILE, 'utf8'); } catch { source = ''; }
  }
  const sections = parsePlaybookSections(source);
  if (!sections.length) return false;
  const insert = db.prepare(`INSERT INTO cs_playbook_rules (store_slug, rule_key, title, body, enabled, sort, created_at, updated_at)
    VALUES (NULL, ?, ?, ?, 1, ?, ?, ?)`);
  for (const s of sections) insert.run(s.rule_key, s.title, s.body, s.sort, iso(now), iso(now));
  db.prepare(`INSERT INTO cs_events (kind, detail, created_at) VALUES ('playbook_seeded', ?, ?)`).run(String(sections.length), iso(now));
  return true;
}

// Bring an already seeded playbook in line with a policy change, once. Every edit is logged like
// any other change, so it shows in the change log and can be undone there.
function updatePlaybookOnce(db, kind, actor, pairs, now) {
  if (db.prepare('SELECT 1 FROM cs_events WHERE kind = ?').get(kind)) return 0;
  let changed = 0;
  for (const row of db.prepare('SELECT * FROM cs_playbook_rules').all()) {
    // A new desk is seeded from the current file and has the new texts already: never add them twice.
    const body = pairs.reduce((text, [from, to]) => (text.includes(to) ? text : text.replace(from, () => to)), row.body);
    if (body === row.body) continue;
    db.prepare('UPDATE cs_playbook_rules SET body = ?, updated_at = ? WHERE id = ?').run(body, iso(now), row.id);
    logChange(db, { actor, source: 'desk', entity: 'rule', entityKey: String(row.id), field: 'body', oldValue: row.body, newValue: body, now });
    changed += 1;
  }
  db.prepare('INSERT INTO cs_events (kind, detail, created_at) VALUES (?, ?, ?)').run(kind, String(changed), iso(now));
  return changed;
}

// R119: the supplier policy. R122: no free replacements, exchange as one of the three options.
export function ensurePlaybookUpdates(db, { now = Date.now() } = {}) {
  updatePlaybookOnce(db, 'playbook_r119', 'update R119', PLAYBOOK_R119, now);
  if (updatePlaybookOnce(db, 'playbook_r122', 'update R122', PLAYBOOK_R122, now)) {
    db.prepare('UPDATE cs_macros SET body = ?, updated_at = ? WHERE body = ?').run(EXCHANGE_MACRO_R122[1], iso(now), EXCHANGE_MACRO_R122[0]);
  }
}

function publicRule(row) {
  return { id: row.id, store_slug: row.store_slug || null, rule_key: row.rule_key, title: row.title, body: row.body, enabled: row.enabled ? 1 : 0, sort: row.sort, updated_at: row.updated_at };
}

// Global rules plus the store's own. A store rule with the same rule_key overrides the global one.
export function listPlaybookRules(db, { store = null, includeDisabled = true } = {}) {
  ensurePlaybookSeeded(db);
  ensurePlaybookUpdates(db);
  const rows = db.prepare('SELECT * FROM cs_playbook_rules WHERE store_slug IS NULL OR store_slug = ? ORDER BY sort, id').all(store || '');
  const byKey = new Map();
  for (const row of rows) {
    const prev = byKey.get(row.rule_key);
    if (!prev || (row.store_slug && !prev.store_slug)) byKey.set(row.rule_key, row);
  }
  return [...byKey.values()].filter((row) => includeDisabled || row.enabled).sort((a, b) => a.sort - b.sort || a.id - b.id).map(publicRule);
}

// The playbook text drafting reads (Claude and Gemini). Falls back to the file.
export function playbookText(db, storeSlug = null) {
  if (!db) return loadPlaybook();
  try {
    const rules = listPlaybookRules(db, { store: storeSlug, includeDisabled: false });
    if (!rules.length) return loadPlaybook();
    return rules.map((r) => `## ${r.title}\n\n${r.body}`).join('\n\n');
  } catch {
    return loadPlaybook();
  }
}

// Add (no id) or edit a rule. { id?, store_slug?, title?, body?, enabled?, sort? }
export function upsertPlaybookRule(db, input = {}, { actor, source = 'desk', now = Date.now() } = {}) {
  ensurePlaybookSeeded(db);
  ensurePlaybookUpdates(db);
  const storeSlug = input.store_slug ? String(input.store_slug) : null;
  if (storeSlug && !getCsStore(db, storeSlug)) return { error: 'Unknown store.' };
  if (input.id) {
    const row = db.prepare('SELECT * FROM cs_playbook_rules WHERE id = ?').get(Number(input.id));
    if (!row) return { error: 'Rule not found.' };
    // Editing a global rule for one store creates a store override instead.
    if (storeSlug && !row.store_slug) {
      return upsertPlaybookRule(db, { store_slug: storeSlug, rule_key: row.rule_key, title: input.title ?? row.title, body: input.body ?? row.body, enabled: input.enabled ?? row.enabled, sort: row.sort }, { actor, source, now });
    }
    const next = { ...row };
    if (input.title !== undefined) next.title = String(input.title).trim().slice(0, 120) || row.title;
    if (input.body !== undefined) next.body = String(input.body).trim().slice(0, 16000);
    if (input.enabled !== undefined) next.enabled = input.enabled ? 1 : 0;
    if (input.sort !== undefined) next.sort = Number(input.sort) || 0;
    if (!next.body) return { error: 'Rule body is empty.' };
    for (const field of ['title', 'body', 'enabled', 'sort']) {
      if (String(row[field]) === String(next[field])) continue;
      logChange(db, { actor, source, entity: 'rule', entityKey: String(row.id), field, oldValue: row[field], newValue: next[field], now });
    }
    db.prepare('UPDATE cs_playbook_rules SET title = ?, body = ?, enabled = ?, sort = ?, updated_at = ? WHERE id = ?')
      .run(next.title, next.body, next.enabled, next.sort, iso(now), row.id);
    return { rule: publicRule(db.prepare('SELECT * FROM cs_playbook_rules WHERE id = ?').get(row.id)) };
  }
  const title = String(input.title || '').trim().slice(0, 120);
  const body = String(input.body || '').trim().slice(0, 16000);
  if (!title || !body) return { error: 'title and body are required.' };
  const key = input.rule_key ? slugify(input.rule_key) : slugify(title);
  const sort = input.sort !== undefined ? Number(input.sort) || 0 : (db.prepare('SELECT MAX(sort) AS s FROM cs_playbook_rules').get().s ?? 0) + 1;
  const id = Number(db.prepare(`INSERT INTO cs_playbook_rules (store_slug, rule_key, title, body, enabled, sort, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(storeSlug, key, title, body, input.enabled === undefined || input.enabled ? 1 : 0, sort, iso(now), iso(now)).lastInsertRowid);
  logChange(db, { actor, source, entity: 'rule', entityKey: String(id), field: 'created', oldValue: null, newValue: `${storeSlug || 'global'}: ${title}`, now });
  return { rule: publicRule(db.prepare('SELECT * FROM cs_playbook_rules WHERE id = ?').get(id)) };
}
