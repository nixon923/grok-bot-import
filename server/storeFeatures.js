// R86: one call that gives a store every per-store row the Adlers have.
// Additive and idempotent: INSERT OR IGNORE only, existing rows are never modified.
import { MARKETS } from './markets.js';
import { ensureTrackingForStore } from './tracking/schema.js';
import { PNL_STORES } from './pnl/config.js';
import { STORE_GOOGLEADS_COMPOSIO_DEFAULTS } from './ads/composioMcp.js';

// Importer defaults per market (language, size system, option labels).
export const STORE_RULE_DEFAULTS = {
  US: { language: 'en', size_system: 'US', size_option_label: 'SIZE (US)', color_option_label: 'Color' },
  UK: { language: 'en-GB', size_system: 'UK', size_option_label: 'SIZE (UK)', color_option_label: 'Colour' },
  DE: { language: 'de', size_system: 'EU', size_option_label: 'Größe', color_option_label: 'Farbe' },
  CA: { language: 'en', size_system: 'US', size_option_label: 'Size', color_option_label: 'Color' },
};

// Default P&L time zone per market (used when the ads account has none).
export const MARKET_TIMEZONES = {
  US: 'America/Los_Angeles',
  CA: 'America/Toronto',
  UK: 'Europe/London',
  DE: 'Europe/Berlin',
};

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

export function ensureStoreFeatures(db, slug) {
  const key = String(slug || '').trim();
  if (!key) return false;
  const store = db.prepare('SELECT slug, market FROM stores WHERE slug = ?').get(key);
  if (!store) return false;
  const now = new Date().toISOString();
  const market = MARKETS[store.market] ? store.market : 'US';

  ensureTrackingForStore(db, key);

  if (tableExists(db, 'store_rules')) {
    const d = STORE_RULE_DEFAULTS[market];
    db.prepare(
      `INSERT OR IGNORE INTO store_rules
        (store_slug, language, size_system, size_option_label, color_option_label,
         default_aspect, ready_threshold, picks_per_week, lifestyle_count, updated_at)
       VALUES (?, ?, ?, ?, ?, '3:4', 0.85, 25, 1, ?)`,
    ).run(key, d.language, d.size_system, d.size_option_label, d.color_option_label, now);
  }

  if (tableExists(db, 'label_settings')) {
    db.prepare('INSERT OR IGNORE INTO label_settings (store, updated_at) VALUES (?, ?)').run(key, now);
  }

  if (tableExists(db, 'ads_accounts')) {
    // Empty Composio account = blocked for Google Ads until someone picks one.
    // Adler rows get their known login only when empty (migration source), nothing else changes.
    db.prepare(
      `INSERT OR IGNORE INTO ads_accounts (store_slug, channel, created_at, updated_at) VALUES (?, 'google', ?, ?)`,
    ).run(key, now, now);
    const known = STORE_GOOGLEADS_COMPOSIO_DEFAULTS[key];
    if (known) {
      db.prepare(
        `UPDATE ads_accounts SET composio_googleads_account = ?, updated_at = ?
         WHERE store_slug = ? AND channel = 'google' AND composio_googleads_account = ''`,
      ).run(known, now, key);
    }
  }

  if (tableExists(db, 'store_pnl_settings')) {
    // Adlers get today's static values (same numbers); new stores get the column defaults.
    const seed = PNL_STORES.find((c) => c.slug === key);
    if (seed) {
      db.prepare(
        `INSERT OR IGNORE INTO store_pnl_settings
          (store_slug, sheet_id, sheet_title, cogs_pct_fallback, mb_fee_pct, cad_to_store_fx_fallback,
           payout_fx_fee_pct, payout_currency, fee_pct, fee_fixed, dispute_fee, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(key, seed.sheetId, seed.sheetTitle, seed.cogsPctFallback, seed.mbFeePct, seed.cadToStoreFxFallback,
        seed.payoutFxFeePct, seed.payoutCurrency || '', seed.feePct, seed.feeFixed, seed.disputeFee, now);
    } else {
      db.prepare('INSERT OR IGNORE INTO store_pnl_settings (store_slug, updated_at) VALUES (?, ?)').run(key, now);
    }
  }
  return true;
}

export function ensureAllStoreFeatures(db) {
  const slugs = db.prepare('SELECT slug FROM stores').all().map((r) => r.slug);
  for (const slug of slugs) ensureStoreFeatures(db, slug);
  return slugs.length;
}

/** R86: default store for routes that were hardcoded to an Adler: the first store created. */
export function defaultStore(db) {
  try {
    return db.prepare('SELECT slug FROM stores ORDER BY rowid LIMIT 1').get()?.slug || 'adler-house';
  } catch {
    return 'adler-house';
  }
}
