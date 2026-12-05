// Per-run client factories. No singletons; build fresh for each run.
import { getStore } from '../db.js';
import { makeGraphql } from '../ads/shopify.js';
import { getAccount } from '../ads/sync.js';
import { searchGaql } from '../ads/composio.js';
import { getToken, metaFetch } from '../meta/routes.js';
import { buildSheetsClient } from './sheet.js';

export class PnlStoreMismatch extends Error {
  constructor(msg) {
    super(msg);
    this.name = 'PnlStoreMismatch';
  }
}

/**
 * Query live Shopify shop fields and assert they match config.
 * Returns { shopTimezone } — which may be filled from live data when cfg.timezone is null.
 * Throws PnlStoreMismatch on domain or currency mismatch.
 */
export async function assertStore(graphql, cfg) {
  const data = await graphql(`{ shop { myshopifyDomain ianaTimezone currencyCode } }`);
  const shop = data.shop;
  const domainOk =
    (shop.myshopifyDomain || '').toLowerCase() === cfg.shopifyDomain.toLowerCase();
  const currencyOk = shop.currencyCode === cfg.currency;
  if (!domainOk || !currencyOk) {
    throw new PnlStoreMismatch(
      `Store mismatch for ${cfg.slug}: expected domain=${cfg.shopifyDomain} currency=${cfg.currency}, ` +
        `got domain=${shop.myshopifyDomain} currency=${shop.currencyCode}`,
    );
  }
  if (cfg.timezone && shop.ianaTimezone && shop.ianaTimezone !== cfg.timezone) {
    console.warn(
      `[pnl] ${cfg.slug}: timezone mismatch — config says ${cfg.timezone}, shop reports ${shop.ianaTimezone}; using live timezone`,
    );
  } else if (!cfg.timezone && shop.ianaTimezone) {
    console.log(`[pnl] ${cfg.slug}: using live timezone ${shop.ianaTimezone} (cfg.timezone is null)`);
  }
  return { shopTimezone: shop.ianaTimezone || cfg.timezone };
}

/**
 * Build all per-run clients for a store.
 * Returns { graphql, adsSearch, metaGet, sheetClient, store }.
 * - graphql: Shopify Admin GQL, mutations blocked
 * - adsSearch: Google Ads GAQL via Composio
 * - metaGet: Meta Graph API GET helper (null if no metaAdAccountId)
 * - sheetClient: Google Sheets REST client (null if no sheetId)
 */
export function buildClients(db, cfg, { fetchImpl = fetch, dryRun = false } = {}) {
  const store = getStore(db, cfg.slug);
  if (!store) throw new Error(`Store not found in DB: ${cfg.slug}`);

  // Shopify — read-only guard
  const rawGraphql = makeGraphql(db, store, { fetchImpl });
  const graphql = async (query, variables = {}) => {
    if (/^\s*mutation\b/i.test(query)) {
      throw new Error('PNL: Shopify mutations are not allowed');
    }
    return rawGraphql(query, variables);
  };

  // Google Ads via Composio
  const account = getAccount(db, cfg.slug) || {
    customer_id: cfg.adsCustomerId,
    store_slug: cfg.slug,
  };
  const adsSearch = (query) => searchGaql(query, account, fetchImpl);

  // Meta — GET only, null if no account ID configured
  const metaToken = cfg.metaAdAccountId ? getToken(cfg.slug) : null;
  const metaGet =
    cfg.metaAdAccountId && metaToken
      ? (path, params = {}) =>
          metaFetch(path, { method: 'GET', params }, metaToken, fetchImpl)
      : null;

  // Google Sheets
  const sheetScope = dryRun
    ? 'https://www.googleapis.com/auth/spreadsheets.readonly'
    : 'https://www.googleapis.com/auth/spreadsheets';
  const sheetClient = cfg.sheetId
    ? buildSheetsClient(cfg.sheetId, sheetScope, fetchImpl)
    : null;

  return { graphql, adsSearch, metaGet, sheetClient, store };
}
