// Spam and noise rules. Code only — no model. Spec §2.7.
import { unwrapContactForm } from './inbox.js';

// A message object: { from, subject, bodyText, headers: { 'auto-submitted': ... }, isKnownCustomer }

const NOTIFY_SENDERS = [
  /^mailer-daemon@/i,
  /^postmaster@/i,
  /^no-?reply@/i,
  /@(?:mailer\.)?shopify\.com$/i,
  /@shopifyemail\.com$/i,
  /@paypal\.com$/i,
  /@stripe\.com$/i,
  /^no[-_.]?reply/i,
  /^(?:notifications?|alerts?|news(?:letter)?|digest|reports?)@/i,
  /dmarc/i,
  /@(?:[\w-]+\.)*(?:track123|aftership|17track|apple|google|facebookmail|meta|klaviyo|mailchimp|tiktok|pinterest|linkedin|testflight|railway|github|vercel|cloudflare|composio|anthropic|openai|grok|x)\.(?:com|net|io|app|ai)$/i,
];

// Machine reports that slip past sender rules (forwarded DMARC, weekly digests).
const REPORT_SUBJECTS = [
  /^(?:\[preview\]\s*)?report domain:/i,
  /\bdmarc\b/i,
  /submitter:\s*\S*protection\.outlook\.com/i,
  /\b(?:weekly|monthly|daily) (?:report|digest|summary)\b/i,
  /your (?:weekly|monthly) report/i,
  /invited you to (?:test|join)/i,
  /\btestflight\b/i,
  /\b(?:verify|confirm) your (?:email|account)\b/i,
  /\bsecurity alert\b/i,
  /\binvoice (?:is )?available\b/i,
];

// Cold outreach phrasing that is never a customer, even when it says "orders".
const STRONG_PITCH = [
  /closing (?:this|the loop) out/i,
  /circling back/i,
  /\bbump(?:ing)? this\b/i,
  /following up on my (?:last|previous) (?:email|note|message)/i,
  /calendly\.com/i,
  /\bbook a (?:quick )?call\b/i,
  /\b(?:15|10|20)[- ]min(?:ute)?s? (?:call|chat)\b/i,
  /\bugc\b/i,
  /content creat(?:or|ion)/i,
  /one (?:photo|picture|image) of any/i,
  /\bcase stud(?:y|ies)\b/i,
  /\b(?:increase|boost|double|scale) your (?:sales|revenue|conversion|roas|aov|store)/i,
  /\bshopify (?:partner|expert|app)\b/i,
  /\bwhite[- ]label\b/i,
  /\bunsubscribe\b/i,
];

const BOUNCE_SUBJECTS = [
  /undelivered mail returned/i,
  /delivery status notification/i,
  /mail delivery failed/i,
  /returned mail/i,
  /failure notice/i,
];

const PITCH_HINTS = [
  /wholesale/i,
  /\bseo\b/i,
  /link building/i,
  /backlinks?/i,
  /guest post/i,
  /influencer (?:marketing|collab)/i,
  /grow your (?:store|sales|brand)/i,
  /more sales/i,
  /marketing agency/i,
  /free audit/i,
  /partnership opportunity/i,
  /dropshipping agent/i,
];

const THANKS_ONLY = /^(?:(?:hi|hey|hello)[^\n]{0,40}\n+)?\s*(?:thank(?:s| you)(?: so much| very much| a lot)?|much appreciated|great service|love (?:it|them|the \w+))[\s!.,❤️🙏😊]*(?:best|cheers|regards)?[\s,]*[\w\s]{0,30}$/i;

function header(message, name) {
  const headers = message.headers || {};
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key]) : '';
}

// Platform escalations: a complaint filed against the store (BBB, Shopify's
// customer complaint notice, a payment dispute notice). They come from
// notification senders and carry unsubscribe footers, but they are the most
// urgent mail in the box: never noise.
const ESCALATION_SENDERS = /@(?:[\w-]+\.)*bbb\.org$/i;
const ESCALATION_SUBJECTS = /customer complaint|consumer complaint|complaint #|chargeback|payment dispute|dispute (?:opened|notice)|inquiry (?:opened|notice)/i;
const PLATFORM_SENDERS = /@(?:[\w-]+\.)*(?:shopify|paypal|stripe)\.com$/i;

export function isPlatformEscalation(message) {
  const from = String(message?.from || '').toLowerCase();
  const address = (from.match(/<([^>]+)>/)?.[1] || from).trim();
  const subject = String(message?.subject || '');
  if (ESCALATION_SENDERS.test(address)) return true;
  return PLATFORM_SENDERS.test(address) && ESCALATION_SUBJECTS.test(subject);
}

const ORDER_HINT = /#\d{3,}|order|tracking|parcel|package|refund|return|deliver/i;

// Returns { noise: boolean, reason: string, close: boolean }
// close=true means auto-close with no draft; thank-you notes stay visible in "Closed · no reply needed".
export function classifyNoise(message) {
  const from = String(message.from || '').toLowerCase();
  // Sender rules match the bare address, so "Shopify <mailer@shopify.com>" is caught like "mailer@shopify.com".
  const address = (from.match(/<([^>]+)>/)?.[1] || from).trim();
  const subject = String(message.subject || '');
  const body = String(message.bodyText || '');

  if (isPlatformEscalation(message)) return { noise: false, reason: '', close: false };
  const contactForm = unwrapContactForm(message);
  const auto = header(message, 'Auto-Submitted');
  if (auto && auto.toLowerCase() !== 'no') return { noise: true, reason: 'auto-submitted', close: true };
  const precedence = header(message, 'Precedence').toLowerCase();
  if (['bulk', 'junk', 'list'].includes(precedence)) return { noise: true, reason: `precedence ${precedence}`, close: true };
  if (header(message, 'X-Auto-Reply') || header(message, 'X-Autoreply')) return { noise: true, reason: 'auto-reply header', close: true };
  if (!contactForm && header(message, 'List-Unsubscribe')) return { noise: true, reason: 'list mail', close: true };

  // A Shopify contact-form email carries a real customer in Reply-To; every other notification is noise.
  if (!contactForm && NOTIFY_SENDERS.some((rx) => rx.test(address))) return { noise: true, reason: 'notification sender', close: true };
  if (REPORT_SUBJECTS.some((rx) => rx.test(subject))) return { noise: true, reason: 'automated report', close: true };
  if (!message.isKnownCustomer && !contactForm && STRONG_PITCH.some((rx) => rx.test(subject) || rx.test(body))) {
    return { noise: true, reason: 'cold outreach', close: true };
  }
  if (BOUNCE_SUBJECTS.some((rx) => rx.test(subject)) || /multipart\/report/i.test(header(message, 'Content-Type'))) {
    return { noise: true, reason: 'bounce', close: true };
  }

  const hasOrderHint = ORDER_HINT.test(subject) || ORDER_HINT.test(body);
  if (!message.isKnownCustomer && !hasOrderHint && PITCH_HINTS.some((rx) => rx.test(subject) || rx.test(body))) {
    return { noise: true, reason: 'vendor pitch', close: true };
  }

  if (message.isKnownCustomer && !/\?/.test(body) && THANKS_ONLY.test(body.trim()) && body.trim().length < 220) {
    return { noise: true, reason: 'thank-you only', close: true };
  }

  return { noise: false, reason: '', close: false };
}
