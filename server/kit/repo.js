// Store Kit data access: brands and pages.
import { randomBytes } from 'node:crypto';
import { cleanCountries } from './countries.js';
import { cleanFacts } from './facts.js';
import { ensureKitSchema } from './schema.js';

export const iso = () => new Date().toISOString();
export const newId = (prefix) => `${prefix}_${randomBytes(6).toString('hex')}`;

function parse(text, fallback) {
  try { return JSON.parse(text); } catch { return fallback; }
}

function hydrate(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    countries: cleanCountries(parse(row.countries, ['US'])),
    store_slug: row.store_slug || '',
    facts: cleanFacts(parse(row.facts_json, {})),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function listBrands(db) {
  ensureKitSchema(db);
  return db.prepare('SELECT * FROM kit_brands ORDER BY updated_at DESC').all().map(hydrate);
}

export function getBrand(db, id) {
  ensureKitSchema(db);
  return hydrate(db.prepare('SELECT * FROM kit_brands WHERE id = ?').get(String(id || '')));
}

export function requireBrand(db, id) {
  const brand = getBrand(db, id);
  if (!brand) {
    const error = new Error('Brand not found.');
    error.status = 404;
    throw error;
  }
  return brand;
}

export function createBrand(db, { name, countries, store_slug = '', facts = {} }) {
  ensureKitSchema(db);
  const clean = String(name || '').trim().slice(0, 80);
  if (!clean) throw new Error('Brand name is required.');
  const id = newId('kb');
  const stamp = iso();
  db.prepare(`INSERT INTO kit_brands (id, name, countries, store_slug, facts_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, clean, JSON.stringify(cleanCountries(countries)), String(store_slug || '').slice(0, 80), JSON.stringify(cleanFacts(facts)), stamp, stamp);
  return getBrand(db, id);
}

export function updateBrand(db, id, patch = {}) {
  const brand = requireBrand(db, id);
  const name = patch.name !== undefined ? String(patch.name).trim().slice(0, 80) || brand.name : brand.name;
  const countries = patch.countries !== undefined ? cleanCountries(patch.countries) : brand.countries;
  const store = patch.store_slug !== undefined ? String(patch.store_slug || '').slice(0, 80) : brand.store_slug;
  const facts = patch.facts ? cleanFacts(patch.facts, brand.facts) : brand.facts;
  db.prepare('UPDATE kit_brands SET name = ?, countries = ?, store_slug = ?, facts_json = ?, updated_at = ? WHERE id = ?')
    .run(name, JSON.stringify(countries), store, JSON.stringify(facts), iso(), brand.id);
  return getBrand(db, brand.id);
}

export function deleteBrand(db, id) {
  const brand = requireBrand(db, id);
  db.exec('BEGIN');
  try {
    for (const table of ['kit_docs', 'kit_tasks', 'kit_images']) db.prepare(`DELETE FROM ${table} WHERE brand_id = ?`).run(brand.id);
    db.prepare('DELETE FROM kit_brands WHERE id = ?').run(brand.id);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function listDocs(db, brandId) {
  ensureKitSchema(db);
  return db.prepare('SELECT * FROM kit_docs WHERE brand_id = ?').all(brandId).map((r) => ({
    key: r.key,
    html: r.html,
    status: r.status,
    source: r.source,
    task_id: r.task_id,
    error: r.error,
    params: parse(r.params_json, {}),
    updated_at: r.updated_at,
  }));
}

export function getDoc(db, brandId, key) {
  return listDocs(db, brandId).find((d) => d.key === key) || null;
}

export function upsertDoc(db, brandId, key, fields) {
  ensureKitSchema(db);
  const prev = getDoc(db, brandId, key) || { html: '', status: 'empty', source: '', task_id: '', error: '', params: {} };
  const next = { ...prev, ...fields };
  db.prepare(`INSERT INTO kit_docs (brand_id, key, html, status, source, task_id, error, params_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(brand_id, key) DO UPDATE SET html = excluded.html, status = excluded.status, source = excluded.source,
      task_id = excluded.task_id, error = excluded.error, params_json = excluded.params_json, updated_at = excluded.updated_at`)
    .run(brandId, key, String(next.html || ''), next.status, next.source || '', next.task_id || '', String(next.error || '').slice(0, 500), JSON.stringify(next.params || {}), iso());
  return getDoc(db, brandId, key);
}
