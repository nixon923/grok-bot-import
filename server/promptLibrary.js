import { randomBytes } from 'node:crypto';
import { IMAGE_LIBRARY_SEED } from './imageLibrarySeed.js';

export const ASPECT_RATIOS = ['1:1', '4:5', '3:4', '9:16', '16:9'];

export const SIZE_PHRASES = {
  '1:1': 'square 1:1',
  '4:5': '4:5 portrait',
  '3:4': '3:4 portrait',
  '9:16': '9:16 vertical',
  '16:9': '16:9 landscape',
};

export function fillSize(text, aspectRatio) {
  const phrase = SIZE_PHRASES[aspectRatio] || (aspectRatio ? String(aspectRatio) : SIZE_PHRASES['1:1']);
  return String(text || '').replaceAll('[SIZE]', phrase);
}

export function resolveFromParts({ category, backgrounds, override, backgroundName, aspectRatio }) {
  if (!category?.base_prompt) {
    return {
      ok: false,
      source: 'missing',
      error: 'No shared prompt for this category yet. Add it on Prompts.',
    };
  }
  const aspect = aspectRatio || '1:1';
  if (override?.mode === 'full' && String(override.full_prompt || '').trim()) {
    return {
      ok: true,
      source: 'brand',
      mode: 'full',
      category_path: category.path,
      prompt: fillSize(override.full_prompt, aspect),
      background: null,
      placeholder: false,
    };
  }
  const brandBackgrounds = override?.mode === 'backgrounds' && Array.isArray(override.backgrounds) && override.backgrounds.length
    ? override.backgrounds
    : null;
  const useBackgrounds = brandBackgrounds || backgrounds || [];
  let body = String(category.base_prompt);
  let chosen = null;
  if (body.includes('[BACKGROUND]')) {
    chosen = useBackgrounds.find((item) => item.name === backgroundName) || useBackgrounds[0] || null;
    body = body.replaceAll('[BACKGROUND]', chosen?.body || '');
  }
  return {
    ok: true,
    source: brandBackgrounds ? 'brand' : 'shared',
    mode: brandBackgrounds ? 'backgrounds' : 'shared',
    category_path: category.path,
    prompt: fillSize(body, aspect),
    background: chosen?.name || null,
    placeholder: Boolean(category.placeholder) && !brandBackgrounds,
  };
}

export function pickOverride(overrides, brandName) {
  const list = overrides || [];
  const named = brandName
    ? list.find((row) => row.brand_name && row.brand_name === brandName)
    : null;
  if (named) return named;
  return list.find((row) => !row.brand_name) || null;
}

function now() {
  return new Date().toISOString();
}

function plain(row) {
  return row ? { ...row } : null;
}

export function seedImageLibrary(db) {
  const stamp = now();
  for (const category of IMAGE_LIBRARY_SEED) {
    db.prepare(
      `INSERT OR IGNORE INTO image_categories (path, label, base_prompt, placeholder, sort_order, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      category.path,
      category.label,
      category.base_prompt,
      category.placeholder ? 1 : 0,
      category.sort_order,
      stamp,
    );
    category.backgrounds.forEach((background, index) => {
      db.prepare(
        `INSERT OR IGNORE INTO image_backgrounds (id, category_path, name, body, sort_order, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(background.id, category.path, background.name, background.body, index, stamp);
    });
  }
}

function hydrateCategory(row, backgrounds) {
  return {
    path: row.path,
    label: row.label,
    base_prompt: row.base_prompt,
    placeholder: Boolean(row.placeholder),
    sort_order: row.sort_order,
    updated_at: row.updated_at,
    backgrounds,
  };
}

function hydrateBackground(row) {
  return {
    id: row.id,
    category_path: row.category_path,
    name: row.name,
    body: row.body,
    sort_order: row.sort_order,
  };
}

export function listLibrary(db) {
  const categories = db.prepare('SELECT * FROM image_categories ORDER BY sort_order, path').all();
  const backgrounds = db.prepare('SELECT * FROM image_backgrounds ORDER BY sort_order, name').all();
  return categories.map((row) => hydrateCategory(
    row,
    backgrounds.filter((item) => item.category_path === row.path).map(hydrateBackground),
  ));
}

export function getLibraryCategory(db, categoryPath) {
  const row = plain(db.prepare('SELECT * FROM image_categories WHERE path = ?').get(categoryPath));
  if (!row) return null;
  const backgrounds = db.prepare(
    'SELECT * FROM image_backgrounds WHERE category_path = ? ORDER BY sort_order, name',
  ).all(categoryPath).map(hydrateBackground);
  return hydrateCategory(row, backgrounds);
}

function hydrateOverride(row) {
  let backgrounds = [];
  try {
    backgrounds = JSON.parse(row.backgrounds_json || '[]');
  } catch {
    backgrounds = [];
  }
  return {
    id: row.id,
    store: row.store_slug,
    brand_name: row.brand_name,
    category_path: row.category_path,
    mode: row.mode,
    backgrounds,
    full_prompt: row.full_prompt,
    updated_at: row.updated_at,
  };
}

export function listOverrides(db, storeSlug, categoryPath = '') {
  const params = [storeSlug];
  let sql = 'SELECT * FROM brand_prompt_overrides WHERE store_slug = ?';
  if (categoryPath) {
    sql += ' AND category_path = ?';
    params.push(categoryPath);
  }
  sql += ' ORDER BY category_path, brand_name';
  return db.prepare(sql).all(...params).map(hydrateOverride);
}

export function resolveForCandidate(db, { storeSlug, brandName, categoryPath, backgroundName, aspectRatio }) {
  const path = String(categoryPath || '').trim();
  if (!path) {
    return { ok: false, source: 'missing', error: 'No category path, so no image prompt was resolved.' };
  }
  const category = getLibraryCategory(db, path);
  if (!category) {
    return { ok: false, source: 'missing', error: `No shared prompt for ${path}. Add it on Prompts.` };
  }
  const override = pickOverride(listOverrides(db, storeSlug, path), brandName);
  return resolveFromParts({
    category,
    backgrounds: category.backgrounds,
    override,
    backgroundName,
    aspectRatio,
  });
}

export function normalizeCategoryPath(input) {
  const parts = String(input || '')
    .split('>')
    .map((part) => part.trim().toUpperCase())
    .filter(Boolean);
  if (parts.length === 1 && (parts[0] === 'HOME' || parts[0] === 'MISC')) {
    return parts[0];
  }
  if (parts.length < 2) throw new Error('Category path must look like WOMEN>CLOTHING.');
  if (parts.some((part) => !/^[A-Z0-9][A-Z0-9-]{0,24}$/.test(part))) {
    throw new Error('Category path must look like WOMEN>CLOTHING.');
  }
  const path = parts.join('>');
  if (path.length > 80) throw new Error('Category path is too long.');
  return path;
}

export function saveLibraryCategory(db, input) {
  const path = normalizeCategoryPath(input.path);
  const label = String(input.label || path).trim().slice(0, 80) || path;
  const base = String(input.base_prompt || '').trim();
  if (!base) throw new Error('The category prompt cannot be empty.');
  if (base.length > 20000) throw new Error('The category prompt is too long.');
  const existing = getLibraryCategory(db, path);
  const placeholder = base.includes('[PLACEHOLDER') ? 1 : (input.placeholder === true ? 1 : 0);
  const stamp = now();
  if (!existing) {
    const orderRow = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS n FROM image_categories').get();
    db.prepare(
      `INSERT INTO image_categories (path, label, base_prompt, placeholder, sort_order, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(path, label, base, placeholder, Number(orderRow.n) + 1, stamp);
  } else {
  if (existing.base_prompt !== base) {
    const vid = `pv_${randomBytes(4).toString('hex')}`;
    db.prepare(
      `INSERT INTO prompt_versions (id, category_path, store_slug, body, created_at)
       VALUES (?, ?, NULL, ?, ?)`,
    ).run(vid, path, existing.base_prompt, stamp);
  }
    db.prepare(
      `UPDATE image_categories SET label = ?, base_prompt = ?, placeholder = ?, updated_at = ? WHERE path = ?`,
    ).run(label, base, placeholder, stamp, path);
  }
  return getLibraryCategory(db, path);
}

export function listPromptVersions(db, categoryPath) {
  const path = normalizeCategoryPath(categoryPath);
  return db.prepare(
    'SELECT * FROM prompt_versions WHERE category_path = ? ORDER BY created_at DESC LIMIT 10',
  ).all(path).map((r) => ({ ...r }));
}

export function saveBackground(db, input) {
  const categoryPath = normalizeCategoryPath(input.category_path);
  if (!getLibraryCategory(db, categoryPath)) throw new Error('Unknown category.');
  const name = String(input.name || '').trim().slice(0, 80);
  const body = String(input.body || '').trim();
  if (!name) throw new Error('Background name is required.');
  if (!body) throw new Error('Background text is required.');
  if (body.length > 20000) throw new Error('Background text is too long.');
  const stamp = now();
  const id = input.id || `bg_${randomBytes(4).toString('hex')}`;
  const existing = db.prepare('SELECT id, category_path FROM image_backgrounds WHERE id = ?').get(id);
  if (existing && existing.category_path !== categoryPath) throw new Error('Background belongs to another category.');
  if (!existing) {
    const orderRow = db.prepare(
      'SELECT COALESCE(MAX(sort_order), -1) AS n FROM image_backgrounds WHERE category_path = ?',
    ).get(categoryPath);
    db.prepare(
      `INSERT INTO image_backgrounds (id, category_path, name, body, sort_order, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, categoryPath, name, body, Number(orderRow.n) + 1, stamp);
  } else {
    db.prepare(
      'UPDATE image_backgrounds SET name = ?, body = ?, updated_at = ? WHERE id = ?',
    ).run(name, body, stamp, id);
  }
  return hydrateBackground(db.prepare('SELECT * FROM image_backgrounds WHERE id = ?').get(id));
}

export function deleteBackground(db, id) {
  const info = db.prepare('DELETE FROM image_backgrounds WHERE id = ?').run(id);
  return info.changes > 0;
}

function cleanOverrideBackgrounds(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 12).map((item) => ({
    name: String(item?.name || '').trim().slice(0, 80),
    body: String(item?.body || '').trim().slice(0, 20000),
  })).filter((item) => item.name && item.body);
}

export function savePromptOverride(db, storeSlug, input) {
  const categoryPath = normalizeCategoryPath(input.category_path);
  if (!getLibraryCategory(db, categoryPath)) throw new Error(`No shared prompt for ${categoryPath}.`);
  const brandName = String(input.brand_name || '').trim().slice(0, 80);
  const mode = String(input.mode || 'none');
  if (mode === 'none' || mode === '') {
    db.prepare(
      'DELETE FROM brand_prompt_overrides WHERE store_slug = ? AND brand_name = ? AND category_path = ?',
    ).run(storeSlug, brandName, categoryPath);
    return null;
  }
  if (mode !== 'full' && mode !== 'backgrounds') {
    throw new Error('Override mode must be backgrounds, full, or none.');
  }
  const full = String(input.full_prompt || '').trim();
  const backgrounds = cleanOverrideBackgrounds(input.backgrounds);
  if (mode === 'full' && !full) throw new Error('A full override needs the prompt text.');
  if (mode === 'full' && full.length > 20000) throw new Error('Override prompt is too long.');
  if (mode === 'backgrounds' && !backgrounds.length) {
    throw new Error('A background override needs at least one named background.');
  }
  const stamp = now();
  const id = `o_${randomBytes(4).toString('hex')}`;
  db.prepare(
    `INSERT INTO brand_prompt_overrides (
      id, store_slug, brand_name, category_path, mode, backgrounds_json, full_prompt, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(store_slug, brand_name, category_path) DO UPDATE SET
      mode = excluded.mode,
      backgrounds_json = excluded.backgrounds_json,
      full_prompt = excluded.full_prompt,
      updated_at = excluded.updated_at`,
  ).run(id, storeSlug, brandName, categoryPath, mode, JSON.stringify(backgrounds), full, stamp);
  return listOverrides(db, storeSlug, categoryPath).find((row) => row.brand_name === brandName) || null;
}
