// R95: store market → country flag emoji. Unknown / empty → '' (no flag).
const ALIAS = { UK: 'GB', EL: 'GR' };

export function flagFor(market) {
  const code = String(market || '').trim().toUpperCase();
  const iso = ALIAS[code] || code;
  if (!/^[A-Z]{2}$/.test(iso)) return '';
  return String.fromCodePoint(...[...iso].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}
