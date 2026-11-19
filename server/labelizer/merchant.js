// Composio Google Merchant client for Labelizer.
//
// HARD RULES:
//   - Only allow-listed slugs.
//   - UPSERT top-level args: only parent_account_name, data_source, body.
//   - body.productAttributes: only mapped customLabelN keys; never slot 2; never an occupied slot.
//   - Never GOOGLE_MERCHANT_UPDATE_PRODUCT.
//   - Calls go through the MCP transport (mcpSearch pattern from ads).

import { execute, composioTransport } from '../ads/composio.js';
import { mcpExecuteTool } from '../ads/composioMcp.js';

const READ_SLUGS = new Set([
  'GOOGLE_MERCHANT_LIST_PRODUCTS',
  'GOOGLE_MERCHANT_LIST_DATA_SOURCES',
  'GOOGLE_MERCHANT_LIST_ACCOUNT_ISSUES',
  'GOOGLE_MERCHANT_GET_PRODUCT',
]);

const WRITE_SLUGS = new Set([
  'GOOGLE_MERCHANT_CREATE_DATA_SOURCE',
  'GOOGLE_MERCHANT_UPSERT_PRODUCT_INPUT',
]);

const ALL_ALLOWED = new Set([...READ_SLUGS, ...WRITE_SLUGS]);

// Allowed top-level arg keys for UPSERT
const ALLOWED_UPSERT_TOP_KEYS = new Set(['parent_account_name', 'data_source', 'body']);

function guardSlug(slug) {
  if (!ALL_ALLOWED.has(slug)) {
    throw new Error(`Composio slug '${slug}' is not on the Labelizer allow-list.`);
  }
}

const ALLOWED_BODY_KEYS = new Set(['offerId', 'contentLanguage', 'feedLabel', 'productAttributes']);

function guardUpsertArgs(args, supplementalDsId, occupiedSlots = []) {
  if (!supplementalDsId) throw new Error('No supplemental data source ID stored. Create one first.');

  // Check top-level keys
  for (const key of Object.keys(args)) {
    if (!ALLOWED_UPSERT_TOP_KEYS.has(key)) {
      throw new Error(`Top-level arg '${key}' is not allowed in a Labelizer upsert.`);
    }
  }

  const ds = String(args.data_source ?? '');
  if (ds !== String(supplementalDsId)) {
    throw new Error(`UPSERT must target our supplemental source (${supplementalDsId}), not '${ds}'.`);
  }

  // Check body keys
  const body = args.body ?? {};
  for (const key of Object.keys(body)) {
    if (!ALLOWED_BODY_KEYS.has(key)) {
      throw new Error(`Body key '${key}' is not allowed in a Labelizer upsert. Allowed: ${[...ALLOWED_BODY_KEYS].join(', ')}.`);
    }
  }

  const attrs = body.productAttributes ?? {};
  for (const key of Object.keys(attrs)) {
    const m = /^customLabel(\d)$/.exec(key);
    if (!m) throw new Error(`productAttributes key '${key}' is not a customLabel field.`);
    const slot = Number(m[1]);
    if (slot === 2) throw new Error('customLabel2 (slot 2) is permanently blocked.');
    if (occupiedSlots.includes(slot)) throw new Error(`Slot ${slot} is occupied by the primary feed.`);
  }
}

export async function merchantExecute(slug, args, account = {}, { supplementalDsId = null, occupiedSlots = [] } = {}, fetchImpl = fetch) {
  guardSlug(slug);
  if (slug === 'GOOGLE_MERCHANT_UPSERT_PRODUCT_INPUT') {
    guardUpsertArgs(args, supplementalDsId, occupiedSlots);
  }
  // Consumer ck_ keys only work over Composio Connect MCP, which runs app tools
  // through COMPOSIO_MULTI_EXECUTE_TOOL. Guards above always run first.
  if (composioTransport() === 'mcp') {
    return mcpExecuteTool(slug, args, {
      fetchImpl,
      account: account.composio_connected_account_id || undefined,
      thought: 'MOAR Labelizer Merchant Center call',
    });
  }
  return execute(slug, args, account, fetchImpl);
}

/**
 * Build a UPSERT args object in the real Composio shape.
 * body.productAttributes uses customLabelN keys.
 * Never includes slot 2 or occupied slots.
 */
export function buildUpsertArgs({ offerId, feedLabel, contentLanguage, labelsBySlot = {}, dataSource, parentAccountName }) {
  const productAttributes = {};
  for (const [slot, val] of Object.entries(labelsBySlot)) {
    const n = Number(slot);
    if (n === 2) continue; // never slot 2
    productAttributes[`customLabel${n}`] = val;
  }
  return {
    parent_account_name: parentAccountName || '',
    data_source: dataSource,
    body: {
      offerId,
      feedLabel,
      contentLanguage,
      productAttributes,
    },
  };
}
