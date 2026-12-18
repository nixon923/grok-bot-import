// R79 Command Center route (admin router).
import { buildCommandSummary, CommandQueryError } from './commandSummary.js';
import { buildCommandHome } from './commandHome.js';

export function mountCommandCenter(api, db, deps = {}) {
  api.get('/command/summary', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json(await buildCommandSummary(db, req.query, deps));
    } catch (err) {
      if (err instanceof CommandQueryError) return res.status(400).json({ error: err.message });
      res.status(500).json({ error: String(err?.message || err) });
    }
  });

  // R95: home page payload (DB-only, one request).
  api.get('/command/home', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json(await buildCommandHome(db, req.query, deps));
    } catch (err) {
      if (err instanceof CommandQueryError) return res.status(400).json({ error: err.message });
      res.status(500).json({ error: String(err?.message || err) });
    }
  });
}
