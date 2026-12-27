// MCP tools for any AI media buyer (Claude, Grok, …): one compact performance
// snapshot, a guarded "set to draft" (dry run by default), and wide read-only
// access to the desk database (schema + SELECT), secrets and customer PII blocked.
import { z } from 'zod';
import { mediaBuyerSnapshot } from '../ads/mediaBuyer.js';
import { deskQuery, deskSchema } from './deskQuery.js';

const ok = (result) => ({ content: [{ type: 'text', text: JSON.stringify(result) }] });
const err = (message) => ({ isError: true, content: [{ type: 'text', text: String(message) }] });

export function registerMediaBuyerTools(server, db, opts = {}) {
  const nowIso = () => (typeof opts.nowIso === 'function' ? opts.nowIso() : (opts.nowIso || new Date().toISOString()));

  server.tool(
    'media_buyer_snapshot',
    'Media buyer: the full ads picture in ONE call, every store by default. Per store: dates, Google spend + product revenue by day, store days (revenue, orders, Google, Meta, net profit, ROAS), break-even ROAS, season now/ahead, flag counts and draft hints. Per product (by spend): id, title, image URL, status, price, compare, unit cost, product break-even ROAS, season + fit (now/ahead/all/off), window spend / revenue / units / ROAS / CPA / CPC / CTR, 3- and 7-day spend + ROAS, day arrays (d.sp spend, d.rv revenue, d.q units aligned with dates) and code flags (off_season, no_sales, below_be, not_active_spending, excluded_spending, no_cost, scaling_winner). hint "draft?" = code suggests drafting (wrong season or no sales with real spend). Money in store currency. SQLite only, zero external calls. Use daily=false or images=false to make it smaller; product_ids to zoom in.',
    {
      store: z.string().optional().describe('Store slug (adler-house, adler-bay, …); omit for every store'),
      days: z.number().int().min(1).max(60).optional().describe('Window ending on the last synced day (default 14)'),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('End day YYYY-MM-DD (default last synced day)'),
      limit: z.number().int().min(1).max(200).optional().describe('Products per store, by spend (default 40)'),
      product_ids: z.array(z.string()).max(100).optional().describe('Only these Shopify product ids'),
      active_only: z.boolean().optional().describe('Only ACTIVE products (default false: drafts still spending show too)'),
      min_spend: z.number().min(0).optional().describe('Hide products under this window spend (default 0)'),
      daily: z.boolean().optional().describe('Per-product day arrays (default true)'),
      images: z.boolean().optional().describe('Include image URL (default true)'),
    },
    { readOnlyHint: true, destructiveHint: false },
    async (args) => {
      try { return ok(await mediaBuyerSnapshot(db, { ...args, nowIso: nowIso() })); }
      catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'ads_set_draft',
    'Media buyer: set Shopify products to DRAFT to stop their ad spend (e.g. wrong season, no sales). dry_run (default true) changes nothing and shows title, image, status and 14-day spend/ROAS for each id. To apply: dry_run=false AND confirm=true — only after the owner said yes. Never publishes, never changes prices. Logged in the desk ads actions and the P&L change log. Max 25 ids.',
    {
      store: z.string().describe('Store slug'),
      product_ids: z.array(z.string()).min(1).max(25).describe('Shopify product ids (numeric)'),
      reason: z.string().max(200).optional().describe('Why, e.g. "summer item, $40 spend 0 sales"'),
      agent: z.string().max(40).optional().describe('Who asked: claude, grok, …'),
      dry_run: z.boolean().optional().describe('Default true'),
      confirm: z.boolean().optional().describe('Must be true to apply'),
    },
    async ({ store, product_ids, reason, agent, dry_run, confirm }) => {
      try {
        const ids = [...new Set(product_ids.map((id) => String(id).replace(/\D/g, '')).filter(Boolean))];
        if (!ids.length) return err('No valid product ids.');
        const snap = await mediaBuyerSnapshot(db, { store, product_ids: ids, days: 14, daily: false, nowIso: nowIso() });
        const rows = snap.stores[0]?.products || [];
        const byId = new Map(rows.map((r) => [r.id, r]));
        const known = new Map(db.prepare(`SELECT product_id, title, image_url, status FROM ads_products WHERE store_slug = ?`).all(store).map((r) => [r.product_id, r]));
        const preview = ids.map((id) => {
          const r = byId.get(id);
          const k = known.get(id);
          return { id, title: r?.title || k?.title || `Product ${id}`, img: r?.img || k?.image_url || '', status: r?.status || k?.status || 'UNKNOWN', spend_14d: r?.spend ?? 0, roas_14d: r?.roas ?? null, flags: r?.flags };
        });
        if (dry_run !== false || confirm !== true) {
          return ok({ dry_run: true, store, would_draft: preview, note: 'Nothing changed. Apply with dry_run=false and confirm=true after the owner says yes.' });
        }
        const { setDraft } = await import('../ads/actions.js');
        const results = await setDraft(db, store, ids, { fetchImpl: opts.adsFetch });
        const done = results.filter((r) => r.ok).map((r) => r.product_id);
        if (done.length) {
          const now = new Date().toISOString();
          const day = now.slice(0, 10);
          const titles = done.map((id) => preview.find((p) => p.id === id)?.title || id).join(', ').slice(0, 300);
          try {
            db.prepare(`INSERT INTO pnl_change_log (store_slug, date, channel, kind, campaign, from_value, to_value, note, author, source, changed_at, created_at)
              VALUES (?, ?, 'google', 'pause', '', NULL, NULL, ?, ?, 'mcp', ?, ?)`)
              .run(store, day, `Drafted ${done.length} product(s): ${titles}${reason ? ` — ${reason}` : ''}`, String(agent || 'mcp').slice(0, 40), now, now);
          } catch { /* change log not set up */ }
        }
        return ok({ dry_run: false, store, results, drafted: done.length });
      } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'desk_schema',
    'Wide read-only access: every desk database table you can read, with row counts and columns (ads_*, metrics_*, pnl_*, spy_*, pick_*, imports, stores …). Secrets and customer personal data are left out. Then query with desk_query.',
    { table: z.string().optional().describe('Only this table (or tables starting with this prefix)') },
    { readOnlyHint: true, destructiveHint: false },
    async ({ table }) => {
      try { return ok(deskSchema(db, { table })); }
      catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'desk_query',
    'Wide read-only access: run ONE SQLite SELECT (or WITH … SELECT) on the desk database, e.g. per-product spend by day from ads_daily (cost_micros/1e6 = ads currency), Shopify sales from ads_shop_daily, products in ads_products, store days in metrics_daily_snapshot, orders in pnl_orders / pnl_order_lines. Use ? placeholders with params. Returns columns + rows (max 500). Writes, PRAGMA, secrets and customer personal data are refused. Name columns instead of SELECT * on tables that hold secrets (stores).',
    {
      sql: z.string().min(1).max(8000),
      params: z.array(z.union([z.string(), z.number(), z.null()])).max(50).optional(),
      limit: z.number().int().min(1).max(500).optional().describe('Max rows (default 200)'),
    },
    { readOnlyHint: true, destructiveHint: false },
    async ({ sql, params, limit }) => {
      try { return ok(deskQuery(db, { sql, params, limit })); }
      catch (e) { return err(e.message); }
    },
  );
}
