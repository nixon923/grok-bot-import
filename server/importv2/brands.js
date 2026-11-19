/**
 * Import v2 — Gendered brand pools.
 * Picks a random brand name that matches the product's gender/department,
 * avoids repeats, and rejects real fashion house names.
 */

import { randomInt } from 'node:crypto';

// ---------------------------------------------------------------------------
// Built-in defaults (no trademark claim)
// ---------------------------------------------------------------------------

export const DEFAULT_BRANDS = {
  women: [
    'Élise Marlowe', 'Sloane Avery', 'Léa Fontaine', 'Maren Ashby',
    'Odessa Lane', 'Rosalind Vale', 'Margaux Ellery', 'Juliette Hale',
    'Isla Whitmore', 'Clémence Avril', 'Adeline Hart', 'Seraphine Cole',
    'Noelle Barrington', 'Elodie Marsh', 'Genevieve Rhodes', 'Amélie Duval',
    'Penelope Ashford', 'Liora Bell', 'Anouk Mercer', 'Celestine Moreau',
  ],
  men: [
    'Hollis Grant', 'Everett Lane', 'Callum Reid', 'Sterling Ashby',
    'Beckett Hale', 'Grayson Field', 'Alistair Crowe', 'Fletcher Moss',
    'Harlan Brooks', 'Wesley Thorne', 'Ellis Kingsley', 'Graham Whitlock',
    'Thatcher Bloom', 'Jasper Kent', 'August Pierce', 'Lennox Ward',
    'Bennett Clyde', 'Rhodes Vane', 'Carver Ellison', 'Blake Holloway',
  ],
  unisex: [
    'Ridgeway', 'Summit Row', 'Trailmark', 'Northvale', 'Harbor & Pine',
  ],
};

// ---------------------------------------------------------------------------
// Denylist — real fashion houses (case-insensitive word boundary check)
// ---------------------------------------------------------------------------

export const BRAND_DENYLIST = /\b(Chanel|Gucci|Prada|Celine|Dior|Herm[eè]s|Vivienne|Laurent|Victoria|Ralph|Calvin|Tommy|Coach|Kate\s*Spade|Michael\s*Kors|Burberry|Fendi|Valentino|Versace|Balenciaga|Loewe|Zara|Mango)\b/i;

/**
 * Returns true if a name matches a denied fashion house.
 */
export function isDenied(name) {
  return BRAND_DENYLIST.test(name);
}

// ---------------------------------------------------------------------------
// pickBrand
// ---------------------------------------------------------------------------

/**
 * Pick a random brand name matching gender/department, avoiding recent repeats.
 *
 * Lookup order:
 * 1. (gender, department)
 * 2. (gender, '')
 * 3. ('unisex', '')
 * 4. built-in defaults for the gender
 *
 * @param {Object} db - better-sqlite3 instance
 * @param {Object} opts
 * @param {string} opts.storeSlug
 * @param {string} opts.gender - 'women' | 'men' | 'unisex'
 * @param {string} [opts.department] - 'shoes' | 'bags' | 'clothing' | 'accessories' | ''
 * @returns {string} brand name
 */
export function pickBrand(db, { storeSlug, gender, department = '' }) {
  const normalGender = (gender || 'unisex').toLowerCase();

  // Try pool lookups in order
  const pool = findPool(db, storeSlug, normalGender, department);

  if (!pool.length) {
    // Fall back to built-in defaults
    const defaults = DEFAULT_BRANDS[normalGender] || DEFAULT_BRANDS.unisex;
    return defaults[randomInt(defaults.length)];
  }

  // Load recent names (last 5) for this store+gender
  const recent = loadRecent(db, storeSlug, normalGender);
  const recentSet = new Set(recent.map((n) => n.toLowerCase()));

  // Filter out recent names
  const candidates = pool.filter((n) => !recentSet.has(n.toLowerCase()));
  const pickFrom = candidates.length ? candidates : pool;

  const chosen = pickFrom[randomInt(pickFrom.length)];

  // Update recent list
  updateRecent(db, storeSlug, normalGender, chosen);

  return chosen;
}

// ---------------------------------------------------------------------------
// Pool lookup helpers
// ---------------------------------------------------------------------------

function findPool(db, storeSlug, gender, department) {
  const lookups = [
    [gender, department],
    [gender, ''],
    ['unisex', ''],
  ];

  for (const [g, d] of lookups) {
    try {
      const row = db.prepare(
        'SELECT names_json FROM brand_pools WHERE store_slug = ? AND gender = ? AND department = ?',
      ).get(storeSlug, g, d);
      if (row) {
        const names = JSON.parse(row.names_json || '[]');
        if (names.length) return names;
      }
    } catch { /* table might not exist in tests */ }
  }

  // Built-in defaults
  return DEFAULT_BRANDS[gender] || DEFAULT_BRANDS.unisex;
}

function loadRecent(db, storeSlug, gender) {
  try {
    // Check all matching pools for this store+gender, pick the broadest recent list
    const rows = db.prepare(
      'SELECT recent_json FROM brand_pools WHERE store_slug = ? AND gender = ?',
    ).all(storeSlug, gender);
    for (const row of rows) {
      const recent = JSON.parse(row.recent_json || '[]');
      if (recent.length) return recent;
    }
  } catch { /* ok */ }
  return [];
}

function updateRecent(db, storeSlug, gender, chosen) {
  try {
    // Update recent on the most specific pool that exists
    const row = db.prepare(
      'SELECT rowid, recent_json FROM brand_pools WHERE store_slug = ? AND gender = ? ORDER BY department DESC LIMIT 1',
    ).get(storeSlug, gender);
    if (row) {
      const recent = JSON.parse(row.recent_json || '[]');
      recent.unshift(chosen);
      const trimmed = recent.slice(0, 5);
      db.prepare('UPDATE brand_pools SET recent_json = ? WHERE rowid = ?')
        .run(JSON.stringify(trimmed), row.rowid);
    }
  } catch { /* ok */ }
}

// ---------------------------------------------------------------------------
// Exports for testing
// ---------------------------------------------------------------------------

export const _test = { DEFAULT_BRANDS, BRAND_DENYLIST, isDenied, findPool };
