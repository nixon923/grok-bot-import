// Store Kit markets. A brand can sell to several countries from day one.
// Text rules (spelling, statutory returns) and photo settings come from here.

export const COUNTRIES = {
  US: { name: 'United States', flag: '🇺🇸', currency: 'USD', spelling: 'US', statutory: '', setting: 'an American setting (US suburb, brownstone street or open-plan US home)' },
  CA: { name: 'Canada', flag: '🇨🇦', currency: 'CAD', spelling: 'CA', statutory: '', setting: 'a Canadian setting (Toronto or Vancouver neighbourhood, crisp natural light)' },
  GB: { name: 'United Kingdom', flag: '🇬🇧', currency: 'GBP', spelling: 'UK', statutory: 'UK Consumer Contracts Regulations: 14-day right to cancel online orders', setting: 'a British setting (brick terraced houses, wooden garden fence, soft bright daylight)' },
  IE: { name: 'Ireland', flag: '🇮🇪', currency: 'EUR', spelling: 'UK', statutory: 'EU Consumer Rights Directive: 14-day right of withdrawal', setting: 'an Irish setting (Georgian doors, green garden, soft daylight)' },
  AU: { name: 'Australia', flag: '🇦🇺', currency: 'AUD', spelling: 'UK', statutory: 'Australian Consumer Law guarantees', setting: 'an Australian setting (bright coastal light, timber deck, eucalyptus)' },
  NZ: { name: 'New Zealand', flag: '🇳🇿', currency: 'NZD', spelling: 'UK', statutory: 'Consumer Guarantees Act', setting: 'a New Zealand setting (weatherboard house, bright clean light)' },
  DE: { name: 'Germany', flag: '🇩🇪', currency: 'EUR', spelling: 'UK', statutory: 'EU Consumer Rights Directive: 14-day right of withdrawal', setting: 'a German setting (Altbau apartment, tall windows, herringbone floor)' },
  FR: { name: 'France', flag: '🇫🇷', currency: 'EUR', spelling: 'UK', statutory: 'EU Consumer Rights Directive: 14-day right of withdrawal', setting: 'a French setting (Haussmann balcony, stone facades, café street)' },
  NL: { name: 'Netherlands', flag: '🇳🇱', currency: 'EUR', spelling: 'UK', statutory: 'EU Consumer Rights Directive: 14-day right of withdrawal', setting: 'a Dutch setting (canal house, large windows, bikes)' },
  BE: { name: 'Belgium', flag: '🇧🇪', currency: 'EUR', spelling: 'UK', statutory: 'EU Consumer Rights Directive: 14-day right of withdrawal', setting: 'a Belgian setting (brick townhouse, cobbled street)' },
  AT: { name: 'Austria', flag: '🇦🇹', currency: 'EUR', spelling: 'UK', statutory: 'EU Consumer Rights Directive: 14-day right of withdrawal', setting: 'an Austrian setting (Viennese apartment, stucco ceilings)' },
  CH: { name: 'Switzerland', flag: '🇨🇭', currency: 'CHF', spelling: 'UK', statutory: '', setting: 'a Swiss setting (lake view, clean modern chalet)' },
  SE: { name: 'Sweden', flag: '🇸🇪', currency: 'SEK', spelling: 'UK', statutory: 'EU Consumer Rights Directive: 14-day right of withdrawal', setting: 'a Scandinavian setting (white walls, pale oak, soft Nordic light)' },
  DK: { name: 'Denmark', flag: '🇩🇰', currency: 'DKK', spelling: 'UK', statutory: 'EU Consumer Rights Directive: 14-day right of withdrawal', setting: 'a Danish setting (minimal Scandinavian home, pale oak, linen)' },
  NO: { name: 'Norway', flag: '🇳🇴', currency: 'NOK', spelling: 'UK', statutory: '14-day right of withdrawal (Angrerettloven)', setting: 'a Norwegian setting (timber home, fjord light)' },
  ES: { name: 'Spain', flag: '🇪🇸', currency: 'EUR', spelling: 'UK', statutory: 'EU Consumer Rights Directive: 14-day right of withdrawal', setting: 'a Spanish setting (whitewashed walls, terracotta, warm sun)' },
  IT: { name: 'Italy', flag: '🇮🇹', currency: 'EUR', spelling: 'UK', statutory: 'EU Consumer Rights Directive: 14-day right of withdrawal', setting: 'an Italian setting (piazza, stone, warm golden light)' },
};

export const COUNTRY_CODES = Object.keys(COUNTRIES);

export function cleanCountries(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const code = String(raw || '').toUpperCase().replace('UK', 'GB');
    if (COUNTRIES[code] && !out.includes(code)) out.push(code);
  }
  return out.length ? out : ['US'];
}

export function countryNames(codes) {
  return cleanCountries(codes).map((c) => COUNTRIES[c].name);
}

/** US spelling only when every market is US/CA; otherwise British spelling. */
export function spellingFor(codes) {
  const list = cleanCountries(codes);
  return list.every((c) => COUNTRIES[c].spelling === 'US' || c === 'CA') ? 'American English' : 'British English';
}

export function statutoryNotes(codes) {
  const seen = new Set();
  const notes = [];
  for (const c of cleanCountries(codes)) {
    const note = COUNTRIES[c].statutory;
    if (note && !seen.has(note)) {
      seen.add(note);
      notes.push(`${COUNTRIES[c].name}: ${note}`);
    }
  }
  return notes;
}

export function currencies(codes) {
  return [...new Set(cleanCountries(codes).map((c) => COUNTRIES[c].currency))];
}

export function settingFor(code) {
  return (COUNTRIES[code] || COUNTRIES.US).setting;
}
