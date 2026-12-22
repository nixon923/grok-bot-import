// R107: PNL desk tools for Claude / Grok over MCP. Reads are SQLite only.
// Writes are limited to the desk's own tables (invoices, change log, manual cells).
import { z } from 'zod';
import { buildAllStoresMonth, buildDeskMonth, fixedBreakdown } from './build.js';
import { cfoBrief, upsertFixedCosts, setVariableCosts, FIXED_CATEGORIES, VARIABLE_FIELDS } from './cfo.js';
import { productCogs } from './products.js';
import { monthDays, addDays } from './grid.js';
import { reportFor } from './routes.js';
import { getStoreConfig } from '../config.js';
import { createInvoice, orderPrefix, parseInvoiceText } from './invoices.js';
import { INPUT_FIELDS } from './grid.js';

const ok = (result) => ({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
const err = (message) => ({ isError: true, content: [{ type: 'text', text: String(message) }] });

function compactDay(r) {
  const v = r.v;
  return {
    date: r.date, rev: v.revenue, refunds: v.refunds, gads_cad: v.gads_ads, gads: v.gads_store, roas: v.roas,
    shop_rev: v.shop_rev, shop_ads: v.shop_ads, meta_ads: v.meta_ads || undefined, email_ads: v.email_ads || undefined,
    cogs: v.cogs, cogs_src: r.src.cogs, fees: v.fees, fees_src: r.src.fees, va: v.va || undefined, other: v.other || undefined,
    profit: v.profit, fixed: v.fixed || undefined, net_profit: v.net_profit, cpc: v.cpc_store, orders: v.orders,
    poas: v.poas, src: r.src.revenue, action: r.action || undefined, provisional: r.provisional || undefined,
    diff: Object.keys(r.diff).length ? r.diff : undefined,
  };
}

export function registerPnlDeskTools(server, db, opts = {}) {
  const nowIso = () => (typeof opts.nowIso === 'function' ? opts.nowIso() : (opts.nowIso || new Date().toISOString()));

  server.tool(
    'pnl_month',
    'PNL desk: one store, one month, per shop-timezone day (Revenue, Refunds, Google CAD + store currency, ROAS, Shop, COGS + source, fees, profit, POAS, ACTION) plus totals, BEROAS/TROAS targets and data quality (live vs sheet vs manual, invoiced vs estimated COGS). Zero external calls.',
    {
      store: z.string().describe('Store slug, e.g. adler-house, adler-bay'),
      month: z.string().regex(/^\d{4}-\d{2}$/).describe('YYYY-MM'),
    },
    async ({ store, month }) => {
      try {
        const m = buildDeskMonth(db, store, month, { nowIso: nowIso() });
        return ok({ store: m.store, month, total: m.total, targets: m.targets, overview: { projected: m.overview.projected, beroas: m.overview.beroas, beroas_true: m.overview.beroas_true, channels: m.overview.channels, alerts: m.overview.alerts, fees: m.overview.fees }, fixed_costs: m.fixed_costs, quality: m.quality, topup: m.topup, days: m.days.filter((d) => !d.future).map(compactDay) });
      } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'pnl_add_invoice',
    'PNL desk: save a supplier invoice (or a list of past order costs, e.g. BuckyDrop history) as exact COGS per order. Give either lines [{order_name, amount}] or raw text (one order + amount per line). Each line is matched to its Shopify order by order number, so that order\'s COGS becomes exact; orders without a line keep the Shopify product cost. The same ref twice is rejected as a duplicate. WinWin PDFs can also simply be dropped on the P&L page. dry_run returns the parsed lines without saving.',
    {
      store: z.string(),
      ref: z.string().optional().describe('Invoice number'),
      supplier: z.string().optional(),
      currency: z.string().optional().describe('Invoice currency, default the store currency'),
      fx_to_store: z.number().optional().describe('Rate invoice currency → store currency when they differ'),
      invoice_date: z.string().optional().describe('YYYY-MM-DD, used for lines with no order match'),
      period_from: z.string().optional(),
      period_to: z.string().optional(),
      lines: z.array(z.object({ order_name: z.string(), amount: z.number(), date: z.string().optional() })).optional(),
      text: z.string().optional(),
      dry_run: z.boolean().optional(),
    },
    async (args) => {
      try {
        let lines = args.lines;
        let parsed = null;
        if (!lines?.length && args.text) {
          parsed = parseInvoiceText(args.text, { prefix: orderPrefix(db, args.store) });
          lines = parsed.lines;
        }
        if (args.dry_run) return ok({ dry_run: true, lines, parsed });
        const out = createInvoice(db, args.store, { ...args, lines, source: 'mcp', currency: args.currency || parsed?.currency || undefined });
        return out.ok ? ok(out) : err(out.error);
      } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'pnl_log_change',
    'PNL desk: log an ad change (budget, tROAS, bid, pause, enable, creative, note) on a store day. Shows in the P&L ACTION column.',
    {
      store: z.string(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      channel: z.enum(['google', 'meta', 'shop', 'other']).optional(),
      kind: z.enum(['budget', 'troas', 'bid', 'pause', 'enable', 'creative', 'note']),
      campaign: z.string().optional(),
      from_value: z.number().optional(),
      to_value: z.number().optional(),
      note: z.string().optional(),
    },
    async (a) => {
      try {
        const now = new Date().toISOString();
        const info = db.prepare(`INSERT INTO pnl_change_log (store_slug, date, channel, kind, campaign, from_value, to_value, note, author, source, changed_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'mcp', 'mcp', ?, ?)`).run(a.store, a.date, a.channel || 'google', a.kind, a.campaign || '', a.from_value ?? null, a.to_value ?? null, a.note || '', now, now);
        return ok({ ok: true, id: Number(info.lastInsertRowid) });
      } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'pnl_set_cell',
    `PNL desk: set (or clear with value null) one manual cell. Fields: ${INPUT_FIELDS.join(', ')}. Manual cells win over live and imported values.`,
    {
      store: z.string(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      field: z.enum(INPUT_FIELDS),
      value: z.number().nullable(),
      note: z.string().optional(),
    },
    async ({ store, date, field, value, note }) => {
      try {
        if (value == null) db.prepare('DELETE FROM pnl_desk_overrides WHERE store_slug = ? AND date = ? AND field = ?').run(store, date, field);
        else db.prepare('INSERT OR REPLACE INTO pnl_desk_overrides (store_slug, date, field, value, note, author, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(store, date, field, value, note || '', 'mcp', new Date().toISOString());
        return ok({ ok: true });
      } catch (e) { return err(e.message); }
    },
  );

  // ── R109: CFO ────────────────────────────────────────────────────────────
  server.tool(
    'pnl_cfo_brief',
    'P&L CFO brief: every store (own currency) + all stores in USD for a month — true net profit, margin, on-pace profit, ROAS vs break-even (variable and incl. fixed costs), COGS/fee/refund %, channels (Rev, Ads, ROAS from our orders), alerts, products whose actual invoiced COGS is over/under target with suggested charm prices, and a ranked list of actions. Use this first when asked to act as CFO, protect margin or decide on scaling. Zero external calls.',
    { month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe('YYYY-MM, default this month'), store: z.string().optional().describe('One store slug; omit for all') },
    async ({ month, store }) => {
      try { return ok(cfoBrief(db, month || nowIso().slice(0, 7), { nowIso: nowIso(), store: store || null })); } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'pnl_all_stores',
    'P&L for all stores combined in USD (each day converted at that day\'s rate): totals, break-even, channels, weekly totals and per-day rows. Zero external calls.',
    { month: z.string().regex(/^\d{4}-\d{2}$/) },
    async ({ month }) => {
      try {
        const m = buildAllStoresMonth(db, month, { nowIso: nowIso() });
        return ok({ month, stores: m.stores, total: m.total, targets: m.targets, overview: { projected: m.overview.projected, beroas: m.overview.beroas, channels: m.overview.channels, alerts: m.overview.alerts }, weeks: m.weeks.map((w) => ({ from: w.from, to: w.to, total: w.total })), days: m.days.filter((d) => !d.future).map((d) => ({ date: d.date, rev: d.v.revenue, ads: d.v.ads_total, roas: d.v.roas, net_profit: d.v.net_profit })) });
      } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'pnl_media_buyer_update',
    'P&L: the media-buyer text, ready to paste. kind=daily → yesterday + the day before + month to date (margin, on-pace profit, break-even ROAS); kind=month → the month. Revenue, spend (Ads currency + store currency), actual ROAS, CPC, true profit.',
    { store: z.string(), kind: z.enum(['daily', 'yesterday', 'month']).optional() },
    async ({ store, kind }) => {
      try { getStoreConfig(store, db); return ok({ text: reportFor(db, store, kind || 'daily', '', nowIso()) }); } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'pnl_products_cogs',
    'P&L product COGS check: per product sold, actual landed unit cost from supplier invoices vs price → actual COGS %, flagged high (over the ceiling, default 33% — raise the price) or low (under 30% — room to lower for volume), with a suggested x4.99/x9.99 price and the money at stake. Applying a price is done by a person in the desk (one click), not here.',
    { store: z.string(), month: z.string().regex(/^\d{4}-\d{2}$/).optional(), days: z.number().int().min(7).max(180).optional().describe('Look back N days instead of the month') },
    async ({ store, month, days }) => {
      try {
        const md = monthDays(month || nowIso().slice(0, 7));
        const to = md[md.length - 1];
        const r = productCogs(db, store, days ? addDays(to, -days + 1) : md[0], to);
        return ok({ ...r, products: r.products.slice(0, 60) });
      } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'pnl_fixed_costs',
    `P&L fixed costs (Shopify plan, apps, software, wages…): list, or upsert from QuickBooks. Upsert matches ext_id (QuickBooks id) then name. Categories: ${FIXED_CATEGORIES.join(', ')}. To stop a cost, set end_month.`,
    {
      store: z.string(),
      month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe('Show the breakdown for this month (store currency)'),
      upsert: z.array(z.object({
        name: z.string(), amount: z.number(), currency: z.string().optional(), cadence: z.enum(['month', 'year']).optional(),
        category: z.enum(FIXED_CATEGORIES).optional(), start_month: z.string().optional(), end_month: z.string().optional(), ext_id: z.string().optional(), note: z.string().optional(),
      })).optional(),
      delete_id: z.number().int().optional(),
    },
    async ({ store, month, upsert, delete_id: del }) => {
      try {
        const cfg = getStoreConfig(store, db);
        const out = {};
        if (upsert?.length) out.upsert = upsertFixedCosts(db, store, upsert, { source: 'mcp' });
        if (del) out.deleted = db.prepare('DELETE FROM pnl_fixed_costs WHERE id = ? AND store_slug = ?').run(del, store).changes > 0;
        out.costs = db.prepare('SELECT * FROM pnl_fixed_costs WHERE store_slug = ? ORDER BY amount DESC, id').all(store);
        if (month) out.breakdown = fixedBreakdown(db, store, month, cfg.currency);
        return ok(out);
      } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'pnl_variable_costs',
    `P&L variable costs as day cells (from QuickBooks or a bill): fields ${VARIABLE_FIELDS.join(', ')}. date YYYY-MM-DD, or YYYY-MM to spread a month total evenly. mode add = add to what is there.`,
    {
      store: z.string(),
      entries: z.array(z.object({ date: z.string(), field: z.enum(VARIABLE_FIELDS), amount: z.number(), note: z.string().optional(), mode: z.enum(['set', 'add']).optional() })),
    },
    async ({ store, entries }) => {
      try { return ok(setVariableCosts(db, store, entries, { author: 'mcp' })); } catch (e) { return err(e.message); }
    },
  );
}
