// Phase 0 — read-only GMC baseline scan.
// Writes stay disabled until this report is reviewed and confirmed in the UI.

import { merchantExecute } from './merchant.js';

/**
 * List all products from Merchant Center and collect custom_label snapshots.
 * Handles pagination via nextPageToken.
 *
 * @param {object} account  { composio_connected_account_id, composio_user_id, merchant_id }
 * @returns {Array<object>}  one entry per product with custom_label_0..4
 */
export async function scanGmcBaseline(account) {
  const products = [];
  let cursor;
  do {
    const args = { parent_account_name: `accounts/${account.merchant_id}` };
    if (cursor) args.cursor = cursor;
    const data = await merchantExecute('GOOGLE_MERCHANT_LIST_PRODUCTS', args, account);
    const resources = data?.resources || data?.products || [];
    for (const p of resources) {
      products.push({
        offer_id: String(p.offerId ?? p.offer_id ?? ''),
        title: String(p.title ?? ''),
        custom_label_0: String(p.customLabel0 ?? p.custom_label_0 ?? ''),
        custom_label_1: String(p.customLabel1 ?? p.custom_label_1 ?? ''),
        custom_label_2: String(p.customLabel2 ?? p.custom_label_2 ?? ''),
        custom_label_3: String(p.customLabel3 ?? p.custom_label_3 ?? ''),
        custom_label_4: String(p.customLabel4 ?? p.custom_label_4 ?? ''),
        issues: p.issues ?? p.itemIssues ?? [],
      });
    }
    cursor = data?.nextPageToken ?? data?.next_page_token ?? data?.cursor ?? null;
  } while (cursor);
  return products;
}

/**
 * List all data sources from Merchant Center.
 *
 * @param {object} account
 * @returns {Array<object>}
 */
export async function scanDataSources(account) {
  const data = await merchantExecute('GOOGLE_MERCHANT_LIST_DATA_SOURCES', { parent_account_name: `accounts/${account.merchant_id}` }, account);
  return data?.dataSources ?? data?.data_sources ?? data?.resources ?? [];
}

/**
 * Analyze a baseline snapshot to determine slot usage.
 *
 * @param {Array<object>} baseline  output of scanGmcBaseline
 * @returns {object}  { 0: { count, pct }, 1: {...}, ... }
 */
export function analyzeSlotUsage(baseline) {
  const counts = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0 };
  for (const p of baseline) {
    for (let i = 0; i <= 4; i++) {
      if ((p[`custom_label_${i}`] ?? '').trim()) counts[i]++;
    }
  }
  const total = baseline.length || 1;
  return Object.fromEntries(
    Object.entries(counts).map(([slot, count]) => [
      slot,
      { count, pct: Math.round((count / total) * 100) },
    ]),
  );
}

/**
 * Suggest which slots Labelizer should use.
 * Slot 2 is always blocked. Slots used by Simprosys (above occupiedThresholdPct) are blocked.
 *
 * @param {object} slotUsage  output of analyzeSlotUsage
 * @param {number} [occupiedThresholdPct=5]
 * @returns {{ occupied: number[], free: number[], suggested: { season: number|null, performance: number|null } }}
 */
export function suggestSlotMap(slotUsage, occupiedThresholdPct = 5) {
  const occupied = new Set([2]);
  for (const [slot, { pct }] of Object.entries(slotUsage)) {
    if (pct >= occupiedThresholdPct) occupied.add(Number(slot));
  }
  const free = [0, 1, 3, 4].filter((s) => !occupied.has(s));
  return {
    occupied: [...occupied].sort((a, b) => a - b),
    free,
    suggested: {
      season: free[0] ?? null,
      performance: free[1] ?? null,
    },
  };
}

/**
 * Run the full Phase 0 scan and return a report object.
 * This is read-only. Nothing is written to GMC.
 *
 * @param {object} account  { composio_connected_account_id, composio_user_id, merchant_id }
 * @returns {object}  scan report
 */
export async function runScan(account) {
  const [baseline, dataSources] = await Promise.all([
    scanGmcBaseline(account),
    scanDataSources(account),
  ]);

  const slotUsage = analyzeSlotUsage(baseline);
  const { occupied, free, suggested } = suggestSlotMap(slotUsage);

  // Identify Simprosys primary feed by looking for the largest/known source
  const primarySource = dataSources.find(
    (ds) => (ds.type === 'PRIMARY' || ds.displayName?.toLowerCase().includes('simprosys') || ds.name?.toLowerCase().includes('simprosys')),
  ) ?? dataSources[0] ?? null;

  const supplementalSources = dataSources.filter(
    (ds) => ds.type === 'SUPPLEMENTAL' || ds.type === 'supplemental',
  );

  // Count disapprovals from product-level issues
  let disapproved_count = 0;
  for (const p of baseline) {
    const issues = p.issues || [];
    if (issues.some((i) => /disapproved/i.test(i.resolution ?? i.servability ?? i.severity ?? ''))) {
      disapproved_count++;
    }
  }

  return {
    scanned_at: new Date().toISOString(),
    product_count: baseline.length,
    disapproved_count,
    slot_usage: slotUsage,
    occupied_slots: occupied,
    free_slots: free,
    suggested_slot_map: suggested,
    primary_source: primarySource ? {
      id: primarySource.name ?? primarySource.id ?? '',
      display_name: primarySource.displayName ?? primarySource.display_name ?? '',
      feed_label: primarySource.feedLabel ?? primarySource.feed_label ?? '',
      content_language: primarySource.contentLanguage ?? primarySource.content_language ?? '',
    } : null,
    supplemental_sources: supplementalSources.map((ds) => ({
      id: ds.name ?? ds.id ?? '',
      display_name: ds.displayName ?? ds.display_name ?? '',
    })),
    all_sources: dataSources.map((ds) => ({
      id: ds.name ?? ds.id ?? '',
      display_name: ds.displayName ?? ds.display_name ?? '',
      type: ds.type ?? '',
    })),
  };
}
