// Send-later tick. The only background caller of sendTicket besides low-risk auto-send:
// it sends a ticket a human already approved (approved / qa_approved) and scheduled,
// and only if the draft is still the one that was approved.
import { realGmailAdapter } from './gmail.js';
import { sendTicket, SENDABLE } from './send.js';
import { clearSchedule, logEvent } from './workflow.js';

const latestDraftId = (db, ticketId) => db.prepare('SELECT id FROM cs_drafts WHERE ticket_id = ? ORDER BY version DESC LIMIT 1').get(ticketId)?.id ?? null;

export async function runScheduledSends(db, { now = Date.now(), adapterFor = realGmailAdapter, mock } = {}) {
  const due = db.prepare(`SELECT * FROM cs_tickets WHERE scheduled_send_at IS NOT NULL AND scheduled_send_at <= ? ORDER BY scheduled_send_at, id`)
    .all(new Date(now).toISOString());
  const result = { sent: 0, dropped: 0, errors: 0 };
  for (const ticket of due) {
    const drop = (reason) => {
      clearSchedule(db, ticket.id);
      logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'schedule_dropped', detail: reason, now });
      result.dropped += 1;
    };
    if (!SENDABLE.has(ticket.status)) { drop(`status is '${ticket.status}'`); continue; }
    if (latestDraftId(db, ticket.id) !== ticket.scheduled_draft_id) { drop('draft changed'); continue; }
    clearSchedule(db, ticket.id); // cleared before sending so a slow send is never picked up twice
    const sent = await sendTicket(db, ticket.id, { adapterFor, ...(mock === undefined ? {} : { mock }) });
    if (sent.error) {
      logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'schedule_dropped', detail: `send failed: ${sent.error}`, now });
      result.errors += 1;
    } else {
      logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'scheduled_sent', now });
      result.sent += 1;
    }
  }
  return result;
}
