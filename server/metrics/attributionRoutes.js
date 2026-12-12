// R80 Attribution table route (admin router).
import { buildAttributionTable, CommandQueryError } from './attributionTable.js';

export function mountAttribution(api, db, deps = {}) {
  api.get('/attribution/table', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json(await buildAttributionTable(db, req.query, deps));
    } catch (err) {
      if (err instanceof CommandQueryError) return res.status(400).json({ error: err.message });
      res.status(500).json({ error: String(err?.message || err) });
    }
  });
}
