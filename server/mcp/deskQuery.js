// Wide read-only access for AI agents (Claude, Grok…): run one SELECT on the
// desk's SQLite and list the schema. Reads run on a separate read-only
// connection when the database is a file, so nothing can be written.
//
// Never readable: secrets (Shopify / Gmail tokens, saved API keys, plugin token
// hashes, tracking keys) and customer personal data (support emails and
// messages, pixel identities). Blocked by table name and by column name, both
// in the SQL text and in the origin of every result column.
import { DatabaseSync } from 'node:sqlite';

export const BLOCKED_TABLES = new Set([
  'settings', // saved API keys (encrypted)
  'plugin_tokens',
  'cs_gmail_accounts',
  'cs_tickets',
  'cs_messages',
  'cs_drafts',
  'cs_reviews',
  'cs_notes',
  'cs_order_checks',
  'cs_intake_skips',
  'tracking_pixel_events',
  'tracking_identity',
  'tracking_upload_queue',
]);

const BLOCKED_COLUMN = /(_enc$|secret|token_hash|^pixel_key$|^email$|_email$|^email_|hashed_email|hashed_phone|phone_hash|client_ip|user_agent)/i;

const WRITE_WORDS = /\b(insert|update|delete|replace|drop|alter|create|attach|detach|pragma|vacuum|reindex|analyze|begin|commit|rollback|savepoint|release)\b/i;

const MAX_ROWS = 500;
const MAX_CHARS = 120_000;

let roCache = { file: '', db: null };

function readOnlyHandle(db) {
  let file = '';
  try { file = db.prepare('PRAGMA database_list').all().find((r) => r.name === 'main')?.file || ''; } catch { file = ''; }
  if (!file) return db; // in-memory (tests): the SQL checks below still apply
  if (roCache.file === file && roCache.db) return roCache.db;
  try {
    const ro = new DatabaseSync(file, { readOnly: true });
    ro.exec('PRAGMA busy_timeout = 4000');
    roCache = { file, db: ro };
    return ro;
  } catch {
    return db;
  }
}

function blockedColumnNames(db) {
  const names = new Set();
  for (const t of listTables(db)) {
    for (const c of db.prepare(`PRAGMA table_info(${JSON.stringify(t)})`).all()) {
      if (BLOCKED_COLUMN.test(c.name)) names.add(c.name.toLowerCase());
    }
  }
  return names;
}

function listTables(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
}

/** Strip string literals and comments so keyword checks see only SQL. */
function stripLiterals(sql) {
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''");
}

function identifiers(sql) {
  const out = new Set();
  for (const m of sql.matchAll(/"((?:[^"]|"")+)"|`([^`]+)`|\[([^\]]+)\]|\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    out.add(String(m[1] || m[2] || m[3] || m[4]).toLowerCase());
  }
  return out;
}

/** Tables (with row counts) and columns, minus what is blocked. */
export function deskSchema(db, { table } = {}) {
  const blockedCols = blockedColumnNames(db);
  const tables = listTables(db).filter((t) => !BLOCKED_TABLES.has(t) && (!table || t === table || t.startsWith(table)));
  return {
    note: 'Read-only. Query with desk_query (one SELECT / WITH). Money columns are in the row currency; ads cost_micros / 1e6 = ads currency.',
    blocked_tables: [...BLOCKED_TABLES],
    tables: tables.map((t) => {
      const cols = db.prepare(`PRAGMA table_info(${JSON.stringify(t)})`).all()
        .filter((c) => !blockedCols.has(c.name.toLowerCase()))
        .map((c) => `${c.name}${c.type ? ` ${c.type.toLowerCase()}` : ''}${c.pk ? ' pk' : ''}`);
      let rows = null;
      try { rows = db.prepare(`SELECT COUNT(*) AS n FROM ${JSON.stringify(t)}`).get().n; } catch { rows = null; }
      return { table: t, rows, columns: cols };
    }),
  };
}

/**
 * Run one read-only query. params: positional values for ? placeholders.
 * Returns { columns, rows, row_count, truncated }.
 */
export function deskQuery(db, { sql, params = [], limit = 200 } = {}) {
  const text = String(sql || '').trim().replace(/;\s*$/, '');
  if (!text) throw new Error('sql is required.');
  const bare = stripLiterals(text);
  if (bare.includes(';')) throw new Error('One statement only.');
  if (!/^\s*(select|with)\b/i.test(bare)) throw new Error('Only SELECT or WITH queries are allowed.');
  if (WRITE_WORDS.test(bare)) throw new Error('Read-only: write and PRAGMA keywords are not allowed.');

  const ids = identifiers(bare);
  for (const t of BLOCKED_TABLES) if (ids.has(t)) throw new Error(`Table ${t} is not readable (secrets or customer personal data).`);
  const blockedCols = blockedColumnNames(db);
  for (const c of blockedCols) if (ids.has(c)) throw new Error(`Column ${c} is not readable.`);

  const handle = readOnlyHandle(db);
  const stmt = handle.prepare(text);
  const meta = typeof stmt.columns === 'function' ? stmt.columns() : [];
  for (const c of meta) {
    if (c.table && BLOCKED_TABLES.has(String(c.table).toLowerCase())) throw new Error(`Table ${c.table} is not readable.`);
    if (c.column && BLOCKED_COLUMN.test(c.column)) throw new Error(`Column ${c.table}.${c.column} is not readable.`);
  }

  const cap = Math.min(MAX_ROWS, Math.max(1, Number(limit) || 200));
  const rows = [];
  let truncated = false;
  let chars = 0;
  for (const row of stmt.iterate(...(Array.isArray(params) ? params : []))) {
    if (rows.length >= cap) { truncated = true; break; }
    const values = Object.values(row).map((v) => (typeof v === 'bigint' ? Number(v) : v));
    chars += JSON.stringify(values).length;
    if (chars > MAX_CHARS) { truncated = true; break; }
    rows.push(values);
  }
  return { columns: meta.map((c) => c.name), rows, row_count: rows.length, truncated };
}
