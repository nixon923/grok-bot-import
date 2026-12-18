// R96: shared Spy competitor helpers (categories, flags, countries, relative time).

export const CATEGORIES = ['General', 'Home', 'Fashion', 'Women', 'Men'];

// Common markets for the country picker; names come from Intl.
const CODES = [
  'US', 'GB', 'CA', 'AU', 'NZ', 'IE', 'DE', 'NL', 'FR', 'BE', 'CH', 'AT', 'IT', 'ES', 'PT', 'SE', 'DK', 'NO', 'FI',
  'PL', 'CZ', 'GR', 'HU', 'RO', 'LU', 'IS', 'EE', 'LV', 'LT', 'SK', 'SI', 'HR', 'BG', 'CY', 'MT', 'TR', 'IL', 'AE',
  'SA', 'QA', 'ZA', 'NG', 'EG', 'MA', 'IN', 'PK', 'SG', 'MY', 'TH', 'VN', 'ID', 'PH', 'HK', 'TW', 'CN', 'JP', 'KR',
  'MX', 'BR', 'AR', 'CL', 'CO', 'PE',
];

let regionNames = null;
function nameOf(code) {
  try {
    regionNames ||= new Intl.DisplayNames(['en'], { type: 'region' });
    return regionNames.of(code) || code;
  } catch {
    return code;
  }
}

export const COUNTRIES = CODES.map((code) => ({ code, name: nameOf(code) }));

export function countryName(code) {
  return nameOf(String(code || '').toUpperCase());
}

// Regional-indicator emoji from a 2-letter ISO code. UK → GB. Unknown → ''.
export function flagEmoji(code) {
  let value = String(code || '').trim().toUpperCase();
  if (value === 'UK') value = 'GB';
  if (!/^[A-Z]{2}$/.test(value)) return '';
  return String.fromCodePoint(...[...value].map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65));
}

export function parseCountries(market) {
  const out = [];
  for (const part of String(market || '').split(/[\s/,|]+/)) {
    let code = part.trim().toUpperCase();
    if (code === 'UK') code = 'GB';
    if (/^[A-Z]{2}$/.test(code) && !out.includes(code)) out.push(code);
  }
  return out;
}

export function ago(iso, now = Date.now()) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  const mins = Math.max(0, Math.round((now - t) / 60000));
  if (mins < 60) return mins <= 1 ? 'just now' : `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

export const BUSY = new Set(['queued', 'crawling']);
