// Store Kit MCP tools: a Claude session on the owner's plan writes store pages
// (policies, About, FAQ, home, product copy, banner copy) queued in the desk.
import { z } from 'zod';
import { listPendingTasks, submitTask, taskBrief } from './writer.js';
import { ensureKitSchema } from './schema.js';

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });
const err = (message) => ({ content: [{ type: 'text', text: JSON.stringify({ error: message }) }], isError: true });

export function registerKitTools(server, db) {
  ensureKitSchema(db);

  server.tool(
    'kit_list_pending',
    'Store Kit: list store pages waiting for Claude to write (policies, About, Contact, FAQ, home, product copy, banner copy), oldest first. Then call kit_get_task and kit_submit. Read-only.',
    { limit: z.number().int().min(1).max(50).optional() },
    async ({ limit }) => {
      try { return ok(listPendingTasks(db, { limit })); } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'kit_get_task',
    'Store Kit: the full brief for one task: house rules (system), each page prompt with the brand FACTS block, and excerpts of pages already written. Write every page in one go so wording stays identical, then call kit_submit.',
    { task_id: z.string().min(1) },
    async ({ task_id }) => {
      try { return ok(taskBrief(db, task_id)); } catch (e) { return err(e.message); }
    },
  );

  server.tool(
    'kit_submit',
    'Store Kit: save the HTML Claude wrote, keyed by page key. Runs the consistency check (facts, emails, phones, day ranges, payment methods, risky claims) and returns issues to fix; resubmit only the affected pages. Cannot publish anything.',
    {
      task_id: z.string().min(1),
      pages: z.record(z.string(), z.string()).describe('{ "<page key>": "<html>" }'),
    },
    async ({ task_id, pages }) => {
      try { return ok(submitTask(db, task_id, pages)); } catch (e) { return err(`Not saved: ${e.message}`); }
    },
  );
}
