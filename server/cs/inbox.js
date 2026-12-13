// Shared-mailbox helpers: which store an inbound email belongs to, whether an
// address is ours, and unwrapping Shopify contact-form notifications.
// Pure functions only — no DB writes, no network.

// "Jane <JANE@X.com>, bob@y.com" -> ['jane@x.com', 'bob@y.com']
export function parseAddresses(value) {
  const text = String(value || '');
  if (!text.trim()) return [];
  const out = [];
  for (const match of text.matchAll(/<([^<>\s]+@[^<>\s]+)>|([^\s,;<>"']+@[^\s,;<>"']+)/g)) {
    const email = String(match[1] || match[2] || '').trim().toLowerCase().replace(/^mailto:/, '');
    if (email && !out.includes(email)) out.push(email);
  }
  return out;
}

function headerOf(message, name) {
  const headers = message?.headers || {};
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key]) : '';
}

export function storeAddresses(store) {
  const list = [...parseAddresses(store?.support_email), ...parseAddresses(String(store?.aliases || '').replace(/\n/g, ','))];
  return list;
}

// Priority order: To -> X-Original-To -> Cc -> Delivered-To.
export function recipientAddresses(message) {
  const to = parseAddresses(message?.to || headerOf(message, 'To'));
  return [
    to,
    parseAddresses(headerOf(message, 'X-Original-To')),
    parseAddresses(headerOf(message, 'Cc')),
    parseAddresses(headerOf(message, 'Delivered-To')),
  ];
}

// routeStore(message, stores, { threadTicket, defaultSlug }) -> { store_slug, routed_by }
// `stores` are the enabled cs_stores rows of ONE mailbox. A customer reply on an
// existing ticket never hops stores.
export function routeStore(message, stores, { threadTicket = null, defaultSlug = null } = {}) {
  if (threadTicket?.store_slug) return { store_slug: threadTicket.store_slug, routed_by: 'reply_thread' };
  const list = (stores || []).filter((store) => store && store.enabled !== 0);
  for (const group of recipientAddresses(message)) {
    for (const address of group) {
      for (const store of list) {
        const own = parseAddresses(store.support_email);
        if (own.includes(address)) return { store_slug: store.store_slug, routed_by: 'to_header' };
        if (storeAddresses(store).includes(address)) return { store_slug: store.store_slug, routed_by: 'alias' };
      }
    }
  }
  const fallback = defaultSlug || list.find((store) => !store.mailbox_slug)?.store_slug || list[0]?.store_slug || null;
  return { store_slug: fallback, routed_by: 'default' };
}

// True for any store support address/alias and the connected mailbox email.
export function isOwnAddress(email, stores, mailboxEmails = []) {
  const target = String(email || '').trim().toLowerCase();
  if (!target) return false;
  for (const store of stores || []) {
    if (storeAddresses(store).includes(target)) return true;
  }
  return (mailboxEmails || []).some((mail) => String(mail || '').trim().toLowerCase() === target);
}

const SHOPIFY_SENDER = /(?:^|<|\s)(?:mailer@shopify\.com|[^\s<>@]+@shopifyemail\.com)>?/i;
const CONTACT_SUBJECT = /new customer message|contact form|customer message/i;

// Shopify contact-form email: From mailer@shopify.com (or *@shopifyemail.com),
// customer in Reply-To. Returns { email, name } or null. Every other Shopify
// notification stays noise.
export function unwrapContactForm(message) {
  const from = String(message?.from || '');
  if (!SHOPIFY_SENDER.test(from)) return null;
  if (!CONTACT_SUBJECT.test(String(message?.subject || ''))) return null;
  const replyTo = headerOf(message, 'Reply-To');
  const address = parseAddresses(replyTo).find((email) => !/@(?:[\w.-]*\.)?(?:shopify|shopifyemail)\.com$/i.test(email));
  if (!address) return null;
  const body = String(message?.bodyText || '');
  const nameLine = body.match(/^\s*Name:\s*(.+)$/im);
  let name = nameLine ? nameLine[1].trim() : '';
  if (!name) {
    const display = String(replyTo).match(/^\s*"?([^"<]*?)"?\s*</);
    name = display ? display[1].trim() : '';
  }
  return { email: address, name };
}

// Own-reply guard: index of the latest message NOT sent from one of our addresses.
export function latestCustomerIndex(messages, senderOf) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (!senderOf(messages[i])) return i;
  }
  return -1;
}

// SLA state for a ticket: ok | due_soon (<= 25% of the window left) | overdue | done.
export function computeSla({ status, due_at: dueAt, last_inbound_at: lastInbound }, slaHours, now = Date.now()) {
  const hours = Number(slaHours) || 24;
  if (['sent', 'closed', 'spam'].includes(status)) return { state: 'done', due_at: dueAt || null, hours_left: null };
  const due = Date.parse(dueAt || '') || (Date.parse(lastInbound || '') ? Date.parse(lastInbound) + hours * 3600000 : NaN);
  if (!Number.isFinite(due)) return { state: 'ok', due_at: null, hours_left: null };
  const left = (due - now) / 3600000;
  const state = left <= 0 ? 'overdue' : left <= hours * 0.25 ? 'due_soon' : 'ok';
  return { state, due_at: new Date(due).toISOString(), hours_left: Math.round(left * 10) / 10 };
}
