// R80 Attribution table route (admin router). R113: budget + pause / resume.
import { buildAttributionTable, clearAttributionCache, CommandQueryError } from './attributionTable.js';
import { BudgetWriteError } from '../ads/budgetWrite.js';
import { setAdBudget, setAdStatus } from '../ads/adControl.js';
import { redactToken } from '../meta/routes.js';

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

  // Live changes to Google Ads / Meta. Off unless GOOGLE_ADS_WRITES=1 / META_ADS_WRITES=1. See server/ads/adControl.js.
  const write = (path, fn) => api.post(path, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json(await fn(db, req.body || {}, deps.adControl || {}));
    } catch (err) {
      if (err instanceof BudgetWriteError) return res.status(err.status).json({ error: err.message, code: err.code });
      const message = redactToken(String(err?.message || err)).slice(0, 300);
      console.error(`[${path}]`, message);
      res.status(502).json({ error: message, code: 'platform_error' });
    } finally { clearAttributionCache(db); }
  });
  write('/attribution/budget', setAdBudget);
  write('/attribution/status', setAdStatus);
}
