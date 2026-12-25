// R98: AI Picks import = the Spy / 1688 Import v2 path.
// A spy pick goes through buildSpyV2Import → createImportGroup → enqueueImportJob,
// exactly like POST /api/spy/products/:id/import, so it lands in Import v2 Review
// with the same payload (options, variant thumbnails, size chart, competitor
// price) and the shared pipeline writes copy / translates options into the
// destination store language. A 1688 find pick goes through the same finds
// intake path MCP import_items uses. Nothing here publishes.
import { listStores } from '../db.js';
import { buildSpyV2Import } from '../spy/v2Import.js';
import { setSpyProductStatus } from '../spy/repo.js';
import { createImportGroup } from '../importv2/pipeline.js';
import { enqueueImportJob } from '../importv2/jobQueue.js';
import { enqueueIntake } from '../intake/run.js';
import { todayVancouver } from './repo.js';
import { textToSizeTableHtml } from '../importv2/sizeChart.js';

const CONCURRENCY = 3;

function one(db, sql, ...params) {
  const row = db.prepare(sql).get(...params);
  return row ? { ...row } : null;
}

function flagWarnings(db, jobs, warnings) {
  if (!warnings?.length) return;
  for (const job of jobs) {
    if (job.deduped) continue;
    try {
      const flags = JSON.parse(db.prepare('SELECT flags_json FROM intake_jobs WHERE id = ?').get(job.id)?.flags_json || '[]');
      for (const w of warnings) flags.push({ code: `spy_${w.replace(/\s+/g, '_')}`, message: `Spy: ${w}` });
      db.prepare('UPDATE intake_jobs SET flags_json = ? WHERE id = ?').run(JSON.stringify(flags), job.id);
    } catch { /* flags are non-critical */ }
  }
}

/** Per-pick import options from the desk (R107). All optional. */
function cleanOptions(raw = {}) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const cogs = Number(o.cogs);
  return {
    generateImages: o.generate_images === true,
    sizeChartText: textToSizeTableHtml(String(o.size_chart_text || '').trim().slice(0, 20000)) || null,
    supplierUrl: /^https?:\/\//i.test(String(o.supplier_url || '').trim()) ? String(o.supplier_url).trim() : null,
    cogsOverride: Number.isFinite(cogs) && cogs > 0 ? { amount: cogs, currency: 'USD' } : null,
  };
}

/**
 * Import one pick into one or more stores. Spy picks share one import group
 * across stores (same source, same photo edits — like a 1688 multi-store
 * import); each store still gets its own job (currency, language, copy).
 * Returns [{ store, job_id }] for the stores that worked; throws if none did.
 */
async function importOne(db, row, destinations, { fetchImpl, enqueue, mock, options }) {
  let pickTags = [];
  try { pickTags = JSON.parse(row.tags_json || '[]'); } catch { pickTags = []; }
  const done = [];
  const errors = [];
  if (row.source === 'spy') {
    let groupId = null;
    const productCache = new Map(); // one competitor page read for all destinations
    for (const dest of destinations) {
      try {
        const { params, warnings } = await buildSpyV2Import(db, row.source_id, dest, {
          productCache,
          fetchImpl,
          tags: pickTags.filter((t) => t !== '1688 FIND' && t !== 'BEST SELLER' && t !== 'NEW' && t !== 'OUR BEST'),
          generateImages: options.generateImages,
          sizeChartText: options.sizeChartText,
          supplierUrl: options.supplierUrl,
          cogsOverride: options.cogsOverride,
        });
        if (groupId) params.existing_group_id = groupId;
        const result = createImportGroup(db, params);
        if (!groupId) groupId = result.group_id;
        setSpyProductStatus(db, row.source_id, 'approved');
        flagWarnings(db, result.jobs, warnings);
        const job = result.jobs[0];
        if (!job) throw new Error('Import group returned no job.');
        if (!job.deduped) enqueue(db, job.id, { mock });
        done.push({ store: dest, job_id: job.id });
      } catch (err) {
        errors.push(`${dest}: ${String(err?.message || err)}`);
      }
    }
  } else if (row.source === 'find') {
    if (!row.product_url) throw new Error('Find has no 1688 link.');
    for (const dest of destinations) {
      try {
        const { jobs } = enqueueIntake(db, {
          url: row.product_url,
          source: 'finds',
          store_slug: dest,
          scraped: {
            title: row.title,
            price: row.cost_cny,
            currency: 'CNY',
            images: row.image_url ? [row.image_url] : [],
            ...(options.sizeChartText ? { size_chart_paste: options.sizeChartText } : {}),
          },
          ...(options.generateImages ? { generate_images: true } : {}),
        }, { kind: 'desk', id: 'shelf' });
        const jobId = jobs?.[0]?.id;
        if (!jobId) throw new Error('No job created.');
        done.push({ store: dest, job_id: jobId });
      } catch (err) {
        errors.push(`${dest}: ${String(err?.message || err)}`);
      }
    }
    if (done.length) {
      try { db.prepare(`UPDATE spy_finds SET status = 'imported', updated_at = ? WHERE id = ?`).run(new Date().toISOString(), row.source_id); } catch { /* non-critical */ }
    }
  } else {
    throw new Error(`Unknown pick source "${row.source}".`);
  }
  if (!done.length) throw new Error(errors.join(' · ') || 'Import failed.');
  return { done, errors };
}

/**
 * Mark the pick handled on every store it went to. The origin row becomes
 * 'accepted' when its own store was a destination, else 'skipped' (the person
 * sent it elsewhere). Other destination stores get an accepted row (counts
 * toward their daily cap) and a never-return record; any open copy of the same
 * product family on their shelf is closed.
 */
function settle(db, row, done, stamp) {
  const skip = db.prepare(
    `INSERT INTO pick_skips (store_slug, family_key, source, source_id, skipped_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(store_slug, family_key) DO UPDATE SET skipped_at = excluded.skipped_at`,
  );
  const own = done.find((d) => d.store === row.store_slug);
  skip.run(row.store_slug, row.family_key, row.source, row.source_id, stamp);
  if (own) db.prepare(`UPDATE pick_items SET status = 'accepted', job_id = ?, accepted_at = ? WHERE id = ?`).run(own.job_id, stamp, row.id);
  else db.prepare(`UPDATE pick_items SET status = 'skipped', job_id = ? WHERE id = ?`).run(done[0]?.job_id || '', row.id);
  const also = [];
  for (const d of done) {
    if (d.store === row.store_slug) continue;
    skip.run(d.store, row.family_key, row.source, row.source_id, stamp);
    const closed = db.prepare(
      `UPDATE pick_items SET status = 'skipped', job_id = ? WHERE store_slug = ? AND family_key = ? AND status = 'open' AND NOT (week = ? AND source = ? AND source_id = ?)`,
    ).run(d.job_id, d.store, row.family_key, row.week, row.source, row.source_id).changes;
    db.prepare(
      `INSERT INTO pick_items (week, store_slug, source, source_id, family_key, title, image_url, product_url, cost_cny,
         list_price, list_currency, score, reasons_json, season, season_source, department, rank, tags_json, status,
         candidate_id, created_at, job_id, accepted_at, fill_batch, added_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'accepted', '', ?, ?, ?, 'also', 'desk')
       ON CONFLICT(week, store_slug, source, source_id) DO UPDATE SET status = 'accepted', job_id = excluded.job_id, accepted_at = excluded.accepted_at`,
    ).run(
      row.week, d.store, row.source, row.source_id, row.family_key, row.title || '', row.image_url || '', row.product_url || '',
      row.cost_cny, row.list_price || '', row.list_currency || '', row.score || 0, row.reasons_json || '[]', row.season || '',
      row.season_source || '', row.department || '', row.tags_json || '[]', stamp, d.job_id, stamp,
    );
    const mirror = one(db, 'SELECT id FROM pick_items WHERE week = ? AND store_slug = ? AND source = ? AND source_id = ?', row.week, d.store, row.source, row.source_id);
    also.push({ store: d.store, job_id: d.job_id, pick_id: mirror?.id || null, closed });
  }
  return { own: own || null, also };
}

/**
 * Import shelf picks. Returns
 *   { accepted: [{ id, job_id, idempotent }], results: [{ id, job_id, error }],
 *     failed, heldBack?, capMessage?, at }
 * Throws CAP_REACHED (409) when every pick was held back by the daily cap.
 */
export async function importShelfPicks(db, ids, {
  now = new Date(), fetchImpl, enqueue = enqueueImportJob, mock = process.env.IMPORT_V2_MOCK === '1',
  stores = null, options = {},
} = {}) {
  const stamp = now.toISOString();
  const todayVan = todayVancouver(now);
  const dayStartUtc = `${todayVan}T08:00:00.000Z`;
  const dayEndUtc = new Date(new Date(dayStartUtc).getTime() + 86400000).toISOString().slice(0, 19) + '.000Z';
  const shops = listStores(db);
  // R107: stores = destination stores for every pick (null → each pick's own shelf store).
  const chosen = Array.isArray(stores) && stores.length ? [...new Set(stores.map(String))] : null;
  if (chosen) {
    const bad = chosen.filter((slug) => !shops.some((s) => s.slug === slug));
    if (bad.length) throw Object.assign(new Error(`Unknown store: ${bad.join(', ')}`), { status: 400 });
  }
  const caps = new Map();
  const capFor = (slug) => {
    if (!caps.has(slug)) {
      const shop = shops.find((s) => s.slug === slug);
      if (!shop) throw new Error('Unknown shop.');
      const used = one(db,
        `SELECT COUNT(*) AS n FROM pick_items WHERE store_slug = ? AND status = 'accepted' AND accepted_at >= ? AND accepted_at < ?`,
        slug, dayStartUtc, dayEndUtc,
      ).n;
      caps.set(slug, { shop, cap: shop.daily_import_cap ?? 30, used });
    }
    return caps.get(slug);
  };

  const accepted = [];
  const results = [];
  const heldBack = [];
  let firstCapHit = null;
  const work = [];

  for (const id of ids) {
    const row = one(db, 'SELECT * FROM pick_items WHERE id = ?', id);
    if (!row) { results.push({ id, job_id: '', error: 'Pick not found.' }); continue; }
    if (row.status === 'accepted' && (row.job_id || row.candidate_id)) {
      accepted.push({ id: row.id, job_id: row.job_id || '', candidate_id: row.candidate_id || '', idempotent: true });
      results.push({ id: row.id, job_id: row.job_id || '', error: '' });
      continue;
    }
    if (row.status !== 'open' && row.status !== 'accepted') {
      results.push({ id: row.id, job_id: '', error: `Pick is ${row.status}.` });
      continue;
    }
    const wanted = chosen || [row.store_slug];
    const dests = [];
    for (const slug of wanted) {
      const info = capFor(slug);
      if (info.used >= info.cap) { if (!firstCapHit) firstCapHit = info; continue; }
      info.used++; // reserve; released if the import fails
      dests.push(info);
    }
    if (!dests.length) { heldBack.push(row.id); continue; }
    work.push({ row, dests, partial: dests.length < wanted.length });
  }

  let next = 0;
  async function runner() {
    while (next < work.length) {
      const { row, dests, partial } = work[next++];
      try {
        const { done, errors } = await importOne(db, row, dests.map((d) => d.shop.slug), {
          fetchImpl, enqueue, mock, options: cleanOptions(options?.[row.id] ?? options?.[String(row.id)]),
        });
        for (const d of dests) if (!done.some((x) => x.store === d.shop.slug)) d.used--;
        const { own, also } = settle(db, row, done, stamp);
        const jobId = own?.job_id || done[0].job_id;
        const warn = [...errors, ...(partial ? ['daily cap reached for a store'] : [])].join(' · ');
        accepted.push({ id: row.id, job_id: jobId, candidate_id: '', idempotent: false, stores: done.map((d) => d.store), also });
        results.push({ id: row.id, job_id: jobId, error: '', stores: done.map((d) => d.store), ...(warn ? { warning: warn.slice(0, 200) } : {}) });
      } catch (err) {
        for (const d of dests) d.used--;
        results.push({ id: row.id, job_id: '', error: String(err?.message || err).slice(0, 200) });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, work.length) }, runner));

  if (accepted.length === 0 && heldBack.length > 0 && results.length === 0) {
    const { shop, cap } = firstCapHit;
    const err = new Error(`Daily cap reached for ${shop.name} (${cap}/${cap}). Try again tomorrow.`);
    err.code = 'CAP_REACHED';
    err.status = 409;
    throw err;
  }

  const order = new Map(ids.map((id, i) => [Number(id), i]));
  results.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  const out = { accepted, results, failed: results.filter((r) => r.error).length, at: stamp };
  if (heldBack.length) {
    const { shop, cap, used } = firstCapHit;
    out.heldBack = heldBack;
    out.capMessage = `${heldBack.length} item(s) held back — daily cap reached for ${shop.name} (${used}/${cap}). Try again tomorrow.`;
  }
  return out;
}
