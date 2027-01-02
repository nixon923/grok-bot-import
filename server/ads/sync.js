// Daily sync: FX -> Google (one GAQL per day) -> Shopify products -> Shopify orders.
// One sync per store at a time (in-memory lock). Re-pulled days replace that day's rows.
import { getStore } from '../db.js';
import { gaqlDaily, searchGaql, parseGaqlRow, parseItemId, mapPermissionError, composioTransport } from './composio.js';
import { mcpShoppingDays, NOT_CONFIGURED_CONNECTION } from './composioMcp.js';
import { ensureFx } from './fx.js';
import { adsMockEnabled, mockFetch } from './mock.js';
import { makeGraphql, fetchShop, fetchProducts, fetchOrders, dayInZone } from './shopify.js';
import { dayOf, getReportingTz, shiftDay } from '../lib/reportingDay.js';

const locks = new Map(); // store_slug -> run id

export function runningRun(db, slug) {
  const id = locks.get(slug);
  if (!id) return null;
  return db.prepare('SELECT * FROM ads_sync_runs WHERE id = ?').get(id) || null;
}

export function getAccount(db, slug, channel = 'google') {
  return db.prepare('SELECT * FROM ads_accounts WHERE store_slug = ? AND channel = ?').get(slug, channel) || null;
}

function listDays(end, count) {
  const days = [];
  const cursor = new Date(`${end}T00:00:00Z`);
  for (let i = 0; i < count; i += 1) {
    days.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return days.reverse();
}

// Yesterday in the account's time zone (complete day).
export function yesterdayIn(timeZone) {
  const today = dayInZone(new Date().toISOString(), timeZone || 'UTC');
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

// Today in the account's time zone (partial day; only the Refresh button pulls it).
export function todayIn(timeZone) {
  return dayInZone(new Date().toISOString(), timeZone || 'UTC');
}

/** Last day a full re-pull (daily / manual / backfill, not a Refresh) covered, or ''. */
export function lastFullSyncThrough(db, slug) {
  try {
    const row = db.prepare(`SELECT days FROM ads_sync_runs WHERE store_slug = ? AND channel = 'google' AND status = 'ok' AND kind != 'refresh' ORDER BY id DESC LIMIT 1`).get(slug);
    return String(row?.days || '').split('..')[1] || '';
  } catch { return ''; }
}

/** Product sales per reporting day (the Ads account's clock), replacing the saved days [from, to]. */
async function pullShopSales(db, slug, graphql, { from, to, currency }) {
  const sales = await fetchOrders(graphql, { from, to, timeZone: getReportingTz(db), currency });
  const nowIso = new Date().toISOString();
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM ads_shop_daily WHERE store_slug = ? AND date >= ? AND date <= ?').run(slug, from, to);
    const insertSale = db.prepare(
      `INSERT INTO ads_shop_daily (store_slug, date, product_id, variant_id, qty, revenue, refund_qty, refunds, currency, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const row of sales) {
      insertSale.run(slug, row.date, row.product_id, row.variant_id, row.qty, row.revenue, row.refund_qty, row.refunds, row.currency, nowIso);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return sales.length;
}

// Shopify lets most tokens read 60 days of orders: older product days keep what they have.
const SALES_REBUILD_DAYS = 55;

/**
 * Re-read saved product sales once per reporting time zone, so older days sit on the same
 * clock as the spend next to them. Shopify only, no Google calls. Never throws.
 */
export async function rebuildShopSales(db, slug, { graphql, nowIso = new Date().toISOString() } = {}) {
  const key = `ads_shop_clock:${slug}`;
  const tz = getReportingTz(db);
  try {
    if (db.prepare('SELECT detail FROM metrics_backfill_state WHERE key = ?').get(key)?.detail === tz) return { status: 'current' };
    const saved = db.prepare('SELECT MIN(date) a, MAX(date) b FROM ads_shop_daily WHERE store_slug = ?').get(slug);
    if (saved?.a) {
      const first = shiftDay(dayOf(nowIso, tz), -SALES_REBUILD_DAYS);
      const from = saved.a > first ? saved.a : first;
      const store = getStore(db, slug);
      const gql = graphql || (store?.shopify_domain ? makeGraphql(db, store) : null);
      if (!gql) return { status: 'skipped', reason: 'no_shopify' };
      const currency = db.prepare("SELECT currency FROM ads_shop_daily WHERE store_slug = ? AND currency != '' LIMIT 1").get(slug)?.currency || '';
      if (from <= saved.b) await pullShopSales(db, slug, gql, { from, to: saved.b, currency });
    }
    db.prepare('INSERT OR REPLACE INTO metrics_backfill_state (key, done_at, detail) VALUES (?, ?, ?)').run(key, nowIso, tz);
    return { status: 'ok' };
  } catch (err) {
    return { status: 'error', reason: String(err?.message || err).slice(0, 200) };
  }
}

/**
 * includeToday: also pull today so far (the Refresh button). Today is partial, so
 * last_synced_through still only moves to yesterday (the last complete day).
 */
export async function syncStore(db, slug, { days, backfill = false, kind, fetchImpl, includeToday = false } = {}) {
  const account = getAccount(db, slug);
  if (!account || !account.enabled) throw new Error(`No enabled ads account for ${slug}.`);
  if (!String(account.composio_googleads_account || '').trim()) {
    const err = new Error(NOT_CONFIGURED_CONNECTION);
    err.code = 'not_configured';
    throw err;
  }
  const running = runningRun(db, slug);
  if (running && running.status === 'running') return { run: running, already: true };

  const mock = adsMockEnabled();
  const doFetch = fetchImpl || (mock ? mockFetch : fetch);
  if (!mock && !fetchImpl && !(process.env.COMPOSIO_API_KEY || '').trim()) {
    throw new Error('COMPOSIO_API_KEY is not set on the server.');
  }

  const repullDefault = Number(process.env.ADS_REPULL_DAYS) || 7;
  const span = backfill ? 30 : Math.min(30, Math.max(1, Number(days) || repullDefault));
  const now = new Date().toISOString();
  const insert = db.prepare(
    `INSERT INTO ads_sync_runs (store_slug, channel, kind, started_at, status, days) VALUES (?, 'google', ?, ?, 'running', ?)`,
  ).run(slug, kind || (backfill ? 'backfill' : 'daily'), now, '');
  const runId = Number(insert.lastInsertRowid);
  locks.set(slug, runId);

  try {
    const store = getStore(db, slug) || { slug };
    const graphql = makeGraphql(db, store, { fetchImpl: doFetch, mock });
    const stats = { mcp_calls: 0, rest_calls: 0, tool_calls: 0 };
    const transport = composioTransport();

    // Account currency/time zone, once, when missing.
    if (!account.ads_currency || !account.ads_time_zone) {
      const rows = await searchGaql('SELECT customer.currency_code, customer.time_zone, customer.descriptive_name FROM customer', account, doFetch, { transport, stats });
      const customer = rows[0]?.customer || {};
      account.ads_currency = customer.currencyCode || customer.currency_code || account.ads_currency || '';
      account.ads_time_zone = customer.timeZone || customer.time_zone || account.ads_time_zone || '';
      db.prepare('UPDATE ads_accounts SET ads_currency = ?, ads_time_zone = ?, updated_at = ? WHERE store_slug = ? AND channel = ?')
        .run(account.ads_currency, account.ads_time_zone, new Date().toISOString(), slug, 'google');
    }

    const shop = await fetchShop(graphql);
    const storeCurrency = shop.currencyCode || '';
    const complete = yesterdayIn(account.ads_time_zone);
    const end = includeToday ? todayIn(account.ads_time_zone) : complete;
    const dates = listDays(end, span);
    const from = dates[0];

    // 1. FX for the span (one range call; same currency makes it a no-op).
    await ensureFx(db, { from, to: end, base: account.ads_currency, quote: storeCurrency, fetchImpl: doFetch });
    // USD rates too when neither side is USD: the spend filter ($19 preset) is in USD.
    if (account.ads_currency && account.ads_currency !== 'USD' && storeCurrency !== 'USD') {
      try { await ensureFx(db, { from, to: end, base: account.ads_currency, quote: 'USD', fetchImpl: doFetch }); } catch { /* live-rate fallback */ }
    }

    // 2. Google. MCP: one verified range pull for every day (see composioMcp.js).
    //    REST: one GAQL call per day. A re-pulled day replaces that day's rows.
    let rowsAds = 0;
    let mcpDays = null;
    if (transport === 'mcp') mcpDays = (await mcpShoppingDays(account, dates, { fetchImpl: doFetch, stats })).byDate;
    for (const date of dates) {
      const results = mcpDays ? mcpDays.get(date) : (await searchGaql(gaqlDaily(date), account, doFetch, { transport, stats })).map(parseGaqlRow);
      const fetchedAt = new Date().toISOString();
      const insertRow = db.prepare(
        `INSERT INTO ads_daily (store_slug, channel, date, item_id, product_id, variant_id, title, impressions, clicks, cost_micros, conversions, conversions_value, currency, fetched_at)
         VALUES (?, 'google', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      db.exec('BEGIN');
      try {
        db.prepare(`DELETE FROM ads_daily WHERE store_slug = ? AND channel = 'google' AND date = ?`).run(slug, date);
        const seen = new Map(); // item_id -> accumulated row (GAQL may split rows by other segments)
        for (const parsedRow of results) {
          const row = { ...parsedRow };
          if (!row.item_id) continue;
          const prior = seen.get(row.item_id);
          if (prior) {
            prior.impressions += row.impressions;
            prior.clicks += row.clicks;
            prior.cost_micros += row.cost_micros;
            prior.conversions += row.conversions;
            prior.conversions_value += row.conversions_value;
          } else {
            seen.set(row.item_id, row);
          }
        }
        for (const row of seen.values()) {
          const parsed = parseItemId(row.item_id);
          insertRow.run(
            slug, date, row.item_id,
            parsed?.product_id || '', parsed?.variant_id || '',
            row.title, row.impressions, row.clicks, row.cost_micros, row.conversions, row.conversions_value,
            account.ads_currency, fetchedAt,
          );
          rowsAds += 1;
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }

    // 3. Shopify products snapshot.
    const products = await fetchProducts(graphql, account);
    const nowIso = new Date().toISOString();
    db.exec('BEGIN');
    try {
      const upsert = db.prepare(
        `INSERT INTO ads_products (store_slug, product_id, title, handle, image_url, status, product_type, tags_json, published_at, price_min, price_max, compare_min, compare_max, variant_count, excluded, currency, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (store_slug, product_id) DO UPDATE SET
           title = excluded.title, handle = excluded.handle, image_url = excluded.image_url, status = excluded.status,
           product_type = excluded.product_type, tags_json = excluded.tags_json, published_at = excluded.published_at,
           price_min = excluded.price_min, price_max = excluded.price_max, compare_min = excluded.compare_min,
           compare_max = excluded.compare_max, variant_count = excluded.variant_count, excluded = excluded.excluded,
           currency = excluded.currency, updated_at = excluded.updated_at`,
      );
      for (const product of products) {
        upsert.run(
          slug, product.product_id, product.title, product.handle, product.image_url, product.status,
          product.product_type, JSON.stringify(product.tags),
          product.published_at ? dayInZone(product.published_at, shop.ianaTimezone) : '',
          product.price_min, product.price_max, product.compare_min, product.compare_max,
          product.variant_count, product.excluded, product.currency, nowIso,
        );
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    // 4. Shopify orders and refunds; rebuild ads_shop_daily for the synced days only.
    const rowsShop = await pullShopSales(db, slug, graphql, { from, to: end, currency: storeCurrency });

    const finished = new Date().toISOString();
    db.prepare(`UPDATE ads_sync_runs SET finished_at = ?, status = 'ok', days = ?, rows_ads = ?, rows_shop = ?, composio_calls = ?, detail = ? WHERE id = ?`)
      .run(finished, `${from}..${end}`, rowsAds, rowsShop, stats.mcp_calls + stats.rest_calls, `${transport}: ${stats.mcp_calls + stats.rest_calls} Composio calls, ${stats.tool_calls} GAQL runs`, runId);
    db.prepare(`UPDATE ads_accounts SET last_synced_at = ?, last_synced_through = ?, last_error = '', updated_at = ? WHERE store_slug = ? AND channel = 'google'`)
      .run(finished, end > complete ? complete : end, finished, slug);
    return { run: db.prepare('SELECT * FROM ads_sync_runs WHERE id = ?').get(runId) };
  } catch (error) {
    const message = mapPermissionError(error, account.customer_id);
    const finished = new Date().toISOString();
    db.prepare(`UPDATE ads_sync_runs SET finished_at = ?, status = 'error', detail = ? WHERE id = ?`).run(finished, message, runId);
    db.prepare(`UPDATE ads_accounts SET last_error = ?, updated_at = ? WHERE store_slug = ? AND channel = 'google'`).run(message, finished, slug);
    throw error;
  } finally {
    if (locks.get(slug) === runId) locks.delete(slug);
  }
}

// Hourly check from the scheduler: sync accounts that have not completed "yesterday" yet.
export async function scheduledTick(db) {
  if (adsMockEnabled()) return; // mock syncs never run on a schedule
  const accounts = db.prepare('SELECT * FROM ads_accounts WHERE enabled = 1').all();
  for (const account of accounts) {
    if (!account.customer_id) continue;
    const end = yesterdayIn(account.ads_time_zone);
    // A Refresh pulls only today + yesterday, so it never stands in for the 7-day re-pull.
    const full = account.last_synced_at ? lastFullSyncThrough(db, account.store_slug) : '';
    if (account.last_synced_through >= end && full >= end) continue;
    const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: account.ads_time_zone || 'UTC', hour: '2-digit', hour12: false }).format(new Date()));
    const never = !account.last_synced_at;
    if (!never && hour < 6) continue;
    try {
      await syncStore(db, account.store_slug, { backfill: never, kind: never ? 'backfill' : 'daily' });
    } catch (error) {
      console.error(`Ads sync for ${account.store_slug} failed`, error?.message || error);
    }
  }
}
