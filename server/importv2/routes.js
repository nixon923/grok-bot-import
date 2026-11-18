/**
 * Import v2 API routes.
 * Mounted on the api and bot routers in server/app.js.
 */
import { Router } from 'express';
import { createImportGroup, processV2Job, listV2Jobs, laneCountsV2 } from './pipeline.js';
import { answerDoubt, learnVariantAlias, recordEditEvent, listLearnRules, toggleLearnRule, deleteLearnRule, listOpenDoubts } from './learn.js';
import { upsertOffers, triageOffers, distributePicksFromTriage, listSupplierOffers, offerCounts } from './catalog.js';

export function createImportV2Router(db, { vertex = null, geminiPool = null, kiePool = null } = {}) {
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
      const isMock = process.env.IMPORT_V2_MOCK === '1';

      // Return immediately with group_id; process jobs in background
      const jobsOut = result.jobs.map((job) => ({
        id: job.id,
        store_slug: job.store_slug,
        deduped: job.deduped || false,
      }));
      res.json({ group_id: result.group_id, jobs: jobsOut });

      // Fire-and-forget background processing
      setImmediate(async () => {
        for (const job of result.jobs) {
          if (job.deduped) continue;
          try {
            await processV2Job(db, job.id, {
              mock: isMock,
              vertex: isMock ? null : vertex,
              geminiPool: isMock ? null : geminiPool,
              kiePool: isMock ? null : kiePool,
            });
          } catch (err) {
            // Mark as failed
            try {
              db.prepare("UPDATE intake_jobs SET lane = 'failed', stage = 'failed', flags_json = ?, updated_at = ? WHERE id = ?")
                .run(JSON.stringify([{ type: 'hard', code: 'pipeline_error', message: err.message }]), new Date().toISOString(), job.id);
            } catch { /* ignore */ }
          }
        }
      });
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

  // ---- Doubts ----

  router.get('/v2/doubts', (req, res) => {
    const doubts = listOpenDoubts(db, {
      store: req.query.store || undefined,
      limit: req.query.limit ? Number(req.query.limit) : 20,
    });
    res.json({ doubts: doubts.map((d) => ({ ...d })) });
  });

  router.post('/v2/doubts/:id/answer', (req, res) => {
    try {
      const { answer, remember = true, answered_by = 'owner' } = req.body || {};
      const doubt = answerDoubt(db, req.params.id, { answer, remember, answered_by });
      res.json({ doubt: { ...doubt } });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ---- Learn rules ----

  router.get('/v2/learn-rules/:store', (req, res) => {
    const rules = listLearnRules(db, req.params.store);
    res.json({ rules: rules.map((r) => ({ ...r })) });
  });

  router.patch('/v2/learn-rules/:id', (req, res) => {
    try {
      const { active } = req.body || {};
      const rule = toggleLearnRule(db, req.params.id, active);
      if (!rule) return res.status(404).json({ error: 'Rule not found' });
      res.json({ rule: { ...rule } });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.delete('/v2/learn-rules/:id', (req, res) => {
    deleteLearnRule(db, req.params.id);
    res.json({ ok: true });
  });

  // ---- Edit events ----

  router.post('/v2/edit-event', (req, res) => {
    try {
      const { intake_job_id, store_slug, field, before, after, edited_by } = req.body || {};
      const id = recordEditEvent(db, { intake_job_id, store_slug, field, before, after, edited_by });
      res.json({ id });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ---- Variant alias learning ----

  router.post('/v2/learn-alias', (req, res) => {
    try {
      const { store_slug, before, after } = req.body || {};
      const id = learnVariantAlias(db, store_slug, before, after);
      res.json({ id });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ---- Catalog (supplier offers) ----

  router.post('/v2/catalog', (req, res) => {
    try {
      const { offers } = req.body || {};
      if (!Array.isArray(offers) || !offers.length) {
        return res.status(400).json({ error: 'offers array required' });
      }
      const result = upsertOffers(db, offers);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/v2/catalog', (req, res) => {
    const { status, limit, offset } = req.query;
    const offers = listSupplierOffers(db, {
      status: status || undefined,
      limit: limit ? Number(limit) : 50,
      offset: offset ? Number(offset) : 0,
    });
    res.json({ offers });
  });

  router.get('/v2/catalog/counts', (_req, res) => {
    res.json({ counts: offerCounts(db) });
  });

  router.post('/v2/catalog/triage', (req, res) => {
    try {
      // Get new offers to triage
      const newOffers = db.prepare("SELECT * FROM supplier_offers WHERE status = 'new' LIMIT 50").all();
      if (!newOffers.length) return res.json({ triaged: 0, distributed: {} });

      // Get stores with their rules
      const storeRows = db.prepare('SELECT * FROM store_rules').all();
      const stores = storeRows.map((r) => ({ slug: r.store_slug, name: r.store_slug }));
      const storeRules = Object.fromEntries(storeRows.map((r) => [r.store_slug, r]));

      // Triage
      const triaged = triageOffers(newOffers, stores);

      // Distribute picks
      const { distributed } = distributePicksFromTriage(db, triaged, storeRules);

      res.json({ triaged: triaged.length, distributed });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}
