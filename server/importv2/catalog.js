/**
 * Import v2 — Supplier catalog and triage.
 *
 * "Scan suppliers" posts batches of offers to POST /api/v2/catalog.
 * Triage: batch 50 titles per call, classify department + season + fit_score.
 * AI Picks distribution: top picks_per_week per store, in-season first.
 */
import { randomBytes } from 'node:crypto';

function now() {
  return new Date().toISOString();
}

/**
 * Upsert supplier offers from a scan batch.
 * Already-imported offer IDs (found in intake_jobs by url_key) are marked 'imported'.
 *
 * @param {Object} db
 * @param {Object[]} offers — [{ offer_id, supplier_url, title, title_en, image_url, price_cny, sold }]
 * @returns {{ inserted: number, updated: number, imported: number }}
 */
export function upsertOffers(db, offers) {
  let inserted = 0;
  let updated = 0;
  let imported = 0;
  const stamp = now();

  const upsert = db.prepare(`
    INSERT INTO supplier_offers (offer_id, supplier_url, title, title_en, image_url, price_cny, sold, first_seen, last_seen, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new')
    ON CONFLICT(offer_id) DO UPDATE SET
      title = excluded.title,
      title_en = CASE WHEN excluded.title_en != '' THEN excluded.title_en ELSE supplier_offers.title_en END,
      image_url = excluded.image_url,
      price_cny = excluded.price_cny,
      sold = excluded.sold,
      last_seen = excluded.last_seen
  `);

  for (const offer of offers) {
    const existing = db.prepare('SELECT offer_id FROM supplier_offers WHERE offer_id = ?').get(offer.offer_id);

    upsert.run(
      offer.offer_id,
      offer.supplier_url || '',
      offer.title || '',
      offer.title_en || '',
      offer.image_url || '',
      Number(offer.price_cny) || 0,
      Number(offer.sold) || 0,
      stamp,
      stamp,
    );

    if (existing) updated++;
    else inserted++;

    // Check if already imported
    const urlKey = `offer:${offer.offer_id}`;
    const job = db.prepare('SELECT id FROM intake_jobs WHERE url_key = ? LIMIT 1').get(urlKey);
    if (job) {
      db.prepare("UPDATE supplier_offers SET status = 'imported' WHERE offer_id = ?").run(offer.offer_id);
      imported++;
    }
  }

  return { inserted, updated, imported };
}

/**
 * Mock triage: classify 50 offers by department, season, fit_score.
 * In production this calls Flash-Lite. Here we assign based on simple keyword matching.
 *
 * @param {Object} db
 * @param {Object[]} offers — [{ offer_id, title, title_en }]
 * @param {Object[]} stores — [{ slug, name, ... }] with store_rules
 * @returns {Object[]} — [{ offer_id, department, season, scores: { store_slug: fit_score } }]
 */
export function triageOffers(offers, stores) {
  const seasons = ['spring', 'summer', 'fall', 'winter'];
  const currentSeason = seasons[Math.floor((new Date().getMonth()) / 3)];

  return offers.map((offer) => {
    const title = (offer.title_en || offer.title || '').toLowerCase();

    // Simple keyword-based department
    let department = 'general';
    if (/dress|skirt|blouse|top/i.test(title)) department = 'women';
    else if (/shirt|jacket|pants|shorts/i.test(title)) department = 'men';
    else if (/shoe|boot|sandal|sneaker|loafer/i.test(title)) department = 'shoes';
    else if (/bag|tote|clutch|wallet|purse/i.test(title)) department = 'bags';
    else if (/ring|necklace|bracelet|earring/i.test(title)) department = 'jewelry';
    else if (/home|decor|candle|pillow/i.test(title)) department = 'home';

    // Season from keywords
    let season = currentSeason;
    if (/summer|beach|swim/i.test(title)) season = 'summer';
    else if (/winter|coat|sweater|fleece/i.test(title)) season = 'winter';
    else if (/spring|floral|light/i.test(title)) season = 'spring';
    else if (/fall|autumn|corduroy/i.test(title)) season = 'fall';

    // Fit scores per store (mock: 0.3-0.9 range)
    const scores = {};
    for (const store of stores) {
      // Higher score for in-season, popular items
      const base = 0.4 + Math.random() * 0.4;
      const seasonBonus = season === currentSeason ? 0.1 : 0;
      const soldBonus = (offer.sold || 0) > 100 ? 0.1 : 0;
      scores[store.slug] = Math.min(1, Math.round((base + seasonBonus + soldBonus) * 100) / 100);
    }

    return { offer_id: offer.offer_id, department, season, scores };
  });
}

/**
 * Distribute top picks to AI Picks (supplier_offers → queued status).
 * Per store, take the top picks_per_week by fit_score, in-season first.
 *
 * @param {Object} db
 * @param {Object[]} triaged — from triageOffers
 * @param {Object} storeRules — { store_slug: { picks_per_week, ... } }
 * @returns {{ distributed: { [store_slug]: number } }}
 */
export function distributePicksFromTriage(db, triaged, storeRules) {
  const distributed = {};
  const stamp = now();
  const currentSeason = ['spring', 'summer', 'fall', 'winter'][Math.floor((new Date().getMonth()) / 3)];

  for (const [storeSlug, rules] of Object.entries(storeRules)) {
    const target = rules.picks_per_week || 20;

    // Sort: in-season first, then by fit_score descending
    const ranked = triaged
      .filter((t) => t.scores[storeSlug] !== undefined)
      .sort((a, b) => {
        const aInSeason = a.season === currentSeason ? 1 : 0;
        const bInSeason = b.season === currentSeason ? 1 : 0;
        if (aInSeason !== bInSeason) return bInSeason - aInSeason;
        return (b.scores[storeSlug] || 0) - (a.scores[storeSlug] || 0);
      })
      .slice(0, target);

    let count = 0;
    for (const pick of ranked) {
      // Only pick offers that are still 'new'
      const offer = db.prepare("SELECT status FROM supplier_offers WHERE offer_id = ? AND status = 'new'").get(pick.offer_id);
      if (!offer) continue;

      db.prepare("UPDATE supplier_offers SET status = 'queued', department = ?, season = ? WHERE offer_id = ?")
        .run(pick.department, pick.season, pick.offer_id);
      count++;
    }

    distributed[storeSlug] = count;
  }

  return { distributed };
}

/**
 * List supplier offers with optional filters.
 */
export function listSupplierOffers(db, { status, limit = 50, offset = 0 } = {}) {
  const where = [];
  const params = [];
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  params.push(limit, offset);
  return db.prepare(`SELECT * FROM supplier_offers ${whereClause} ORDER BY last_seen DESC LIMIT ? OFFSET ?`).all(...params);
}

/**
 * Count supplier offers by status.
 */
export function offerCounts(db) {
  const rows = db.prepare('SELECT status, COUNT(*) as count FROM supplier_offers GROUP BY status').all();
  const counts = { new: 0, queued: 0, imported: 0, skipped: 0 };
  for (const row of rows) {
    counts[row.status] = row.count;
  }
  return counts;
}
