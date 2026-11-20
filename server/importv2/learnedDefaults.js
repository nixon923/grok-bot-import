/**
 * Store + category lookup for review-card choices.
 * Renames apply on the next import. Shape and hero preference apply at count ≥ 2.
 */

export function learnedCategory(stage1) {
  return String(stage1?.category || stage1?.department || '').toLowerCase();
}

export function recordLearnedDefault(db, { storeSlug = '', category = '', kind, key, value } = {}) {
  if (!db || !kind || key == null || value == null || value === '') return null;
  db.prepare(`
    INSERT INTO learned_defaults (store_slug, category, kind, key, value, count, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, datetime('now'))
    ON CONFLICT(store_slug, category, kind, key)
    DO UPDATE SET value = excluded.value, count = count + 1, updated_at = datetime('now')
  `).run(String(storeSlug || ''), String(category || ''), String(kind), String(key), String(value));
  return db.prepare(
    `SELECT * FROM learned_defaults WHERE store_slug=? AND category=? AND kind=? AND key=?`,
  ).get(String(storeSlug || ''), String(category || ''), String(kind), String(key));
}

export function loadLearnedDefaults(db, storeSlug, category) {
  if (!db) return [];
  try {
    return db.prepare(
      `SELECT kind, key, value, count FROM learned_defaults WHERE store_slug=? AND category=?`,
    ).all(String(storeSlug || ''), String(category || ''));
  } catch {
    return [];
  }
}

/** Rename cleaned colour names. Applies from the first saved choice. */
export function applyLearnedRenames(colours, rows) {
  const renames = {};
  const chips = [];
  const out = (colours || []).map((name) => {
    const hit = (rows || []).find((r) => r.kind === 'variant_rename'
      && String(r.key).toLowerCase() === String(name).toLowerCase());
    if (!hit?.value || hit.value === name) return name;
    renames[name] = hit.value;
    chips.push({ kind: 'variant_rename', from: name, to: hit.value, label: 'learned' });
    return hit.value;
  });
  return { colours: out, renames, chips };
}

/** Hero preference once the same choice has been saved twice. */
export function learnedHeroPreference(rows) {
  const hit = (rows || []).find((r) => r.kind === 'photo_swap' && r.key === 'hero' && Number(r.count) >= 2);
  if (hit && /on_model/i.test(String(hit.value || ''))) return 'on_model';
  return null;
}
