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

function shipsFrom(storeName) {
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
      tone_profile TEXT NOT NULL DEFAULT 'warm, short, professional, no filler',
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
