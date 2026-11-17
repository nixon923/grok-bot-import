/**
 * Import v2 API routes.
 * Mounted on the api and bot routers in server/app.js.
 */
import { Router } from 'express';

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

  return router;
}
