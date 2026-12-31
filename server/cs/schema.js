// Support queue tables. Additive only: new cs_* tables, no changes to existing ones.
import { defaultSignature, pickAgentName } from './names.js';

const SEED_STORES = [
  {
    slug: 'adler-house',
    name: 'Adler House',
    currency: 'USD',
    jurisdiction: 'US',
    return_address: 'Adler House, 4144 St George St, Vancouver, BC, Canada, V5V 4A2',
    refund_policy_url: 'https://adler.house/policies/refund-policy',
  },
  {
    slug: 'adler-bay',
    name: 'Adler Bay',
    currency: 'GBP',
    jurisdiction: 'UK',
    return_address: 'Adler Bay Returns, 998-329 Howe St, Vancouver, BC V6C 3N2, Canada',
    refund_policy_url: 'https://adlerbay.com/policies/refund-policy',
  },
];

export function shipsFrom(storeName) {
  return `${storeName} is based in Vancouver, Canada. To keep products accessible and affordable, we ship most orders directly from our warehouse in China.`;
}

export function ensureCsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cs_stores (
      store_slug TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 1,
      agent_name TEXT NOT NULL,
      signature TEXT NOT NULL,
      support_email TEXT,
      return_address TEXT,
      refund_policy_url TEXT,
      ships_from_statement TEXT,
      currency TEXT NOT NULL,
      jurisdiction TEXT NOT NULL,
      timezone TEXT NOT NULL DEFAULT 'America/Vancouver',
      delay_code TEXT NOT NULL DEFAULT 'THANKS15OFF',
      delay_code_pct INTEGER NOT NULL DEFAULT 15,
      ladder_first_pct INTEGER NOT NULL DEFAULT 30,
      ladder_label_pct INTEGER NOT NULL DEFAULT 50,
      cancel_window_hours INTEGER NOT NULL DEFAULT 3,
      processing_days_max INTEGER NOT NULL DEFAULT 5,
      return_window_days INTEGER NOT NULL DEFAULT 30,
      delay_comp_threshold_days INTEGER NOT NULL DEFAULT 7,
      vip_order_value REAL NOT NULL DEFAULT 250,
      duty_mode TEXT NOT NULL DEFAULT 'DDU',
      ai_disclosure_mode TEXT NOT NULL DEFAULT 'on_ask',
      qa_sample_rate REAL NOT NULL DEFAULT 0.1,
      tone_profile TEXT NOT NULL DEFAULT 'warm, kind and genuinely caring; friendly first, then helpful; short and clear; no corporate filler',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cs_gmail_accounts (
      store_slug TEXT PRIMARY KEY,
      email TEXT,
      refresh_token_enc TEXT,
      access_token_enc TEXT,
      access_token_exp INTEGER,
      history_id TEXT,
      connected_at TEXT,
      last_error TEXT
    );

    CREATE TABLE IF NOT EXISTS cs_tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store_slug TEXT NOT NULL,
      gmail_thread_id TEXT NOT NULL,
      gmail_history_id TEXT,
      customer_email TEXT,
      customer_name TEXT,
      subject TEXT,
      intent TEXT,
      intent_source TEXT,
      confidence REAL,
      status TEXT NOT NULL,
      risk TEXT,
      action_type TEXT,
      action_json TEXT,
      order_id TEXT,
      order_number TEXT,
      order_facts_json TEXT,
      spam_reason TEXT,
      last_inbound_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (store_slug, gmail_thread_id)
    );
    CREATE INDEX IF NOT EXISTS idx_cs_tickets_queue ON cs_tickets(store_slug, status, last_inbound_at);

    CREATE TABLE IF NOT EXISTS cs_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL,
      direction TEXT NOT NULL,
      gmail_message_id TEXT,
      from_email TEXT,
      snippet TEXT,
      body_text TEXT,
      sent_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cs_messages_ticket ON cs_messages(ticket_id);

    CREATE TABLE IF NOT EXISTS cs_drafts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      body TEXT NOT NULL,
      model TEXT,
      prompt_version TEXT NOT NULL DEFAULT 'v1',
      qa_ok INTEGER NOT NULL DEFAULT 0,
      qa_reasons TEXT,
      is_mock INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cs_reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL,
      draft_id INTEGER,
      role TEXT NOT NULL,
      decision TEXT NOT NULL,
      edited_body TEXT,
      note TEXT,
      reviewer TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cs_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store_slug TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      status TEXT NOT NULL,
      pulled INTEGER NOT NULL DEFAULT 0,
      drafted INTEGER NOT NULL DEFAULT 0,
      spam INTEGER NOT NULL DEFAULT 0,
      errors INTEGER NOT NULL DEFAULT 0,
      vertex_calls INTEGER NOT NULL DEFAULT 0,
      error_text TEXT
    );

    CREATE TABLE IF NOT EXISTS cs_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER,
      store_slug TEXT,
      kind TEXT NOT NULL,
      detail TEXT,
      created_at TEXT NOT NULL
    );
  `);

  seedStores(db);
  migrateV2(db);
  migrateR90(db);
  migrateR91(db);
  migrateR99(db);
}

// R99 additive migration: desk settings, revise chat, refunds, offers, supplier,
// playbook rules and the change log. Never drops or rewrites existing data.
function migrateR99(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cs_settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cs_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL,
      instruction TEXT NOT NULL,
      source TEXT NOT NULL,
      status TEXT NOT NULL,
      from_draft_id INTEGER,
      to_draft_id INTEGER,
      error TEXT,
      actor TEXT,
      created_at TEXT NOT NULL,
      done_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_cs_revisions_ticket ON cs_revisions(ticket_id);
    CREATE TABLE IF NOT EXISTS cs_refunds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL,
      store_slug TEXT NOT NULL,
      order_id TEXT,
      order_number TEXT,
      kind TEXT NOT NULL,
      pct INTEGER,
      amount REAL NOT NULL DEFAULT 0,
      currency TEXT,
      status TEXT NOT NULL,
      shopify_id TEXT,
      error TEXT,
      actor TEXT,
      actor_role TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cs_refunds_ticket ON cs_refunds(ticket_id);
    CREATE INDEX IF NOT EXISTS idx_cs_refunds_created ON cs_refunds(store_slug, created_at);
    CREATE TABLE IF NOT EXISTS cs_offers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL,
      store_slug TEXT NOT NULL,
      pct INTEGER NOT NULL,
      amount REAL,
      currency TEXT,
      status TEXT NOT NULL DEFAULT 'offered',
      outcome_source TEXT,
      offered_at TEXT NOT NULL,
      decided_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_cs_offers_ticket ON cs_offers(ticket_id);
    CREATE INDEX IF NOT EXISTS idx_cs_offers_offered ON cs_offers(store_slug, offered_at);
    CREATE TABLE IF NOT EXISTS cs_playbook_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store_slug TEXT,
      rule_key TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      sort INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cs_playbook_store ON cs_playbook_rules(store_slug, sort);
    CREATE TABLE IF NOT EXISTS cs_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor TEXT,
      source TEXT NOT NULL,
      entity TEXT NOT NULL,
      entity_key TEXT,
      field TEXT NOT NULL,
      old_value TEXT,
      new_value TEXT,
      undone_at TEXT,
      undo_of INTEGER,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cs_changes_created ON cs_changes(created_at);
  `);
  addColumnIfMissing(db, 'cs_stores', 'drafting_source', 'TEXT');
  addColumnIfMissing(db, 'cs_stores', 'va_refund_max_pct', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'cs_stores', 'supplier_whatsapp', 'TEXT');
  addColumnIfMissing(db, 'cs_stores', 'supplier_contact', 'TEXT');
  addColumnIfMissing(db, 'cs_tickets', 'supplier_sent_at', 'TEXT');
  addColumnIfMissing(db, 'cs_tickets', 'supplier_replied_at', 'TEXT');
  addColumnIfMissing(db, 'cs_messages', 'attachments_json', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_cs_tickets_open ON cs_tickets(status, last_inbound_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_cs_tickets_email ON cs_tickets(customer_email)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_cs_events_kind ON cs_events(kind, created_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_cs_events_ticket ON cs_events(ticket_id)');
  migrateV4(db);
  migrateV5(db);
  migrateV7(db);
  migrateR119(db);
}

// R119: refunds are the manager's alone. Set once (marker event); the owner can still give VAs
// a limit later in Support settings and it is never reset.
function migrateR119(db) {
  if (db.prepare(`SELECT 1 FROM cs_events WHERE kind = 'r119_refund_manager_only'`).get()) return;
  db.prepare('UPDATE cs_stores SET va_refund_max_pct = 0').run();
  db.prepare(`INSERT INTO cs_events (kind, detail, created_at) VALUES ('r119_refund_manager_only', 'va_refund_max_pct = 0', ?)`).run(new Date().toISOString());
}

// v7: the QA manager. One review per draft version (Claude or Grok), questions for the owner,
// and push back first on returns (per store, on by default).
function migrateV7(db) {
  addColumnIfMissing(db, 'cs_stores', 'pushback_first', 'INTEGER NOT NULL DEFAULT 1');
  db.exec(`
    CREATE TABLE IF NOT EXISTS cs_qa_reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL,
      draft_id INTEGER,
      draft_version INTEGER,
      verdict TEXT NOT NULL,
      line TEXT,
      issues TEXT,
      question TEXT,
      answer TEXT,
      answered_at TEXT,
      reviewer TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cs_qa_reviews_ticket ON cs_qa_reviews(ticket_id, id);
  `);
}

export const WARM_TONE = 'warm, kind and genuinely caring; friendly first, then helpful; short and clear; no corporate filler';
const OLD_TONE = 'warm, short, professional, no filler';

// Desk v4 (additive): rich mail (HTML, attachment ids), skipped-email log, checklist steps,
// a warmer default tone. Never overwrites a tone someone changed.
function migrateV4(db) {
  addColumnIfMissing(db, 'cs_messages', 'body_html', 'TEXT');
  addColumnIfMissing(db, 'cs_tickets', 'facts_refreshed_at', 'TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS cs_intake_skips (
      gmail_thread_id TEXT PRIMARY KEY,
      mailbox_slug TEXT,
      gmail_message_id TEXT,
      from_email TEXT,
      subject TEXT,
      snippet TEXT,
      reason TEXT NOT NULL,
      seen_at TEXT NOT NULL,
      imported_ticket_id INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_cs_intake_skips_seen ON cs_intake_skips(seen_at);
    CREATE TABLE IF NOT EXISTS cs_ticket_steps (
      ticket_id INTEGER NOT NULL,
      step_key TEXT NOT NULL,
      done_at TEXT,
      done_by TEXT,
      PRIMARY KEY (ticket_id, step_key)
    );
  `);
  if (!db.prepare(`SELECT 1 FROM cs_events WHERE kind = 'v4_tone'`).get()) {
    db.prepare('UPDATE cs_stores SET tone_profile = ? WHERE tone_profile = ?').run(WARM_TONE, OLD_TONE);
    db.prepare(`INSERT INTO cs_events (kind, detail, created_at) VALUES ('v4_tone', 'warm default', ?)`).run(new Date().toISOString());
  }
}

// v5: order checks (medium-risk orders get a "did you place this?" email) and autopilot.
function migrateV5(db) {
  addColumnIfMissing(db, 'cs_stores', 'order_check_enabled', 'INTEGER NOT NULL DEFAULT 1');
  addColumnIfMissing(db, 'cs_stores', 'order_check_high', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'cs_tickets', 'template_key', 'TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS cs_order_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store_slug TEXT NOT NULL,
      order_id TEXT NOT NULL,
      order_number TEXT,
      email TEXT,
      first_name TEXT,
      risk_level TEXT,
      risk_facts TEXT,
      total REAL,
      currency TEXT,
      status TEXT NOT NULL,
      detail TEXT,
      ticket_id INTEGER,
      gmail_thread_id TEXT,
      order_created_at TEXT,
      sent_at TEXT,
      answered_at TEXT,
      created_at TEXT NOT NULL,
      UNIQUE (store_slug, order_id)
    );
    CREATE INDEX IF NOT EXISTS idx_cs_order_checks_ticket ON cs_order_checks(ticket_id);
    CREATE INDEX IF NOT EXISTS idx_cs_order_checks_created ON cs_order_checks(created_at);
  `);
}

// CS-V2 additive migration: shared mailbox, per-store From + locale, SLA, macros, notes.
export function addColumnIfMissing(db, table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (cols.some((col) => col.name === column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  return true;
}

// R90 additive migration: Claude drafting queue, draft source, translations.
function migrateR90(db) {
  addColumnIfMissing(db, 'cs_tickets', 'draft_status', 'TEXT');
  addColumnIfMissing(db, 'cs_tickets', 'claude_queued_at', 'TEXT');
  addColumnIfMissing(db, 'cs_tickets', 'claude_claimed_at', 'TEXT');
  addColumnIfMissing(db, 'cs_tickets', 'claude_request', 'TEXT');
  addColumnIfMissing(db, 'cs_tickets', 'claude_instruction', 'TEXT');
  addColumnIfMissing(db, 'cs_tickets', 'customer_language', 'TEXT');
  addColumnIfMissing(db, 'cs_tickets', 'customer_translation_en', 'TEXT');
  addColumnIfMissing(db, 'cs_tickets', 'claude_is_spam', 'INTEGER');
  addColumnIfMissing(db, 'cs_tickets', 'needs_manager', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'cs_tickets', 'manager_reason', 'TEXT');
  addColumnIfMissing(db, 'cs_tickets', 'claude_supplier_note', 'TEXT');
  addColumnIfMissing(db, 'cs_drafts', 'draft_source', 'TEXT');
  addColumnIfMissing(db, 'cs_drafts', 'draft_translation_en', 'TEXT');
  addColumnIfMissing(db, 'cs_stores', 'claude_drafting', 'INTEGER NOT NULL DEFAULT 1');
  // Backfill only rows that have no source yet, so reruns never touch later values.
  db.exec(`UPDATE cs_drafts SET draft_source = CASE
      WHEN is_mock = 1 THEN 'mock'
      WHEN model = 'template-fallback' THEN 'template'
      ELSE 'gemini' END
    WHERE draft_source IS NULL`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_cs_tickets_draft_status ON cs_tickets(draft_status, claude_queued_at)');
}

// R91 additive migration: team members, assignment, manager queue, snooze, send-later, auto-send.
function migrateR91(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cs_agents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      handle TEXT,
      role TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  addColumnIfMissing(db, 'cs_tickets', 'assigned_to', 'INTEGER');
  addColumnIfMissing(db, 'cs_tickets', 'assigned_at', 'TEXT');
  addColumnIfMissing(db, 'cs_tickets', 'manager_escalated', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'cs_tickets', 'manager_escalated_by', 'INTEGER');
  addColumnIfMissing(db, 'cs_tickets', 'manager_resolved_at', 'TEXT');
  addColumnIfMissing(db, 'cs_tickets', 'snoozed_until', 'TEXT');
  addColumnIfMissing(db, 'cs_tickets', 'snoozed_by', 'INTEGER');
  addColumnIfMissing(db, 'cs_tickets', 'scheduled_send_at', 'TEXT');
  addColumnIfMissing(db, 'cs_tickets', 'scheduled_by', 'INTEGER');
  addColumnIfMissing(db, 'cs_tickets', 'scheduled_draft_id', 'INTEGER');
  addColumnIfMissing(db, 'cs_messages', 'translation_en', 'TEXT');
  addColumnIfMissing(db, 'cs_stores', 'auto_send_low_risk', 'INTEGER NOT NULL DEFAULT 0');
  db.exec('CREATE INDEX IF NOT EXISTS idx_cs_tickets_assigned ON cs_tickets(assigned_to)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_cs_tickets_scheduled ON cs_tickets(scheduled_send_at)');
}

const V2_BACKFILL = {
  'adler-house': { display_name: 'Adler House', locale: 'en-US', support_email: 'support@adlerhouse.co' },
  'adler-bay': { display_name: 'Adler Bay', locale: 'en-GB', support_email: 'support@adlerbay.com' },
};

function migrateV2(db) {
  addColumnIfMissing(db, 'cs_stores', 'display_name', 'TEXT');
  addColumnIfMissing(db, 'cs_stores', 'locale', `TEXT NOT NULL DEFAULT 'en-US'`);
  addColumnIfMissing(db, 'cs_stores', 'mailbox_slug', 'TEXT');
  addColumnIfMissing(db, 'cs_stores', 'sla_hours', 'INTEGER NOT NULL DEFAULT 24');
  addColumnIfMissing(db, 'cs_stores', 'aliases', 'TEXT');
  addColumnIfMissing(db, 'cs_tickets', 'routed_by', 'TEXT');
  addColumnIfMissing(db, 'cs_tickets', 'sla_due_at', 'TEXT');
  addColumnIfMissing(db, 'cs_tickets', 'reply_to', 'TEXT');

  db.exec(`
    CREATE TABLE IF NOT EXISTS cs_macros (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store_slug TEXT,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      sort INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cs_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL,
      author TEXT,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cs_notes_ticket ON cs_notes(ticket_id);
  `);

  // Backfill once per store (marker event), only into empty values; later edits are never overwritten.
  const now = new Date().toISOString();
  const marked = (slug) => Boolean(db.prepare(`SELECT 1 FROM cs_events WHERE kind = 'v2_backfill' AND store_slug = ?`).get(slug));
  for (const [slug, fill] of Object.entries(V2_BACKFILL)) {
    const row = db.prepare('SELECT * FROM cs_stores WHERE store_slug = ?').get(slug);
    if (!row || marked(slug)) continue;
    if (!row.display_name) db.prepare('UPDATE cs_stores SET display_name = ? WHERE store_slug = ?').run(fill.display_name, slug);
    if (!row.support_email) db.prepare('UPDATE cs_stores SET support_email = ? WHERE store_slug = ?').run(fill.support_email, slug);
    if (fill.locale === 'en-GB' && row.locale === 'en-US') db.prepare('UPDATE cs_stores SET locale = ? WHERE store_slug = ?').run(fill.locale, slug);
    if (slug === 'adler-bay' && !row.mailbox_slug
      && !db.prepare(`SELECT 1 FROM cs_gmail_accounts WHERE store_slug = 'adler-bay'`).get()
      && db.prepare(`SELECT 1 FROM cs_stores WHERE store_slug = 'adler-house'`).get()) {
      db.prepare(`UPDATE cs_stores SET mailbox_slug = 'adler-house' WHERE store_slug = 'adler-bay'`).run();
    }
    db.prepare(`INSERT INTO cs_events (store_slug, kind, detail, created_at) VALUES (?, 'v2_backfill', 'cs-v2 defaults applied', ?)`).run(slug, now);
  }
  seedMacros(db, now);
}

function seedMacros(db, now) {
  const count = db.prepare('SELECT COUNT(*) AS n FROM cs_macros').get().n;
  if (count > 0) return;
  if (db.prepare(`SELECT 1 FROM cs_events WHERE kind = 'macros_seeded'`).get()) return;
  const insert = db.prepare('INSERT INTO cs_macros (store_slug, title, body, sort, created_at, updated_at) VALUES (NULL, ?, ?, ?, ?, ?)');
  SEED_MACROS.forEach(([title, body], index) => insert.run(title, body, index, now, now));
  db.prepare(`INSERT INTO cs_events (kind, detail, created_at) VALUES ('macros_seeded', ?, ?)`).run(String(SEED_MACROS.length), now);
}

export const SEED_MACROS = [
  ['Tracking update', 'Thanks for checking in! Your order {{order_number}} is on its way. Tracking number: {{tracking_number}} - you can follow it here: {{tracking_url}}. If anything looks off, just reply and I\'ll dig in.'],
  ['Still processing', 'Thanks for your patience! Your order {{order_number}} is still being prepared. Orders typically take 1-5 business days to process before they ship, and you\'ll get a tracking email the moment it\'s on its way.'],
  ['Where\'s my refund', 'I\'ve checked on your refund for order {{order_number}}. Once a refund is issued it can take 5-10 business days to show on your statement, depending on your bank. If it hasn\'t appeared after that, reply here and I\'ll look into it right away.'],
  ['Offer 30% keep item', 'If you\'d prefer to keep the item, I can offer a 30% refund on order {{order_number}} and you keep it - no need to send anything back. Just let me know if you\'d like me to go ahead.'],
  ['Offer 50% keep item', 'Since you\'d rather not return it by post, I can offer a 50% refund on order {{order_number}} and you keep the item. Just let me know and I\'ll go ahead.'],
  ['Exchange (return & reorder)', 'The fastest way to exchange is to return the item to {{return_address}} and place a new order for the size or colour you need. Once the return arrives we can sort out the rest. Return shipping is paid by the customer. Details: {{refund_policy_url}}.'],
  ['Full return (after received)', 'You\'re welcome to return the item to {{return_address}} for a full refund once we receive it. The original shipping cost isn\'t refunded for a change of mind. Details: {{refund_policy_url}}.'],
  ['Ask for photos (item + size label)', 'I\'m sorry about that! Could you reply with a clear photo of the item and a photo of the size label sewn inside? That lets me get this sorted for you quickly.'],
  ['Currency/bank conversion', 'Our prices are charged in the store currency at checkout. Your bank or wallet converts that to your local currency at its own rate, which is why the amount on your statement can differ slightly.'],
  ['Ships from China', '{{store_name}} is based in Vancouver, Canada. To keep products accessible and affordable, we ship most orders directly from our warehouse in China.'],
  ['Customs/duties', 'Customs processing is outside our control, so the fastest route is to contact your local customs office. Import duties may be due on delivery depending on your country.'],
  ['Chargeback notice (neutral)', 'Thanks for letting us know. Because there\'s an open payment dispute on this order, we\'re unable to start a return or refund until it\'s resolved with your payment provider. Once it\'s cleared, we\'re here to help.'],
  ['Cancel not possible (shipped)', 'I\'m sorry - your order {{order_number}} has already shipped, so we can\'t cancel it. Once it arrives you\'re welcome to return it: {{refund_policy_url}}.'],
  ['Address change - need full address', 'We can fix that before it ships - please reply with the full corrected address and a phone number.'],
  ['Thanks / closing', 'Thank you for your patience, {{customer_first_name}}. If there\'s anything else I can help with, just reply to this email.'],
];

export function mailboxSlugFor(store) {
  return (store?.mailbox_slug || store?.store_slug || '').trim();
}

export function storeDisplayName(store) {
  if (store?.display_name && String(store.display_name).trim()) return String(store.display_name).trim();
  const match = String(store?.signature || '').match(/\|\s*(.+?)\s+Customer Support/);
  if (match) return match[1];
  return String(store?.store_slug || '').split('-').filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
}

function seedStores(db) {
  const now = new Date().toISOString();
  const insert = db.prepare(`
    INSERT INTO cs_stores (
      store_slug, agent_name, signature, return_address, refund_policy_url,
      ships_from_statement, currency, jurisdiction, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const store of SEED_STORES) {
    const existing = db.prepare('SELECT store_slug FROM cs_stores WHERE store_slug = ?').get(store.slug);
    if (existing) continue;
    const agent = pickAgentName();
    insert.run(
      store.slug,
      agent,
      defaultSignature(agent, store.name),
      store.return_address,
      store.refund_policy_url,
      shipsFrom(store.name),
      store.currency,
      store.jurisdiction,
      now,
      now,
    );
  }
}

export function getCsStore(db, slug) {
  const row = db.prepare('SELECT * FROM cs_stores WHERE store_slug = ?').get(slug);
  return row ? { ...row } : null;
}

export function listCsStores(db) {
  return db.prepare('SELECT * FROM cs_stores ORDER BY store_slug').all().map((row) => ({ ...row }));
}
