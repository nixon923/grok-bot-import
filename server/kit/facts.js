// Brand facts → one canonical sentence per fact.
//
// Misrepresentation reviews fail on inconsistency: "5 to 7 days" on one page,
// "7 to 12" on another. So the wording of every operational fact is decided
// here, in code, once. Every prompt receives the same sentences and is told to
// reuse them word for word; the audit then checks the pages against them.
import { cleanCountries, countryNames, currencies, spellingFor, statutoryNotes } from './countries.js';

export const PAYMENT_METHODS = ['Visa', 'Mastercard', 'American Express', 'Discover', 'PayPal', 'Apple Pay', 'Google Pay', 'Shop Pay', 'Klarna', 'Afterpay'];

const TEXT_FIELDS = [
  'domain', 'entity_name', 'registered_in', 'reg_number', 'city_country', 'registered_address', 'returns_address',
  'email', 'phone', 'hours', 'timezone', 'response_hours', 'ships_from', 'processing_days', 'delivery_days',
  'delivery_days_intl', 'shipping_note', 'refund_days', 'return_exceptions', 'niche', 'audience', 'tone',
  'story', 'materials', 'gmc_id', 'ticket_id', 'owner_name', 'social_urls',
];

export const FACT_DEFAULTS = {
  domain: '',
  entity_name: '',
  registered_in: '',
  reg_number: '',
  city_country: '',
  registered: {},
  registered_address: '',
  returns: {},
  returns_same: false,
  returns_address: '',
  address_is_mailbox: false,
  email: '',
  phone: '',
  hours: 'Monday to Friday, 9:00 AM to 5:00 PM',
  timezone: 'Eastern Time',
  response_hours: '24 to 48',
  model: 'partners',
  ships_from: 'our production partners\u2019 facilities overseas',
  processing_days: '1 to 3',
  delivery_days: '7 to 12',
  delivery_days_intl: '',
  free_shipping: true,
  shipping_note: '',
  return_window: 30,
  return_payer: 'customer',
  return_exceptions: 'damaged, faulty or wrong',
  refund_days: '5 to 10',
  refund_trigger: 'inspection',
  payments: ['Visa', 'Mastercard', 'American Express', 'PayPal', 'Apple Pay', 'Google Pay', 'Shop Pay'],
  duties: 'included',
  sms: false,
  min_age: 18,
  niche: '',
  audience: '',
  tone: 'Warm, plain and factual. Short sentences.',
  story: '',
  materials: '',
  social_urls: '',
  gmc_id: '',
  ticket_id: '',
  owner_name: '',
  products: [],
};

function clip(value, max = 600) {
  return String(value ?? '').replace(/\s+\n/g, '\n').trim().slice(0, max);
}

/** Address parts, in the order they are written. */
export const ADDRESS_PARTS = ['street', 'street2', 'city', 'region', 'postcode', 'country'];

function cleanAddress(input) {
  const out = {};
  for (const key of ADDRESS_PARTS) {
    const v = clip(input?.[key], 160).replace(/\s+/g, ' ');
    if (v) out[key] = v;
  }
  return out;
}

/** "100 King St W, Suite 5600, Toronto, ON M5X 1C9, Canada" */
export function formatAddress(a = {}) {
  return [a.street, a.street2, a.city, [a.region, a.postcode].filter(Boolean).join(' '), a.country]
    .map((v) => String(v || '').trim())
    .filter(Boolean)
    .join(', ');
}

/** "Toronto, Canada": typed in, or taken from the registered address. */
export function basedIn(f) {
  if (String(f.city_country || '').trim()) return f.city_country.trim();
  const a = f.registered || {};
  return a.city && a.country ? `${a.city}, ${a.country}` : '';
}

/** Merge a patch into stored facts, keeping only known fields with sane types. */
export function cleanFacts(input = {}, base = FACT_DEFAULTS) {
  const out = { ...FACT_DEFAULTS, ...base };
  for (const key of TEXT_FIELDS) {
    if (input[key] !== undefined) out[key] = clip(input[key], key === 'story' ? 3000 : 600);
  }
  for (const key of ['registered', 'returns']) {
    if (input[key] === undefined) continue;
    out[key] = cleanAddress(input[key]);
    if (Object.keys(out[key]).length) out[`${key}_address`] = clip(formatAddress(out[key]));
  }
  if (input.returns_same !== undefined) out.returns_same = Boolean(input.returns_same);
  if (out.returns_same) out.returns_address = out.registered_address;
  if (input.address_is_mailbox !== undefined) out.address_is_mailbox = Boolean(input.address_is_mailbox);
  if (input.free_shipping !== undefined) out.free_shipping = Boolean(input.free_shipping);
  if (input.sms !== undefined) out.sms = Boolean(input.sms);
  if (input.model !== undefined) out.model = input.model === 'own_stock' ? 'own_stock' : 'partners';
  if (input.return_payer !== undefined) out.return_payer = input.return_payer === 'us' ? 'us' : 'customer';
  if (input.refund_trigger !== undefined) out.refund_trigger = input.refund_trigger === 'arrival' ? 'arrival' : 'inspection';
  if (input.duties !== undefined) out.duties = ['included', 'customer', 'none'].includes(input.duties) ? input.duties : 'included';
  if (input.return_window !== undefined) {
    const n = Math.round(Number(input.return_window));
    out.return_window = Number.isFinite(n) && n >= 0 && n <= 365 ? n : FACT_DEFAULTS.return_window;
  }
  if (input.min_age !== undefined) {
    const n = Math.round(Number(input.min_age));
    out.min_age = Number.isFinite(n) && n >= 13 && n <= 25 ? n : 18;
  }
  if (input.payments !== undefined) {
    out.payments = (Array.isArray(input.payments) ? input.payments : [])
      .map((p) => String(p).trim())
      .filter((p) => PAYMENT_METHODS.includes(p));
  }
  if (input.products !== undefined) {
    out.products = (Array.isArray(input.products) ? input.products : []).slice(0, 12).map((p) => ({
      id: clip(p?.id, 80),
      title: clip(p?.title, 200),
      image_url: /^https?:\/\//i.test(String(p?.image_url || '')) ? clip(p.image_url, 1000) : '',
      material: clip(p?.material, 200),
      notes: clip(p?.notes, 400),
    })).filter((p) => p.title);
  }
  return out;
}

function listJoin(items) {
  const list = items.filter(Boolean);
  if (list.length <= 1) return list[0] || '';
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

/** The facts a page cannot be written without. */
export function missingFacts(facts) {
  const need = [
    ['entity_name', 'Legal business name'],
    ['registered_address', 'Registered business address'],
    ['returns_address', 'Returns address'],
    ['email', 'Support email'],
    ['phone', 'Phone'],
    ['city_country', 'Based in (city, country)'],
    ['domain', 'Domain'],
  ];
  const value = (key) => (key === 'city_country' ? basedIn(facts) : String(facts[key] || '').trim());
  return need.filter(([key]) => !value(key)).map(([key, label]) => ({ key, label }));
}

/** Canonical sentences, keyed. Every page must reuse these word for word. */
export function canonicalFacts(brand) {
  const f = cleanFacts(brand.facts || {});
  const countries = cleanCountries(brand.countries);
  const name = brand.name || 'the store';
  const lines = {};
  const operator = f.entity_name
    ? `${name} is operated by ${f.entity_name}${f.registered_in ? `, registered in ${f.registered_in}` : ''}${f.reg_number ? ` (registration no. ${f.reg_number})` : ''}.`
    : '';
  if (operator) lines.operator = operator;
  const based = basedIn(f);
  if (based) lines.based = `We're a ${based.split(',')[0].trim()} company serving customers in ${listJoin(countryNames(countries))}.`;
  if (f.registered_address) lines.registered = `Registered business address: ${f.registered_address}.${f.address_is_mailbox ? ' This is a mailing address, not a store or warehouse.' : ''}`;
  if (f.returns_same && f.registered_address) lines.returns_address = 'Returns go to our registered business address above. It is not a store.';
  else if (f.returns_address) lines.returns_address = `Returns address (returns only): ${f.returns_address}. Neither address is a store.`;
  if (f.email) lines.email = `Email: ${f.email}`;
  if (f.phone) lines.phone = `Phone: ${f.phone}`;
  if (f.hours) lines.hours = `Support hours: ${f.hours}, ${f.timezone || 'local time'}.`;
  if (f.response_hours) lines.response = `We reply to every message within ${f.response_hours} hours on business days.`;
  lines.model = f.model === 'partners'
    ? `Our products are made by our manufacturing partners and ship directly from ${f.ships_from || 'their facilities'}.`
    : `Orders ship from ${f.ships_from || 'our warehouse'}.`;
  lines.processing = `Orders are processed in ${f.processing_days || '1 to 3'} business days.`;
  lines.delivery = `Delivery takes ${f.delivery_days || '7 to 12'} business days after dispatch${f.delivery_days_intl ? `; other countries take ${f.delivery_days_intl} business days` : ''}.`;
  lines.shipping_cost = f.free_shipping ? 'Shipping is free on every order.' : (f.shipping_note || 'Shipping costs are shown at checkout before you pay.');
  lines.tracking = 'Every order includes tracking, sent by email when it ships.';
  if (f.duties === 'included') lines.duties = 'Prices include all import duties and taxes. There is nothing extra to pay on delivery.';
  else if (f.duties === 'customer') lines.duties = 'Import duties and taxes, if any, are charged by your country on delivery and are paid by the customer.';
  lines.returns = `You can return items within ${f.return_window} days of delivery.`;
  lines.return_shipping = f.return_payer === 'us'
    ? 'We pay for return shipping.'
    : `Return shipping is paid by the customer, unless the item arrived ${f.return_exceptions || 'damaged, faulty or wrong'}.`;
  lines.refund = `Refunds are issued to the original payment method within ${f.refund_days || '5 to 10'} business days of the return ${f.refund_trigger === 'arrival' ? 'arriving' : 'arriving and passing inspection'}.`;
  const statutory = statutoryNotes(countries);
  if (statutory.length) lines.statutory = `Your statutory rights are not affected (${statutory.map((s) => s.split(': ').pop()).filter((v, i, a) => a.indexOf(v) === i).join('; ')}).`;
  if (f.payments.length) lines.payments = `We accept ${listJoin(f.payments)}.`;
  lines.currency = `Prices are shown in ${listJoin(currencies(countries))}.`;
  lines.sms = f.sms
    ? 'We send marketing text messages only to customers who tick the opt-in box at checkout. Reply STOP to unsubscribe.'
    : 'We do not send marketing text messages.';
  lines.age = `You must be at least ${f.min_age} years old to place an order.`;
  return lines;
}

export function factSheet(brand) {
  return Object.values(canonicalFacts(brand)).map((line) => `- ${line}`).join('\n');
}

/** The closing block every policy page carries. */
export function dealingWithBlock(brand) {
  const c = canonicalFacts(brand);
  const rows = [c.operator, c.based, c.registered, c.returns_address, c.email, c.phone, c.hours, c.response].filter(Boolean);
  return `<h3>Who you're dealing with</h3>\n<p>${rows.join('<br>\n')}</p>`;
}

export function brandContext(brand) {
  const f = cleanFacts(brand.facts || {});
  const countries = cleanCountries(brand.countries);
  return {
    brand: brand.name || '',
    domain: f.domain,
    countries: listJoin(countryNames(countries)),
    spelling: spellingFor(countries),
    niche: f.niche || 'apparel and accessories',
    audience: f.audience || 'adults',
    tone: f.tone,
    story: f.story,
    materials: f.materials,
    facts: factSheet(brand),
    dealing_with: dealingWithBlock(brand),
    products: f.products.length
      ? f.products.map((p, i) => `${i + 1}. ${p.title}${p.material ? ` — material: ${p.material}` : ''}${p.notes ? ` — ${p.notes}` : ''}`).join('\n')
      : '(no hero products picked yet)',
  };
}
