// R107: PNL desk tools for Claude / Grok over MCP. Reads are SQLite only.
// Writes are limited to the desk's own tables (invoices, change log, manual cells).
import { z } from 'zod';
import { buildDeskMonth } from './build.js';
import { createInvoice, orderPrefix, parseInvoiceText } from './invoices.js';
import { INPUT_FIELDS } from './grid.js';

const ok = (result) => ({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
const err = (message) => ({ isError: true, content: [{ type: 'text', text: String(message) }] });

function compactDay(r) {
  const v = r.v;
  return {
    date: r.date, rev: v.revenue, refunds: v.refunds, gads_cad: v.gads_ads, gads: v.gads_store, roas: v.roas,
    shop_rev: v.shop_rev, shop_ads: v.shop_ads, cogs: v.cogs, cogs_src: r.src.cogs, fees: v.fees, profit: v.profit,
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
        return ok({ store: m.store, month, total: m.total, targets: m.targets, quality: m.quality, topup: m.topup, days: m.days.filter((d) => !d.future).map(compactDay) });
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
}
