// R68: Meta CAPI backfill — ingests orders into tracking_meta_events
// but NEVER sends them. Days clamped to 1–7.

import { ingestMetaOrder } from './metaCapi.js';
import { findPixelEvent } from './pixel.js';

export function runMetaBackfill(db, store, { days = 7 } = {}) {
  const d = Math.max(1, Math.min(7, Number(days) || 7));
  const sinceMs = Date.now() - d * 86_400_000;
  const sinceIso = new Date(sinceMs).toISOString();

  // Find orders from tracking_upload_queue within the window
  const rows = db.prepare(
    `SELECT order_id, order_name, order_created_at, value, currency
     FROM tracking_upload_queue
     WHERE store_slug = ? AND event_type = 'conversion' AND order_created_at >= ?
     ORDER BY order_created_at ASC`,
  ).all(store.slug, sinceIso);

  const counts = { found: rows.length, queued: 0, skipped: 0, no_consent: 0, expired: 0, skipped_no_ua: 0 };

  for (const row of rows) {
    // Find pixel row for this order
    const pixelRow = findPixelEvent(db, store.slug, '', row.order_id);

    // Build a minimal order shape
    const order = {
      id: row.order_id,
      name: row.order_name,
      processedAt: row.order_created_at,
      test: false,
      cancelledAt: null,
      displayFinancialStatus: 'PAID',
      sourceName: 'web',
      app: { name: 'Online Store' },
      currentSubtotalPriceSet: { shopMoney: { amount: String(row.value), currencyCode: row.currency } },
      currentTotalTaxSet: { shopMoney: { amount: '0' } },
      taxesIncluded: false,
      customer: {},
    };

    const result = ingestMetaOrder(db, store, order, { pixelRow, source: 'backfill' });
    if (result === 'queued') counts.queued++;
    else if (result === 'no_consent') counts.no_consent++;
    else if (result === 'expired') counts.expired++;
    else if (result === 'skipped_no_ua') counts.skipped_no_ua++;
    else counts.skipped++;
  }

  return counts;
}
