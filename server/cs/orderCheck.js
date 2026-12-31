// v5 order checks, reworded in R122. When Shopify marks a new order as medium risk (high too, if
// the store turns that on), the desk emails the customer once: "we have received your order, tell
// us if you did not place it". We never wait for the answer and never say the order was flagged:
// the email is our record that the person on the order was told and could object.
// It starts a support ticket on its own Gmail thread, so an answer lands in the inbox:
//   yes, it was me  -> a thank-you draft (Autopilot can send it)
//   not me          -> a manager cancels and refunds in Shopify, then sends the drafted reply
//   no answer (48h) -> "No objection"
// orderCheckEvidence() turns it into text for a payment dispute.
// Guards: per store switch (on by default), only orders created after the switch first ran,
// never cancelled or already shipped orders, one email per order, a daily cap per store.
import { realGmailAdapter } from './gmail.js';
import { supportMockEnabled } from './mock.js';
import { getCsStore, listCsStores, storeDisplayName } from './schema.js';
import { senderFor } from './send.js';
import { recentRiskyOrders } from './shopify.js';
import { classifyOrderCheckReply, replyOnly } from './policy.js';
import { currencySymbol, localize } from './prompts.js';

export const ORDER_CHECK_DAILY_CAP = 40;
export const NO_REPLY_HOURS = 48;
const LOOKBACK_MS = 3 * 86400000;
const iso = (ms) => new Date(ms).toISOString();

export const ORDER_CHECK_STATUS = {
  sent: 'Sent, no objection so far',
  confirmed: 'Confirmed: it was them',
  denied: 'Said it was not them',
  unclear: 'Answered: read it',
  no_reply: 'No objection after 48 hours',
  failed: 'Email failed',
};

export function orderCheckFor(db, ticketId) {
  if (!ticketId) return null;
  const row = db.prepare('SELECT * FROM cs_order_checks WHERE ticket_id = ? ORDER BY id DESC LIMIT 1').get(Number(ticketId));
  return row ? { ...row } : null;
}

const ZONES = { 'en-GB': 'Europe/London', 'en-US': 'America/New_York' };
function longDate(value, store) {
  const ms = Date.parse(value || '');
  if (!Number.isFinite(ms)) return '';
  const locale = ZONES[store?.locale] ? store.locale : 'en-US';
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric', timeZone: ZONES[locale] }).format(new Date(ms));
}

function itemsText(check) {
  const items = safeJson(check.items_json) || check.items || [];
  return items.map((i) => `${i.qty || 1}x ${i.title}${i.variant ? ` (${i.variant})` : ''}`).join(', ');
}

// -> { subject, body }
export function orderCheckEmail(store, check) {
  const name = storeDisplayName(store);
  const placed = longDate(check.order_created_at, store);
  const items = itemsText(check);
  const details = [
    `Order: ${check.order_number}${placed ? `, placed on ${placed}` : ''}`,
    items ? `Items: ${items}` : '',
    check.total ? `Total: ${currencySymbol(check.currency || store?.currency)}${Number(check.total).toFixed(2)}` : '',
  ].filter(Boolean).join('\n');
  const body = [
    check.first_name ? `Hi ${check.first_name},` : 'Hi there,',
    `Thank you for your order with ${name}! We've received it, and these are the details:`,
    details,
    'If you placed this order, there is nothing you need to do. We\'re getting it ready and will email you the tracking number as soon as it ships. If you have a second, a quick reply of "Yes, it was me" is always welcome.',
    'If you did NOT place this order, please reply to this email as soon as you can and let us know, so we can stop it before it ships and refund you in full.',
    `Warm regards,\n${store.signature}`,
  ].join('\n\n');
  return { subject: `We've received your order ${check.order_number}`, body: localize(body, store.locale) };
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
    total: order.total, currency: order.currency, items: order.items || [], order_created_at: order.created_at,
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
      sent = await adapterFor(db, mailbox).send({ to: order.email, subject, body, fromEmail, fromName, newThread: true });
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

// A failed email is tried again on the next passes, three times in all.
const MAX_TRIES = 3;
function failedTries(db, slug, orderNumber) {
  const start = `${orderNumber}: `;
  return db.prepare(`SELECT COUNT(*) AS n FROM cs_events WHERE store_slug = ? AND kind = 'order_check_failed' AND substr(detail, 1, ?) = ?`).get(slug, start.length, start).n;
}

// Shopify or Gmail said no: in the log once a day per store, so a silent stop is seen.
function logScanError(db, slug, message, now) {
  const seen = db.prepare(`SELECT 1 FROM cs_events WHERE store_slug = ? AND kind = 'order_check_scan_error' AND created_at >= ?`).get(slug, iso(now - 86400000));
  if (!seen) event(db, { storeSlug: slug, kind: 'order_check_scan_error', detail: message, now });
}

// One pass over every enabled store. Idempotent. ordersFor(slug, sinceIso) -> risky orders.
export async function scanOrderChecks(db, { now = Date.now(), ordersFor, adapterFor = realGmailAdapter, mock = supportMockEnabled(), cap = ORDER_CHECK_DAILY_CAP } = {}) {
  const out = {};
  markNoReply(db, now);
  for (const store of listCsStores(db)) {
    if (!store.enabled || !store.order_check_enabled) continue;
    const stats = { seen: 0, sent: 0, skipped: 0, failed: 0 };
    out[store.store_slug] = stats;
    if (!mock && !senderFor(db, { store_slug: store.store_slug }).account?.refresh_token_enc) { stats.error = 'Gmail not connected'; logScanError(db, store.store_slug, stats.error, now); continue; }
    try {
      const since = Math.max(watermark(db, store.store_slug, now), now - LOOKBACK_MS);
      const find = ordersFor || ((slug, sinceIso) => recentRiskyOrders(db, slug, { sinceIso }));
      const orders = await find(store.store_slug, iso(since));
      for (const order of orders || []) {
        if (Date.parse(order.created_at || '') < since) continue;
        stats.seen += 1;
        if (eligibleOrder(order, store)) { stats.skipped += 1; continue; }
        const before = db.prepare('SELECT status FROM cs_order_checks WHERE store_slug = ? AND order_id = ?').get(store.store_slug, order.order_id);
        if (before && (before.status !== 'failed' || failedTries(db, store.store_slug, order.order_number) >= MAX_TRIES)) continue;
        if (sentToday(db, store.store_slug, now) >= cap) { stats.capped = true; break; }
        const result = await sendOrderCheck(db, store, order, { now, adapterFor, mock });
        if (result.ok) stats.sent += 1; else stats.failed += 1;
      }
    } catch (error) {
      stats.error = String(error.message || error).slice(0, 200);
      logScanError(db, store.store_slug, stats.error, now);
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
  const answer = classifyOrderCheckReply(text, { asked: check.round === 2 });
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

// The check decides the draft only for the customer's first answer to it, plus one more when that
// first answer was unclear and we asked again. Later messages (say, "where is my order?" a week
// on) are ordinary tickets again.
export function activeOrderCheck(db, ticketId) {
  const check = orderCheckFor(db, ticketId);
  if (!check) return null;
  const inbound = db.prepare(`SELECT COUNT(*) AS n FROM cs_messages WHERE ticket_id = ? AND direction = 'in' AND (sent_at IS NULL OR sent_at >= ?)`)
    .get(Number(ticketId), check.sent_at || '').n;
  if (inbound <= 1) return check;
  const askedAgain = inbound === 2 && db.prepare(`SELECT 1 FROM cs_events WHERE ticket_id = ? AND kind = 'order_check_unclear'`).get(Number(ticketId));
  return askedAgain ? { ...check, round: 2 } : null;
}

// The check for an order, whichever ticket the customer writes on.
export function orderCheckForOrder(db, storeSlug, orderNumber) {
  if (!storeSlug || !orderNumber) return null;
  const row = db.prepare('SELECT * FROM cs_order_checks WHERE store_slug = ? AND order_number = ? ORDER BY id DESC LIMIT 1').get(storeSlug, orderNumber);
  return row ? { ...row } : null;
}

const minute = (value) => (value ? `${String(value).slice(0, 16).replace('T', ' ')} UTC` : '');

// Plain text to paste into a payment dispute: what we sent, when, to whom, and what came back.
// Only facts from the desk. null when no email went out for this order.
export function orderCheckEvidence(db, check, { now = Date.now() } = {}) {
  if (!check?.sent_at || check.status === 'failed') return null;
  const messages = check.ticket_id ? db.prepare('SELECT * FROM cs_messages WHERE ticket_id = ? ORDER BY COALESCE(sent_at, created_at), id').all(check.ticket_id) : [];
  const ours = messages.find((m) => m.direction === 'out');
  const replies = messages.filter((m) => m.direction === 'in' && String(m.sent_at || m.created_at) >= String(check.sent_at));
  const quote = (m) => `${minute(m.sent_at || m.created_at)}, from ${m.from_email || check.email}: "${replyOnly(m.body_text).replace(/\s+/g, ' ').slice(0, 400)}"`;
  return [
    `Order ${check.order_number}: customer contacted about this order`,
    check.order_created_at ? `Order placed: ${minute(check.order_created_at)}` : '',
    check.total ? `Order total: ${Number(check.total).toFixed(2)} ${check.currency || ''}`.trim() : '',
    `Email sent: ${minute(check.sent_at)}, to ${check.email}${ours?.from_email ? `, from ${ours.from_email}` : ''}`,
    'It confirmed the order details and asked the customer to reply if they did not place the order.',
    ...(replies.length ? ['Customer replied:', ...replies.slice(0, 5).map(quote)] : [`No reply or objection received as of ${minute(iso(now))}.`]),
    ours?.gmail_message_id && !String(ours.gmail_message_id).startsWith('mock') ? `Gmail message ID: ${ours.gmail_message_id}` : '',
    ours?.body_text ? `\nThe email we sent:\n${ours.body_text}` : '',
  ].filter(Boolean).join('\n');
}

// What the desk and MCP show about a check.
export function publicOrderCheck(db, check, { now = Date.now() } = {}) {
  if (!check) return null;
  return {
    status: check.status, status_text: ORDER_CHECK_STATUS[check.status] || check.status, risk_level: check.risk_level, order_number: check.order_number,
    sent_at: check.sent_at, answered_at: check.answered_at, evidence: orderCheckEvidence(db, check, { now }),
  };
}
