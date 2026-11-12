import { classifyListing } from './signals.js';
import { displayImageUrl } from './repo.js';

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
  db.prepare('UPDATE spy_stores SET folder_id = ?, folder_manual = 1 WHERE id = ?').run(folderId || null, storeId);
  return { id: storeId, folder_id: folderId || null, folder_manual: true };
}

function kindOf(text) {
  const hay = String(text || '');
  if (/\b(shoe|shoes|boot|boots|loafer|sneaker|sandal|heel|heels|trainer)\b/i.test(hay)) return 'Shoes';
  if (/\b(bag|bags|tote|clutch|purse)\b/i.test(hay)) return 'Bags';
  if (/\b(pant|pants|trouser|trousers|skirt|short|shorts|jean|jeans)\b/i.test(hay)) return 'Bottoms';
  return 'Clothing';
}

function folderIdFor(db, name, parentId) {
  const current = db.prepare('SELECT id FROM spy_folders WHERE name = ? AND ifnull(parent_id, 0) = ifnull(?, 0)').get(name, parentId);
  if (current) return current.id;
  return createFolder(db, { name, parent_id: parentId }).id;
}

function dominantPath(store, products) {
  const counts = new Map();
  for (const product of products) {
    let tags = [];
    try { tags = JSON.parse(product.tags_json || '[]'); } catch { tags = []; }
    const listing = classifyListing({
      title: product.title,
      productType: product.product_type,
      tags,
      storeCategory: store.category,
    });
    if (listing.department === 'misc') continue;
    const parent = listing.department === 'home' ? 'Home' : listing.department === 'men' ? 'Men' : 'Women';
    const child = parent === 'Home' ? '' : kindOf(`${product.title} ${product.product_type}`);
    const key = child ? `${parent}/${child}` : parent;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  if (!counts.size) return null;
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0].split('/');
}

export function assignAutoFolders(db) {
  const stores = rows(db, `SELECT id, category, cohort FROM spy_stores WHERE cohort != 'own' AND ifnull(folder_manual, 0) = 0`);
  const products = rows(db, `SELECT store_id, title, product_type, tags_json FROM spy_products WHERE status != 'skipped'`);
  const byStore = new Map();
  for (const product of products) {
    const list = byStore.get(product.store_id) || [];
    list.push(product);
    byStore.set(product.store_id, list);
  }
  for (const store of stores) {
    const path = dominantPath(store, byStore.get(store.id) || []);
    if (!path) {
      db.prepare('UPDATE spy_stores SET folder_id = NULL WHERE id = ?').run(store.id);
      continue;
    }
    const parent = folderIdFor(db, path[0], null);
    const folderId = path[1] ? folderIdFor(db, path[1], parent) : parent;
    db.prepare('UPDATE spy_stores SET folder_id = ? WHERE id = ?').run(folderId, store.id);
  }
}

export function spyHome(db) {
  assignAutoFolders(db);
  const folders = listFolders(db);
  const stores = rows(db, 'SELECT id, domain, name, cohort, market, category, health, folder_id, last_fetch_at FROM spy_stores ORDER BY name COLLATE NOCASE');
  const counts = rows(db, `SELECT store_id, COUNT(*) AS n FROM spy_products WHERE status != 'skipped' GROUP BY store_id`);
  const week = new Date();
  week.setUTCDate(week.getUTCDate() - 7);
  const fresh = rows(
    db,
    `SELECT p.store_id, COUNT(*) AS n
     FROM spy_products p
     JOIN spy_stores s ON s.id = p.store_id
     WHERE s.catalog_fetches >= 2
       AND p.first_seen_at > IFNULL(s.baseline_at, '')
       AND p.first_seen_at >= ?
     GROUP BY p.store_id`,
    week.toISOString(),
  );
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
  const images = rows(db, `SELECT store_id, image_url FROM spy_products WHERE image_url != '' AND status != 'skipped' ORDER BY first_seen_at DESC`);
  const previews = new Map();
  for (const row of images) {
    const list = previews.get(row.store_id) || [];
    const url = displayImageUrl(row.image_url);
    if (list.length >= 4 || list.includes(url)) continue;
    list.push(url);
    previews.set(row.store_id, list);
  }
  const tiles = stores.map((store) => ({
    ...store,
    product_count: countOf.get(store.id) || 0,
    new_week: freshOf.get(store.id) || 0,
    images: previews.get(store.id) || [],
    suggested_category: (topDept.get(store.id)?.class_department || 'misc').toUpperCase(),
  }));
  const folderTiles = folders.map((folder) => {
    const members = tiles.filter((store) => store.folder_id === folder.id || folders.some((child) => child.parent_id === folder.id && child.id === store.folder_id));
    const pics = [];
    for (const store of members) {
      for (const url of store.images) {
        if (pics.length < 4) pics.push(url);
      }
    }
    return {
      ...folder,
      images: pics,
      store_count: members.length,
      product_count: members.reduce((sum, store) => sum + store.product_count, 0),
      new_week: members.reduce((sum, store) => sum + store.new_week, 0),
    };
  });
  return { folders: folderTiles, stores: tiles };
}

export function listSpyForBot(db) {
  const home = spyHome(db);
  const byId = new Map(home.folders.map((folder) => [folder.id, folder]));
  function folderPath(folderId) {
    const names = [];
    let current = byId.get(folderId);
    const seen = new Set();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      names.unshift(current.name);
      current = current.parent_id ? byId.get(current.parent_id) : null;
    }
    return names.join(' / ');
  }
  return home.stores.filter((store) => store.cohort !== 'own').map((store) => ({
    id: store.id,
    domain: store.domain,
    name: store.name,
    market: store.market,
    product_count: store.product_count,
    new_this_week: store.new_week,
    folder_path: folderPath(store.folder_id),
    last_crawl: store.last_fetch_at || null,
    crawl_status: store.last_fetch_at ? (store.health || 'ok') : 'not_crawled',
  }));
}
