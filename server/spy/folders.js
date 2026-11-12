function rows(db, sql, ...params) {
  return db.prepare(sql).all(...params);
}

function nowIso() {
  return new Date().toISOString();
}

export function listFolders(db) {
  return rows(db, 'SELECT * FROM spy_folders ORDER BY name COLLATE NOCASE');
}

export function createFolder(db, { name, parent_id = null }) {
  const label = String(name || '').trim().slice(0, 80);
  if (!label) throw new Error('Folder name is required.');
  const info = db.prepare('INSERT INTO spy_folders (name, parent_id, created_at) VALUES (?, ?, ?)').run(label, parent_id || null, nowIso());
  return { id: Number(info.lastInsertRowid), name: label, parent_id: parent_id || null };
}

export function renameFolder(db, id, { name, parent_id }) {
  const current = db.prepare('SELECT * FROM spy_folders WHERE id = ?').get(id);
  if (!current) throw new Error('Folder not found.');
  const label = name == null ? current.name : String(name).trim().slice(0, 80);
  if (!label) throw new Error('Folder name is required.');
  const parent = parent_id === undefined ? current.parent_id : (parent_id || null);
  db.prepare('UPDATE spy_folders SET name = ?, parent_id = ? WHERE id = ?').run(label, parent, id);
  return { id, name: label, parent_id: parent };
}

export function moveStoreFolder(db, storeId, folderId) {
  const store = db.prepare('SELECT id FROM spy_stores WHERE id = ?').get(storeId);
  if (!store) throw new Error('Spy store not found.');
  if (folderId) {
    const folder = db.prepare('SELECT id FROM spy_folders WHERE id = ?').get(folderId);
    if (!folder) throw new Error('Folder not found.');
  }
  db.prepare('UPDATE spy_stores SET folder_id = ? WHERE id = ?').run(folderId || null, storeId);
  return { id: storeId, folder_id: folderId || null };
}

export function spyHome(db) {
  const folders = listFolders(db);
  const stores = rows(db, 'SELECT id, domain, name, cohort, market, category, health, folder_id, last_fetch_at FROM spy_stores ORDER BY name COLLATE NOCASE');
  const counts = rows(db, `SELECT store_id, COUNT(*) AS n FROM spy_products WHERE status != 'skipped' GROUP BY store_id`);
  const week = new Date();
  week.setUTCDate(week.getUTCDate() - 7);
  const fresh = rows(db, `SELECT store_id, COUNT(*) AS n FROM spy_products WHERE first_seen_at >= ? GROUP BY store_id`, week.toISOString());
  const dominant = rows(
    db,
    `SELECT store_id, class_department, COUNT(*) AS n FROM spy_products GROUP BY store_id, class_department`,
  );
  const countOf = new Map(counts.map((row) => [row.store_id, row.n]));
  const freshOf = new Map(fresh.map((row) => [row.store_id, row.n]));
  const topDept = new Map();
  for (const row of dominant) {
    const current = topDept.get(row.store_id);
    if (!current || row.n > current.n) topDept.set(row.store_id, row);
  }
  const tiles = stores.map((store) => ({
    ...store,
    product_count: countOf.get(store.id) || 0,
    new_week: freshOf.get(store.id) || 0,
    suggested_category: (topDept.get(store.id)?.class_department || 'misc').toUpperCase(),
    favicon: `https://www.google.com/s2/favicons?domain=${store.domain}&sz=64`,
  }));
  return { folders, stores: tiles };
}
