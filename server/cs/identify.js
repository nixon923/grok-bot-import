import { unwrapContactForm } from './inbox.js';

// Parse order numbers, tracking numbers and the sender address out of raw email. Code only.

// Links (Shopify tracking redirects, base64 tokens) are full of fake "numbers": drop them first.
export function stripUrls(text) {
  return String(text || '').replace(/<?https?:\/\/[^\s>]+>?/gi, ' ');
}

// Order number: "#1042", "order 1042", "AH1042"-style prefixes.
export function findOrderNumber(text) {
  const source = String(text || '');
  const hash = source.match(/#\s?(\d{3,8})\b/);
  if (hash) return `#${hash[1]}`;
  const prefixed = source.match(/\b([A-Z]{2,4})[- ]?(\d{3,8})\b/);
  if (prefixed && !looksLikeTracking(prefixed[0])) return `${prefixed[1]}${prefixed[2]}`;
  const worded = source.match(/\border(?:\s+(?:number|no\.?|id))?(?:\s+(?:is|was))?\s*[:#]?\s*(\d{3,8})\b/i);
  if (worded) return `#${worded[1]}`;
  return '';
}

// Tracking: UPU (two letters + 9 digits + two letters, e.g. LP123456789CN / RR…),
// YT/UB-style e-commerce codes, or bare 10–22 digit carrier numbers.
const UPU = /\b([A-Z]{2}\d{9}[A-Z]{2})\b/;
const ECOM = /\b((?:YT|UB|LP|SF|GV|CN)[A-Z0-9]{10,20})\b/;
const DIGITS = /\b(\d{10,22})\b/;

function looksLikeTracking(value) {
  return UPU.test(value) || ECOM.test(value);
}

export function findTrackingNumber(text) {
  const source = String(text || '');
  const upu = source.match(UPU);
  if (upu) return upu[1];
  const ecom = source.match(ECOM);
  if (ecom) return ecom[1].toUpperCase();
  // Bare digit runs: only when the text mentions tracking, to avoid phone numbers.
  if (/track/i.test(source)) {
    const digits = source.match(DIGITS);
    if (digits) return digits[1];
  }
  return '';
}

// "Jane Doe <jane@x.com>" -> { email, name }
export function parseSender(from) {
  const raw = String(from || '').trim();
  const angled = raw.match(/^"?([^"<]*)"?\s*<([^>]+)>$/);
  if (angled) return { name: angled[1].trim(), email: angled[2].trim().toLowerCase() };
  if (/^[^\s@]+@[^\s@]+$/.test(raw)) return { name: '', email: raw.toLowerCase() };
  return { name: raw, email: '' };
}

export function identify(message) {
  const text = stripUrls(`${message.subject || ''}\n${message.bodyText || ''}`);
  // Shopify contact form: the customer is the Reply-To address, not mailer@shopify.com.
  const form = unwrapContactForm(message);
  const sender = form ? { email: form.email, name: form.name } : parseSender(message.from);
  return {
    order_number: findOrderNumber(text),
    tracking_number: findTrackingNumber(text),
    email: sender.email,
    name: sender.name,
    contact_form: Boolean(form),
  };
}
