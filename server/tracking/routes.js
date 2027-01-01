// REST routes for server-side tracking.
// mountTracking(api, db) — admin routes (require auth, mounted under /api).
// mountTrackingWebhooks(app, db) — raw app routes (no admin auth, webhooks + pixel).
import express from 'express';
import { createHash } from 'node:crypto';
import { getStore, getStoreByShopifyDomain } from '../db.js';
import { runDiscovery, getCachedDiscovery } from './discovery.js';
import { recordPulseOrder, removePulseOrder } from '../pulse/pulse.js';
import { verifyHmac, recordWebhook, processOrderPaid, processRefund, processOrderCancelled, registerWebhooksForStore, listTrackingWebhooks, WEBHOOK_TOPICS } from './webhooks.js';
import { ensureTrackingForStore } from './schema.js';
import { getTrackingConfig, notConfiguredReason, runQueue, queueStats, computeAlerts } from './queue.js';
import { runBackfill, clampBackfillDays, runRepair } from './backfill.js';
import { ALLOW_LIST, executeTracking, buildMutateConversionActionArgs } from './composio.js';
import { STORE_GOOGLEADS_COMPOSIO_DEFAULTS, strictComposioGoogleAdsAccount } from '../ads/composioMcp.js';
import { buildPixelJs, handlePixelPost, PIXEL_LOADER_ONELINER } from './pixel.js';
import { runRecon, storeTimeZone } from './recon.js';
import { trackingSummary, trackingSummaryAll } from './summary.js';
import { buildReconciliation, buildHealth, holdReason, googleClickDays } from './health.js';
import { runConsentRepairFull } from './consentRepair.js';
import { unansweredConsentMode, UNANSWERED_MODES } from './ingest.js';
import { sendMetaTestEvent, goLive as metaGoLive, metaStatus, runMetaQueue, resolveMetaSettings } from './metaCapi.js';
import { runMetaBackfill } from './metaBackfill.js';
import { attributionSummary } from '../metrics/channels.js';
import { attributeAndStore } from './attribution.js';
import { trackingDiagnostics } from './diagnostics.js';
import {
  getSurveyConfig, setSurveyEnabled, verifySurveySignature, saveSurveyResponse, surveyReport,
  surveyLink, surveyLiquidSnippet, renderSurveyPage, cleanOrderId, SURVEY_OPTIONS,
} from './survey.js';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Theme snippet text (read once at startup)
let _themeSnippet = '';
try {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  _themeSnippet = readFileSync(join(__dirname, '../../docs/theme/moar-click-capture.liquid'), 'utf8');
} catch { /* file not found in test/build — ok */ }

function asyncRoute(fn) {
  return (req, res, next) => {
    try { Promise.resolve(fn(req, res, next)).catch(next); } catch (e) { next(e); }
  };
}

function getConfig(db, slug) {
  return db.prepare('SELECT * FROM tracking_config WHERE store_slug = ?').get(slug) || null;
}

function upsertConfig(db, slug, patch) {
  const existing = getConfig(db, slug);
  const now = new Date().toISOString();
  if (existing) {
    const fields = Object.keys(patch).map((k) => `${k} = ?`).join(', ');
    db.prepare(`UPDATE tracking_config SET ${fields}, updated_at = ? WHERE store_slug = ?`)
      .run(...Object.values(patch), now, slug);
  } else {
    db.prepare(`INSERT INTO tracking_config (store_slug, created_at, updated_at) VALUES (?, ?, ?)`).run(slug, now, now);
    const fields = Object.keys(patch).map((k) => `${k} = ?`).join(', ');
    db.prepare(`UPDATE tracking_config SET ${fields}, updated_at = ? WHERE store_slug = ?`)
      .run(...Object.values(patch), now, slug);
  }
  return db.prepare('SELECT * FROM tracking_config WHERE store_slug = ?').get(slug);
}

// Extract the numeric conversion action ID from a mutate result.
// Google often returns only resourceName ("customers/NNN/conversionActions/NNNN").
export function extractConversionActionId(result) {
  // 1. Direct numeric id in common response shapes
  const direct = result?.results?.[0]?.conversionAction?.id
    || result?.results?.[0]?.conversion_action?.id
    || result?.results?.[0]?.id
    || result?.conversion_action_id
    || result?.id;
  if (direct) return String(direct);

  // 2. Trailing digits of resourceName / resource_name
  const resourceName = result?.results?.[0]?.resourceName
    || result?.results?.[0]?.resource_name
    || result?.resourceName
    || result?.resource_name;
  if (resourceName) {
    const m = /conversionActions\/(\d+)$/i.exec(String(resourceName));
    if (m) return m[1];
  }
  return '';
}

// Apply post-create saves: conversion_action_id + ads_customer_id.
// Never blanks an existing id. Returns { actionId, now }.
export function applyConversionActionCreate(db, slug, result, cfg, adsAccount) {
  const actionId = extractConversionActionId(result);
  const now = new Date().toISOString();
  const patch = {
    conversion_action_id: String(actionId),
    conversion_action_created_at: now,
  };
  const customerId = cfg?.ads_customer_id || adsAccount?.customer_id || '';
  if (!cfg?.ads_customer_id && customerId) patch.ads_customer_id = customerId;
  upsertConfig(db, slug, patch);
  return { actionId, now };
}

// Auto-fill conversion_action_id and ads_customer_id from a discovery report.
// Never overwrites a value that is already set.
export function applyDiscoveryAutoFill(db, slug, report) {
  const cfg = getConfig(db, slug);
  const patch = {};

  if (!cfg?.conversion_action_id) {
    const actionsCheck = report.checks?.find(c => c.id === 'conversion_actions');
    const serverAction = actionsCheck?.actions?.find(a => a.name === 'Purchase (Server)');
    if (serverAction?.id) patch.conversion_action_id = String(serverAction.id);
  }

  if (!cfg?.ads_customer_id) {
    const adsAcc = db.prepare(
      'SELECT customer_id FROM ads_accounts WHERE store_slug = ? AND channel = ?'
    ).get(slug, 'google');
    if (adsAcc?.customer_id) patch.ads_customer_id = adsAcc.customer_id;
  }

  if (Object.keys(patch).length) upsertConfig(db, slug, patch);
}

function publicConfig(row) {
  if (!row) return null;
  return {
    store_slug: row.store_slug,
    ads_customer_id: row.ads_customer_id || '',
    conversion_action_id: row.conversion_action_id || '',
    conversion_action_created_at: row.conversion_action_created_at || '',
    value_mode: row.value_mode || 'net_sales',
    enabled: Boolean(row.enabled),
    live: Boolean(row.live),
    kill_switch: Boolean(row.kill_switch),
    hashed_only_fallback: Boolean(row.hashed_only_fallback),
    allow_google_referrer_evidence: Boolean(row.allow_google_referrer_evidence),
    // R100: "UK orders without a cookie answer" — hold | click_only (effective value)
    unanswered_consent_mode: unansweredConsentMode(row),
    upload_without_consent: unansweredConsentMode(row) === 'click_only',
    merchant_id: row.merchant_id || '',
    feed_country_code: row.feed_country_code || '',
    feed_language_code: row.feed_language_code || 'en',
    merchant_item_id_format: row.merchant_item_id_format || 'shopify_{country}_{product_id}_{variant_id}',
    send_cart_data: Boolean(row.send_cart_data),
    send_customer_type: Boolean(row.send_customer_type),
    attribution_window_days: row.attribution_window_days || 7,
    google_upload_scope: row.google_upload_scope || 'any_google_click',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// In-memory rate limiter for pixel endpoint: (slug_ip) -> { count, resetAt }.
const pixelRateMap = new Map();
function pixelRateLimit(key) {
  const now = Date.now();
  let entry = pixelRateMap.get(key);
  if (!entry || entry.resetAt < now) {
    entry = { count: 0, resetAt: now + 60_000 };
    pixelRateMap.set(key, entry);
  }
  entry.count += 1;
  return entry.count <= 60;
}

// ── Webhook handlers (shared by mountTrackingWebhooks) ────────────────────────

function makeWebhookHandler(db, topic) {
  return asyncRoute(async (req, res) => {
    const shopDomain = req.headers['x-shopify-shop-domain'] || '';
    const webhookId = req.headers['x-shopify-webhook-id'] || '';
    const hmacHeader = req.headers['x-shopify-hmac-sha256'] || '';

    // Hydrate so client id/secret and access token are decrypted. A raw SELECT *
    // only has *_enc columns, and processOrderPaid then fails with
    // "Shopify credentials missing" even when Settings is already connected.
    const store = getStoreByShopifyDomain(db, shopDomain);
    if (!store) return res.status(200).send('ok'); // 200 to stop Shopify retries for unknown shops

    // HMAC verification — always required. Reject if header missing or secret not set.
    const clientSecret = store.shopify_client_secret || '';

    if (!hmacHeader) {
      return res.status(401).json({ error: 'Missing X-Shopify-Hmac-SHA256 header.' });
    }
    if (!clientSecret) {
      return res.status(401).json({ error: 'Store client secret is not configured.' });
    }

    const rawBody = req.rawBody || req.body;
    if (!verifyHmac(rawBody, hmacHeader, clientSecret)) {
      return res.status(401).json({ error: 'HMAC verification failed.' });
    }

    // Parse body.
    let payload;
    try {
      payload = typeof rawBody === 'string' ? JSON.parse(rawBody)
        : Buffer.isBuffer(rawBody) ? JSON.parse(rawBody.toString('utf8'))
        : rawBody;
    } catch {
      return res.status(400).json({ error: 'Invalid JSON payload.' });
    }

    // Always respond 200 fast — process async.
    res.status(200).send('ok');

    // Dedup + process.
    const orderId = String(payload?.id || '');
    const webhookRow = recordWebhook(db, store.slug, topic, webhookId, orderId);
    if (!webhookRow) return; // duplicate

    try {
      if (topic === 'orders/paid') {
        recordPulseOrder(db, store.slug, payload); // Live Pulse board (no API calls)
        await processOrderPaid(db, store, payload, webhookRow.id);
      } else if (topic === 'refunds/create') {
        const order = { id: payload.order_id };
        await processRefund(db, store, order, payload, webhookRow.id);
      } else if (topic === 'orders/cancelled') {
        removePulseOrder(db, store.slug, orderId);
        await processOrderCancelled(db, store, payload, webhookRow.id);
      }
    } catch (err) {
      console.error(`[tracking] webhook ${topic} error for ${store.slug}/${orderId}:`, err?.message || err);
    }
  });
}

// ── mountTrackingWebhooks: raw app routes (no admin auth) ────────────────────
// Called BEFORE the admin middleware in createApp.

export function mountTrackingWebhooks(app, db) {
  // Shopify webhook receivers — HMAC required.
  app.post('/webhooks/tracking/orders_paid', makeWebhookHandler(db, 'orders/paid'));
  app.post('/webhooks/tracking/refunds_create', makeWebhookHandler(db, 'refunds/create'));
  app.post('/webhooks/tracking/orders_cancelled', makeWebhookHandler(db, 'orders/cancelled'));

  // Serve the browser-side pixel JS (shop-specific, baked store_slug).
  // GET /pixel/moar-pixel.js?shop=<myshopifyDomain>
  app.get('/pixel/moar-pixel.js', (req, res) => {
    const shopParam = String(req.query.shop || '').trim().toLowerCase().replace(/^https?:\/\//, '');
    const store = shopParam ? getStoreByShopifyDomain(db, shopParam) : null;
    if (!store) return res.status(404).type('application/javascript').send('// Unknown shop');
    const js = buildPixelJs(store.slug);
    res.set('Content-Type', 'application/javascript');
    res.set('Cache-Control', 'public, max-age=300'); // 5-min cache — shop-specific
    res.send(js);
  });

  // Pixel event intake — no X-Pixel-Token required (Customer Events cannot set custom headers).
  // Store is mapped via body.shop (myshopifyDomain). Rate limited 20/60s.
  // Also reachable as POST /api/tracking/pixel/:slug (registered below on the same raw app).
  const pixelMiddleware = express.json({ limit: '64kb' });
  const pixelHandler = (req, res) => handlePixelPost(db, req, res, {
    pixelRateLimit,
    getStoreByDomain: getStoreByShopifyDomain,
  });

  app.post('/tracking/pixel', pixelMiddleware, pixelHandler);

  // R97: public post-purchase survey (signed link per order; no login).
  const surveyLimiter = new Map();
  const surveyAllowed = (key) => {
    const now = Date.now();
    const hits = (surveyLimiter.get(key) || []).filter((t) => now - t < 60_000);
    hits.push(now);
    surveyLimiter.set(key, hits);
    if (surveyLimiter.size > 5000) surveyLimiter.clear();
    return hits.length <= 20;
  };
  const surveyContext = (req) => {
    const slug = String(req.params.slug || '');
    const orderId = cleanOrderId(req.params.orderId);
    const store = getStore(db, slug);
    if (!store || !orderId) return null;
    const cfg = getSurveyConfig(db, slug);
    if (!cfg || !cfg.enabled) return null;
    if (!verifySurveySignature(cfg.secret, slug, orderId, req.params.sig)) return null;
    return { store, slug, orderId };
  };
  app.get('/survey/:slug/:orderId/:sig', (req, res) => {
    const ctx = surveyContext(req);
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex');
    if (!ctx) return res.status(404).type('text/plain').send('This link is not valid.');
    const prev = db.prepare('SELECT answer FROM tracking_survey_responses WHERE store_slug = ? AND order_id = ?').get(ctx.slug, ctx.orderId);
    res.type('html').send(renderSurveyPage({
      storeName: ctx.store.name || '',
      postUrl: `/survey/${encodeURIComponent(ctx.slug)}/${ctx.orderId}/${encodeURIComponent(req.params.sig)}`,
      answered: prev?.answer || '',
    }));
  });
  app.post('/survey/:slug/:orderId/:sig', express.json({ limit: '4kb' }), (req, res) => {
    if (!surveyAllowed(`${req.ip}`)) return res.status(429).json({ error: 'Too many requests.' });
    const ctx = surveyContext(req);
    if (!ctx) return res.status(404).json({ error: 'This link is not valid.' });
    const saved = saveSurveyResponse(db, ctx.slug, ctx.orderId, { answer: req.body?.answer, detail: req.body?.detail });
    if (!saved) return res.status(400).json({ error: 'Pick one answer.' });
    res.json({ ok: true });
  });

  // Secondary URL with slug for internal tests (registered on raw app, before admin middleware).
  app.post('/api/tracking/pixel/:slug', pixelMiddleware, (req, res) => {
    // Inject a synthetic shop field when missing, using the slug.
    if (!req.body?.shop && req.params.slug) {
      const storeRow = db.prepare('SELECT shopify_domain FROM stores WHERE slug = ?').get(req.params.slug);
      if (storeRow?.shopify_domain && req.body) req.body.shop = storeRow.shopify_domain;
    }
    return pixelHandler(req, res);
  });
}

// ── mountTracking: admin routes (under /api) ──────────────────────────────────

export function mountTracking(api, db, opts = {}) {
  // ── Config ────────────────────────────────────────────────────────────────

  api.get('/tracking/config/:slug', (req, res) => {
    const slug = req.params.slug;
    // R85: a store without a config row gets one (404 only when the store itself is missing).
    if (!getConfig(db, slug) && getStore(db, slug)) ensureTrackingForStore(db, slug);
    const cfg = getConfig(db, slug);
    if (!cfg) return res.status(404).json({ error: 'Store not found.' });
    const adsAccount = db.prepare('SELECT customer_id, composio_googleads_account, login_customer_id FROM ads_accounts WHERE store_slug = ? AND channel = ?')
      .get(slug, 'google') || null;
    // pixel_last_event_at: max received_at for this store (never return pixel_key).
    const pixelEvt = db.prepare(
      `SELECT MAX(received_at) AS last_at FROM tracking_pixel_events WHERE store_slug = ?`,
    ).get(slug);
    res.json({
      config: { ...publicConfig(cfg), pixel_last_event_at: pixelEvt?.last_at || null },
      allow_list: [...ALLOW_LIST],
      pixel_loader: PIXEL_LOADER_ONELINER,
      theme_snippet: _themeSnippet,
      ads_account: adsAccount ? { customer_id: adsAccount.customer_id || '', composio_googleads_account: adsAccount.composio_googleads_account || '', login_customer_id: adsAccount.login_customer_id || '' } : null,
    });
  });

  // R85: setup checklist for the selected store. Booleans and timestamps only — no tokens, no pixel_key.
  api.get('/tracking/setup/:slug', asyncRoute(async (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    ensureTrackingForStore(db, slug);
    const cfg = getConfig(db, slug);
    const ads = db.prepare('SELECT customer_id, composio_googleads_account FROM ads_accounts WHERE store_slug = ? AND channel = ?').get(slug, 'google') || {};
    const meta = resolveMetaSettings(db, slug);
    const shopifyConnected = Boolean(store.shopify_domain && ((store.shopify_client_id && store.shopify_client_secret) || store.access_token));

    const baseUrl = (process.env.TRACKING_BASE_URL || 'https://moarbrands.com').replace(/\/$/, '');
    let webhooks = { registered: [], missing: [...WEBHOOK_TOPICS], checked: false };
    if (shopifyConnected && req.query.check_shopify !== '0') {
      try {
        const r = await listTrackingWebhooks(db, store, baseUrl, { fetchImpl: opts.fetchImpl || fetch });
        webhooks = { registered: r.webhooks.map((w) => w.topic), missing: r.missing.map((m) => m.topic), checked: true };
      } catch (err) {
        webhooks = { registered: [], missing: [...WEBHOOK_TOPICS], checked: false, error: String(err?.message || err).slice(0, 160) };
      }
    }

    const lastPixel = db.prepare('SELECT MAX(received_at) AS t FROM tracking_pixel_events WHERE store_slug = ?').get(slug)?.t || null;
    const lastSnippet = db.prepare(
      `SELECT MAX(COALESCE(NULLIF(order_created_at, ''), created_at)) AS t FROM tracking_upload_queue WHERE store_slug = ? AND click_source = 'cart_attr'`,
    ).get(slug)?.t || null;
    const lastWebhook = db.prepare('SELECT MAX(received_at) AS t FROM tracking_webhooks WHERE store_slug = ?').get(slug)?.t || null;
    const weekAgo = Date.now() - 7 * 86_400_000;
    const status = (t) => (!t ? 'not_installed' : (Date.parse(t) >= weekAgo ? 'installed' : 'stale'));
    const lastEvent = [lastPixel, lastSnippet].filter(Boolean).sort().pop() || null;

    res.json({
      store: slug,
      shopify_connected: shopifyConnected,
      webhooks,
      google_ads: {
        customer_id_set: Boolean(cfg?.ads_customer_id || ads.customer_id),
        conversion_action_id_set: Boolean(cfg?.conversion_action_id),
        connection_set: Boolean(strictComposioGoogleAdsAccount(ads.composio_googleads_account || '', slug)),
      },
      meta: {
        dataset_id_set: Boolean(meta.dataset_id),
        token_set: Boolean(meta.token_configured),
        live: Boolean(meta.live),
      },
      theme_snippet: { status: status(lastSnippet), last_seen_at: lastSnippet },
      pixel: { status: status(lastPixel), last_seen_at: lastPixel },
      last_event_seen_at: lastEvent,
      last_webhook_at: lastWebhook,
      not_configured: cfg ? (notConfiguredReason(db, slug, cfg) || null) : 'not_configured: no tracking config',
      enabled: Boolean(cfg?.enabled),
      live: Boolean(cfg?.live),
    });
  }));

  api.put('/tracking/config/:slug', (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });

    const body = req.body || {};
    const patch = {};

    if (body.ads_customer_id != null) {
      const id = String(body.ads_customer_id).replace(/\D/g, '');
      if (id && !/^\d+$/.test(id)) return res.status(400).json({ error: 'ads_customer_id must be digits only.' });
      patch.ads_customer_id = id;
      // Sync to ads_accounts
      if (id) {
        const now2 = new Date().toISOString();
        const exAcc = db.prepare('SELECT store_slug FROM ads_accounts WHERE store_slug = ? AND channel = ?').get(slug, 'google');
        if (exAcc) {
          db.prepare('UPDATE ads_accounts SET customer_id = ?, updated_at = ? WHERE store_slug = ? AND channel = ?').run(id, now2, slug, 'google');
        } else {
          db.prepare('INSERT INTO ads_accounts (store_slug, channel, customer_id, composio_connected_account_id, composio_user_id, composio_googleads_account, login_customer_id, enabled, created_at, updated_at) VALUES (?, ?, ?, \'\', \'\', ?, \'\', 1, ?, ?)').run(slug, 'google', id, STORE_GOOGLEADS_COMPOSIO_DEFAULTS[slug] || '', now2, now2);
        }
      }
    }
    if (body.conversion_action_id != null) {
      patch.conversion_action_id = String(body.conversion_action_id).trim().slice(0, 200);
    }
    if (body.value_mode != null) {
      if (!['net_sales'].includes(body.value_mode)) return res.status(400).json({ error: 'value_mode must be net_sales.' });
      patch.value_mode = body.value_mode;
    }
    if (body.enabled != null) patch.enabled = body.enabled ? 1 : 0;
    if (body.live != null) {
      if (body.live) {
        // Guard: refuse live=1 unless conversion_action_id and ads_customer_id are set
        const currentCfg = getConfig(db, slug);
        const hasAction = (currentCfg?.conversion_action_id || body.conversion_action_id || '').trim();
        const hasCustomer = (currentCfg?.ads_customer_id || body.ads_customer_id || '').trim();
        if (!hasAction || !hasCustomer) {
          return res.status(400).json({ error: 'Cannot go live: conversion_action_id and ads_customer_id must be set.' });
        }
      }
      patch.live = body.live ? 1 : 0;
    }
    if (body.kill_switch != null) patch.kill_switch = body.kill_switch ? 1 : 0;
    // R100: one setting. The old upload_without_consent flag maps onto it (1 = send click only).
    if (body.unanswered_consent_mode != null) {
      const m = String(body.unanswered_consent_mode).trim().toLowerCase();
      if (!UNANSWERED_MODES.includes(m)) return res.status(400).json({ error: 'unanswered_consent_mode must be hold or click_only.' });
      patch.unanswered_consent_mode = m;
      patch.upload_without_consent = m === 'click_only' ? 1 : 0;
    } else if (body.upload_without_consent != null) {
      patch.upload_without_consent = body.upload_without_consent ? 1 : 0;
      patch.unanswered_consent_mode = body.upload_without_consent ? 'click_only' : 'hold';
    }
    if (body.hashed_only_fallback != null) patch.hashed_only_fallback = body.hashed_only_fallback ? 1 : 0;
    if (body.allow_google_referrer_evidence != null) patch.allow_google_referrer_evidence = body.allow_google_referrer_evidence ? 1 : 0;

    // R57: merchant / cart_data / customer_type config
    if (body.merchant_id != null) {
      const mid = String(body.merchant_id).replace(/\D/g, '');
      if (body.merchant_id && !/^\d*$/.test(mid)) return res.status(400).json({ error: 'merchant_id must be digits only.' });
      patch.merchant_id = mid;
    }
    if (body.feed_country_code != null) patch.feed_country_code = String(body.feed_country_code).toUpperCase().slice(0, 5);
    if (body.feed_language_code != null) patch.feed_language_code = String(body.feed_language_code).toLowerCase().slice(0, 5);
    if (body.merchant_item_id_format != null) {
      const fmt = String(body.merchant_item_id_format).trim();
      if (fmt && !fmt.includes('{product_id}') && !fmt.includes('{sku}')) {
        return res.status(400).json({ error: 'merchant_item_id_format must contain {product_id} or {sku}.' });
      }
      patch.merchant_item_id_format = fmt;
    }
    if (body.send_cart_data != null) patch.send_cart_data = body.send_cart_data ? 1 : 0;
    if (body.send_customer_type != null) patch.send_customer_type = body.send_customer_type ? 1 : 0;

    // R68: attribution config
    if (body.attribution_window_days != null) {
      const w = Math.min(30, Math.max(1, parseInt(body.attribution_window_days, 10) || 7));
      patch.attribution_window_days = w;
    }
    if (body.google_upload_scope != null) {
      if (!['any_google_click', 'attributed_only'].includes(body.google_upload_scope)) {
        return res.status(400).json({ error: 'google_upload_scope must be any_google_click or attributed_only.' });
      }
      patch.google_upload_scope = body.google_upload_scope;
    }

    let loginUpdated = false;
    if (body.login_customer_id != null) {
      const login = String(body.login_customer_id).replace(/\D/g, '');
      const nowLogin = new Date().toISOString();
      const exAccLogin = db.prepare('SELECT store_slug FROM ads_accounts WHERE store_slug = ? AND channel = ?').get(slug, 'google');
      if (exAccLogin) {
        db.prepare('UPDATE ads_accounts SET login_customer_id = ?, updated_at = ? WHERE store_slug = ? AND channel = ?').run(login, nowLogin, slug, 'google');
      } else {
        db.prepare('INSERT INTO ads_accounts (store_slug, channel, customer_id, composio_connected_account_id, composio_user_id, composio_googleads_account, login_customer_id, enabled, created_at, updated_at) VALUES (?, ?, ?, \'\', \'\', \'\', ?, 1, ?, ?)').run(slug, 'google', '', login, nowLogin, nowLogin);
      }
      loginUpdated = true;
    }
    // R85: per-store Composio Google Ads connection (alias such as googleads_xxx-yyy).
    if (body.composio_googleads_account != null) {
      const alias = String(body.composio_googleads_account).trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
      const nowAcc = new Date().toISOString();
      const exAccC = db.prepare('SELECT store_slug FROM ads_accounts WHERE store_slug = ? AND channel = ?').get(slug, 'google');
      if (exAccC) {
        db.prepare('UPDATE ads_accounts SET composio_googleads_account = ?, updated_at = ? WHERE store_slug = ? AND channel = ?').run(alias, nowAcc, slug, 'google');
      } else {
        db.prepare('INSERT INTO ads_accounts (store_slug, channel, customer_id, composio_connected_account_id, composio_user_id, composio_googleads_account, login_customer_id, enabled, created_at, updated_at) VALUES (?, ?, \'\', \'\', \'\', ?, \'\', 1, ?, ?)').run(slug, 'google', alias, nowAcc, nowAcc);
      }
      loginUpdated = true;
    }

    if (!Object.keys(patch).length && !loginUpdated) return res.status(400).json({ error: 'No valid fields to update.' });

    const updated = Object.keys(patch).length ? upsertConfig(db, slug, patch) : getConfig(db, slug);
    res.json({ config: publicConfig(updated) });
  });

  // ── Discovery ─────────────────────────────────────────────────────────────

  api.get('/tracking/discovery/:slug', (req, res) => {
    const cached = getCachedDiscovery(db, req.params.slug);
    if (!cached) return res.status(404).json({ error: 'No discovery report yet. POST to run one.' });
    res.json(cached);
  });

  api.post('/tracking/discovery/:slug', asyncRoute(async (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: `Store "${slug}" not found.` });
    const report = await runDiscovery(db, slug);
    applyDiscoveryAutoFill(db, slug, report);
    res.json(report);
  }));

  // ── Stats / queue log / alerts ────────────────────────────────────────────

  // ── Diagnostics (read-only) ────────────────────────────────────────────────

  api.get('/tracking/diag/:slug', (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    const n = Math.min(200, Math.max(1, parseInt(req.query.n, 10) || 50));
    const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000).toISOString();

    // Queue rows
    const queueRows = db.prepare(
      `SELECT click_source, click_id, status, paid_likely, consent_basis, capture_sources,
              first_click_id, first_click_ts, error, event_type
       FROM tracking_upload_queue WHERE store_slug = ? AND event_type = 'conversion'
       ORDER BY created_at DESC LIMIT ?`,
    ).all(slug, n);

    const orders = queueRows.length;
    const captureBySource = {};
    let captured = 0, paidLikelyCount = 0, paidLikelyCaptured = 0, noConsent = 0, noClickId = 0;
    let firstVsLastDiffers = 0;
    const skippedByReason = {};
    const uploadStatus = { queued: 0, validated: 0, accepted: 0, rejected: 0, retrying: 0 };
    const errorCounts = {};

    for (const row of queueRows) {
      if (row.click_id) {
        captured++;
        const src = row.click_source || 'unknown';
        captureBySource[src] = (captureBySource[src] || 0) + 1;
      }
      if (row.paid_likely) paidLikelyCount++;
      if (row.paid_likely && row.click_id) paidLikelyCaptured++;
      if (row.status === 'no_consent') noConsent++;
      if (row.status === 'no_click_id') noClickId++;
      if (row.first_click_id && row.click_id && row.first_click_id !== row.click_id) firstVsLastDiffers++;
      if (uploadStatus[row.status] !== undefined) uploadStatus[row.status]++;
      if (row.error) {
        const code = row.error.split(':')[0].trim().slice(0, 40);
        errorCounts[code] = (errorCounts[code] || 0) + 1;
      }
    }

    // Pixel events (3 days)
    const pixelRows = db.prepare(
      `SELECT click_id, click_id_type, client_id, consent_marketing, landing_params, cookie_seen, received_at
       FROM tracking_pixel_events WHERE store_slug = ? AND received_at >= ?
       ORDER BY received_at DESC`,
    ).all(slug, threeDaysAgo);

    const pixelEventsByName = {};
    let pixelWithClick = 0, distinctClients = new Set(), completedWithClick = 0, completedWithoutClick = 0;
    const clickTypes = {};
    const landingParamsTop = {};
    const cookieSeenTop = {};
    let consentMarketingTrue = 0, lastEventAt = '';

    for (const p of pixelRows) {
      if (p.click_id) pixelWithClick++;
      if (p.client_id) distinctClients.add(p.client_id);
      if (p.click_id_type) clickTypes[p.click_id_type] = (clickTypes[p.click_id_type] || 0) + 1;
      if (p.consent_marketing === '1') consentMarketingTrue++;
      if (p.landing_params) {
        for (const lp of p.landing_params.split(',')) {
          const k = lp.trim();
          if (k) landingParamsTop[k] = (landingParamsTop[k] || 0) + 1;
        }
      }
      if (p.cookie_seen) {
        for (const ck of p.cookie_seen.split(',')) {
          const k = ck.trim();
          if (k) cookieSeenTop[k] = (cookieSeenTop[k] || 0) + 1;
        }
      }
      if (!lastEventAt || p.received_at > lastEventAt) lastEventAt = p.received_at;
    }

    const themeSnippetSeen = queueRows.filter(r => r.click_source === 'cart_attr').length;

    const captureRatePct = orders ? parseFloat(((captured / orders) * 100).toFixed(1)) : 0;
    const paidLikelyCaptureRatePct = paidLikelyCount ? parseFloat(((paidLikelyCaptured / paidLikelyCount) * 100).toFixed(1)) : 0;

    const lastErrors = Object.entries(errorCounts).map(([code, count]) => ({ code, n: count })).sort((a, b) => b.n - a.n).slice(0, 10);

    // No raw click IDs, emails, hashes, order contents in response
    res.json({
      orders, capture_by_source: captureBySource, captured, capture_rate_pct: captureRatePct,
      paid_likely: paidLikelyCount, paid_likely_captured: paidLikelyCaptured,
      paid_likely_capture_rate_pct: paidLikelyCaptureRatePct,
      no_consent: noConsent, no_click_id: noClickId,
      skipped_by_reason: skippedByReason,
      pixel: {
        events_3d: pixelRows.length, with_click: pixelWithClick, click_types: clickTypes,
        distinct_clients: distinctClients.size,
        landing_params_top: landingParamsTop, cookie_seen_top: cookieSeenTop,
        last_event_at: lastEventAt,
        consent_marketing_true_pct: pixelRows.length ? parseFloat(((consentMarketingTrue / pixelRows.length) * 100).toFixed(1)) : 0,
      },
      theme_snippet_seen: themeSnippetSeen,
      first_vs_last_click_differs: firstVsLastDiffers,
      upload: uploadStatus,
      last_errors: lastErrors,
    });
  });

  api.get('/tracking/stats/:slug', (req, res) => {
    const store = getStore(db, req.params.slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    res.json(queueStats(db, req.params.slug));
  });

  api.get('/tracking/alerts/:slug', (req, res) => {
    const store = getStore(db, req.params.slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    res.json({ alerts: computeAlerts(db, req.params.slug) });
  });

  api.get('/tracking/log/:slug', (req, res) => {
    const slug = req.params.slug;
    const limit = Math.min(200, parseInt(req.query.limit, 10) || 50);
    const offset = parseInt(req.query.offset, 10) || 0;
    const rows = db.prepare(
      `SELECT id, order_id, order_name, event_type, refund_id, click_id_type, click_source,
              conversion_time, value, currency, status, retries, error,
              consent_ad_user_data, consent_ad_personalization, user_data_hash_json,
              consent_basis, consent_decision, consent_source, click_id, click_ts,
              created_at, updated_at
       FROM tracking_upload_queue WHERE store_slug = ? ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    ).all(slug, limit, offset);
    const account = db.prepare(`SELECT * FROM ads_accounts WHERE store_slug = ? AND channel = 'google'`).get(slug);
    const clickDays = googleClickDays(db, slug, rows, storeTimeZone(slug, account, db));

    // Add payload_hash (SHA-256 of user_data_hash_json — no raw PII).
    // R100: + consent decision and hold reason (no raw customer data).
    // The raw click id never leaves the server.
    const enriched = rows.map(({ click_id: _clickId, click_ts: _clickTs, ...row }) => ({
      ...row,
      google_day: clickDays.get(row.id) || '',
      hold_reason: row.status === 'no_consent' ? holdReason(row) : '',
      click_only: row.consent_basis === 'click_only',
      // R103: no click, sent (or queued) by hashed email / phone.
      hashed_only: row.event_type === 'conversion' && !row.click_id_type
        && ['queued', 'validated', 'retrying', 'accepted'].includes(row.status),
      unmatched: row.error === 'accepted_unmatched',
      payload_hash: createHash('sha256').update(row.user_data_hash_json || '{}').digest('hex'),
    }));

    const total = db.prepare(`SELECT COUNT(*) AS n FROM tracking_upload_queue WHERE store_slug = ?`).get(slug)?.n || 0;
    res.json({ rows: enriched, total, limit, offset });
  });

  // ── Run queue manually (for testing / backfill) ───────────────────────────

  api.post('/tracking/run-queue/:slug', asyncRoute(async (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    const result = await runQueue(db, slug);
    res.json(result);
  }));

  // Read-only Shopify: queue past paid orders. Does not upload to Google Ads.
  api.post('/tracking/backfill/:slug', asyncRoute(async (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    const days = clampBackfillDays(req.body?.days);
    try {
      const result = await runBackfill(db, slug, { days });
      res.json(result);
    } catch (err) {
      const status = err?.code === 'NO_SHOP' ? 400 : 500;
      res.status(status).json({ error: String(err?.message || err) });
    }
  }));

  // R84: one-time repair. Re-evaluates stuck / skipped / no-click rows with the R84 rules
  // and re-queues them (never touches accepted rows). Dry run by default; Tony runs it.
  api.post('/tracking/repair/:slug', asyncRoute(async (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    const days = clampBackfillDays(req.body?.days ?? 90);
    const dryRun = req.body?.dry_run !== false && req.body?.dry_run !== 'false' && req.body?.dry_run !== 0;
    const asList = (v) => (Array.isArray(v) ? v : (v == null ? [] : null));
    const orderIds = asList(req.body?.order_ids);
    const orderNames = asList(req.body?.order_names);
    if (!orderIds || !orderNames) return res.status(400).json({ error: 'order_ids and order_names must be arrays.' });
    if (orderIds.length + orderNames.length > 100) return res.status(400).json({ error: 'Too many orders (max 100).' });
    const protectConsent = req.body?.protect_consent === true || req.body?.protect_consent === 'true';
    try {
      const result = await runRepair(db, slug, { days, dryRun, orderIds, orderNames, protectConsent });
      res.json(result);
    } catch (err) {
      const status = err?.code === 'NO_SHOP' ? 400 : 500;
      res.status(status).json({ error: String(err?.message || err) });
    }
  }));

  // R100 → R102: fix orders held for cookie consent. Every held Google-click order (any cookie
  // choice, last 90 days) is queued with full data. Dry run by default (DB only); confirm may
  // read held orders' email / phone from Shopify when the row and pixel have none.
  api.post('/tracking/consent-repair/:slug', asyncRoute(async (req, res) => {
    const slug = req.params.slug;
    if (!getStore(db, slug)) return res.status(404).json({ error: 'Store not found.' });
    const dryRun = req.body?.dry_run !== false && req.body?.dry_run !== 'false' && req.body?.dry_run !== 0;
    try {
      res.json(await runConsentRepairFull(db, slug, { days: req.body?.days ?? 90, dryRun, graphql: opts.consentRepairGraphql || null, fetchImpl: opts.fetchImpl || fetch }));
    } catch (err) {
      res.status(500).json({ error: String(err?.message || err).slice(0, 300) });
    }
  }));

  // ── Webhook status (read-only) + registration ─────────────────────────────

  api.get('/tracking/webhooks/:slug', asyncRoute(async (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    const baseUrl = String(req.query.base_url || process.env.TRACKING_BASE_URL || 'https://moarbrands.com').replace(/\/$/, '');
    try {
      const result = await listTrackingWebhooks(db, store, baseUrl);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: String(err?.message || err), ok: false, webhooks: [], missing: [] });
    }
  }));

  api.post('/tracking/webhooks/register/:slug', asyncRoute(async (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });

    const baseUrl = req.body?.base_url || process.env.TRACKING_BASE_URL || '';
    if (!baseUrl) return res.status(400).json({ error: 'Provide base_url (the public URL of this app) or set TRACKING_BASE_URL env.' });

    const result = await registerWebhooksForStore(db, store, baseUrl.replace(/\/$/, ''));
    res.json(result);
  }));

  // ── Create conversion action (one-time, typed confirm required) ───────────

  api.post('/tracking/create-conversion-action/:slug', asyncRoute(async (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });

    const confirmName = String(req.body?.confirm || '');
    if (confirmName !== 'Purchase (Server)') {
      return res.status(400).json({ error: 'Body must include { confirm: "Purchase (Server)" }.' });
    }

    // Guard: only create once.
    const cfg = getConfig(db, slug);
    if (cfg?.conversion_action_created_at) {
      return res.status(409).json({
        error: 'Conversion action already created.',
        conversion_action_id: cfg.conversion_action_id,
        created_at: cfg.conversion_action_created_at,
      });
    }

    const adsAccount = db.prepare('SELECT * FROM ads_accounts WHERE store_slug = ? AND channel = ?').get(slug, 'google') || {};
    const customerId = cfg?.ads_customer_id || adsAccount.customer_id || '';
    if (!customerId) {
      return res.status(400).json({ error: 'ads_customer_id must be set before creating a conversion action.' });
    }

    if (!strictComposioGoogleAdsAccount(adsAccount.composio_googleads_account || '', slug)) {
      return res.status(400).json({ error: 'not_configured: missing Google Ads connection' });
    }
    const composioConfig = {
      ads_customer_id: customerId,
      composio_connected_account_id: adsAccount.composio_connected_account_id || '',
      composio_user_id: adsAccount.composio_user_id || '',
      composio_googleads_account: strictComposioGoogleAdsAccount(adsAccount.composio_googleads_account || '', slug),
      login_customer_id: adsAccount.login_customer_id || '',
    };

    let result;
    try {
      // Validate first
      const validateArgs = buildMutateConversionActionArgs(customerId, confirmName, { validateOnly: true });
      await executeTracking('GOOGLEADS_MUTATE_CONVERSION_ACTIONS', validateArgs, composioConfig);
      // Then create for real
      const args = buildMutateConversionActionArgs(customerId, confirmName);
      result = await executeTracking('GOOGLEADS_MUTATE_CONVERSION_ACTIONS', args, composioConfig);
    } catch (err) {
      return res.status(500).json({ error: String(err?.message || err), code: err?.code || '' });
    }

    const { actionId, now } = applyConversionActionCreate(db, slug, result, cfg, adsAccount);

    res.json({
      ok: true,
      conversion_action_id: String(actionId),
      created_at: now,
      raw: result,
    });
  }));

  // ── R57: Reconciliation routes ──────────────────────────────────────────────

  api.get('/tracking/recon/:slug', (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });

    const days = Math.min(60, Math.max(1, parseInt(req.query.days || '14', 10) || 14));
    const rows = db.prepare(
      `SELECT * FROM tracking_recon_daily WHERE store_slug = ? ORDER BY date DESC LIMIT ?`,
    ).all(slug, days).map((r) => {
      let missedList = [];
      try { missedList = JSON.parse(r.missed_json || '[]'); } catch { missedList = []; }
      return { ...r, missed_list: Array.isArray(missedList) ? missedList : [] };
    });
    res.json({ store: slug, days, rows });
  });

  // R89: per-order reconciliation (read-only, DB only; never returns click IDs or hashes).
  api.get('/tracking/reconciliation/:slug', (req, res) => {
    const slug = req.params.slug;
    if (!getStore(db, slug)) return res.status(404).json({ error: 'Store not found.' });
    res.json(buildReconciliation(db, slug, req.query.days));
  });

  // R89: all-stores health strip (read-only, DB only).
  // R108: plain-English summary (person, Claude, Grok). Local DB only, no external calls.
  api.get('/tracking/summary', (req, res) => {
    res.json(trackingSummaryAll(db, { days: Math.min(90, Math.max(1, Number(req.query.days) || 7)) }));
  });
  api.get('/tracking/summary/:slug', (req, res) => {
    res.json(trackingSummary(db, req.params.slug, { days: Math.min(90, Math.max(1, Number(req.query.days) || 7)) }));
  });

  api.get('/tracking/health', (req, res) => {
    res.json(buildHealth(db, req.query.days));
  });

  api.post('/tracking/recon/:slug/run', asyncRoute(async (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });

    const { getAccount, yesterdayIn } = await import('../ads/sync.js');
    const { storeTimeZone } = await import('./recon.js');
    const account = getAccount(db, slug);
    const adsTz = storeTimeZone(slug, account, db);

    const date = req.body?.date || yesterdayIn(adsTz);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    }

    // R84: { days: N } re-checks the N days ending at `date` (max 14). Refund sweep runs once.
    const nDays = Math.min(14, Math.max(1, parseInt(req.body?.days || '1', 10) || 1));
    let result = null;
    for (let i = 0; i < nDays; i++) {
      const d = new Date(`${date}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() - i);
      const r = await runRecon(db, slug, d.toISOString().slice(0, 10), { skipRefundSweep: i > 0 });
      if (i === 0) result = r;
    }
    res.json({ ok: true, result, days: nDays });
  }));

  // ── R68: Meta CAPI admin routes ────────────────────────────────────────────

  api.get('/tracking/meta-config/:slug', (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    const settings = resolveMetaSettings(db, slug);
    const status = metaStatus(db, slug);
    res.json({ settings, status });
  });

  api.put('/tracking/meta-config/:slug', (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });

    const body = req.body || {};
    const now = new Date().toISOString();
    const existing = db.prepare('SELECT * FROM tracking_meta_config WHERE store_slug = ?').get(slug);
    if (!existing) {
      db.prepare('INSERT INTO tracking_meta_config (store_slug, updated_at) VALUES (?,?)').run(slug, now);
    }

    const allowed = ['pixel_id', 'dataset_id', 'test_event_code'];
    const patch = {};
    for (const k of allowed) {
      if (body[k] != null) patch[k] = String(body[k]).trim();
    }
    if (body.enabled != null) patch.enabled = body.enabled ? 1 : 0;
    if (body.live != null) patch.live = body.live ? 1 : 0;
    if (body.forward_atc != null) patch.forward_atc = body.forward_atc ? 1 : 0;
    if (body.forward_ic != null) patch.forward_ic = body.forward_ic ? 1 : 0;
    // R108: UK/EEA orders with no cookie answer: 'send' (default) | 'hold'.
    if (body.unanswered_mode != null) patch.unanswered_mode = String(body.unanswered_mode) === 'hold' ? 'hold' : 'send';

    if (Object.keys(patch).length) {
      const fields = Object.keys(patch).map(k => `${k} = ?`).join(', ');
      db.prepare(`UPDATE tracking_meta_config SET ${fields}, updated_at = ? WHERE store_slug = ?`)
        .run(...Object.values(patch), now, slug);
    }

    const updated = db.prepare('SELECT * FROM tracking_meta_config WHERE store_slug = ?').get(slug);
    res.json({ config: updated });
  });

  api.post('/tracking/meta-test-event/:slug', asyncRoute(async (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    try {
      const result = await sendMetaTestEvent(db, slug);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: String(err?.message || err) });
    }
  }));

  api.post('/tracking/meta-go-live/:slug', (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    const on = req.body?.on !== false;
    try {
      metaGoLive(db, slug, on);
      res.json({ ok: true, live: on });
    } catch (err) {
      res.status(400).json({ error: String(err?.message || err) });
    }
  });

  api.post('/tracking/run-meta-queue/:slug', asyncRoute(async (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    try {
      const result = await runMetaQueue(db, slug);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: String(err?.message || err) });
    }
  }));

  api.post('/tracking/meta-backfill/:slug', asyncRoute(async (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    const days = Math.min(7, Math.max(1, parseInt(req.body?.days || '3', 10)));
    try {
      const result = await runMetaBackfill(db, slug, { days });
      res.json(result);
    } catch (err) {
      const status = err?.code === 'NO_SHOP' ? 400 : 500;
      res.status(status).json({ error: String(err?.message || err) });
    }
  }));

  api.get('/tracking/meta-status/:slug', (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    res.json(metaStatus(db, slug));
  });

  // ── R97: Health / coverage diagnostics ────────────────────────────────────
  api.get('/tracking/diagnostics/:slug', (req, res) => {
    const store = getStore(db, req.params.slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    try {
      res.json(trackingDiagnostics(db, store, { days: parseInt(req.query.days || '7', 10) }));
    } catch (err) {
      res.status(500).json({ error: String(err?.message || err).slice(0, 300) });
    }
  });

  // ── R97: Post-purchase survey (admin) ──────────────────────────────────────
  api.get('/tracking/survey/:slug', (req, res) => {
    const store = getStore(db, req.params.slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    const cfg = getSurveyConfig(db, store.slug);
    if (!cfg) return res.status(404).json({ error: 'Tracking is not set up for this store.' });
    const days = Math.min(90, Math.max(1, parseInt(req.query.days || '30', 10)));
    res.json({
      enabled: cfg.enabled,
      liquid: surveyLiquidSnippet(cfg.secret, store.slug),
      options: SURVEY_OPTIONS.map(({ id, label }) => ({ id, label })),
      report: surveyReport(db, store.slug, Date.now() - days * 86_400_000),
      days,
    });
  });
  api.put('/tracking/survey/:slug', (req, res) => {
    const store = getStore(db, req.params.slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false.' });
    getSurveyConfig(db, store.slug); // creates the secret
    setSurveyEnabled(db, store.slug, req.body.enabled);
    res.json({ ok: true, enabled: req.body.enabled });
  });
  api.get('/tracking/survey/:slug/link', (req, res) => {
    const store = getStore(db, req.params.slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    const orderId = cleanOrderId(req.query.order_id);
    if (!orderId) return res.status(400).json({ error: 'order_id is required (numeric Shopify order ID).' });
    const cfg = getSurveyConfig(db, store.slug);
    if (!cfg) return res.status(404).json({ error: 'Tracking is not set up for this store.' });
    res.json({ link: surveyLink(cfg.secret, store.slug, orderId), enabled: cfg.enabled });
  });

  // ── R68: Attribution endpoint ──────────────────────────────────────────────

  api.get('/tracking/attribution/:slug', (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    const days = Math.min(90, Math.max(1, parseInt(req.query.days || '7', 10)));
    try {
      const summary = attributionSummary(db, slug, days);
      res.json(summary);
    } catch (err) {
      res.status(500).json({ error: String(err?.message || err) });
    }
  });

  // Attribution backfill: recompute attribution for existing queue rows.
  // Never uploads or sends anything.
  api.post('/tracking/attribution/backfill/:slug', asyncRoute(async (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    const days = Math.min(90, Math.max(1, parseInt(req.body?.days || '30', 10)));
    const sinceTs = Date.now() - days * 86_400_000;

    // Fetch orders from queue that have webhook/backfill data
    const rows = db.prepare(
      `SELECT order_id, order_name, order_created_at FROM tracking_upload_queue
       WHERE store_slug = ? AND event_type = 'conversion' AND created_at >= ?
       ORDER BY created_at ASC`,
    ).all(slug, new Date(sinceTs).toISOString());

    const counts = { total: rows.length, attributed: 0, skipped: 0, by_channel: {} };
    for (const row of rows) {
      try {
        // Build a minimal order object for attributeAndStore
        const existing = db.prepare(
          'SELECT * FROM tracking_order_attribution WHERE store_slug = ? AND order_id = ?',
        ).get(slug, row.order_id);

        // Find pixel row if any
        const pixelRow = db.prepare(
          'SELECT * FROM tracking_pixel_events WHERE store_slug = ? AND order_id = ?',
        ).get(slug, row.order_id) || null;

        // Build minimal order for attribution
        const orderTs = row.order_created_at ? new Date(row.order_created_at).getTime() : sinceTs;
        const minOrder = {
          id: `gid://shopify/Order/${row.order_id}`,
          name: row.order_name || '',
          processedAt: row.order_created_at || new Date(sinceTs).toISOString(),
          sourceName: existing?.source_name || 'web',
          currentSubtotalPriceSet: { shopMoney: { amount: String(existing?.value || 0), currencyCode: existing?.currency || 'USD' } },
          currentTotalTaxSet: { shopMoney: { amount: '0' } },
          customer: {},
        };

        const result = attributeAndStore(db, store, minOrder, { pixelRow });
        if (result) {
          counts.attributed++;
          const ch = result.last_paid_channel || 'direct';
          counts.by_channel[ch] = (counts.by_channel[ch] || 0) + 1;
        } else {
          counts.skipped++;
        }
      } catch {
        counts.skipped++;
      }
    }

    res.json({ ok: true, days, ...counts });
  }));
}
