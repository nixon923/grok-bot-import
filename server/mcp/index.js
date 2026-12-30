/**
 * R43 MCP server — stateless Streamable HTTP endpoint.
 *
 * Auth: token in URL path  POST /mcp/<token>
 * Feature off when MCP_TOKEN is unset or shorter than 32 chars.
 * Wrong token → 404 (path never confirms itself).
 *
 * No console.* calls reference req.url, req.path, params.token or MCP_TOKEN.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import {
  getShelf,
  importFromShelf,
  dismissPicks,
  setSeason,
  listDrafts,
  getDraft,
  getDraftWithReady,
  editDraft,
  flagDraft,
  competitorGap,
  finishDraft,
  listUnseasoned,
  mcpReadyCheck,
  pushToShopify,
  findSimilar,
  importItems,
  getRules,
  listFinds,
  promoteFinds,
  shelfStatus,
  listSpyCandidates,
  addToShelf,
  hideFromShelf,
  unhideOnShelf,
  listStoresShelfStatus,
} from './tools.js';
import { buildWidgetPayload, buildRangeSummary } from '../metrics/snapshots.js';
import { maybeAutoSend } from '../cs/autoSend.js';
import { listPendingForAgent, submitClaudeDraft } from '../cs/claudeQueue.js';
import { registerCsDeskTools } from '../cs/mcpDesk.js';
import { fetchTaskImages, getCopyTask, listPendingCopy, submitClaudeCopy } from '../copyQueue.js';
import { registerPnlDeskTools } from '../pnl/desk/mcp.js';
import { registerMediaBuyerTools } from './mediaBuyerTools.js';
import { registerKitTools } from '../kit/mcp.js';

/** SHA-256 digest of a string as a Buffer. */
function sha256(s) {
  return createHash('sha256').update(String(s)).digest();
}

/** Constant-time token comparison — both sides hashed to equal length. */
function tokenMatches(provided, expected) {
  if (!provided || !expected) return false;
  try {
    return timingSafeEqual(sha256(provided), sha256(expected));
  } catch {
    return false;
  }
}

/** Simple in-memory rate limiter: 120 req/min per IP. */
const rateBuckets = new Map(); // ip → { count, windowStart }
const RATE_LIMIT = 120;
const RATE_WINDOW_MS = 60_000;

function checkRateLimit(ip) {
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket || now - bucket.windowStart > RATE_WINDOW_MS) {
    bucket = { count: 1, windowStart: now };
    rateBuckets.set(ip, bucket);
    return true;
  }
  bucket.count += 1;
  return bucket.count <= RATE_LIMIT;
}

// Prune stale buckets every few minutes to avoid unbounded memory.
setInterval(() => {
  const cutoff = Date.now() - RATE_WINDOW_MS * 2;
  for (const [ip, bucket] of rateBuckets) {
    if (bucket.windowStart < cutoff) rateBuckets.delete(ip);
  }
}, 5 * 60_000).unref();

/** Format a tool result. */
function ok(result) {
  return { content: [{ type: 'text', text: JSON.stringify(result) }] };
}

/** Format a tool error. */
function err(message) {
  return { isError: true, content: [{ type: 'text', text: String(message) }] };
}

/** Register all tools on a fresh McpServer instance. */
function registerTools(server, db, opts = {}) {
  // ── get_shelf ──────────────────────────────────────────────────────────────
  server.tool(
    'get_shelf',
    'List the rolling shelf for a store (open pick candidates waiting for review). Max 50 newest.',
    {
      store: z.string().describe('Store slug, e.g. adler-house or adler-bay'),
      include_off_season: z.boolean().optional().describe('Include out-of-season items (default false)'),
    },
    async ({ store, include_off_season }) => {
      try { return ok(getShelf(db, { store, include_off_season: include_off_season ?? false })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── shelf_status ───────────────────────────────────────────────────────────
  server.tool(
    'shelf_status',
    'Shelf capacity for a store: open picks, limit, daily_new, added_today, slots_available = min(limit-open, daily_new-added_today), open counts by source (spy/find). spy_slots_available also holds back room for pending 1688 finds. Also the store\'s suggestion categories, next_refill_at, season {current, ahead} and candidates_by_category. should_fill=false (stop_reason shelf_full | no_slots_today | not_reviewed_yet | refilled_recently) means skip this store: a full or unreviewed shelf is not topped up. Research flow: shelf_status → list_spy_candidates (mode mix, compact) → judge fit for the categories → add_to_shelf. Claude suggests; a person imports. See get_rules.',
    { store: z.string().describe('Store slug, e.g. adler-house, adler-bay') },
    async ({ store }) => {
      try { return ok(shelfStatus(db, { store })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── list_spy_candidates ────────────────────────────────────────────────────
  server.tool(
    'list_spy_candidates',
    'Competitor (spy) products NOT already on this store\'s shelf, not dismissed, not imported, not hidden, not in its catalog. One per product family. Default mode=mix: 2 best sellers : 1 newest : 1 feed (competitors without best-seller ranks use newest ranks, then feed order); best/new/feed list that source first. Filtered to the store\'s suggestion categories (all_categories=true for all) and junk non-products (gift cards, shipping, insurance… include_junk=true to keep). Season: by default only in-season, next-season (ahead) and evergreen products — off-season best sellers (e.g. summer hits in winter) are left out; season=\'all\' turns that off. best/new ranks are the competitor\'s CURRENT lists only. Compact items: ref, title, price, cur, cat, dept, best, new, stores, src, sea (now|ahead|all), seen; include_image=true adds img+url. Page with limit/offset using total_remaining. Claude judges fit; pass chosen refs to add_to_shelf.',
    {
      store: z.string().describe('Store slug'),
      limit: z.number().int().min(1).max(200).optional().describe('Page size (default 40, max 100)'),
      offset: z.number().int().min(0).optional().describe('Skip this many (default 0)'),
      since: z.string().optional().describe('ISO date/time: only products first seen at or after this'),
      mode: z.enum(['mix', 'best', 'new', 'feed']).optional().describe('Ordering (default mix)'),
      categories: z.array(z.string()).optional().describe('Override the store categories: womens_fashion, mens_fashion, home_kitchen, general'),
      all_categories: z.boolean().optional().describe('Ignore categories (default false)'),
      competitor_store_ids: z.array(z.number().int().positive()).optional().describe('Only these competitor spy store ids'),
      include_image: z.boolean().optional().describe('Add image and product URL (default false)'),
      compact: z.boolean().optional().describe('Compact items (default true)'),
      include_junk: z.boolean().optional().describe('Keep gift cards, shipping, insurance… (default false)'),
      season: z.enum(['in', 'all']).optional().describe('in (default): in season + ahead + evergreen; all: include off-season'),
    },
    async (args) => {
      try {
        return ok(listSpyCandidates(db, {
          ...args, mode: args.mode ?? 'mix', compact: args.compact ?? true, offset: args.offset ?? 0,
        }));
      }
      catch (e) { return err(e.message); }
    },
  );

  // ── list_stores_shelf_status ──────────────────────────────────────────────
  server.tool(
    'list_stores_shelf_status',
    'Compact shelf status for every store in one call: should_fill + stop_reason, categories, open/limit, spy_slots_available, daily imports, next_refill_at. Call this first; if no store has should_fill=true, stop (saves usage).',
    {},
    async () => {
      try { return ok(listStoresShelfStatus(db)); }
      catch (e) { return err(e.message); }
    },
  );

  // ── add_to_shelf ───────────────────────────────────────────────────────────
  server.tool(
    'add_to_shelf',
    'Add spy:<id> refs to a store shelf (source=spy, added_by=claude). Enforces shelf limit, daily_new, duplicates, dismissed/imported/hidden; max 50 refs. Partial success: returns added[], rejected[{ref,reason}] and the new shelf_status. Idempotent. dry_run=true changes nothing. Never imports, publishes, or touches price/compare-at/COGS.',
    {
      store: z.string().describe('Store slug'),
      refs: z.array(z.string()).min(1).max(50).describe('Refs like spy:123 (max 50)'),
      dry_run: z.boolean().optional().describe('Report what would happen without changing anything (default false)'),
      allow_off_category: z.boolean().optional().describe('Allow products outside the store suggestion categories (default false → category_mismatch)'),
    },
    async ({ store, refs, dry_run, allow_off_category }) => {
      try { return ok(addToShelf(db, { store, refs, dry_run: dry_run ?? false, allow_off_category: allow_off_category ?? false })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── hide_from_shelf ────────────────────────────────────────────────────────
  server.tool(
    'hide_from_shelf',
    'Reversibly hide open shelf picks (off-profile for this store) WITHOUT the permanent dismiss. Hidden picks free their slot and are not re-added by auto-fill. Undo with unhide_on_shelf. Max 50 ids.',
    {
      store: z.string().describe('Store slug'),
      ids: z.array(z.number().int().positive()).min(1).max(50).describe('Pick item ids (from get_shelf)'),
    },
    async ({ store, ids }) => {
      try { return ok(hideFromShelf(db, { store, ids })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── unhide_on_shelf ────────────────────────────────────────────────────────
  server.tool(
    'unhide_on_shelf',
    'Restore hidden picks to open. Rejects with shelf_full if the shelf has no room. Max 50 ids.',
    {
      store: z.string().describe('Store slug'),
      ids: z.array(z.number().int().positive()).min(1).max(50).describe('Pick item ids'),
    },
    async ({ store, ids }) => {
      try { return ok(unhideOnShelf(db, { store, ids })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── import_from_shelf ──────────────────────────────────────────────────────
  server.tool(
    'import_from_shelf',
    'Import shelf picks through Import v2 (same as Spy Competitors import): fetches the competitor product, builds options + variant thumbnails, and queues the job for copy in the store language and Review. Returns per-pick results {id, job_id, error}. Draft only — never published. Max 50 ids.',
    {
      store: z.string().describe('Store slug'),
      ids: z.array(z.number().int().positive()).max(50).describe('Pick item ids to import'),
    },
    async ({ store, ids }) => {
      try { return ok(await importFromShelf(db, { store, ids })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── dismiss ────────────────────────────────────────────────────────────────
  server.tool(
    'dismiss',
    'Dismiss shelf picks — they will never return to that store. Max 50 ids.',
    {
      store: z.string().describe('Store slug'),
      ids: z.array(z.number().int().positive()).max(50).describe('Pick item ids to dismiss'),
    },
    async ({ store, ids }) => {
      try { return ok(dismissPicks(db, { store, ids })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── set_season ─────────────────────────────────────────────────────────────
  server.tool(
    'set_season',
    'Set the season on pick items (and their source). season: Winter | Summer | Evergreen. Records the label as Claude-assigned (season_source = \'claude\').',
    {
      ids: z.array(z.number().int().positive()).describe('Pick item ids'),
      season: z.enum(['Winter', 'Summer', 'Evergreen']).describe('Season to assign'),
    },
    async ({ ids, season }) => {
      try { return ok(setSeason(db, { ids, season })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── list_drafts ────────────────────────────────────────────────────────────
  server.tool(
    'list_drafts',
    'List import jobs (drafts) for a store. status: review (default) | ready | in_progress | failed | all.',
    {
      store: z.string().describe('Store slug'),
      status: z.enum(['review', 'ready', 'in_progress', 'failed', 'all']).optional().describe('Lane filter (default: review)'),
    },
    async ({ store, status }) => {
      try { return ok(listDrafts(db, { store, status })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── get_draft ──────────────────────────────────────────────────────────────
  server.tool(
    'get_draft',
    'Get one import job: title, SEO, description, price/compare_at (read-only), variant option values, images, flags, open doubts, ready check summary, push status. See get_rules for limits.',
    { id: z.string().describe('Job id (ij_…)') },
    async ({ id }) => {
      try { return ok(getDraftWithReady(db, { id })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── edit_draft ─────────────────────────────────────────────────────────────
  server.tool(
    'edit_draft',
    'Edit a draft import job. Allowed: title, seo_title, description, keywords, variant_renames, variant_remove, image_order, image_remove. Forbidden: price, compare_at, status, tags.',
    {
      id: z.string().describe('Job id'),
      patch: z.object({
        title: z.string().optional(),
        seo_title: z.string().optional(),
        description: z.string().optional(),
        keywords: z.string().optional(),
        variant_renames: z.array(z.object({
          option: z.string(),
          from: z.string(),
          to: z.string(),
        })).optional().describe('Rename option values'),
        variant_remove: z.array(z.object({
          option: z.string(),
          value: z.string(),
        })).optional().describe('Remove option values'),
        image_order: z.array(z.string()).optional().describe('Image keys in desired order'),
        image_remove: z.string().optional().describe('Image key to move to supplier tray'),
      }).describe('Fields to update'),
    },
    async ({ id, patch }) => {
      try { return ok(editDraft(db, { id, patch })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── flag ───────────────────────────────────────────────────────────────────
  server.tool(
    'flag',
    'Add a question/doubt to a draft (kind: claude_flag). Appears in the desk doubts panel. Deduplicates on exact question text.',
    {
      id: z.string().describe('Job id'),
      question: z.string().max(280).describe('Question to flag (max 280 chars)'),
      options: z.array(z.string()).optional().describe('Answer options (default: ["Yes","No","Not sure"])'),
    },
    async ({ id, question, options }) => {
      try { return ok(flagDraft(db, { id, question, options })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── competitor_gap ─────────────────────────────────────────────────────────
  server.tool(
    'competitor_gap',
    'Top competitor best-sellers whose family is not in a store\'s catalog and not already dismissed/imported.',
    {
      store: z.string().describe('Store slug'),
      limit: z.number().int().min(1).max(50).optional().describe('Max results (default 20, max 50)'),
    },
    async ({ store, limit }) => {
      try { return ok(competitorGap(db, { store, limit })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── finish_draft ───────────────────────────────────────────────────────────
  server.tool(
    'finish_draft',
    'Run the auto-finish step on a draft: clean variant labels, reorder photos, polish the title. Returns changes made and any flags raised. Refuses already-pushed jobs.',
    { id: z.string().describe('Job id (ij_…)') },
    async ({ id }) => {
      try { return ok(finishDraft(db, { id })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── list_unseasoned ────────────────────────────────────────────────────────────
  server.tool(
    'list_unseasoned',
    'List open shelf picks with no season label yet (season_source = \'\'), newest first. Use set_season to label them.',
    {
      store: z.string().describe('Store slug'),
      limit: z.number().int().min(1).max(50).optional().describe('Max results (default 25, max 50)'),
    },
    async ({ store, limit }) => {
      try { return ok(listUnseasoned(db, { store, limit: limit ?? 25 })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── ready_check ────────────────────────────────────────────────────────────
  server.tool(
    'ready_check',
    'Audit a draft job for push-readiness. Returns ok, errors (block Active), warnings (informational only). Read-only. See get_rules for what each check means.',
    { job_id: z.string().describe('Job id (ij_…)') },
    async ({ job_id }) => {
      try { return ok(mcpReadyCheck(db, { job_id })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── push_to_shopify ────────────────────────────────────────────────────────
  server.tool(
    'push_to_shopify',
    'Push a job to Shopify. active:false (default) = draft, no ready_check required. active:true requires MCP_ALLOW_ACTIVE env, all ready_check errors to pass, and the per-store daily_active_cap not reached. Products land as drafts in Review; imports land in Review as drafts. See get_rules for the full workflow.',
    {
      job_id: z.string().describe('Job id (ij_…)'),
      active: z.boolean().optional().default(false).describe('true = publish as Active. Requires MCP_ALLOW_ACTIVE=1 and clean ready_check.'),
    },
    async ({ job_id, active }) => {
      try { return ok(await pushToShopify(db, { job_id, active }, opts)); }
      catch (e) { return err(e.message); }
    },
  );

  // ── find_similar ───────────────────────────────────────────────────────────
  server.tool(
    'find_similar',
    'Find competitor/finds products similar to a seed product. Use competitor_gap or get_shelf to get refs (spy:<id> or find:<id>). Best-seller refs work well as seeds. Returns items with their own ref for use in import_items. See get_rules for the workflow.',
    {
      store: z.string().describe('Store slug (adler-house or adler-bay)'),
      product_ref: z.string().describe('Seed ref: spy:<id> or find:<id>'),
      limit: z.number().int().min(1).max(30).optional().default(12).describe('Max results (default 12, max 30)'),
    },
    async ({ store, product_ref, limit }) => {
      try { return ok(findSimilar(db, { store, product_ref, limit })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── import_items ───────────────────────────────────────────────────────────
  server.tool(
    'import_items',
    'Import spy: or find: refs via the pipeline. Products land in Review as drafts — never published. Missing 1688 links are fine (marked Needs 1688; ready_check will warn about missing cost). Max 25 refs. Respects the daily import cap shared with shelf imports. See get_rules.',
    {
      store: z.string().describe('Store slug'),
      refs: z.array(z.string()).max(25).describe('Refs to import: spy:<id> or find:<id>'),
    },
    async ({ store, refs }) => {
      try { return ok(await importItems(db, { store, refs })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── get_rules ──────────────────────────────────────────────────────────────
  server.tool(
    'get_rules',
    'Get the MOAR Desk rules doc: pricing rules, title/SEO limits, size chart rules, ready_check definitions, MCP guardrails, and recommended chat workflow.',
    {},
    async () => {
      try { return ok({ rules: getRules() }); }
      catch (e) { return err(e.message); }
    },
  );

  // ── list_finds ─────────────────────────────────────────────────────────────
  server.tool(
    'list_finds',
    'List 1688 Finds with status=new that are waiting to be promoted to a shelf. Read-only.',
    {
      since: z.string().optional().describe('ISO date string — only return finds created after this date'),
      supplier: z.string().optional().describe('Filter by supplier host, e.g. 1688.com'),
      limit: z.number().int().min(1).max(200).optional().describe('Max results (default 50)'),
    },
    async ({ since, supplier, limit }) => {
      try { return ok(listFinds(db, { since, supplier, limit })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── promote_finds ──────────────────────────────────────────────────────────
  server.tool(
    'promote_finds',
    'Add specific 1688 Finds to a store\'s AI Picks shelf. Respects pick_finds_max setting. Finds are imported through the browser queue when accepted — never direct server publish.',
    {
      store: z.string().describe('Store slug, e.g. adler-house'),
      find_ids: z.array(z.number().int().positive()).max(50).describe('IDs of finds to promote (from list_finds)'),
    },
    async ({ store, find_ids }) => {
      try { return ok(promoteFinds(db, { store, find_ids })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── cs_list_pending_drafts ─────────────────────────────────────────────────
  server.tool(
    'cs_list_pending_drafts',
    'Customer support: list tickets waiting for a draft (oldest first), for Claude or Grok Bot. Each has the full labelled thread (customer vs us), LIVE Shopify order facts (looked up again now: items, tracking, refunds, how the order was matched), edge-case flags, the customer\'s other tickets, the policy decision, store persona and the playbook. Revise requests carry revise.instruction and current_draft: rewrite it and submit with cs_submit_draft. Read-only apart from marking them claimed. Never sends anything.',
    {
      store: z.string().optional().describe('Store slug, e.g. adler-house'),
      limit: z.number().int().min(1).max(50).optional().describe('Max tickets (default 20)'),
    },
    async ({ store, limit }) => {
      try { return ok(await listPendingForAgent(db, { store, limit })); }
      catch (e) { return err(e.message); }
    },
  );

  // ── cs_submit_draft ────────────────────────────────────────────────────────
  server.tool(
    'cs_submit_draft',
    'Customer support: save a drafted reply for a ticket. The draft waits for human review; this tool cannot send, approve, mark spam or change the offer.',
    {
      ticket_id: z.number().int().positive(),
      body: z.string().min(1).max(8000).describe('Plain-text email reply, no placeholders'),
      intent: z.string().max(40).optional(),
      is_spam: z.boolean().optional(),
      confidence: z.number().min(0).max(1).optional(),
      customer_language: z.string().max(40).optional(),
      customer_translation_en: z.string().max(8000).optional(),
      draft_translation_en: z.string().max(8000).optional(),
      needs_manager: z.boolean().optional(),
      manager_reason: z.string().max(500).optional(),
      supplier_note: z.string().max(2000).optional(),
      agent: z.enum(['claude', 'grok']).optional().describe('Who wrote it (shown on the draft). Default claude.'),
    },
    async ({ ticket_id, ...payload }) => {
      try {
        const result = submitClaudeDraft(db, ticket_id, payload);
        const auto = await maybeAutoSend(db, result.ticket_id).catch(() => null); // off by default per store
        return ok(auto?.sent ? { ...result, auto_sent: true, sent: true } : result);
      }
      catch (e) { return err(e.message); }
    },
  );

  // ── Claude copy queue (imports wait for a Claude session to write their copy) ──
  server.tool(
    'copy_list_pending',
    'Imports: list products waiting for Claude to write their listing copy (titles, description, SEO, variants), oldest first. Summaries only: call copy_get_task for one, then copy_submit. Read-only. Imports not written before their deadline fall back to Vertex.',
    {
      store: z.string().optional().describe('Store slug, e.g. adler-house'),
      limit: z.number().int().min(1).max(50).optional().describe('Max items (default 20)'),
    },
    async ({ store, limit }) => {
      try { return ok(listPendingCopy(db, { store, limit })); }
      catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'copy_get_task',
    'Imports: the full copy brief for one waiting product: the exact prompts the desk would send to Vertex, the brand name to use, store market and language, and the product photos as images. Follow brief.instructions, then call copy_submit. Never write prices.',
    {
      job_id: z.string().min(1).describe('job_id from copy_list_pending'),
      include_images: z.boolean().optional().describe('Attach product photos (default true)'),
    },
    async ({ job_id, include_images }) => {
      try {
        const task = getCopyTask(db, job_id);
        const content = [{ type: 'text', text: JSON.stringify(task) }];
        if (include_images !== false) {
          const photos = await fetchTaskImages(task.brief?.image_urls || []);
          for (const photo of photos) content.push({ type: 'image', data: photo.data, mimeType: photo.mimeType });
          if (!photos.length && (task.brief?.image_urls || []).length) {
            content.push({ type: 'text', text: 'Photos could not be fetched. Work from the text and image_urls.' });
          }
          const chartUrl = task.brief?.size_chart?.image_url;
          if (chartUrl) {
            // Larger edge so the numbers stay readable on tall chart images.
            const [chart] = await fetchTaskImages([chartUrl], { max: 1, maxEdge: 1600 });
            content.push({ type: 'text', text: chart ? 'Size chart photo (for listing.size_chart):' : 'The size chart photo could not be fetched; leave size_chart out.' });
            if (chart) content.push({ type: 'image', data: chart.data, mimeType: chart.mimeType });
          }
        }
        return { content };
      } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'copy_submit',
    'Imports: save the listing copy Claude wrote for a waiting product. It runs the same checks as Vertex copy; on a problem it returns the list so you can fix and resubmit. The import then finishes on its own and waits for human review. This tool cannot publish, approve or set prices.',
    {
      job_id: z.string().min(1),
      understand: z.union([z.record(z.string(), z.any()), z.string()]).optional().describe('Import v2 only: the understand JSON from brief.understand.system'),
      listing: z.union([z.record(z.string(), z.any()), z.string()]).describe('The listing JSON from brief.listing.system'),
    },
    async ({ job_id, understand, listing }) => {
      try { return ok(await submitClaudeCopy(db, job_id, { understand, listing })); }
      catch (e) { return err(`Not saved: ${e.message}`); }
    },
  );

  // ── R99 CS desk tools: settings, playbook, change log, tickets, revise, metrics ──
  // None of them can send an email, issue a refund or cancel an order.
  registerCsDeskTools(server, db);

  // ── R107 PNL desk tools (month read, invoices, change log, manual cells) ──
  registerPnlDeskTools(server, db, opts);

  // ── Media buyer snapshot + wide read-only desk access (any MCP client) ──
  registerMediaBuyerTools(server, db, opts);

  // ── Store Kit: Claude writes store pages on the owner's plan ──
  registerKitTools(server, db);

  // ── tracking_summary (R108, read-only) ─────────────────────────────────────
  server.tool(
    'tracking_summary',
    'Tracking: plain-English status per store for Google (server conversions) and Meta CAPI: orders sent / not sent and why, click match %, email/phone %, products %, top Google errors, Composio calls this month vs the free limit, and what to fix. Local DB only, zero external calls.',
    {
      store: z.string().optional().describe('Store slug; omit for all stores'),
      days: z.number().int().min(1).max(90).optional().describe('Look-back window, default 7'),
    },
    async ({ store, days }) => {
      try {
        const { trackingSummary, trackingSummaryAll } = await import('../tracking/summary.js');
        return ok(store ? trackingSummary(db, store, { days: days || 7 }) : trackingSummaryAll(db, { days: days || 7 }));
      } catch (e) { return err(e.message); }
    },
  );

  // ── command_center_snapshot (R92, read-only) ───────────────────────────────
  server.tool(
    'command_center_snapshot',
    'Command Center: read live DB-cached today + MTD revenue, orders, ad spend, net profit, MER and Google ROAS (all stores + per store) from metrics_daily_snapshot. Fast, zero external API calls.',
    {
      store: z.string().optional().describe('Store slug; omit for all stores'),
      range: z.enum(['widget', 'today', 'yesterday', '7d', 'mtd', '30d']).optional().describe("Default 'widget' = today + MTD payload"),
    },
    { readOnlyHint: true, destructiveHint: false },
    async ({ store, range }) => {
      try {
        const nowIso = typeof opts.nowIso === 'function' ? opts.nowIso() : (opts.nowIso || new Date().toISOString());
        if (!range || range === 'widget') {
          const payload = buildWidgetPayload(db, { nowIso });
          if (store) payload.stores = payload.stores.filter((s) => s.slug === store);
          return ok(payload);
        }
        return ok(buildRangeSummary(db, range, { store: store || null, nowIso }));
      } catch (e) { return err(e.message); }
    },
  );
}

/**
 * Mount POST /mcp/:token (and GET/DELETE → 405).
 * Call before the static/SPA fallback and /api 404 handler.
 */
export function mountMcp(app, db, opts = {}) {
  const tokenEnv = (process.env.MCP_TOKEN || '').trim();
  // Feature off when token not set or too short
  if (!tokenEnv || tokenEnv.length < 32) {
    app.use('/mcp', (_req, res) => res.status(404).json({ error: 'Not found.' }));
    return;
  }

  // GET/DELETE on any /mcp/* → 405
  app.get('/mcp/:token', (_req, res) => res.status(405).json({ error: 'Method not allowed' }));
  app.delete('/mcp/:token', (_req, res) => res.status(405).json({ error: 'Method not allowed' }));

  app.post('/mcp/:token', async (req, res) => {
    // Rate limit by IP — no token or URL in the response
    if (!checkRateLimit(req.ip || '')) {
      return res.status(429).json({ error: 'Too many requests.' });
    }

    // Constant-time token check — wrong token → 404 (never 401/403)
    if (!tokenMatches(req.params.token, tokenEnv)) {
      return res.status(404).json({ error: 'Not found.' });
    }

    // Build a fresh stateless McpServer per request
    const server = new McpServer({ name: 'moar-desk', version: '1.0.0' });
    registerTools(server, db, opts);

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      // Log only a generic message — never the token or URL
      console.error('[mcp] request error:', e.message || 'unknown');
      if (!res.headersSent) res.status(500).json({ error: 'Internal error.' });
    }
  });
}
