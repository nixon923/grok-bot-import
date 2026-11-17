/**
 * Import v2 API routes.
 * Mounted on the api and bot routers in server/app.js.
 */
import { Router } from 'express';
import { createImportGroup, processV2Job, listV2Jobs, laneCountsV2 } from './pipeline.js';

export function createImportV2Router(db) {
  const router = Router();

  // ---- Store Rules ----

  router.get('/v2/store-rules', (_req, res) => {
    const rows = db.prepare('SELECT * FROM store_rules ORDER BY store_slug').all();
    res.json({ rules: rows.map((r) => ({ ...r })) });
  });

  router.get('/v2/store-rules/:slug', (req, res) => {
    const row = db.prepare('SELECT * FROM store_rules WHERE store_slug = ?').get(req.params.slug);
    if (!row) return res.status(404).json({ error: 'Store rules not found' });
    res.json({ rules: { ...row } });
  });

  router.patch('/v2/store-rules/:slug', (req, res) => {
    const { slug } = req.params;
    const existing = db.prepare('SELECT * FROM store_rules WHERE store_slug = ?').get(slug);
    if (!existing) return res.status(404).json({ error: 'Store rules not found' });

    const allowed = [
      'language', 'size_system', 'size_option_label', 'color_option_label',
      'default_aspect', 'ready_threshold', 'picks_per_week', 'lifestyle_count',
      'return_note', 'extra_json',
    ];
    const sets = [];
    const params = [];
    for (const key of allowed) {
      if (req.body[key] !== undefined) {
        sets.push(`${key} = ?`);
        params.push(key === 'ready_threshold' ? Number(req.body[key])
          : key === 'picks_per_week' || key === 'lifestyle_count' ? Math.round(Number(req.body[key]))
          : String(req.body[key]));
      }
    }
    if (!sets.length) return res.json({ rules: { ...existing } });

    sets.push('updated_at = ?');
    params.push(new Date().toISOString());
    params.push(slug);

    db.prepare(`UPDATE store_rules SET ${sets.join(', ')} WHERE store_slug = ?`).run(...params);
    const updated = db.prepare('SELECT * FROM store_rules WHERE store_slug = ?').get(slug);
    res.json({ rules: { ...updated } });
  });

  // ---- Import v2 pipeline ----

  router.post('/v2/import', (req, res) => {
    try {
      const { url, offer_id, source, stores, settings, scraped } = req.body || {};
      const result = createImportGroup(db, { url, offer_id, source, stores, settings, scraped });

      // Process each non-deduped job (mock mode if IMPORT_V2_MOCK=1)
      const processed = [];
      for (const job of result.jobs) {
        if (job.deduped) {
          processed.push({ ...job, skipped: true });
          continue;
        }
        try {
          const out = processV2Job(db, job.id, { mock: process.env.IMPORT_V2_MOCK === '1' });
          processed.push(out);
        } catch (err) {
          processed.push({ id: job.id, store_slug: job.store_slug, error: err.message });
        }
      }

      res.json({ group_id: result.group_id, jobs: processed });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/v2/imports', (req, res) => {
    const { store, lane, limit, offset } = req.query;
    const jobs = listV2Jobs(db, {
      store: store || undefined,
      lane: lane || undefined,
      limit: limit ? Number(limit) : 50,
      offset: offset ? Number(offset) : 0,
    });
    res.json({ jobs });
  });

  router.get('/v2/imports/counts', (req, res) => {
    const counts = laneCountsV2(db, req.query.store || undefined);
    res.json({ counts });
  });

  // ---- Review / Approve ----

  router.post('/v2/review/approve', (req, res) => {
    const { ids } = req.body || {};
    if (!Array.isArray(ids) || !ids.length) {
      return res.status(400).json({ error: 'ids array required' });
    }

    const stamp = new Date().toISOString();
    let approved = 0;
    for (const id of ids) {
      const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(id);
      if (!job || job.stage === 'done') continue;
      db.prepare(`
        UPDATE intake_jobs SET lane = 'done', stage = 'done', updated_at = ? WHERE id = ?
      `).run(stamp, id);
      approved++;
    }

    res.json({ approved });
  });

  return router;
}
