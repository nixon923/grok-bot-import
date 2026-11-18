// REST routes for server-side tracking. Mount with mountTracking(api, db).
// Webhook endpoints require raw body access (see app.js rawBody middleware).
import express from 'express';
import { getStore } from '../db.js';
import { runDiscovery, getCachedDiscovery } from './discovery.js';
import { verifyHmac, recordWebhook, processOrderPaid, processRefund, processOrderCancelled, registerWebhooksForStore } from './webhooks.js';
import { getTrackingConfig, runQueue, queueStats } from './queue.js';
import { ALLOW_LIST } from './composio.js';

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

function publicConfig(row) {
  if (!row) return null;
  return {
    store_slug: row.store_slug,
    ads_customer_id: row.ads_customer_id || '',
    conversion_action_id: row.conversion_action_id || '',
    value_mode: row.value_mode || 'net_sales',
    enabled: Boolean(row.enabled),
    live: Boolean(row.live),
    kill_switch: Boolean(row.kill_switch),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// Return slug→store for HMAC lookup (needs client_secret or access_token for HMAC).
function storeByDomain(db, domain) {
  return db.prepare(`SELECT * FROM stores WHERE shopify_domain = ?`).get(String(domain || '').trim()) || null;
}

export function mountTracking(api, db) {
  // ── Config ────────────────────────────────────────────────────────────────

  api.get('/tracking/config/:slug', (req, res) => {
    const cfg = getConfig(db, req.params.slug);
    if (!cfg) return res.status(404).json({ error: 'Store not found.' });
    res.json({ config: publicConfig(cfg), allow_list: [...ALLOW_LIST] });
  });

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
    }
    if (body.conversion_action_id != null) {
      patch.conversion_action_id = String(body.conversion_action_id).trim().slice(0, 200);
    }
    if (body.value_mode != null) {
      if (!['net_sales'].includes(body.value_mode)) return res.status(400).json({ error: 'value_mode must be net_sales.' });
      patch.value_mode = body.value_mode;
    }
    if (body.enabled != null) patch.enabled = body.enabled ? 1 : 0;
    if (body.live != null) patch.live = body.live ? 1 : 0;
    if (body.kill_switch != null) patch.kill_switch = body.kill_switch ? 1 : 0;

    if (!Object.keys(patch).length) return res.status(400).json({ error: 'No valid fields to update.' });

    const updated = upsertConfig(db, slug, patch);
    res.json({ config: publicConfig(updated) });
  });

  // ── Discovery ─────────────────────────────────────────────────────────────

  // GET returns cached report (fast).
  api.get('/tracking/discovery/:slug', (req, res) => {
    const cached = getCachedDiscovery(db, req.params.slug);
    if (!cached) return res.status(404).json({ error: 'No discovery report yet. POST to run one.' });
    res.json(cached);
  });

  // POST runs a fresh discovery (may take 10–30s).
  api.post('/tracking/discovery/:slug', asyncRoute(async (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: `Store "${slug}" not found.` });
    const report = await runDiscovery(db, slug);
    res.json(report);
  }));

  // ── Stats / queue log ─────────────────────────────────────────────────────

  api.get('/tracking/stats/:slug', (req, res) => {
    const store = getStore(db, req.params.slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    res.json(queueStats(db, req.params.slug));
  });

  api.get('/tracking/log/:slug', (req, res) => {
    const slug = req.params.slug;
    const limit = Math.min(200, parseInt(req.query.limit, 10) || 50);
    const offset = parseInt(req.query.offset, 10) || 0;
    const rows = db.prepare(
      `SELECT id, order_id, order_name, event_type, click_id_type, click_source,
              conversion_time, value, currency, status, retries, error, created_at, updated_at
       FROM tracking_upload_queue WHERE store_slug = ? ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    ).all(slug, limit, offset);
    const total = db.prepare(`SELECT COUNT(*) AS n FROM tracking_upload_queue WHERE store_slug = ?`).get(slug)?.n || 0;
    res.json({ rows, total, limit, offset });
  });

  // ── Run queue manually (for testing / backfill) ───────────────────────────

  api.post('/tracking/run-queue/:slug', asyncRoute(async (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    const result = await runQueue(db, slug);
    res.json(result);
  }));

  // ── Webhook registration ───────────────────────────────────────────────────

  api.post('/tracking/webhooks/register/:slug', asyncRoute(async (req, res) => {
    const slug = req.params.slug;
    const store = getStore(db, slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });

    const baseUrl = req.body?.base_url || process.env.TRACKING_BASE_URL || '';
    if (!baseUrl) return res.status(400).json({ error: 'Provide base_url (the public URL of this app) or set TRACKING_BASE_URL env.' });

    const result = await registerWebhooksForStore(db, store, baseUrl.replace(/\/$/, ''));
    res.json(result);
  }));

  // ── Pixel event intake (Phase 2 — table ready, endpoint live) ─────────────

  api.post('/tracking/pixel', express.json({ limit: '64kb' }), (req, res) => {
    const body = req.body || {};
    const slug = body.store_slug;
    const orderId = String(body.order_id || '').replace(/\D/g, '');
    if (!slug || !orderId) return res.status(400).json({ error: 'store_slug and order_id are required.' });

    const now = new Date().toISOString();
    try {
      db.prepare(
        `INSERT OR REPLACE INTO tracking_pixel_events
           (store_slug, order_id, click_ids_json, hashed_email, hashed_phone, received_at, joined_at)
         VALUES (?, ?, ?, ?, ?, ?, '')`,
      ).run(
        slug, orderId,
        JSON.stringify(body.click_ids || {}),
        body.hashed_email || '',
        body.hashed_phone || '',
        now,
      );
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: String(err?.message || err) });
    }
  });

  // ── Shopify webhook receivers ─────────────────────────────────────────────
  // These use req.rawBody set by the verify middleware in app.js.

  function webhookHandler(topic) {
    return asyncRoute(async (req, res) => {
      const shopDomain = req.headers['x-shopify-shop-domain'] || '';
      const webhookId = req.headers['x-shopify-webhook-id'] || '';
      const hmacHeader = req.headers['x-shopify-hmac-sha256'] || '';

      // Find store by domain.
      const store = shopDomain ? db.prepare('SELECT * FROM stores WHERE shopify_domain = ?').get(shopDomain) : null;
      if (!store) return res.status(200).send('ok'); // 200 to stop Shopify retries for unknown shops

      // HMAC verification using the store's client_secret.
      const { decryptAppSecret } = await import('../crypto.js');
      const clientSecret = decryptAppSecret(store.shopify_client_secret_enc || '');
      const rawBody = req.rawBody || req.body;
      if (hmacHeader && clientSecret) {
        if (!verifyHmac(rawBody, hmacHeader, clientSecret)) {
          return res.status(401).json({ error: 'HMAC verification failed.' });
        }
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
          await processOrderPaid(db, store, payload, webhookRow.id);
        } else if (topic === 'refunds/create') {
          const order = { id: payload.order_id };
          await processRefund(db, store, order, payload, webhookRow.id);
        } else if (topic === 'orders/cancelled') {
          await processOrderCancelled(db, store, payload, webhookRow.id);
        }
      } catch (err) {
        console.error(`[tracking] webhook ${topic} error for ${store.slug}/${orderId}:`, err?.message || err);
      }
    });
  }

  api.post('/webhooks/tracking/orders_paid', webhookHandler('orders/paid'));
  api.post('/webhooks/tracking/refunds_create', webhookHandler('refunds/create'));
  api.post('/webhooks/tracking/orders_cancelled', webhookHandler('orders/cancelled'));
}
