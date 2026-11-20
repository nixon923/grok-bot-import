/**
 * Import v2 — Bot API routes.
 * Mounted on the /bot/v1 router (existing bearer auth).
 *
 * Designed for ≤ 4 KB responses. The bot's daily entry point is GET /digest.
 */
import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { createImportGroup, processV2Job, listV2Jobs, laneCountsV2 } from './pipeline.js';
import { answerDoubt, listOpenDoubts, listLearnRules, recordEditEvent } from './learn.js';
import { upsertOffers } from './catalog.js';

export function createBotV2Router(db) {
  const router = Router();

  // ---- Import ----

  router.post('/v2/import', (req, res) => {
    try {
      const { items } = req.body || {};
      if (!Array.isArray(items) || !items.length) {
        return res.status(400).json({ error: 'items array required' });
      }

      const results = [];
      for (const item of items) {
        const { url, payload, stores = [], images = {}, tags, keywords } = item;
        const scraped = payload || {};
        if (tags) scraped.tags = tags;
        if (keywords) scraped.keyword_phrase = keywords;
        const settings = { image_mode: images.mode || 'auto', aspect: images.aspect || '3:4' };

        const group = createImportGroup(db, {
          url: url || '',
          offer_id: scraped.offer_id || '',
          source: 'bot',
          stores,
          settings,
          scraped,
        });

        // Process each job
        const jobs = [];
        for (const job of group.jobs) {
          if (job.deduped) {
            jobs.push({ id: job.id, store_slug: job.store_slug, deduped: true });
            continue;
          }
          try {
            const out = processV2Job(db, job.id, { mock: process.env.IMPORT_V2_MOCK === '1' });
            jobs.push({ id: out.job_id, store_slug: out.store_slug, lane: out.lane, confidence: out.confidence });
          } catch (err) {
            jobs.push({ id: job.id, store_slug: job.store_slug, error: err.message });
          }
        }

        results.push({ group_id: group.group_id, jobs });
      }

      res.json({ imports: results });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ---- Digest ----

  router.get('/v2/digest', (req, res) => {
    const since = req.query.since || '';

    // Lane counts per store
    const stores = db.prepare('SELECT DISTINCT store_slug FROM store_rules ORDER BY store_slug').all();
    const laneCounts = {};
    for (const { store_slug } of stores) {
      laneCounts[store_slug] = laneCountsV2(db, store_slug);
    }

    // Open doubts (compact)
    const doubts = listOpenDoubts(db, { limit: 10 }).map((d) => ({
      id: d.id,
      store: d.store_slug,
      question: d.question,
      options: (() => { try { return JSON.parse(d.options_json || '[]'); } catch { return []; } })(),
    }));

    // Failed jobs
    const failedWhere = since ? "lane = 'failed' AND updated_at > ?" : "lane = 'failed'";
    const failedParams = since ? [since, 10] : [10];
    const failed = db.prepare(`SELECT id, store_slug, url FROM intake_jobs WHERE ${failedWhere} ORDER BY updated_at DESC LIMIT ?`)
      .all(...failedParams)
      .map((j) => ({ id: j.id, store: j.store_slug, url: j.url }));

    // Recent learn rules (proposals)
    const rulesWhere = since ? 'created_at > ? AND active = 1' : 'active = 1';
    const rulesParams = since ? [since, 8] : [8];
    const rules = db.prepare(`SELECT id, store_slug, kind, text FROM learn_rules WHERE ${rulesWhere} ORDER BY created_at DESC LIMIT ?`)
      .all(...rulesParams)
      .map((r) => ({ id: r.id, store: r.store_slug, kind: r.kind, text: r.text }));

    res.json({ lanes: laneCounts, doubts, failed, learned_rules: rules });
  });

  // ---- Doubts ----

  router.get('/v2/doubts', (req, res) => {
    const doubts = listOpenDoubts(db, {
      store: req.query.store || undefined,
      limit: req.query.limit ? Number(req.query.limit) : 20,
    });
    res.json({
      doubts: doubts.map((d) => ({
        id: d.id,
        store: d.store_slug,
        kind: d.kind,
        question: d.question,
        options: (() => { try { return JSON.parse(d.options_json || '[]'); } catch { return []; } })(),
      })),
    });
  });

  router.post('/v2/doubts/:id/answer', (req, res) => {
    try {
      const { answer, remember = true } = req.body || {};
      const { doubt, job_lane } = answerDoubt(db, req.params.id, { answer, remember, answered_by: 'bot' });
      res.json({ ok: true, id: doubt.id, job_lane });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/v2/doubts/:id/escalate', (req, res) => {
    const doubt = db.prepare('SELECT * FROM import_doubts WHERE id = ?').get(req.params.id);
    if (!doubt) return res.status(404).json({ error: 'Doubt not found' });
    const { note } = req.body || {};
    // Mark as escalated (stays open for the owner)
    db.prepare(`UPDATE import_doubts SET answered_by = 'escalated', answer = ? WHERE id = ?`)
      .run(note || '', req.params.id);
    res.json({ ok: true });
  });

  // ---- Items (edit) ----

  router.patch('/v2/items/:id', (req, res) => {
    const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });

    const { title, description, seo_title, variants, tags, keywords, image_order, drop_images } = req.body || {};
    let payload;
    try { payload = JSON.parse(job.payload_json || '{}'); } catch { payload = {}; }
    const copy = payload.copy || {};

    // Record edits
    const edits = [];
    if (title !== undefined && title !== copy.title) {
      edits.push({ field: 'title', before: copy.title, after: title });
      copy.title = title;
    }
    if (description !== undefined && description !== copy.description_html) {
      edits.push({ field: 'description', before: copy.description_html, after: description });
      copy.description_html = description;
    }
    if (seo_title !== undefined && seo_title !== copy.seo_title) {
      edits.push({ field: 'seo_title', before: copy.seo_title, after: seo_title });
      copy.seo_title = seo_title;
    }
    if (keywords !== undefined) copy.keyword_phrase = keywords;
    if (tags !== undefined) payload.tags = tags;
    if (variants !== undefined) payload.variants = variants;

    payload.copy = copy;

    for (const edit of edits) {
      recordEditEvent(db, { intake_job_id: job.id, store_slug: job.store_slug, ...edit });
    }

    const stamp = new Date().toISOString();
    db.prepare('UPDATE intake_jobs SET payload_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(payload), stamp, job.id);

    res.json({ ok: true, edits: edits.length });
  });

  // ---- Batch actions ----

  router.post('/v2/items/batch', (req, res) => {
    const { ids, action } = req.body || {};
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids required' });

    const stamp = new Date().toISOString();
    let updated = 0;

    for (const id of ids) {
      const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(id);
      if (!job) continue;

      switch (action) {
        case 'retry':
          db.prepare("UPDATE intake_jobs SET stage = 'queued', lane = '', updated_at = ? WHERE id = ?").run(stamp, id);
          updated++;
          break;
        case 'skip':
          db.prepare("UPDATE intake_jobs SET stage = 'skipped', lane = 'done', updated_at = ? WHERE id = ?").run(stamp, id);
          updated++;
          break;
        case 'regenerate_copy':
          db.prepare("UPDATE intake_jobs SET stage = 'queued', updated_at = ? WHERE id = ?").run(stamp, id);
          updated++;
          break;
        default:
          break;
      }
    }

    res.json({ ok: true, updated });
  });

  // ---- Rules ----

  router.get('/v2/rules', (req, res) => {
    const store = req.query.store || '*';
    const rules = listLearnRules(db, store);
    res.json({
      rules: rules.map((r) => ({ id: r.id, store: r.store_slug, scope: r.scope, kind: r.kind, text: r.text, hits: r.hits })),
    });
  });

  router.post('/v2/rules', (req, res) => {
    const { store = '*', scope = 'rule', text } = req.body || {};
    if (!text) return res.status(400).json({ error: 'text required' });
    const stamp = new Date().toISOString();
    const id = `lr_${randomBytes(6).toString('hex')}`;
    db.prepare(`
      INSERT INTO learn_rules (id, store_slug, scope, kind, text, source, created_at)
      VALUES (?, ?, ?, 'rule', ?, 'bot', ?)
    `).run(id, store, scope, text, stamp);
    res.json({ id });
  });

  // ---- Catalog ----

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

  return router;
}
