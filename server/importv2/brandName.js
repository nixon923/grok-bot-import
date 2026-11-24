/**
 * Import v2 — Fresh one-word brand name generator (A7).
 *
 * Every product gets a unique one-word Western/French name.
 * No API calls — deterministic local pick from curated lists.
 */

import { randomInt } from 'node:crypto';

// ---------------------------------------------------------------------------
// Curated one-word name stems (4–9 letters, Latin + accents only)
// ---------------------------------------------------------------------------

const WOMEN_NAMES = [
  'Maëlle', 'Solène', 'Coralie', 'Ottilie', 'Elowen', 'Aveline', 'Liora',
  'Brielle', 'Céline', 'Delphine', 'Estelle', 'Fleur', 'Giselle', 'Hélène',
  'Isolde', 'Josette', 'Kalina', 'Léonie', 'Mireille', 'Noémi', 'Orlane',
  'Paloma', 'Rosine', 'Sabine', 'Thérèse', 'Valérie', 'Ysolde', 'Zélie',
  'Adèle', 'Blanche', 'Colette', 'Daphné', 'Eulalie', 'Faustine', 'Garance',
  'Inès', 'Joviane', 'Karine', 'Lucienne', 'Margaux', 'Nadège',
  'Océane', 'Pénélope', 'Romane', 'Sidonie', 'Viviane', 'Apolline', 'Bérénice',
  'Capucine', 'Domitille', 'Églantine', 'Flavie', 'Gwenaëlle', 'Héloïse',
  'Iseult', 'Jacinthe', 'Lisbeth', 'Mélisande', 'Nolwenn', 'Odile',
  'Prunelle', 'Roxane', 'Séraphine', 'Tiphaine', 'Ursule', 'Violette',
  'Agathe', 'Bertille', 'Célestine', 'Desiree', 'Éliane', 'Fanchon',
  'Ghislaine', 'Hortense', 'Ilana', 'Juliette', 'Liane', 'Manon',
  'Ninon', 'Odette', 'Pascale', 'Rosalind', 'Sylviane', 'Tatienne',
  'Véronique', 'Aliénor', 'Clémence', 'Diane', 'Ernestine',
  'Florine', 'Gervaise', 'Ivette', 'Josiane', 'Lisette',
  'Mathilde', 'Noémie', 'Ondine', 'Perrine', 'Renée', 'Simonne',
  'Toinette', 'Angeline', 'Béatrice', 'Clarisse', 'Edmée', 'Fernande',
  'Geneviève', 'Henriette', 'Irène', 'Janine', 'Lorette', 'Mélanie',
  'Nicolette', 'Ophélie', 'Paulette', 'Rosette', 'Suzette', 'Yvette',
  'Alina', 'Brenna', 'Calla', 'Daria', 'Elara', 'Freya', 'Gemma',
  'Hana',   'Iris', 'Juno', 'Kira', 'Luna', 'Mila', 'Nora', 'Opal',
  'Petra', 'Reva', 'Sable', 'Thea', 'Uma', 'Vera', 'Willa',
  'Yara', 'Zara', 'Alma', 'Blythe', 'Cleo', 'Dove', 'Eden', 'Faye',
  'Greer', 'Haven', 'Ivy', 'Jade', 'Lark', 'Mae', 'Neve', 'Oona',
  'Piper', 'Quinn', 'Reese', 'Sage', 'Tess', 'Veda', 'Wren',
  'Alessia', 'Amber',
  'Arden', 'Blair', 'Cora', 'Darcy', 'Ember', 'Flora', 'Gaia',
  'Harper', 'Isla', 'Jules', 'Lena', 'Maren', 'Nyla', 'Orla',
  'Paige', 'Rhea', 'Sloane', 'Tara', 'Vesper', 'Zola',
  'Anais', 'Birdie', 'Cassia', 'Della', 'Esme', 'Fern', 'Greta',
  'Hedy', 'Ione', 'Jessa', 'Kyla', 'Lila', 'Mira', 'Nell',
  'Olive', 'Pearl', 'Remi', 'Seren', 'Thora', 'Vail', 'Zelda',
  'Ashby', 'Bronte', 'Cielle', 'Dione', 'Elise', 'Flore', 'Gracia',
  'Ilse', 'Jolene', 'Larsa', 'Maeve', 'Niamh', 'Oriel',
  'Priya', 'Runa', 'Svea', 'Tilda', 'Vivi', 'Wynn',
  'Alais', 'Britt', 'Cosima', 'Dagny', 'Enya', 'Frida', 'Gala',
  'Halle', 'Inga', 'Jette', 'Kersa', 'Lotte', 'Mette', 'Neva',
  'Oria', 'Pilar', 'Ragna', 'Signe', 'Tyra', 'Ulma', 'Vilda',
  'Ylva', 'Zosia', 'Alix', 'Birgit', 'Carys', 'Edda', 'Fenna',
  'Gitte', 'Hulda', 'Idun', 'Kelda', 'Lilja', 'Maja', 'Noor',
  'Olwen', 'Raine', 'Sigrid', 'Tuva', 'Vilja', 'Zadie',
];

const MEN_NAMES = [
  'Lucien', 'Bastien', 'Everett', 'Callum', 'Thorin', 'Leander', 'Graham', 'Arlo',
  'Florian', 'Romain', 'Gaétan', 'Hadrien', 'Isidore', 'Julien',
  'Kilian', 'Laurent', 'Maxence', 'Nolan', 'Octave', 'Pascal',
  'Quentin', 'Raphaël', 'Sébastien', 'Tristan', 'Valentin', 'Xavier',
  'Yannick', 'Aurélien', 'Baptiste', 'Corentin', 'Damien', 'Émilien',
  'Félix', 'Gaspard', 'Hugues', 'Iwan', 'Josse', 'Lazare',
  'Matthieu', 'Nestor', 'Olivier', 'Perceval', 'Rémi', 'Sylvain',
  'Tanguy', 'Ulysse', 'Vivien', 'Anatole', 'Blaise', 'Cyprien',
  'Dorian', 'Eugène', 'Firmin', 'Gustave', 'Hippolyte', 'Ignace',
  'Jérôme', 'Lionel', 'Narcisse', 'Odilon', 'Prosper',
  'Roland', 'Stéphane', 'Théodore', 'Urbain', 'Victor', 'Arnaud',
  'Bertrand', 'Clément', 'Denis', 'Ernest', 'François', 'Gérard',
  'Henri', 'Innocent', 'Jacques', 'Léopold', 'Marcel', 'Nicolas',
  'Patrice', 'Raoul', 'Serge', 'Thierry', 'Véran', 'Yves',
  'Alban', 'Benoit', 'Claude', 'Didier', 'Étienne', 'Fabien',
  'Gaston', 'Hubert', 'Ivar', 'Josué', 'Luc', 'Mathis',
  'Noël', 'Oscar', 'Philippe', 'Roch', 'Simon', 'Thibaut',
  'André', 'Bruno', 'Cédric', 'Edgar', 'Fabrice', 'Grégoire',
  'Ivan', 'Jules', 'Léon', 'Marc', 'Norbert', 'Orso',
  'Pierre', 'Renaud', 'Sacha', 'Vasco', 'Yann', 'Aldric',
  'Brice', 'Conrad', 'Elias', 'Gilles', 'Hector', 'Joris',
  'Linus', 'Nils', 'Rémy', 'Soren', 'Viggo', 'Axel',
  'Birch', 'Cole', 'Drake', 'Finn', 'Grant', 'Heath',
  'Jace', 'Knox', 'Lars', 'Miles', 'Nash', 'Owen',
  'Penn', 'Reid', 'Sage', 'Thane', 'Wade', 'Zane',
  'Alden', 'Blake', 'Cade', 'Dane', 'Ellis', 'Ford',
  'Grey', 'Hayes', 'Jett', 'Kane', 'Lane', 'Mace',
  'Noel', 'Pace', 'Rhys', 'Shaw', 'Troy', 'Vale',
  'Wren', 'Yael', 'Ash', 'Beck', 'Cruz', 'Dean',
  'Eli', 'Flint', 'Gage', 'Hart', 'Ivo', 'Kai',
  'Lev', 'Moss', 'Niels', 'Odin', 'Pike', 'Rael',
  'Sol', 'Tate', 'Voss', 'Wynn', 'Zev',
  'Aldis', 'Birk', 'Calder', 'Eamon', 'Falco', 'Gunnar',
  'Hendrix', 'Inigo', 'Kellan', 'Leif', 'Magnus', 'Orion',
  'Ragnar', 'Stellan', 'Torben', 'Viljar',
];

const UNISEX_NAMES = [
  'Avery', 'Rowan', 'Emery', 'Jules', 'Reese', 'Sage',
  'Quinn', 'Wren', 'Arden', 'Blair', 'Lark', 'Neve',
  'Remi', 'Sol', 'Vail', 'Ash', 'Briar', 'Cove',
  'Fable', 'Haven', 'Indigo', 'Kai', 'Lyric', 'Onyx',
  'River', 'Storm', 'Vesper', 'Wynn', 'Oriel', 'Noor',
];

/** Overly ornate stems — keep for denylist tests, not random clothing picks. */
const ORNATE_EXCLUDE = new Set([
  'xena', 'celestine', 'eglantine', 'melisande', 'seraphine', 'prunelle', 'gwenaelle',
  'thorin', 'zelda', 'odin', 'ragnar',
]);

const PRODUCT_WORD_NAMES = {
  women: [
    'Ridge', 'Velocity', 'Summit', 'Stride', 'Beacon', 'Drift', 'Horizon', 'Apex',
    'Pinnacle', 'Forge', 'Trail', 'Crest', 'Pulse', 'Voyage', 'Meridian',
  ],
  men: [
    'Ridge', 'Velocity', 'Summit', 'Stride', 'Beacon', 'Forge', 'Trail', 'Crest',
    'Apex', 'Meridian', 'Vanguard', 'Trek', 'Range', 'Pivot', 'Anchor',
  ],
  unisex: [
    'Ridge', 'Velocity', 'Summit', 'Beacon', 'Horizon', 'Drift', 'Pulse', 'Voyage',
  ],
};

function textContext({ category, tags, productType } = {}) {
  const parts = [
    category,
    productType,
    ...(Array.isArray(tags) ? tags : []),
  ].map((s) => String(s || '').toLowerCase());
  return parts.join(' ');
}

/** WOMEN>* is feminine and MEN>* is masculine, including shoes and bags. */
export function listingAudience({ tags, category, productType } = {}) {
  const blob = [category, productType, ...(Array.isArray(tags) ? tags : [])].join(' ');
  const parts = blob.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  if (parts.includes('WOMEN')) return 'women';
  if (parts.includes('MEN')) return 'men';
  return 'unisex';
}

function wantsProductWordBrand({ category, tags, productType } = {}) {
  const ctx = textContext({ category, tags, productType });
  if (!ctx.trim()) return false;
  // Neutral product-word names only for outdoor / technical goods and watches.
  if (/watch|timepiece/.test(ctx)) return true;
  if (/outdoor|trek|hike|trail|technical|gore-?tex/.test(ctx)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Brand denylist — real fashion/retail brands (expanded)
// ---------------------------------------------------------------------------

const BRAND_DENYLIST_SET = new Set([
  'abercrombie', 'aboutyou', 'accessorize', 'acne', 'adidas', 'aerie', 'agnes', 'aime', 'alaia', 'aldo', 'alo', 'ami', 'anthropologie', 'anya', 'apc', 'arcteryx', 'aritzia', 'arket', 'armani', 'asics', 'asos', 'aspinal', 'astrid', 'athleta', 'autry', 'balance', 'balmain', 'banana', 'barbour', 'barneys', 'baum', 'bear', 'bellerose', 'berluti', 'bershka', 'betty', 'birger', 'birkenstock', 'bloomingdales', 'bocage', 'boden', 'bonobo', 'boohoo', 'boss', 'bottega', 'boucheron', 'brooks', 'bruno', 'bulgari', 'burch', 'burton', 'bvlgari', 'cache', 'calvin', 'camaieu', 'canada', 'caroll', 'cartier', 'carven', 'casio', 'catbird', 'celine', 'celio', 'chanel', 'charles', 'chloe', 'chopard', 'clarks', 'claudie', 'cluse', 'coach', 'columbia', 'converse', 'cos', 'courreges', 'crocs', 'daniel', 'darel', 'delvaux', 'diesel', 'dior', 'dolce', 'dore', 'dutti', 'ecco', 'edelman', 'envii', 'eram', 'etam', 'etro', 'everlane', 'fabletics', 'farfetch', 'fendi', 'fenty', 'ferragamo', 'fila', 'filippa', 'fossil', 'fred', 'free', 'furla', 'gabbana', 'gal', 'ganni', 'gap', 'gerard', 'ghost', 'golden', 'goose', 'gorjana', 'goyard', 'gucci', 'guess', 'gymshark', 'h', 'harrods', 'havaianas', 'heimstone', 'hermes', 'hindmarch', 'hm', 'hobbs', 'hoka', 'hollister', 'hugo', 'hunter', 'hush', 'ines', 'isabel', 'jacobs', 'jacquemus', 'jane', 'jessica', 'jigsaw', 'jonak', 'joules', 'jules', 'karen', 'kate', 'keith', 'kendra', 'kenzo', 'khaite', 'kiabi', 'kitsune', 'kooples', 'kors', 'lacoste', 'lancel', 'lanvin', 'laurent', 'lee', 'lefties', 'lemaire', 'leon', 'levi', 'liberty', 'loewe', 'longchamp', 'longines', 'lorna', 'lululemon', 'm', 'macys', 'madden', 'maison', 'maje', 'mango', 'manon', 'marant', 'marc', 'margiela', 'marimekko', 'marni', 'massimo', 'matches', 'mejuri', 'michael', 'minelli', 'missguided', 'missoma', 'missoni', 'miu', 'miyu', 'mizuno', 'moncler', 'monica', 'monki', 'monsoon', 'moschino', 'moynat', 'muji', 'mulberry', 'musier', 'mvmt', 'mytheresa', 'naf', 'nasty', 'navy', 'neiman', 'net', 'new', 'next', 'nike', 'nina', 'nordstrom', 'northface', 'oasis', 'old', 'olivia', 'omega', 'on', 'other', 'outfitters', 'oysho', 'paco', 'palace', 'pandora', 'patagonia', 'patou', 'paule', 'people', 'perry', 'phase', 'piaget', 'pierlot', 'pink', 'plt', 'polene', 'polo', 'porter', 'prada', 'pretty', 'primark', 'promod', 'pucci', 'pull', 'puma', 'radley', 'ralph', 'reebok', 'reformation', 'reiss', 'repetto', 'replay', 'revolve', 'ricci', 'river', 'rixo', 'rochas', 'rolex', 'rotate', 'rouje', 'roxy', 'rykiel', 'saks', 'salomon', 'samsoe', 'sandro', 'saucony', 'savage', 'scott', 'seasalt', 'seiko', 'selfridges', 'sessun', 'sezane', 'shein', 'skechers', 'skims', 'smythson', 'soeur', 'sonia', 'spade', 'spanx', 'ssense', 'stine', 'stories', 'stradivarius', 'stussy', 'superga', 'supreme', 'swarovski', 'sweaty', 'ted', 'temu', 'theory', 'tiffany', 'timberland', 'tissot', 'tods', 'tommy', 'topman', 'topshop', 'tory', 'toteme', 'ugg', 'uniqlo', 'urban', 'vagabond', 'valentino', 'vanessa', 'vans', 'veja', 'versace', 'victoria', 'vinader', 'vince', 'vuitton', 'weekday', 'wellington', 'weston', 'whistles', 'wrangler', 'zadig', 'zalando', 'zara',
  'zara', 'mango', 'celine', 'sezane', 'maje', 'sandro', 'bash',
  'reformation', 'aritzia', 'everlane', 'cos', 'arket', 'jacquemus',
  'ganni', 'toteme', 'khaite', 'loewe', 'bottega', 'ferragamo',
  'tods', 'aldo', 'clarks', 'ecco', 'vagabond', 'chanel', 'gucci',
  'prada', 'dior', 'hermes', 'fendi', 'valentino', 'versace',
  'balenciaga', 'burberry', 'coach', 'michael', 'kors', 'ralph',
  'calvin', 'tommy', 'nike', 'adidas', 'puma', 'reebok', 'asics',
  'vans', 'converse', 'jordan', 'lacoste', 'hugo', 'boss',
  'armani', 'dolce', 'gabbana', 'givenchy', 'chloe', 'isabel',
  'marant', 'acne', 'alexander', 'mcqueen', 'stella', 'mccartney',
  'oscar', 'renta', 'carolina', 'herrera', 'marc', 'jacobs',
  'kate', 'spade', 'tory', 'burch', 'stuart', 'weitzman',
  'jimmy', 'choo', 'christian', 'louboutin', 'manolo', 'blahnik',
  'steve', 'madden', 'sam', 'edelman', 'charles', 'keith',
  'massimo', 'dutti', 'uniqlo', 'gap', 'levis', 'wrangler',
  'diesel', 'replay', 'guess', 'esprit', 'benetton', 'oasis',
  'topshop', 'primark', 'shein', 'temu', 'boohoo', 'asos',
  'forever', 'hm', 'next', 'river', 'island', 'monsoon',
  'whistles', 'reiss', 'jigsaw', 'hobbs', 'ted', 'baker',
  'paul', 'smith', 'mulberry', 'barbour', 'superdry', 'joules',
  'fatface', 'seasalt', 'boden', 'white', 'stuff', 'north',
  'face', 'patagonia', 'columbia', 'timberland', 'ugg', 'birkenstock',
  'crocs', 'fitflop', 'skechers', 'new', 'balance', 'brooks',
  'hoka', 'allbirds', 'rothy', 'rothys', 'veja', 'on',
  'pandora', 'swarovski', 'tiffany', 'cartier', 'rolex', 'omega',
  'fossil', 'casio', 'seiko', 'citizen', 'movado', 'michael',
  'anthropologie', 'freepeople', 'urban', 'outfitters', 'jcrew',
  'banana', 'republic', 'oldnavy', 'express', 'lululemon',
  'athleta', 'gymshark', 'fabletics', 'alo', 'vuori',
  'odessa', 'adler', 'moar',
]);

/**
 * Check if a name is on the denylist (case-insensitive).
 */
function foldName(name) {
  return String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

function isDeniedBrand(name) {
  const raw = String(name || '').toLowerCase().trim();
  return BRAND_DENYLIST_SET.has(raw) || BRAND_DENYLIST_SET.has(foldName(name));
}

/**
 * Validate a brand name: one word, 3–9 letters, Latin+accents only, not denied.
 */
function isValidBrand(name) {
  if (!name || typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (trimmed.includes(' ')) return false;
  if (trimmed.length < 3 || trimmed.length > 9) return false;
  if (!/^[\p{L}]+$/u.test(trimmed)) return false;
  if (isDeniedBrand(trimmed)) return false;
  return true;
}

/**
 * Generate a fresh one-word brand name.
 * @param {Object} opts
 * @param {'women'|'men'|'unisex'} opts.gender
 * @param {string[]} [opts.avoid] — names to avoid (recently used)
 * @returns {string}
 */
export function generateBrandName({
  gender = 'unisex',
  avoid = [],
  category,
  tags,
  productType,
} = {}) {
  const fromTags = listingAudience({ category, tags, productType });
  const requested = String(gender || '').toLowerCase();
  const g = fromTags !== 'unisex' ? fromTags : (requested === 'women' || requested === 'men' ? requested : 'unisex');
  const useProductWords = wantsProductWordBrand({ category, tags, productType });

  let pool;
  if (useProductWords) {
    pool = PRODUCT_WORD_NAMES[g] || PRODUCT_WORD_NAMES.unisex;
  } else if (g === 'women') pool = WOMEN_NAMES;
  else if (g === 'men') pool = MEN_NAMES;
  else pool = [...WOMEN_NAMES, ...MEN_NAMES, ...UNISEX_NAMES];

  // Filter to valid names not in avoid set
  const avoidSet = new Set(avoid.map((n) => String(n).toLowerCase().trim()));
  const eligible = (n) => isValidBrand(n) && !ORNATE_EXCLUDE.has(foldName(n));
  const candidates = pool.filter((n) => eligible(n) && !avoidSet.has(n.toLowerCase().trim()));

  if (!candidates.length) {
    // Fallback: drop the avoid filter, but never ornate / fantasy names
    const fallback = pool.filter(eligible);
    if (!fallback.length) return 'Marais';
    return fallback[randomInt(fallback.length)];
  }

  return candidates[randomInt(candidates.length)];
}

/**
 * Load recently used brand names for a store (last 500).
 */
export function loadRecentBrands(db, storeSlug) {
  try {
    const rows = db.prepare(
      "SELECT brand_name FROM brand_recent WHERE store_slug = ? ORDER BY created_at DESC LIMIT 500"
    ).all(storeSlug);
    return rows.map((r) => r.brand_name);
  } catch { return []; }
}

/**
 * Record a brand name usage.
 */
export function recordBrandUsage(db, storeSlug, brandName) {
  try {
    db.prepare(
      "INSERT INTO brand_recent (store_slug, brand_name, created_at) VALUES (?, ?, datetime('now'))"
    ).run(storeSlug, brandName);
  } catch { /* table may not exist */ }
}

export {
  isDeniedBrand,
  isValidBrand,
  BRAND_DENYLIST_SET,
  wantsProductWordBrand,
  PRODUCT_WORD_NAMES,
  WOMEN_NAMES,
  MEN_NAMES,
  ORNATE_EXCLUDE,
};
