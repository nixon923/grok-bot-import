// R119: the one line a row shows. The customer's own subject when it says something,
// else what they want in plain words plus who it is. Never "Re: Fwd: Return".
import { INTENT_PLAIN } from './steps.js';

const PREFIX = /^\s*(?:(?:re|fw|fwd|aw|wg|sv|antw|tr|rif)\s*(?:\[\d+\])?\s*:|\[(?:external|ext|spam)\])\s*/i;

// Subjects that say nothing about the problem: one-word subjects, Shopify's own mails, our own forms.
const GENERIC = [
  /^(?:no subject|\(no subject\)|hello|hi|hey|help|help please|question|inquiry|enquiry|order|my order|orders?|order (?:status|number|question|inquiry|enquiry|issue|problem)|returns?|refunds?|exchange|contact|support|customer (?:service|support)|urgent|issue|problem|complaint|message)[.!?]*$/i,
  /^(?:a )?shipment (?:from|for|update)\b/i,
  /^your order\b/i,
  /^order\s+#?[a-z]*\d+(?:\s+(?:confirmed|confirmation|shipped|delivered))?[.!]?$/i,
  /^(?:thank you for your (?:order|purchase)|order confirmation|confirmation of order)\b/i,
  /^new customer message\b/i,
  /^contact (?:form|us)\b/i,
  /^(?:out for delivery|delivered)\b/i,
  /^#?[a-z]{0,5}\s?\d{3,8}$/i,
];

export function cleanSubject(subject) {
  let text = String(subject || '').replace(/\s+/g, ' ').trim();
  while (PREFIX.test(text)) text = text.replace(PREFIX, '').trim();
  return text;
}

export function isGenericSubject(subject) {
  const text = cleanSubject(subject);
  return !text || GENERIC.some((rx) => rx.test(text));
}

const shortName = (name) => {
  const text = String(name || '').trim();
  if (!text || text.includes('@')) return '';
  const words = text.split(/\s+/).slice(0, 3);
  return words.map((w) => (w === w.toUpperCase() || w === w.toLowerCase() ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : w)).join(' ');
};

export function rowTitle(ticket) {
  const subject = cleanSubject(ticket?.subject);
  if (!isGenericSubject(subject)) {
    const text = subject.charAt(0).toUpperCase() + subject.slice(1);
    return text.length > 90 ? `${text.slice(0, 89).trimEnd()}…` : text;
  }
  const intent = String(ticket?.intent || '').toUpperCase();
  const plain = intent && intent !== 'OTHER' && intent !== 'NOISE' ? INTENT_PLAIN[intent] : '';
  const who = shortName(ticket?.customer_name) || ticket?.order_number || String(ticket?.customer_email || '').split('@')[0];
  return [plain || subject || 'New message', who].filter(Boolean).join(' · ');
}
