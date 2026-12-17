export const MARKET_CODES = ['US', 'CA', 'UK', 'DE'];
export const LANGUAGES = ['en', 'en-GB', 'de'];
export const CURRENCIES = ['USD', 'CAD', 'GBP', 'EUR'];

// Duty, VAT, and FX are editable estimates so a shop can price before a
// carrier invoice exists. They are not customs advice.
export const MARKETS = {
  US: {
    language: 'en',
    currency: 'USD',
    currency_symbol: '$',
    shipping_local: 8.5,
    duty_pct: 12,
    vat_pct: 0,
    cny_per_currency: 7.2,
  },
  CA: {
    language: 'en',
    currency: 'CAD',
    currency_symbol: 'CA$',
    shipping_local: 11,
    duty_pct: 8,
    vat_pct: 5,
    cny_per_currency: 5.3,
  },
  UK: {
    language: 'en-GB',
    currency: 'GBP',
    currency_symbol: '£',
    shipping_local: 6.5,
    duty_pct: 6,
    vat_pct: 20,
    cny_per_currency: 9.2,
  },
  DE: {
    language: 'de',
    currency: 'EUR',
    currency_symbol: '€',
    shipping_local: 7.5,
    duty_pct: 6,
    vat_pct: 19,
    cny_per_currency: 7.8,
  },
};

export function languageName(code) {
  if (code === 'en-GB') return 'British English';
  if (code === 'de') return 'German';
  if (code === 'fr') return 'French';
  if (code === 'nl') return 'Dutch';
  if (code === 'es') return 'Spanish';
  if (code === 'it') return 'Italian';
  if (code === 'en') return 'English';
  return code || 'English';
}

export function marketVocabGuide(market) {
  if (market === 'UK') {
    return 'Vocabulary: jumper (not sweater), trousers (not pants), trainers (not sneakers), autumn (not fall), colour, grey.';
  }
  if (market === 'DE') {
    return 'Write in German. Use Pullover, Hose, Jacke, Herbst, Farbe, and Größe where the source says sweater, pants, jacket, fall, color, and size.';
  }
  if (market === 'CA') {
    return 'Canadian shop. English with US spelling is acceptable. Prices are in CAD.';
  }
  return 'Vocabulary: US English. Sweater, pants, sneakers, fall, color, gray.';
}

export function defaultBrand(store) {
  const brand = baseBrand(store);
  brand.contexts = [{
    contextKey: '',
    brandNames: [...brand.names],
    productTitles: [],
    descriptions: [],
  }];
  return brand;
}

function baseBrand(store) {
  const market = store.market;
  const name = store.name || 'Shop';
  if (market === 'UK') {
    return {
      names: [name, `${name} Studio`],
      title_rules:
        'Lead with the product, not the brand. Title case, never all caps. 80 characters maximum. British spelling and vocabulary: jumper, trousers, trainers, autumn, colour, grey. Do not use sweater, pants, sneakers, or fall.',
      description_tone:
        'Calm and specific. British English. Short sentences. Talk about cloth, the season, and how it is worn. No hype and no Americanisms.',
      seo_pattern: '{title} | {brand}',
      category: 'Apparel',
      aspect_ratio: '1:1',
      variant_sort: 'Size: XS,S,M,L,XL,XXL,3XL,4XL,5XL,6XL,7XL,8XL,One Size; Color: as listed; Colour: as listed',
    };
  }
  if (market === 'DE') {
    return {
      names: [name],
      title_rules:
        'Produkttitel auf Deutsch, Produkt zuerst, Marke nicht am Anfang. Maximal 80 Zeichen. Keine Kette aus Großbuchstaben.',
      description_tone:
        'Ruhig und konkret. Kurze Sätze auf Deutsch. Stoff, Saison und Passform nennen. Keine Werbefloskeln.',
      seo_pattern: '{title} | {brand}',
      category: 'Apparel',
      aspect_ratio: '1:1',
      variant_sort: 'Size: XS,S,M,L,XL,XXL,3XL,4XL,5XL,6XL,7XL,8XL,One Size; Color: as listed; Farbe: as listed',
    };
  }
  return {
    names: [name],
    title_rules:
      'Lead with the product, not the brand. Title case, never all caps. 80 characters maximum. US spelling (sweater, pants, sneakers, gray, fall). Keep a material or a silhouette when the source title has one.',
    description_tone:
      'Warm, precise, quietly confident. Short sentences. Speak to someone dressing for a real day or setting a room, not chasing a drop. Name the cloth, the season, and how the piece sits.',
    seo_pattern: '{title} | {brand}',
    category: 'Apparel',
    aspect_ratio: '1:1',
    variant_sort: 'Size: XS,S,M,L,XL,XXL,3XL,4XL,5XL,6XL,7XL,8XL,One Size; Color: as listed',
  };
}
