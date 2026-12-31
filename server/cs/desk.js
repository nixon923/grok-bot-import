import { realItems } from './items.js';
import { groupRows } from './person.js';
import { stripUrls } from './identify.js';
import { cleanEmailText } from './cleanText.js';
// R99 desk core: the Open view, waiting time, the "why is the desk empty" banner,
// edge-case flags, the supplier message and the one-line safety verdict on a reply.
// Pure reads and pure functions. Nothing here sends mail or moves money.
import { gmailAccount, gmailClientConfigured } from './gmail.js';
import { pollMinutes } from './deskSettings.js';
import { needsManagerSql } from './workflow.js';
import { rowTitle } from './title.js';
import { listCsStores, mailboxSlugFor, storeDisplayName } from './schema.js';
import { buildSupplierMessage as buildSupplierText, customerText, hasItem, supplierCase, supplierNeeded as supplierNeededText, supplierNoteFallback } from './supplierText.js';

export { rowTitle };

const DAY = 86400000;
const CLOSED = ['sent', 'closed', 'spam'];

// ---- Views ---------------------------------------------------------------------

// Open = waiting for our reply: not sent/closed/spam, not snoozed, not already
// approved for send-later. A customer reply moves a ticket back to 'new' (run.js).
export function viewWhere(view, stamp, alias = 't') {
  const a = alias;
  const notSnoozed = `(${a}.snoozed_until IS NULL OR ${a}.snoozed_until <= ?)`;
  switch (view) {
    case 'snoozed': return { sql: `${a}.snoozed_until > ? AND ${a}.status NOT IN ('sent', 'closed', 'spam')`, args: [stamp] };
    case 'scheduled': return { sql: `${a}.scheduled_send_at IS NOT NULL AND ${a}.status IN ('approved', 'qa_approved')`, args: [] };
    case 'escalated': return { sql: `${needsManagerSql(a)} AND ${notSnoozed}`, args: [stamp] };
    case 'spam': return { sql: `${a}.status = 'spam'`, args: [] };
    case 'closed': return { sql: `${a}.status IN ('sent', 'closed')`, args: [] };
    case 'all': return { sql: '1 = 1', args: [] };
    default: return {
      sql: `${a}.status NOT IN ('sent', 'closed', 'spam') AND ${notSnoozed} AND ${a}.scheduled_send_at IS NULL`,
      args: [stamp],
    };
  }
}

export const DESK_VIEWS = ['open', 'snoozed', 'scheduled', 'escalated', 'spam', 'closed', 'all'];

// Minutes the customer has been waiting, and late when past the store SLA.
export function waiting(ticket, slaHours, now = Date.now()) {
  if (CLOSED.includes(ticket.status)) return { minutes: null, late: false, label: '' };
  const since = Date.parse(ticket.last_inbound_at || ticket.created_at || '');
  if (!Number.isFinite(since)) return { minutes: null, late: false, label: '' };
  const minutes = Math.max(0, Math.floor((now - since) / 60000));
  const late = minutes > (Number(slaHours) || 24) * 60;
  return { minutes, late, label: waitLabel(minutes) };
}

export function waitLabel(minutes) {
  if (minutes === null || minutes === undefined) return '';
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

// Six plain categories a new hire learns in a minute. Intent codes stay internal.
export const CATEGORIES = [
  { key: 'urgent', label: 'Chargeback risk', intents: ['DISPUTE', 'LEGAL', 'ABUSE'] },
  { key: 'shipping', label: 'Where is my order', intents: ['WISMO', 'DELAY', 'CUSTOMS', 'FAILDEL'] },
  { key: 'returns', label: 'Return / refund', intents: ['RETURN_COM', 'RETURN_LABEL', 'REFUND_STATUS', 'SIZE', 'SIZE_LABEL'] },
  { key: 'problem', label: 'Damaged / wrong item', intents: ['DEFECT', 'WRONG_ITEM', 'MISSING_ITEM', 'NAD'] },
  { key: 'changes', label: 'Change / cancel', intents: ['CANCEL', 'MODIFY'] },
  { key: 'order_check', label: 'Order check', intents: ['ORDER_CHECK'] },
  { key: 'question', label: 'Question', intents: [] },
];
const INTENT_TO_CATEGORY = new Map(CATEGORIES.flatMap((c) => c.intents.map((i) => [i, c.key])));

export function categoryOf(ticket) {
  if (ticket?.risk === 'dispute') return 'urgent';
  return INTENT_TO_CATEGORY.get(String(ticket?.intent || '').toUpperCase()) || 'question';
}

function categorySql(key) {
  const cat = CATEGORIES.find((c) => c.key === key);
  if (!cat) return null;
  if (key === 'question') {
    const all = CATEGORIES.flatMap((c) => c.intents);
    return { sql: `(COALESCE(t.risk, '') != 'dispute' AND COALESCE(t.intent, '') NOT IN (${all.map(() => '?').join(',')}))`, args: all };
  }
  if (key === 'urgent') return { sql: `(t.risk = 'dispute' OR t.intent IN (${cat.intents.map(() => '?').join(',')}))`, args: cat.intents };
  return { sql: `(COALESCE(t.risk, '') != 'dispute' AND t.intent IN (${cat.intents.map(() => '?').join(',')}))`, args: cat.intents };
}

export function categoryCounts(db, { view = 'open', store, now = Date.now() } = {}) {
  const where = viewWhere(DESK_VIEWS.includes(view) ? view : 'open', new Date(now).toISOString());
  const out = {};
  for (const cat of CATEGORIES) {
    const c = categorySql(cat.key);
    out[cat.key] = db.prepare(`SELECT COUNT(*) AS n FROM cs_tickets t WHERE ${where.sql} AND ${c.sql}${store ? ' AND t.store_slug = ?' : ''}`)
      .get(...where.args, ...c.args, ...(store ? [store] : [])).n;
  }
  return out;
}

// v6: at most one quiet marker per inbox row, only when it changes what you do.
//   risk   red    chargeback / legal / fraud / open dispute
//   manager red    a manager has to look first
//   money  amber  the reply moves money
//   ready  green  safe to send as written
//   writing grey  the reply is still being written
export function rowMark(row, listed = {}) {
  let facts = null;
  try { facts = row.order_facts_json ? JSON.parse(row.order_facts_json) : null; } catch { facts = null; }
  const text = `${row.subject || ''} ${row.preview || ''}`;
  if (facts?.has_open_dispute) return { kind: 'risk', label: 'Chargeback filed' };
  if (row.risk === 'fraud') return { kind: 'risk', label: 'Not their order' };
  if (row.risk === 'dispute' || row.intent === 'DISPUTE' || RX.chargebackThreat.test(text)) return { kind: 'risk', label: 'Chargeback risk' };
  if (row.risk === 'legal' || row.intent === 'LEGAL') return { kind: 'risk', label: 'Legal' };
  if (row.status === 'escalated' || row.manager_escalated || row.needs_manager || row.status === 'qa_hold') return { kind: 'manager', label: 'Manager' };
  if (row.draft_status === 'pending_claude' || !row.has_draft) return { kind: 'writing', label: 'Writing' };
  // v7: the QA manager asked the owner, or could not fix the draft.
  if (row.qa?.verdict === 'ask' && !row.qa.answered) return { kind: 'manager', label: 'Question for you' };
  if (row.qa?.verdict === 'hold') return { kind: 'manager', label: 'QA hold' };
  if (MONEY_ACTION_RX.test(String(row.action_type || ''))) return { kind: 'money', label: 'Refund' };
  if (listed.safe) return { kind: 'ready', label: 'Ready' };
  return null;
}

// v7: "verdict|line|answered" from the newest QA review on the current draft.
function qaOf(packed) {
  if (!packed) return null;
  const [verdict, line, answered] = String(packed).split('|');
  return { verdict, line: line || null, answered: answered === 'answered' };
}

// One dot per row: what the ticket needs next.
export function rowDot(ticket) {
  if (ticket.status === 'escalated' || ticket.manager_escalated) return 'escalated';
  if (ticket.needs_manager || ticket.intent === 'DISPUTE' || ticket.status === 'qa_hold') return 'manager';
  if (ticket.draft_status === 'pending_claude') return 'drafting';
  if (ticket.draft_model === 'template-fallback') return 'failed';
  if (ticket.has_draft) return 'ready';
  return 'drafting';
}

const GROUPED_VIEWS = new Set(['open', 'snoozed']);

// A chargeback threat in an older email of the same person still marks their row.
function worstMark(list) {
  if (list.length < 2) return null;
  return list.map((row) => rowMark(row)).find((mark) => mark?.kind === 'risk') || null;
}

// Compact list rows for the desk. Paginated.
// sort: 'newest' | 'oldest' (by their latest email); omitted = oldest first for Open/Escalated, newest elsewhere.
export function listDeskTickets(db, { view = 'open', store, q, category, sort, limit = 100, offset = 0, now = Date.now() } = {}) {
  const stamp = new Date(now).toISOString();
  const where = viewWhere(DESK_VIEWS.includes(view) ? view : 'open', stamp);
  const clauses = [where.sql];
  const args = [...where.args];
  const cat = category ? categorySql(String(category)) : null;
  if (cat) { clauses.push(cat.sql); args.push(...cat.args); }
  if (store) { clauses.push('t.store_slug = ?'); args.push(String(store)); }
  if (q) {
    const like = `%${String(q).slice(0, 80)}%`;
    clauses.push('(t.customer_email LIKE ? OR t.customer_name LIKE ? OR t.subject LIKE ? OR t.order_number LIKE ?)');
    args.push(like, like, like, like);
  }
  const oldest = sort === 'oldest' || (sort !== 'newest' && (view === 'open' || view === 'escalated'));
  const order = oldest ? 't.last_inbound_at ASC, t.id ASC' : 't.last_inbound_at DESC, t.id DESC';
  const cap = Math.min(500, Math.max(1, Math.floor(Number(limit)) || 100));
  const skip = Math.max(0, Math.floor(Number(offset)) || 0);
  // One row per person where work is waiting; Done, Spam and search in them list every email.
  const grouped = GROUPED_VIEWS.has(view);
  const found = db.prepare(`
    SELECT t.id, t.store_slug, t.customer_name, t.customer_email, t.subject, t.status, t.intent, t.risk, t.action_type,
      t.order_number, t.last_inbound_at, t.created_at, t.draft_status, t.needs_manager, t.manager_escalated, t.claude_is_spam,
      t.snoozed_until, t.scheduled_send_at, t.assigned_to, t.order_facts_json,
      (SELECT snippet FROM cs_messages m WHERE m.ticket_id = t.id AND m.direction = 'in' ORDER BY m.id DESC LIMIT 1) AS preview,
      (SELECT direction FROM cs_messages m WHERE m.ticket_id = t.id AND m.direction = 'out' LIMIT 1) AS answered_before,
      (SELECT model FROM cs_drafts d WHERE d.ticket_id = t.id ORDER BY d.version DESC LIMIT 1) AS draft_model,
      (SELECT 1 FROM cs_drafts d WHERE d.ticket_id = t.id LIMIT 1) AS has_draft,
      (SELECT q.verdict || '|' || COALESCE(q.line, '') || '|' || CASE WHEN q.answer IS NULL THEN '' ELSE 'answered' END FROM cs_qa_reviews q
        WHERE q.ticket_id = t.id AND q.draft_id = (SELECT id FROM cs_drafts d2 WHERE d2.ticket_id = t.id ORDER BY d2.version DESC LIMIT 1) ORDER BY q.id DESC LIMIT 1) AS qa_review
    FROM cs_tickets t
    WHERE ${clauses.join(' AND ')}
    ORDER BY ${order}
    LIMIT ? OFFSET ?`).all(...args, grouped ? 2000 : cap, grouped ? 0 : skip);
  const all = grouped ? groupRows(found, (row, list) => ({ ...row, emails: list.length, worst: worstMark(list), flagged: list.some((r) => r.manager_escalated) })) : found;
  const total = grouped ? all.length : db.prepare(`SELECT COUNT(*) AS n FROM cs_tickets t WHERE ${clauses.join(' AND ')}`).get(...args).n;
  const rows = grouped ? all.slice(skip, skip + cap) : all;
  const storeRows = listCsStores(db);
  const sla = new Map(storeRows.map((s) => [s.store_slug, s.sla_hours]));
  const storeBySlug = new Map(storeRows.map((s) => [s.store_slug, s]));
  return {
    total,
    offset: skip,
    tickets: rows.map((row) => ({
      id: row.id,
      store_slug: row.store_slug,
      customer: row.customer_name || row.customer_email || '',
      subject: row.subject || '',
      title: rowTitle(row),
      // How many open emails this person has here. The row is the newest; the thread shows them all.
      emails: row.emails || 1,
      // They wrote back after one of our replies: an ongoing conversation.
      ongoing: Boolean(row.answered_before),
      // Set aside for a person (the flag in Review all, or "Ask the manager").
      flagged: Boolean(row.flagged || row.manager_escalated),
      preview: cleanEmailText(row.preview || '').replace(/\s+/g, ' ').trim().slice(0, 120),
      status: row.status,
      intent: row.intent || null,
      category: categoryOf(row),
      order_number: row.order_number || null,
      last_inbound_at: row.last_inbound_at,
      wait: waiting(row, sla.get(row.store_slug), now),
      dot: rowDot(row),
      // v5: a draft with no money, no risk and no manager flag: one click (or bulk) sends it.
      safe: rowDot(row) === 'ready' && row.status === 'drafted' && !MONEY_ACTION_RX.test(String(row.action_type || ''))
        && ['none', 'vip', null, ''].includes(row.risk ?? null) && !row.needs_manager
        && !hasManagerFlag(row, storeBySlug.get(row.store_slug), now),
      thumb: firstImage(row.order_facts_json),
      qa: qaOf(row.qa_review),
    })).map((t) => (t.qa && ['hold', 'ask'].includes(t.qa.verdict) && !t.qa.answered ? { ...t, safe: false } : t))
      .map((t, index) => ({ ...t, mark: rows[index].worst || rowMark({ ...rows[index], qa: t.qa }, t) })),
  };
}

export function viewCounts(db, { store, now = Date.now() } = {}) {
  const stamp = new Date(now).toISOString();
  const out = {};
  for (const view of DESK_VIEWS) {
    const where = viewWhere(view, stamp);
    const rest = `FROM cs_tickets t WHERE ${where.sql}${store ? ' AND t.store_slug = ?' : ''}`;
    const args = [...where.args, ...(store ? [store] : [])];
    out[view] = GROUPED_VIEWS.has(view)
      ? groupRows(db.prepare(`SELECT t.id, t.store_slug, t.customer_email, t.last_inbound_at, t.created_at ${rest}`).all(...args)).length
      : db.prepare(`SELECT COUNT(*) AS n ${rest}`).get(...args).n;
  }
  return out;
}

// ---- Why the desk is empty -----------------------------------------------------

export function deskHealth(db, { now = Date.now(), clientConfigured = gmailClientConfigured(), mock = false } = {}) {
  const stores = listCsStores(db).filter((s) => s.enabled);
  const owners = [...new Set(stores.map((s) => mailboxSlugFor(s)))];
  const minutes = pollMinutes(db);
  const mailboxes = owners.map((slug) => {
    const account = gmailAccount(db, slug);
    const lastRun = db.prepare('SELECT * FROM cs_runs WHERE store_slug = ? AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1').get(slug);
    const lastOk = db.prepare(`SELECT finished_at FROM cs_runs WHERE store_slug = ? AND status = 'ok' ORDER BY id DESC LIMIT 1`).get(slug);
    const owner = stores.find((s) => s.store_slug === slug);
    return {
      mailbox_slug: slug,
      name: owner ? storeDisplayName(owner) : slug,
      email: account?.email || owner?.support_email || null,
      connected: Boolean(account?.refresh_token_enc),
      stores: stores.filter((s) => mailboxSlugFor(s) === slug).map((s) => s.store_slug),
      last_ok_at: lastOk?.finished_at || null,
      last_run_status: lastRun?.status || null,
      last_error: lastRun?.status === 'error' ? (lastRun.error_text || 'Unknown error') : (account?.last_error || null),
    };
  });
  const lastOkAll = mailboxes.map((m) => m.last_ok_at).filter(Boolean).sort().pop() || null;
  const nextCheck = minutes && lastOkAll ? new Date(Date.parse(lastOkAll) + minutes * 60000).toISOString() : null;
  let banner = null;
  if (!mock) {
    const failed = mailboxes.find((m) => m.connected && m.last_run_status === 'error');
    const disconnected = mailboxes.filter((m) => !m.connected);
    if (!clientConfigured && disconnected.length) {
      banner = { level: 'error', text: "Gmail connection isn't set up on the server yet.", reason: 'The Gmail OAuth client keys are not set, so no mailbox can connect.' };
    } else if (disconnected.length) {
      banner = { level: 'error', text: "Gmail isn't connected, so no emails are coming in.", reason: `Connect ${disconnected.map((m) => m.name).join(', ')} in Support settings.` };
    } else if (failed) {
      banner = { level: 'warn', text: 'The last inbox check failed.', reason: failed.last_error };
    } else if (!mailboxes.length) {
      banner = { level: 'error', text: 'No store is set up for support yet.', reason: 'Turn a store on in Support settings.' };
    }
  }
  return { gmail_client_set: clientConfigured, mock, mailboxes, last_ok_at: lastOkAll, poll_minutes: minutes, next_check_at: nextCheck, banner };
}

// ---- Edge-case flags -----------------------------------------------------------

const RX = {
  chargebackThreat: /charge ?back|dispute (?:it|this|the charge)|(?:call|contact|tell) my bank|report (?:you|this) to (?:my bank|paypal)|paypal claim/i,
  legal: /\b(?:lawyer|attorney|solicitor|legal action|sue|lawsuit|small claims|trading standards|bbb|better business bureau|consumer (?:protection|rights)|ftc)\b/i,
  angry: /\b(?:scam|scammer|fraud|ridiculous|disgusting|unacceptable|worst|furious|joke|liars?|rip-?off|never again)\b|!!!/i,
  notReceived: /(?:not|never|didn'?t|haven'?t) (?:received|got|arrived)|says? delivered|marked (?:as )?delivered|wasn'?t delivered/i,
  exchange: /\bexchange\b|swap (?:it|for)|different size|another size/i,
  label: /(?:prepaid|pre-paid|return|shipping) label|label (?:to|for) (?:return|send)/i,
  address: /\baddress\b/i,
  cancel: /\bcancel/i,
  autoReply: /out of (?:the )?office|auto(?:matic)?[- ]?reply|i am away|currently away/i,
};

// Phone numbers, dates and money look like order numbers ("Tel 631-428-2156" → 2156).
const NOT_ORDER = [
  /(?:\+?\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]\d{4}\b/g, // US / CA phone
  /\+?\b\d{2,4}[\s.-]?\d{3,4}[\s.-]?\d{3,4}[\s.-]?\d{0,4}\b/g,       // other phones (+44 7700 900123)
  /\b\d{1,4}[/.-]\d{1,2}[/.-]\d{2,4}\b/g,                              // dates
  /[$£€]\s?\d[\d,.]*/g,                                                 // amounts
];

/**
 * Distinct order numbers a customer mentions: "#1387", "AH1387", "ABAY 2588" or
 * "order 1387". Bare numbers (ZIP codes, years, phone tails) are not orders.
 * knownPrefix: the store's order prefix (AH) — a state + ZIP ("NY 11746") is not an order.
 */
export function mentionedOrderNumbers(text, knownPrefix = '') {
  let t = String(text || '');
  for (const rx of NOT_ORDER) t = t.replace(rx, ' ');
  const prefix = String(knownPrefix || '').toUpperCase();
  const out = new Set();
  for (const m of t.matchAll(/#\s?(\d{3,8})\b/g)) out.add(m[1]);
  for (const m of t.matchAll(/\b([A-Z]{2,4})[- ]?(\d{3,8})\b/g)) {
    if (m[1].length === 2 && m[2].length === 5 && m[1] !== prefix) continue; // US state + ZIP
    if (prefix && m[1] !== prefix && m[2].length < 4) continue;
    out.add(m[2]);
  }
  for (const m of t.matchAll(/\border(?:\s+(?:number|no\.?|id))?(?:\s+(?:is|was))?\s*[:#]?\s*(\d{4,8})\b/gi)) out.add(m[1]);
  return [...out];
}

function capsShare(text) {
  const letters = String(text || '').replace(/[^A-Za-z]/g, '');
  if (letters.length < 30) return 0;
  return letters.replace(/[^A-Z]/g, '').length / letters.length;
}

function shipped(facts) {
  const s = String(facts?.fulfillment_status || '').toLowerCase();
  return s === 'fulfilled' || s === 'partial' || Boolean(facts?.tracking?.number);
}

// edgeFlags(...) -> [{ key, label, manager }]. Order: most serious first.
export function edgeFlags({ ticket, facts = null, messages = [], store = null, now = Date.now(), otherOpen = 0 }) {
  const inbound = messages.filter((m) => m.direction === 'in');
  const text = stripUrls(`${ticket.subject || ''}\n${inbound.map((m) => m.body_text || '').join('\n')}`);
  const latestIn = inbound[inbound.length - 1];
  const flags = [];
  const add = (key, label, manager = false) => { if (!flags.some((f) => f.key === key)) flags.push({ key, label, manager }); };
  const found = Boolean(facts?.found);
  const intent = ticket.intent || '';

  if (facts?.has_open_dispute) add('open_dispute', 'Open chargeback: no refund or return until it closes', true);
  else if (intent === 'DISPUTE' || RX.chargebackThreat.test(text)) add('chargeback_threat', 'Chargeback threat: calm, fast, offer the ladder', true);
  if (intent === 'LEGAL' || RX.legal.test(text)) add('legal', 'Legal / BBB threat: manager only', true);
  if (intent === 'ABUSE' || RX.angry.test(text) || capsShare(latestIn?.body_text) > 0.6) add('angry', 'Angry customer: apologise, stay short', false);
  if (found && Number(facts.paid_total) >= Number(store?.vip_order_value ?? 250)) add('vip', 'High-value order', true);

  if (['DEFECT', 'WRONG_ITEM', 'MISSING_ITEM', 'NAD'].includes(intent)) {
    add('fault', { DEFECT: 'Damaged item', WRONG_ITEM: 'Wrong item', MISSING_ITEM: 'Missing item', NAD: 'Not as described' }[intent] + ': photo first', false);
  }
  const shippedAt = Date.parse(facts?.tracking?.shipped_at || '');
  // A customer who describes the item (too small, faulty...) has it: never "stuck".
  if (found && Number.isFinite(shippedAt) && !facts.delivered_at && now - shippedAt > 21 * DAY && !hasItem({ intent, texts: [ticket.subject || '', ...customerText(messages)] })) add('stuck', `In transit ${Math.floor((now - shippedAt) / DAY)} days: ask supplier`, true);
  const orderedAt = Date.parse(facts?.created_at || '');
  const lateDays = Number(store?.processing_days_max ?? 5) + 4;
  if (found && !shipped(facts) && !facts.delivered_at && Number.isFinite(orderedAt) && now - orderedAt > lateDays * DAY) add('late_unshipped', `Not shipped ${Math.floor((now - orderedAt) / DAY)} days: ship with tracking or cancel + full refund`, true);
  if (intent === 'CUSTOMS') add('customs', 'Customs hold', false);
  if (intent === 'FAILDEL') add('failed_delivery', 'Failed delivery: pick up at depot', false);
  if (found && facts.delivered_at && (['WISMO', 'DELAY'].includes(intent) || RX.notReceived.test(text))) add('delivered_not_received', 'Marked delivered but not received', false);
  if (intent === 'CANCEL' || (RX.cancel.test(text) && intent !== 'DISPUTE')) add(found && shipped(facts) ? 'cancel_after_ship' : 'cancel_before_ship', found && shipped(facts) ? 'Cancel asked after shipping: point to returns' : 'Cancel before shipping: act fast', false);
  if (intent === 'MODIFY' || (RX.address.test(text) && /change|wrong|update|fix|correct/i.test(text))) add(found && shipped(facts) ? 'address_after_ship' : 'address_before_ship', found && shipped(facts) ? 'Address change after shipping' : 'Address change before shipping', false);
  // v5: past the window is a kind, standard "no" (the policy writes it), not a manager case.
  if (found && facts.delivered_at && ['RETURN_COM', 'SIZE'].includes(intent) && now - Date.parse(facts.delivered_at) > Number(store?.return_window_days ?? 30) * DAY) add('outside_window', `Return outside ${store?.return_window_days ?? 30} days: decline kindly`, false);
  if (RX.label.test(text)) add('label_request', 'Prepaid label asked: we do not send labels', false);
  if (RX.exchange.test(text)) add('exchange', 'Exchange: return + reorder', false);
  if (!found && !['NOISE', 'PRESALE', 'ORIGIN', 'DISCOUNT', 'BILLING'].includes(intent)) add('no_order', 'No order found', false);
  const numbers = mentionedOrderNumbers(text, (String(facts?.order_number || ticket.order_number || '').match(/[A-Z]{2,4}/i)?.[0] || '').toUpperCase());
  if (numbers.length > 1) add('multiple_orders', `${numbers.length} order numbers mentioned`, false);
  if (otherOpen > 0) add('other_open', `${otherOpen} other open ticket${otherOpen === 1 ? '' : 's'} from this customer`, false);
  const lastOut = [...messages].reverse().find((m) => m.direction === 'out');
  if (lastOut && latestIn && String(latestIn.sent_at || latestIn.created_at) > String(lastOut.sent_at || lastOut.created_at)) add('replied_after_us', 'Customer replied after our answer', false);
  if (messages.some((m) => attachmentsOf(m).length)) add('attachments', 'Has photos / attachments', false);
  if (RX.autoReply.test(text)) add('auto_reply', 'Looks like an auto-reply', false);
  return flags;
}

// Manager flags we can see without the thread (order facts + subject): stuck parcel,
// unshipped too long, open dispute, VIP, threat in the subject. Used for "Ready to send".
export function hasManagerFlag(ticket, store, now = Date.now()) {
  let facts = null;
  try { facts = ticket.order_facts_json ? JSON.parse(ticket.order_facts_json) : null; } catch { facts = null; }
  return edgeFlags({ ticket, facts, messages: [], store, now }).some((f) => f.manager);
}

export function attachmentsOf(message) {
  try {
    const list = JSON.parse(message?.attachments_json || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

// ---- Safety verdict on the reply -----------------------------------------------
// green: safe to send as is. amber: read once (money, QA warning). red: manager.
// Risk codes in words a new teammate understands.
const MONEY_ACTION_RX = /offer_partial_refund|issue_refund|cancel_order/;
function firstImage(json) {
  try { return realItems(JSON.parse(json || 'null')).map((i) => i?.image).find(Boolean) || ''; } catch { return ''; }
}

export const RISK_PLAIN = {
  fraud: 'They say they did not place this order: cancel and refund it in Shopify first',
  dispute: 'Chargeback risk: stay kind, no refund until a manager checks',
  legal: 'Legal mention: a manager answers this one',
  abuse: 'Abusive message: keep it short and calm',
  low_confidence: 'Not sure what they want: read the whole thread first',
  late_unshipped: 'Order is late and not shipped: check with the supplier',
  high_value: 'High-value order: double-check the facts',
  repeat: 'They wrote before about this: read the history',
};

export function safety({ ticket, draft, flags = [] }) {
  const reasons = [];
  const manager = flags.filter((f) => f.manager);
  if (manager.length) return { level: 'red', text: manager[0].label, reasons: manager.map((f) => f.label) };
  if (!draft) return { level: 'amber', text: 'No draft yet', reasons };
  if (draft.model === 'template-fallback') reasons.push('Template draft: the writer failed, read it');
  if (!draft.qa_ok) reasons.push(`QA: ${draft.qa_reasons || 'check the facts'}`);
  if (ticket.risk === 'fraud') reasons.push(RISK_PLAIN.fraud);
  else if (MONEY_ACTION_RX.test(String(ticket.action_type || ''))) reasons.push('Offers money: check the amount and the order');
  if (ticket.risk && !['none', 'vip', 'fraud'].includes(ticket.risk)) reasons.push(RISK_PLAIN[ticket.risk] || `Risk: ${String(ticket.risk).replace(/_/g, ' ')}`);
  if (reasons.length) return { level: 'amber', text: reasons[0], reasons };
  return { level: 'green', text: 'Safe to send', reasons };
}

// ---- Supplier message ----------------------------------------------------------

// The supplier WhatsApp message lives in supplierText.js (reads what the customer wrote).
export function supplierNeeded(args) {
  return supplierNeededText(args);
}

// { reason, problem, text } or null. Pass the thread so the message quotes the customer.
export function buildSupplierMessage({ ticket, facts, store, now = Date.now(), photos = [], messages = [], want = null }) {
  return buildSupplierText({ want, ticket, facts, storeName: store ? storeDisplayName(store) : (ticket?.store_slug || ''), messages, now, photos, returnWindowDays: store?.return_window_days ?? 30 });
}

// R119: one answer for every screen and the MCP sheet: { state, reason, problem, want, text }.
//   state 'ready' has the text; 'wait' = reply first, or (replied) choices holds a text per answer; 'not_covered' = the customer's side.
export function supplierFor({ ticket, facts, store, now = Date.now(), photos = [], messages = [] }) {
  // R122: a message a person asked for (cs_write_email) wins over what the thread suggests.
  if (ticket?.supplier_note_pinned && ticket.claude_supplier_note) return { state: 'ready', reason: 'note', problem: 'Supplier message', want: null, text: ticket.claude_supplier_note };
  const args = { ticket, facts, messages, now, returnWindowDays: store?.return_window_days ?? 30 };
  const found = supplierCase(args);
  const msg = found?.state === 'ready' ? buildSupplierMessage({ ticket, facts, store, now, photos, messages }) : null;
  if (msg) return { ...found, text: msg.text };
  if (found?.state === 'wait' && found.replied) {
    // We answered, but their choice is not clear from the words: one tap says which.
    const choice = (want) => buildSupplierMessage({ ticket, facts, store, now, photos, messages, want })?.text || '';
    return { ...found, text: '', choices: { replacement: choice('replacement'), refund: choice('refund') } };
  }
  if (found) return { ...found, text: '' };
  const note = supplierNoteFallback(ticket, found);
  return note ? { state: 'ready', reason: 'note', problem: 'Supplier note', want: null, text: note } : null;
}

export function whatsappLink(number, text) {
  const digits = String(number || '').replace(/\D/g, '');
  if (digits.length < 7) return null;
  return `https://wa.me/${digits}?text=${encodeURIComponent(text || '')}`;
}
