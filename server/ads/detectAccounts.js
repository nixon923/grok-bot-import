// Read-only: list Google Ads customers the Composio connection can see,
// and expand manager (MCC) accounts to their client accounts so we can
// auto-fill login_customer_id when a client is only reachable via a manager.
import { mcpExecuteTool, NOT_CONFIGURED_CONNECTION } from './composioMcp.js';
import { searchGaql } from './composio.js';
import { digits } from './googleAdsArgs.js';

const CLIENT_GAQL = [
  'SELECT customer_client.id, customer_client.descriptive_name, customer_client.manager, customer_client.status',
  'FROM customer_client',
  "WHERE customer_client.status = 'ENABLED'",
].join(' ');

export function parseAccessibleCustomerIds(result) {
  const resourceNames = Array.isArray(result?.resource_names) ? result.resource_names
    : Array.isArray(result?.resourceNames) ? result.resourceNames
    : Array.isArray(result) ? result
    : [];
  return [...new Set(resourceNames
    .map((name) => String(name).replace(/^customers\//, '').replace(/\D/g, ''))
    .filter((id) => id.length >= 6))];
}

function clientFromRow(row) {
  const cc = row?.customerClient || row?.customer_client || {};
  const customer_id = digits(cc.id);
  if (!customer_id) return null;
  return {
    customer_id,
    name: String(cc.descriptive_name || cc.descriptiveName || ''),
    is_manager: cc.manager === true || cc.manager === 'true',
  };
}

function upsertAccount(list, entry) {
  const existing = list.find((a) => a.customer_id === entry.customer_id);
  if (!existing) {
    list.push(entry);
    return;
  }
  if (entry.name && !existing.name) existing.name = entry.name;
  existing.is_manager = existing.is_manager || entry.is_manager;
  if (entry.login_customer_id) existing.login_customer_id = entry.login_customer_id;
}

export async function listAccessibleAccounts({
  composioAccount = '',
  executeTool = mcpExecuteTool,
  search = searchGaql,
} = {}) {
  if (!String(composioAccount || '').trim()) {
    const err = new Error(NOT_CONFIGURED_CONNECTION);
    err.code = 'not_configured';
    throw err;
  }
  const result = await executeTool(
    'GOOGLEADS_LIST_ACCESSIBLE_CUSTOMERS',
    {},
    { googleadsAccount: composioAccount || null, thought: 'MOAR read-only: list accessible Google Ads customers' },
  );
  const accessibleIds = parseAccessibleCustomerIds(result);
  const accounts = [];

  for (const id of accessibleIds) {
    upsertAccount(accounts, {
      customer_id: id,
      name: '',
      is_manager: false,
      login_customer_id: '',
    });
    try {
      const rows = await search(
        CLIENT_GAQL,
        { customer_id: id, login_customer_id: id, composio_googleads_account: composioAccount || '' },
      );
      for (const row of rows || []) {
        const client = clientFromRow(row);
        if (!client) continue;
        const login = client.customer_id === id ? '' : id;
        upsertAccount(accounts, {
          ...client,
          login_customer_id: login,
        });
      }
    } catch {
      // Listing clients under this ID failed (often because it is not a manager).
      // Keep the accessible ID as a direct account.
    }
  }

  return {
    customer_ids: accounts.map((a) => a.customer_id),
    accounts,
    composio_googleads_account: composioAccount || '',
  };
}
