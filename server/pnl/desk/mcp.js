// R107: PNL desk tools for Claude / Grok over MCP. Reads are SQLite only.
// Writes are limited to the desk's own tables (invoices, change log, manual cells).
import { z } from 'zod';
import { buildAllStoresMonth, buildDeskMonth, fixedBreakdown } from './build.js';
import { cfoBrief, upsertFixedCosts, setVariableCosts, FIXED_CATEGORIES, VARIABLE_FIELDS } from './cfo.js';
import { reconcileOrders } from './reconcile.js';
import { metricsFromMonth, productCogs } from './products.js';
import { deleteVariableCost, listVariableCosts, upsertVariableCosts, VAR_CATEGORIES, VAR_KINDS } from './variable.js';
import { invoiceMatch } from './match.js';
import { monthDays, addDays } from './grid.js';
import { invoiceOverviewFor, reportFor } from './routes.js';
import { listInvoices } from './invoices.js';
import { getStoreConfig } from '../config.js';
import { createInvoice, orderPrefix, parseInvoiceText } from './invoices.js';
import { INPUT_FIELDS } from './grid.js';
import { trueProfitReport, booksMonth, gstReport, cfoCalendar, listAccounts, saveAccounts, markPosted, listPosted, payoutSummary, BOOKS_ROLES, BOOKS_TZ, fiscalYear } from './books.js';
import { listPayouts } from './payouts.js';
import { cadRateMonth, cadRateOn } from './bocfx.js';
import { listDeskStores } from './build.js';
import { dayInZone } from '../../ads/shopify.js';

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
    'PNL desk: one store, one month, per day on the one reporting clock (Vancouver by default, same for every store) (Revenue, Refunds, Google CAD + store currency, ROAS, Shop, COGS + source, fees, profit, POAS, ACTION) plus totals, BEROAS/TROAS targets and data quality (live vs sheet vs manual, invoiced vs estimated COGS). Zero external calls.',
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
    'P&L product COGS check: per product sold, actual landed unit cost from supplier invoices vs price → actual COGS %, flagged high (over the ceiling, default 33% — raise the price) or low (under 30% — room to lower for volume), with a suggested x4.99/x9.99 price and the money at stake. high / low only list ACTIVE products (status from Shopify, refreshed with the desk Refresh); not_active counts flagged products that are draft / archived. Applying a price is done by a person in the desk (one click), not here.',
    { store: z.string(), month: z.string().regex(/^\d{4}-\d{2}$/).optional(), days: z.number().int().min(7).max(180).optional().describe('Look back N days instead of the month') },
    async ({ store, month, days }) => {
      try {
        const md = monthDays(month || nowIso().slice(0, 7));
        const to = md[md.length - 1];
        const m = buildDeskMonth(db, store, (month || nowIso().slice(0, 7)), { nowIso: nowIso() });
        const r = productCogs(db, store, days ? addDays(to, -days + 1) : md[0], to, m.settings, metricsFromMonth(m));
        return ok({ ...r, products: r.products.slice(0, 60) });
      } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'pnl_reconcile_orders',
    'P&L order reconciliation for a month: every Shopify order (revenue, refunds, real Shopify Payments fees, all from the Admin API) against the supplier invoices on file (true COGS). Returns totals (invoiced share, exact-fee share, profit before ads), checks (shipped with no invoice after 3 days, supplier billed a cancelled order, order on two invoices, invoice cost far from the Shopify cost, loss before ads, invoice lines with no Shopify order), the exception orders and unmatched invoice lines. Read-only. Add missing invoices with pnl_add_invoice.',
    { store: z.string(), month: z.string().regex(/^\d{4}-\d{2}$/).optional(), all_rows: z.boolean().optional().describe('Include every order, not only the exceptions') },
    async ({ store, month, all_rows }) => {
      try {
        getStoreConfig(store, db);
        const md = monthDays(month || nowIso().slice(0, 7));
        const r = reconcileOrders(db, store, md[0], md[md.length - 1], { nowIso: nowIso() });
        delete r.csv;
        if (!all_rows) delete r.rows;
        r.exceptions = r.exceptions.slice(0, 100);
        r.unmatched = r.unmatched.slice(0, 100);
        return ok(r);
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

  server.tool(
    'pnl_variable_items',
    `P&L variable cost items (R111) that come off profit on their day: kind once (a dated bill, amount × qty — e.g. a chargeback.io bill or "chargeback.io auto-refund" qty 3 × 15), per_order (amount × orders), per_refund (amount × refunds), pct (share of revenue, 0.01 = 1%). Categories: ${VAR_CATEGORIES.join(', ')}. Upsert matches id, ext_id, then name + date. The Shopify chargeback fee is already in Fees — do not add it here.`,
    {
      store: z.string(),
      upsert: z.array(z.object({
        id: z.number().int().optional(), name: z.string(), kind: z.enum(VAR_KINDS), amount: z.number(), qty: z.number().optional(), currency: z.string().optional(),
        category: z.enum(VAR_CATEGORIES).optional(), date: z.string().optional(), start_month: z.string().optional(), end_month: z.string().optional(), ext_id: z.string().optional(), note: z.string().optional(),
      })).optional(),
      delete_id: z.number().int().optional(),
    },
    async ({ store, upsert, delete_id: del }) => {
      try {
        getStoreConfig(store, db);
        const out = {};
        if (upsert?.length) out.upsert = upsertVariableCosts(db, store, upsert, { source: 'mcp' });
        if (del) out.deleted = deleteVariableCost(db, store, del);
        out.items = listVariableCosts(db, store);
        return ok(out);
      } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'pnl_invoice_match',
    'P&L: one month of orders matched against supplier invoices — per order the products sold, sold price, invoice cost, Shopify cost, gap and state (invoiced / missing = shipped without invoice / waiting / cancelled), plus invoice lines with no order. SQLite only.',
    { store: z.string(), month: z.string().regex(/^\d{4}-\d{2}$/) },
    async ({ store, month }) => {
      try { getStoreConfig(store, db); const r = invoiceMatch(db, store, month); return ok({ ...r, orders: r.orders.filter((o) => o.state !== 'invoiced' || o.gap_flag).slice(0, 80) }); } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'pnl_invoice_overview',
    'P&L: one supplier invoice next to its Shopify orders — per order revenue, refunds, fees, the cost the P&L estimated before the bill (Shopify unit cost or target %), the true billed cost, the difference and profit before ads; per product true cost per unit, COGS % at today\'s Shopify price, break-even ROAS and a code-only price verdict (raise / room / ok, charm suggested price). Pass invoice_id, or store to get the latest invoice (list = recent invoices). Read-only; price changes stay a human click.',
    { invoice_id: z.number().int().optional(), store: z.string().optional() },
    async ({ invoice_id, store }) => {
      try {
        let id = invoice_id;
        let recent = [];
        if (!id) {
          if (!store) return err('Pass invoice_id or store.');
          getStoreConfig(store, db);
          recent = listInvoices(db, store).slice(0, 10).map((i) => ({ id: i.id, ref: i.ref, supplier: i.supplier, date: i.invoice_date, orders: i.line_count, total: i.total, currency: i.currency }));
          id = recent[0]?.id;
          if (!id) return err('No invoices for this store yet.');
        }
        const r = invoiceOverviewFor(db, id, nowIso());
        if (!r) return err('Invoice not found.');
        return ok({ ...r, orders: r.orders.slice(0, 120), ...(recent.length ? { recent_invoices: recent } : {}) });
      } catch (e) { return err(e.message); }
    },
  );

  // ── R110: CFO books bridge ──────────────────────────────────────────────
  server.tool(
    'pnl_true_profit',
    'CFO: true profit for the last N days (default 14, ending yesterday Vancouver) per store and all stores (USD + CAD): revenue, refunds, real fees, COGS (invoiced share), every ad channel, media buyer fee, VA/other, fixed costs, net profit, margin, ROAS vs break-even (and incl. fixed), plus the period before, month to date and trailing 4 weeks, Shopify payouts in the period, data gaps to fix, and tax/close deadlines in the next 60 days. Use this for the weekly / bi-weekly CFO report. Zero external calls.',
    {
      days: z.number().int().min(1).max(92).optional().describe('Period length, default 14'),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Last day (inclusive), default yesterday'),
      store: z.string().optional(),
    },
    async ({ days, to, store }) => {
      try { return ok(trueProfitReport(db, { days, to, store: store || null, nowIso: nowIso() })); } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'pnl_payouts',
    'Shopify Payments payouts (the cash that lands in Airwallex): per payout the issue day, status, currency, net, gross charges, fees, refunds, chargebacks/adjustments, reserves, and whether it was already matched in QuickBooks. Use it to match bank deposits. Zero external calls (the desk Refresh syncs them).',
    {
      store: z.string().optional().describe('Omit for all stores'),
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    },
    async ({ store, from, to }) => {
      try {
        const slugs = store ? [store] : listDeskStores(db).map((s) => s.slug);
        const matched = new Set(listPosted(db).filter((p) => p.kind === 'deposit').map((p) => p.ref));
        return ok({ from, to, stores: slugs.map((slug) => ({ store: slug, summary: payoutSummary(db, slug, from, to), payouts: listPayouts(db, slug, from, to).map((p) => ({ ...p, matched_in_qbo: matched.has(p.payout_id) })) })) });
      } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'pnl_books_month',
    'CFO books: proposed QuickBooks summary journal entries for one month per store (DocNumber Y<fy>-SHOP|SALES|PAYOUT-<store>-<yymm>), balanced to the cent, with account names + saved QuickBooks ids, exchange rate (Bank of Canada monthly average), posted/proposed status, desk vs payout cash, GST collected, and checks to clear before posting. method payouts (default, cash: matches Airwallex deposits) or clearing (accrual from the order ledger + payout clearing). This never posts: post with the QuickBooks tools only after the owner says yes, then call pnl_books_mark_posted.',
    {
      month: z.string().regex(/^\d{4}-\d{2}$/),
      store: z.string().optional(),
      method: z.enum(['payouts', 'clearing']).optional(),
    },
    async ({ month, store, method }) => {
      try { return ok(booksMonth(db, { month, store: store || null, method: method || 'payouts', nowIso: nowIso() })); } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'pnl_books_accounts',
    `CFO books: the QuickBooks accounts each journal line uses. Roles: ${Object.keys(BOOKS_ROLES).join(', ')}. Without set: lists every store's mapping (name + QuickBooks Account.Id, null = not mapped yet). With set: save names and/or ids (store optional = that store only). Look ids up with QUICKBOOKS_QUERY_ACCOUNT first.`,
    {
      set: z.array(z.object({ role: z.enum(Object.keys(BOOKS_ROLES)), store: z.string().optional(), name: z.string().optional(), id: z.string().optional() })).optional(),
    },
    async ({ set }) => {
      try {
        if (set?.length) { const r = saveAccounts(db, set); if (!r.ok) return err(JSON.stringify(r.errors)); }
        return ok(listAccounts(db));
      } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'pnl_books_mark_posted',
    'CFO books: record what is now in QuickBooks so it is never posted twice and the desk can show what is unbooked. kind journal (a posted JE: doc_number + qbo_id), deposit (a bank deposit matched to a Shopify payout: ref = payout_id), reconcile (an account reconciled for a period), note. Without entries: lists the log (filter by period YYYY-MM or store).',
    {
      entries: z.array(z.object({
        doc_number: z.string(), kind: z.enum(['journal', 'deposit', 'reconcile', 'note']).optional(), store: z.string().optional(), period: z.string().optional(),
        qbo_id: z.string().optional(), amount_cad: z.number().optional(), ref: z.string().optional(), note: z.string().optional(),
      })).optional(),
      period: z.string().optional(),
      store: z.string().optional(),
    },
    async ({ entries, period, store }) => {
      try {
        const out = {};
        if (entries?.length) out.result = markPosted(db, entries, { author: 'mcp' });
        out.posted = listPosted(db, { period: period || '', store: store || '' });
        return ok(out);
      } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'pnl_gst',
    'CFO: GST/HST return (GST34) figures from the order ledger — line 101 sales and other revenue in CAD (zero-rated US/UK exports included), line 103 GST/HST collected net of refunds, Canadian order count, and coverage (the ledger starts Aug 2026; earlier days need QuickBooks). ITCs (line 106) come from QuickBooks. Default: the calendar year to date.',
    {
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      store: z.string().optional(),
    },
    async ({ from, to, store }) => {
      try {
        const today = dayInZone(nowIso(), BOOKS_TZ);
        return ok(gstReport(db, { from: from || `${today.slice(0, 4)}-01-01`, to: to || today, store: store || null }));
      } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'pnl_fx_cad',
    'Bank of Canada CAD rate: the monthly average (for summary journal entries) and the rate on a day (month-end revaluation of USD balances). Falls back to ECB and says so.',
    {
      currency: z.string().describe('USD, GBP, EUR, CNY, AUD'),
      month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    },
    async ({ currency, month, date }) => {
      try {
        const out = { currency: currency.toUpperCase() };
        if (month) out.month_average = { month, ...cadRateMonth(db, currency, month) };
        if (date) out.on_date = cadRateOn(db, currency, date);
        if (!month && !date) out.month_average = cadRateMonth(db, currency, dayInZone(nowIso(), BOOKS_TZ).slice(0, 7));
        return ok(out);
      } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'pnl_cfo_calendar',
    'CFO: MOAR BRANDS CORP. deadlines from today — fiscal year end (Jul 31), corporate tax balance due, T2 return, GST34 (Mar 31), BC annual report, T4/T5 slips, monthly close — with days left (negative = overdue), plus the fiscal year of this month.',
    {},
    async () => {
      try {
        const today = dayInZone(nowIso(), BOOKS_TZ);
        return ok({ today, fiscal_year: fiscalYear(today.slice(0, 7)), deadlines: cfoCalendar(today) });
      } catch (e) { return err(e.message); }
    },
  );
}
