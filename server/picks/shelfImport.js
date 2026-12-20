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

async function importOne(db, row, { fetchImpl, enqueue, mock }) {
  let pickTags = [];
  try { pickTags = JSON.parse(row.tags_json || '[]'); } catch { pickTags = []; }
  if (row.source === 'spy') {
    const { params, warnings } = await buildSpyV2Import(db, row.source_id, row.store_slug, {
      fetchImpl,
      tags: pickTags.filter((t) => t !== '1688 FIND'),
    });
    const result = createImportGroup(db, params);
    setSpyProductStatus(db, row.source_id, 'approved');
    flagWarnings(db, result.jobs, warnings);
    const job = result.jobs[0];
    if (!job) throw new Error('Import group returned no job.');
    if (!job.deduped) enqueue(db, job.id, { mock });
    return job.id;
  }
  if (row.source === 'find') {
    if (!row.product_url) throw new Error('Find has no 1688 link.');
    const { jobs } = enqueueIntake(db, {
      url: row.product_url,
      source: 'finds',
      store_slug: row.store_slug,
      scraped: {
        title: row.title,
        price: row.cost_cny,
        currency: 'CNY',
        images: row.image_url ? [row.image_url] : [],
      },
    }, { kind: 'desk', id: 'shelf' });
    const jobId = jobs?.[0]?.id;
    if (!jobId) throw new Error('No job created.');
    try { db.prepare(`UPDATE spy_finds SET status = 'imported', updated_at = ? WHERE id = ?`).run(new Date().toISOString(), row.source_id); } catch { /* non-critical */ }
    return jobId;
  }
  throw new Error(`Unknown pick source "${row.source}".`);
}

/**
 * Import shelf picks. Returns
 *   { accepted: [{ id, job_id, idempotent }], results: [{ id, job_id, error }],
 *     failed, heldBack?, capMessage?, at }
 * Throws CAP_REACHED (409) when every pick was held back by the daily cap.
 */
export async function importShelfPicks(db, ids, {
  now = new Date(), fetchImpl, enqueue = enqueueImportJob, mock = process.env.IMPORT_V2_MOCK === '1',
} = {}) {
  const stamp = now.toISOString();
  const todayVan = todayVancouver(now);
  const dayStartUtc = `${todayVan}T08:00:00.000Z`;
  const dayEndUtc = new Date(new Date(dayStartUtc).getTime() + 86400000).toISOString().slice(0, 19) + '.000Z';
  const shops = listStores(db);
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
    const info = capFor(row.store_slug);
    if (info.used >= info.cap) {
      heldBack.push(row.id);
      if (!firstCapHit) firstCapHit = info;
      continue;
    }
    info.used++; // reserve; released if the import fails
    work.push({ row, info });
  }

  let next = 0;
  async function runner() {
    while (next < work.length) {
      const { row, info } = work[next++];
      try {
        const jobId = await importOne(db, row, { fetchImpl, enqueue, mock });
        db.prepare(
          `INSERT INTO pick_skips (store_slug, family_key, source, source_id, skipped_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(store_slug, family_key) DO UPDATE SET skipped_at = excluded.skipped_at`,
        ).run(row.store_slug, row.family_key, row.source, row.source_id, stamp);
        db.prepare(`UPDATE pick_items SET status = 'accepted', job_id = ?, accepted_at = ? WHERE id = ?`).run(jobId, stamp, row.id);
        accepted.push({ id: row.id, job_id: jobId, candidate_id: '', idempotent: false });
        results.push({ id: row.id, job_id: jobId, error: '' });
      } catch (err) {
        info.used--;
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
