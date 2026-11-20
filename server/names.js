import { matchBrandContext } from './brandProfiles.js';

export function poolForPath(brand, categoryPath) {
  const path = String(categoryPath || '').trim().toUpperCase();
  const gender = path.startsWith('WOMEN') ? 'women' : path.startsWith('MEN') ? 'men' : '';
  const segment = path.split('>')[1] || '';
  const kind = segment.includes('SHOE')
    ? 'shoes'
    : segment.includes('BOTTOM')
      ? 'bottoms'
      : segment.includes('BAG')
        ? 'bags'
        : segment.includes('CLOTHING')
          ? 'clothing'
          : '';
  const contexts = (brand?.contexts || []).filter((ctx) => (ctx.brandNames || []).length);
  const audienceOf = (ctx) => String(ctx.contextKey || '').toLowerCase().split(':').filter(Boolean)[0] || '';
  const categoryOf = (ctx) => String(ctx.contextKey || '').toLowerCase().split(':').filter(Boolean)[1] || '';
  let matched = contexts;
  if (gender) {
    const gendered = contexts.filter((ctx) => audienceOf(ctx) === gender);
    if (gendered.length) matched = gendered;
  }
  if (kind === 'shoes') {
    const shoes = matched.filter((ctx) => categoryOf(ctx) === 'shoes' || /shoe/.test(String(ctx.contextKey || '').toLowerCase()));
    if (shoes.length) matched = shoes;
  } else if (kind && gender) {
    const rest = matched.filter((ctx) => categoryOf(ctx) !== 'shoes' && !/shoe/.test(String(ctx.contextKey || '').toLowerCase()));
    if (rest.length) matched = rest;
  }
  const names = [];
  for (const ctx of matched) {
    for (const name of ctx.brandNames || []) {
      const trimmed = String(name).trim();
      if (trimmed && !names.includes(trimmed)) names.push(trimmed);
    }
  }
  if (!names.length) {
    for (const name of brand?.names || []) {
      const trimmed = String(name).trim();
      if (trimmed && !names.includes(trimmed)) names.push(trimmed);
    }
  }
  return {
    names,
    contextKey: matched.length === 1 ? (matched[0].contextKey || '') : '',
    gender,
    kind,
  };
}

export function resolveNamePool(brand, candidate) {
  const path = String(candidate?.category_path || '').trim();
  if (path) return poolForPath(brand, path);
  const matched = matchBrandContext(brand, candidate);
  const names = (matched.brandNames || []).map((name) => String(name).trim()).filter(Boolean);
  return {
    names: names.length ? names : (brand?.names || []).map((name) => String(name).trim()).filter(Boolean),
    contextKey: matched.contextKey || '',
    gender: '',
    kind: '',
  };
}

// Picks from the pool. With two or more names, the previous name for that shop is left out.
export function pickRandomName(names, { lastName = '', random = Math.random } = {}) {
  const pool = [];
  for (const name of names || []) {
    const trimmed = String(name).trim();
    if (trimmed && !pool.includes(trimmed)) pool.push(trimmed);
  }
  if (!pool.length) return '';
  if (pool.length === 1) return pool[0];
  const previous = String(lastName || '').trim();
  const eligible = previous ? pool.filter((name) => name !== previous) : pool;
  const use = eligible.length ? eligible : pool;
  let roll = Number(random());
  if (!Number.isFinite(roll) || roll < 0) roll = 0;
  if (roll >= 1) roll = 0.999999;
  const index = Math.min(use.length - 1, Math.floor(roll * use.length));
  return use[index];
}
