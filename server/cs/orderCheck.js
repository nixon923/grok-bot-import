// v5 order checks. When Shopify marks a new order as medium risk (high too, if the store
// turns that on), the desk emails the customer once: "our system flagged your order as
// medium risk, did you place it?". The email starts a support ticket on the same Gmail
// thread, so their answer lands in the inbox as "Order check":
//   yes, it was me  -> a thank-you draft (Autopilot can send it); release the order in Shopify
//   not me          -> a manager cancels and refunds in Shopify, then sends the drafted reply
//   no answer (48h) -> listed as "No reply", the owner decides
// Guards: per store switch (on by default), only orders created after the switch first ran,
// never cancelled or already shipped orders, one email per order, a daily cap per store.
import { realGmailAdapter } from './gmail.js';
import { supportMockEnabled } from './mock.js';
import { getCsStore, listCsStores, storeDisplayName } from './schema.js';
import { senderFor } from './send.js';
import { recentRiskyOrders } from './shopify.js';
import { classifyOrderCheckReply } from './policy.js';
import { currencySymbol, localize } from './prompts.js';

export const ORDER_CHECK_DAILY_CAP = 40;
export const NO_REPLY_HOURS = 48;
const LOOKBACK_MS = 3 * 86400000;
const iso = (ms) => new Date(ms).toISOString();

export const ORDER_CHECK_STATUS = {
  sent: 'Waiting for their answer',
  confirmed: 'Confirmed: it was them',
  denied: 'Said it was not them',
  unclear: 'Answered: read it',
  no_reply: 'No reply yet',
  failed: 'Email failed',
};

export function orderCheckFor(db, ticketId) {
  if (!ticketId) return null;
  const row = db.prepare('SELECT * FROM cs_order_checks WHERE ticket_id = ? ORDER BY id DESC LIMIT 1').get(Number(ticketId));
  return row ? { ...row } : null;
}

function itemLine(check, store) {
  const items = safeJson(check.items_json) || check.items || [];
  const first = items[0];
  if (!first) return '';
  const more = items.length > 1 ? ` + ${items.length - 1} more` : '';
  const total = check.total ? `, ${currencySymbol(check.currency || store?.currency)}${Number(check.total).toFixed(2)}` : '';
  return `${first.title}${first.variant ? ` (${first.variant})` : ''}${more}${total}`;
}

// -> { subject, body }
export function orderCheckEmail(store, check) {
  const name = storeDisplayName(store);
  const hi = check.first_name ? `Hi ${check.first_name},` : 'Hi there,';
  const items = itemLine(check, store);
  const flagged = check.risk_level === 'high'
    ? 'Our payment system has flagged this order for a security check.'
    : 'Our payment system has flagged this order as medium risk.';
  const body = [
    hi,
    `Thank you so much for your order ${check.order_number} with ${name}${items ? ` (${items})` : ''}. We're so glad you found us!`,
    `${flagged} This happens from time to time, for example with a new card, a different billing and shipping address, or a VPN, and in most cases everything is completely fine.`,
    'To keep your order safe, could you simply reply to this email to confirm that you placed it? A quick "Yes, it was me" is perfect.',
    'If you did not place this order, please let us know right away and we\'ll cancel it so you\'re not charged.',
    'As soon as we hear from you, we\'ll get your order on its way.',
    `Warm regards,\n${store.signature}`,
  ].join('\n\n');
  return { subject: `Quick check on your order ${check.order_number}`, body: localize(body, store.locale) };
}

function safeJson(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

function settingKey(slug) { return `order_check_since:${slug}`; }

function watermark(db, slug, now) {
  const row = db.prepare('SELECT value FROM cs_settings WHERE key = ?').get(settingKey(slug));
  if (row?.value) return Date.parse(row.value) || now;
  db.prepare(`INSERT INTO cs_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(settingKey(slug), iso(now), iso(now));
  return now; // first run: start from now, never email old orders
}

function sentToday(db, slug, now) {
  const day = iso(now).slice(0, 10);
  return db.prepare(`SELECT COUNT(*) AS n FROM cs_order_checks WHERE store_slug = ? AND sent_at >= ? AND status != 'failed'`).get(slug, `${day}T00:00:00.000Z`).n;
}

function event(db, { ticketId = null, storeSlug, kind, detail = '', now }) {
  db.prepare('INSERT INTO cs_events (ticket_id, store_slug, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)').run(ticketId, storeSlug, kind, String(detail).slice(0, 500), iso(now));
}

export function eligibleOrder(order, store) {
  if (!order || order.cancelled) return 'cancelled';
  if (order.fulfilled) return 'already shipped';
  if (!order.email) return 'no email on the order';
  if (order.level === 'medium') return null;
  if (order.level === 'high' && store?.order_check_high) return null;
  return `risk ${order.level}`;
}

// Sends one check. -> { ok, ticket_id?, error? }
export async function sendOrderCheck(db, store, order, { now = Date.now(), adapterFor = realGmailAdapter, mock = supportMockEnabled() } = {}) {
  const check = {
    order_number: order.order_number, first_name: order.first_name, risk_level: order.level,
    total: order.total, currency: order.currency, items: order.items || [],
  };
  const { subject, body } = orderCheckEmail(store, check);
  const stamp = iso(now);
  const insertCheck = (status, extra = {}) => db.prepare(`INSERT INTO cs_order_checks
      (store_slug, order_id, order_number, email, first_name, risk_level, risk_facts, total, currency, status, detail, ticket_id, gmail_thread_id, order_created_at, sent_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(store_slug, order_id) DO UPDATE SET status = excluded.status, detail = excluded.detail, ticket_id = excluded.ticket_id,
        gmail_thread_id = excluded.gmail_thread_id, sent_at = excluded.sent_at`)
    .run(store.store_slug, order.order_id, order.order_number, order.email, order.first_name || null, order.level, JSON.stringify(order.facts || []),
      order.total || 0, order.currency || null, status, extra.detail || null, extra.ticketId || null, extra.threadId || null, order.created_at || null, extra.sentAt || null, stamp);
  try {
    let sent;
    const { mailbox, account, fromEmail, fromName } = senderFor(db, { store_slug: store.store_slug });
    if (mock) {
      sent = { id: `mock-oc-msg-${String(order.order_id).replace(/\D/g, '')}`, threadId: `mock-oc-${String(order.order_id).replace(/\D/g, '')}` };
    } else {
      if (!account?.refresh_token_enc) throw new Error('Gmail is not connected.');
      if (!fromEmail) throw new Error('No From address: set the store support email.');
      sent = await adapterFor(db, mailbox).send({ to: order.email, subject, body, fromEmail, fromName });
    }
    const threadId = sent?.threadId || sent?.id;
    if (!threadId) throw new Error('Gmail did not return a thread id.');
    const facts = {
      found: true, matched_by: 'order_number', order_id: order.order_id, order_number: order.order_number, created_at: order.created_at,
      financial_status: 'paid', fulfillment_status: 'unfulfilled', paid_total: order.total || 0, currency: order.currency || store.currency,
      customer_first_name: order.first_name || '', customer_email: order.email,
      line_items: (order.items || []).map((i) => ({ title: i.title, variant: i.variant || '', qty: i.qty || 1, image: i.image || '' })),
      refunds: [], tracking: null,
    };
    const ticketId = Number(db.prepare(`INSERT INTO cs_tickets (store_slug, gmail_thread_id, customer_email, customer_name, subject, intent, intent_source, status, risk,
        order_id, order_number, order_facts_json, facts_refreshed_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'ORDER_CHECK', 'rules', 'sent', 'none', ?, ?, ?, ?, ?, ?)`)
      .run(store.store_slug, String(threadId), order.email, order.first_name || null, subject, order.order_id, order.order_number, JSON.stringify(facts), stamp, stamp, stamp).lastInsertRowid);
    db.prepare(`INSERT INTO cs_messages (ticket_id, direction, gmail_message_id, from_email, snippet, body_text, sent_at, created_at) VALUES (?, 'out', ?, ?, ?, ?, ?, ?)`)
      .run(ticketId, sent?.id || null, fromEmail || null, body.slice(0, 160), body, stamp, stamp);
    insertCheck('sent', { ticketId, threadId: String(threadId), sentAt: stamp });
    event(db, { ticketId, storeSlug: store.store_slug, kind: mock ? 'order_check_sent_mock' : 'order_check_sent', detail: `${order.order_number} (${order.level})`, now });
    return { ok: true, ticket_id: ticketId };
  } catch (error) {
    insertCheck('failed', { detail: String(error.message || error).slice(0, 300) });
    event(db, { storeSlug: store.store_slug, kind: 'order_check_failed', detail: `${order.order_number}: ${error.message || error}`, now });
    return { ok: false, error: String(error.message || error) };
  }
}

// One pass over every enabled store. Idempotent. ordersFor(slug, sinceIso) -> risky orders.
export async function scanOrderChecks(db, { now = Date.now(), ordersFor, adapterFor = realGmailAdapter, mock = supportMockEnabled(), cap = ORDER_CHECK_DAILY_CAP } = {}) {
  const out = {};
  markNoReply(db, now);
  for (const store of listCsStores(db)) {
    if (!store.enabled || !store.order_check_enabled) continue;
    const stats = { seen: 0, sent: 0, skipped: 0, failed: 0 };
    out[store.store_slug] = stats;
    if (!mock && !senderFor(db, { store_slug: store.store_slug }).account?.refresh_token_enc) { stats.error = 'Gmail not connected'; continue; }
    try {
      const since = Math.max(watermark(db, store.store_slug, now), now - LOOKBACK_MS);
      const find = ordersFor || ((slug, sinceIso) => recentRiskyOrders(db, slug, { sinceIso }));
      const orders = await find(store.store_slug, iso(since));
      for (const order of orders || []) {
        if (Date.parse(order.created_at || '') < since) continue;
        stats.seen += 1;
        if (eligibleOrder(order, store)) { stats.skipped += 1; continue; }
        if (db.prepare('SELECT 1 FROM cs_order_checks WHERE store_slug = ? AND order_id = ?').get(store.store_slug, order.order_id)) continue;
        if (sentToday(db, store.store_slug, now) >= cap) { stats.capped = true; break; }
        const result = await sendOrderCheck(db, store, order, { now, adapterFor, mock });
        if (result.ok) stats.sent += 1; else stats.failed += 1;
      }
    } catch (error) {
      stats.error = String(error.message || error).slice(0, 200);
    }
  }
  return out;
}

export function markNoReply(db, now = Date.now()) {
  const cutoff = iso(now - NO_REPLY_HOURS * 3600000);
  const rows = db.prepare(`SELECT id, ticket_id, store_slug, order_number FROM cs_order_checks WHERE status = 'sent' AND sent_at < ?`).all(cutoff);
  for (const row of rows) {
    db.prepare(`UPDATE cs_order_checks SET status = 'no_reply' WHERE id = ?`).run(row.id);
    event(db, { ticketId: row.ticket_id, storeSlug: row.store_slug, kind: 'order_check_no_reply', detail: row.order_number, now });
  }
  return rows.length;
}

// The customer answered: remember what they said. Returns the answer.
export function recordOrderCheckReply(db, check, text, { now = Date.now() } = {}) {
  const answer = classifyOrderCheckReply(text);
  db.prepare('UPDATE cs_order_checks SET status = ?, answered_at = ? WHERE id = ?').run(answer, iso(now), check.id);
  event(db, { ticketId: check.ticket_id, storeSlug: check.store_slug, kind: `order_check_${answer}`, detail: check.order_number, now });
  return answer;
}

export function listOrderChecks(db, { days = 14, limit = 100, now = Date.now(), store } = {}) {
  const since = iso(now - Math.max(1, Number(days) || 14) * 86400000);
  const args = [since];
  let where = 'created_at >= ?';
  if (store) { where += ' AND store_slug = ?'; args.push(String(store)); }
  const rows = db.prepare(`SELECT * FROM cs_order_checks WHERE ${where} ORDER BY id DESC LIMIT ?`).all(...args, Math.min(500, Number(limit) || 100));
  const counts = { sent: 0, confirmed: 0, denied: 0, unclear: 0, no_reply: 0, failed: 0 };
  for (const r of rows) counts[r.status] = (counts[r.status] || 0) + 1;
  return {
    counts,
    checks: rows.map((r) => ({ ...r, status_text: ORDER_CHECK_STATUS[r.status] || r.status, risk_facts: safeJson(r.risk_facts) || [] })),
  };
}

export function storeForCheck(db, check) {
  return getCsStore(db, check.store_slug);
}

// The check decides the draft only for the customer's first answer to it. Later messages
// (say, "where is my order?" a week on) are ordinary tickets again.
export function activeOrderCheck(db, ticketId) {
  const check = orderCheckFor(db, ticketId);
  if (!check) return null;
  const inbound = db.prepare(`SELECT COUNT(*) AS n FROM cs_messages WHERE ticket_id = ? AND direction = 'in' AND (sent_at IS NULL OR sent_at >= ?)`)
    .get(Number(ticketId), check.sent_at || '').n;
  return inbound <= 1 ? check : null;
}
