import fs from 'node:fs';
import { getReportingTz } from './lib/reportingDay.js';
import { ensureSavedDays } from './pnl/desk/clock.js';
import { rebuildReportingHistory } from './metrics/syncJobs.js';
import { clearAttributionCache } from './metrics/attributionTable.js';
import { defaultStore } from './storeFeatures.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDirectory, readMediaFile } from './media.js';
import {
  addSpyFind,
  addSpyFinds,
  addSpyStores,
  addSpySupplier,
  addSpySuppliers,
  approveSpyProduct,
  enqueueSpyRefresh,
  importSpyFind,
  listSpyFeed,
  listSpyFinds,
  listSpySignals,
  listSpyStores,
  listSpySuppliers,
  mondayOf,
  overrideSpyClass,
  parseStoreCsv,
  removeSpySupplier,
  setFindStatus,
  setOwnStores,
  setSpyProductStatus,
  spyThumbPath,
} from './spy/repo.js';
import { applyKeepOverride } from './curate.js';
import {
  acceptPicks,
  addOverflow,
  dailyCapInfo,
  listOwnFeed,
  listPicks,
  listShelf,
  promoteFinds,
  reassignPick,
  refillShelf,
  requestMore,
  skipPick,
  storeProfiles,
  undoAccept,
  undoDismiss,
  addMorePicks,
} from './picks/repo.js';
import { importShelfPicks } from './picks/shelfImport.js';
import { patchStoreSettings, readStoreSettings, requoteUnpushedJobs, saveShopifyApp, validateStoreSettings } from './storeSettings.js';
import { getFxStatus, refreshFxRates } from './fxRates.js';
import { quoteOffer } from './pricing.js';
import { createFolder, listFolders, listSpyForBot, moveStoreFolder, renameFolder, spyHome } from './spy/folders.js';
import { addCompetitors, competitorStatus, previewStore, queueCrawl, removeCompetitor, updateCompetitor } from './spy/competitors.js';
import { zipDirectory } from './extensionZip.js';
import { acceptKieCallback } from './kie.js';
import {
  actorFromBearer,
  approveIntake,
  deleteIntake,
  enqueueIntake,
  getIntakeJob,
  listIntake,
  listPluginTokens,
  mintPluginToken,
  queueSummary,
  retryIntake,
  revokePluginToken,
  regenerateIntakeImage,
  generateVariantImages,
  setJobBackground,
  repriceIntakeJobs,
  runIntakeImages,
  runIntakeMigrations,
  setJobCompareTier,
  setJobCost,
  skipIntake,
} from './intake/run.js';
import cors from 'cors';
import express from 'express';
import { keysMatch } from './crypto.js';
import { createRequireAdmin, mountDeskSession } from './deskAuth.js';
import { blankContext, flattenBrandNames, normalizeContexts } from './brandProfiles.js';
import {
  activeJob,
  candidateCounts,
  createJob,
  createPrompt,
  createStore,
  deletePrompt,
  getCandidate,
  getJob,
  findCandidateBySupplier,
  getPrompt,
  getStore,
  getSupplierCache,
  latestJob,
  listActivePrompts,
  candidateFacets,
  listCandidates,
  listPrompts,
  listStores,
  putCandidate,
  removeExamples,
  updateCandidateReview,
  readBrand,
  readCopyPrompts,
  restoreCopyPrompt,
  saveCandidateWork,
  saveSupplierCache,
  setCandidateStatus,
  toPublicCandidate,
  toPublicJob,
  toPublicStore,
  updateBrand,
  updateCopyPrompts,
  updatePrompt,
  updateStore,
} from './db.js';
import { docsHtml } from './docs.js';
import { enqueueJob, prepareCandidate } from './jobs.js';
import { CURRENCIES, LANGUAGES, MARKET_CODES, MARKETS } from './markets.js';
import { openapi } from './openapi.js';
import { mountAds } from './ads/routes.js';
import { csGmailCallback, mountCs } from './cs/routes.js';
import { csPhotoHandler } from './cs/photoLinks.js';
import { mountTracking, mountTrackingWebhooks } from './tracking/routes.js';
import { mountPulse } from './pulse/pulse.js';
import { ensureTrackingForStore } from './tracking/schema.js';
import { ensureStoreFeatures } from './storeFeatures.js';
import { buildSetupChecklist, listGoogleAdsAccounts } from './storeSetup.js';
import { autoRegisterWebhooks } from './tracking/webhooks.js';
import { mountMetrics, buildMetricsDeps } from './metrics/routes.js';
import { mountMetricsAdmin } from './metrics/shopDay.js';
import { mountMetricsSyncAdmin } from './metrics/syncAdmin.js';
import { mountCommandCenter } from './metrics/commandRoutes.js';
import { mountAttribution } from './metrics/attributionRoutes.js';
import { mountLabelizer } from './labelizer/routes.js';
import { mountLookup } from './lookup/routes.js';
import { mountMetaLaunch } from './meta/routes.js';
import { mountPnl } from './pnl/routes.js';
import { mountKit } from './kit/routes.js';
import { storeProgress } from './progress.js';
import { mountMcp } from './mcp/index.js';
import { generateCopy } from './copy.js';
import { priceFor } from './pricing.js';
import { testGeminiConnection, testVertexConnection } from './connections.js';
import {
  listLibrary,
  listOverrides,
  saveBackground,
  saveLibraryCategory,
  deleteBackground,
  savePromptOverride,
} from './promptLibrary.js';
import { applySettings, presentSettings, resolveBotKey, resolveClaude, resolveGemini, resolveModel, resolveVertex } from './settings.js';
import { setClaudeResolver, testClaudeConnection } from './claude.js';
import { listPendingCopy, releaseCopyQueue, startCopyQueueSweeper } from './copyQueue.js';
import { normalizeShopDomain, testShopConnection } from './shopify.js';
import { canonicalSupplierUrl, resolveSupplier } from './supplier.js';
import { optionalCandidateFields, validateCandidateInput, validateStoreDraft } from './validate.js';
import { createImportV2Router, createRetryHandlers, v2ImportHandler, scenesHandler } from './importv2/routes.js';
import { createBotV2Router } from './importv2/botRoutes.js';
import { createGeminiPool, createKiePool } from './importv2/keyPool.js';
import { FIXED_CATEGORIES } from './importv2/categories.js';
import { enqueueImportJob, startImportQueue } from './importv2/jobQueue.js';
import { mountPnlBot } from './pnl/desk/bot.js';

const STATUSES = ['candidate', 'approved', 'rejected', 'generating', 'published', 'failed'];

function asyncRoute(fn) {
  return (req, res, next) => {
    try {
      Promise.resolve(fn(req, res, next)).catch(next);
    } catch (error) {
      next(error);
    }
  };
}

function knownError(res, error) {
  const message = String(error.message || 'Request failed.');
  if (/UNIQUE constraint failed: stores\.slug/.test(message)) {
    return res.status(409).json({ error: 'A shop with that slug already exists.' });
  }
  if (error.status === 409 || error.code === 'CAP_REACHED') {
    return res.status(409).json({ error: message });
  }
  return res.status(400).json({ error: message });
}

export function createApp(db, opts = {}) {
  runIntakeMigrations(db);
  // Claude copy toggle (Settings): read live on every copy call.
  setClaudeResolver(() => resolveClaude(db));
  // Claude copy queue: imports past their wait window fall back to Vertex.
  if (!opts.noCopyQueueSweeper) startCopyQueueSweeper(db);
  // R98: AI Picks import runs through Import v2 (same as Spy Competitors import).
  async function shelfImportRoute(req, res) {
    try {
      const ids = pickIds(req.body).slice(0, 100);
      if (!ids.length) return res.status(400).json({ error: 'Send id or ids.' });
      // opts.spyFetch / opts.shelfEnqueue: test injection only.
      // R107: stores = destination stores (also / only), options = per-pick { generate_images, size_chart_text, supplier_url, cogs }.
      const stores = Array.isArray(req.body?.stores) ? req.body.stores.map(String).filter(Boolean).slice(0, 10) : null;
      const options = req.body?.options && typeof req.body.options === 'object' ? req.body.options : {};
      res.json(await importShelfPicks(db, ids, {
        fetchImpl: opts.spyFetch, stores, options, ...(opts.shelfEnqueue ? { enqueue: opts.shelfEnqueue } : {}),
      }));
    } catch (error) { knownError(res, error); }
  }
  function shelfDismissRoute(req, res) {
    try {
      const ids = pickIds(req.body);
      if (!ids.length) return res.status(400).json({ error: 'Send id or ids.' });
      if (ids.length > 500) return res.status(400).json({ error: 'At most 500 ids per request.' });
      const dismissed = [];
      db.exec('BEGIN');
      try {
        for (const id of ids) { skipPick(db, id); dismissed.push(id); }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      res.json({ dismissed });
    } catch (error) { knownError(res, error); }
  }
  // R85: after a Shopify connection is saved, make sure tracking rows exist and register webhooks
  // in the background. Never throws and never delays or fails the save.
  function afterShopifySaved(slug) {
    try {
      ensureStoreFeatures(db, slug); // R86: includes tracking rows
      if (process.env.NODE_ENV === 'test' && !opts.trackingFetch) return;
      const store = getStore(db, slug);
      const connected = store?.shopify_domain && ((store.shopify_client_id && store.shopify_client_secret) || store.access_token);
      if (!connected) return;
      autoRegisterWebhooks(db, store, {
        baseUrl: process.env.TRACKING_BASE_URL || 'https://moarbrands.com',
        fetchImpl: opts.trackingFetch || fetch,
      }).catch(() => {});
    } catch (err) {
      console.log(`[tracking] webhooks ${slug}: registered 0, existing 0, errors ${String(err?.message || err).slice(0, 200)}`);
    }
  }
  // R96: queue a background crawl for a newly added competitor store. Tests inject
  // opts.spyCrawl; without it no crawl runs under NODE_ENV=test (no real network).
  function crawlQueue(storeId) {
    if (process.env.NODE_ENV === 'test' && !opts.spyCrawl) return 'skipped';
    return queueCrawl(db, storeId, { refresh: opts.spyCrawl });
  }
  // Legacy CSV / bot add keeps its upsert contract; new competitor domains get a crawl.
  function addLegacyStores(rows) {
    const known = new Set(db.prepare('SELECT domain FROM spy_stores').all().map((row) => row.domain));
    const ids = addSpyStores(db, rows);
    for (const id of ids) {
      const store = db.prepare('SELECT domain, cohort FROM spy_stores WHERE id = ?').get(id);
      if (store && store.cohort !== 'own' && !known.has(store.domain)) crawlQueue(id);
    }
    return ids;
  }
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);
  app.use(cors({
    origin: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Admin-Password', 'X-Pixel-Token'],
  }));
  // Capture raw body for Shopify webhook HMAC verification before JSON parsing.
  app.use(express.json({
    limit: '1mb',
    verify: (req, _res, buf) => { req.rawBody = buf; },
  }));

  app.get('/img', asyncRoute(async (req, res) => {
    const { readSupplierImage } = await import('./importv2/imageProxy.js');
    try {
      const image = await readSupplierImage(String(req.query.u || ''));
      res.set('Cache-Control', 'public, max-age=604800, immutable');
      res.set('Content-Type', image.contentType);
      res.send(image.bytes);
    } catch (error) {
      res.status(error.status || 502).json({ error: error.message || 'Image proxy failed.' });
    }
  }));

  app.get('/m/:token', (req, res) => {
    const file = readMediaFile(dataDirectory(), req.params.token);
    if (!file) return res.status(404).json({ error: 'Image not found.' });
    res.set('Cache-Control', 'public, max-age=86400');
    res.type('image/jpeg');
    res.sendFile(file);
  });

  function safePipelineName(name) {
    const base = path.basename(String(name || ''));
    if (!base || base.includes('..') || /[^a-zA-Z0-9._-]/.test(base)) return null;
    return base;
  }

  const pipelineImagesRoot = () => path.join(dataDirectory(), 'pipeline-images');

  app.get('/m/pipeline/:jobId/:filename', (req, res) => {
    const jobId = safePipelineName(req.params.jobId);
    const filename = safePipelineName(req.params.filename);
    if (!jobId || !filename) return res.status(400).json({ error: 'Invalid path.' });
    const root = pipelineImagesRoot();
    const file = path.join(root, jobId, filename);
    if (!file.startsWith(root)) return res.status(400).json({ error: 'Invalid path.' });
    if (!fs.existsSync(file)) return res.status(404).json({ error: 'Image not found.' });
    res.set('Cache-Control', 'public, max-age=86400');
    res.type('image/jpeg');
    res.sendFile(file);
  });

  app.get('/m/pipeline/:filename', (req, res) => {
    const filename = safePipelineName(req.params.filename);
    if (!filename) return res.status(400).json({ error: 'Invalid path.' });
    const root = pipelineImagesRoot();
    let found = null;
    try {
      for (const dir of fs.readdirSync(root)) {
        const candidate = path.join(root, dir, filename);
        if (fs.existsSync(candidate)) {
          found = candidate;
          break;
        }
      }
    } catch { /* missing root */ }
    if (!found) return res.status(404).json({ error: 'Image not found.' });
    res.set('Cache-Control', 'public, max-age=86400');
    res.type('image/jpeg');
    res.sendFile(found);
  });

  app.get('/spy-img/:token', (req, res) => {
    const file = spyThumbPath(req.params.token);
    if (!file) return res.status(404).json({ error: 'Thumbnail not found.' });
    res.set('Cache-Control', 'public, max-age=86400');
    res.type('image/webp');
    res.sendFile(file);
  });

  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'moar-import',
      admin_password: Boolean((process.env.ADMIN_PASSWORD || '').trim()),
    });
  });

  app.get('/openapi.json', (_req, res) => {
    res.json(openapi);
  });

  app.get('/docs', (req, res) => {
    res.type('html').send(docsHtml(`${req.protocol}://${req.get('host')}`));
  });

  function intakeAuth(req, res, next) {
    const header = String(req.get('authorization') || '');
    const match = header.match(/^Bearer\s+(\S+)\s*$/i);
    const actor = actorFromBearer(db, match?.[1] || '', resolveBotKey(db).value);
    if (!actor) return res.status(401).json({ error: 'Missing or invalid bearer token.' });
    req.actor = actor;
    next();
  }

  app.post('/bot/v1/intake', intakeAuth, (req, res) => {
    try {
      res.status(201).json(enqueueIntake(db, req.body || {}, req.actor));
    } catch (error) {
      knownError(res, error);
    }
  });
  app.get('/bot/v1/queue', intakeAuth, (req, res) => {
    res.json(listIntake(db, { filter: String(req.query.filter || 'all'), actorId: req.actor.id }));
  });
  app.get('/bot/v1/queue/:id', intakeAuth, (req, res) => {
    const job = getIntakeJob(db, req.params.id);
    if (!job) return res.status(404).json({ error: 'Queue job not found.' });
    res.json({ job });
  });
  app.post('/bot/v1/queue/:id/skip', intakeAuth, (req, res) => {
    const job = skipIntake(db, req.params.id);
    if (!job) return res.status(404).json({ error: 'Queue job not found.' });
    res.json({ job });
  });
  app.delete('/bot/v1/queue/:id', intakeAuth, (req, res) => {
    const result = deleteIntake(db, req.params.id);
    if (!result) return res.status(404).json({ error: 'Queue job not found.' });
    res.json(result);
  });
  app.post('/bot/v1/queue/:id/run-images', intakeAuth, asyncRoute(async (req, res) => {
    try {
      const images = await runIntakeImages(db, req.params.id, { force: true });
      const row = db.prepare('SELECT payload_json, tokens_used FROM intake_jobs WHERE id = ?').get(req.params.id);
      if (row) {
        const payload = JSON.parse(row.payload_json || '{}');
        payload.generated_images = images.urls;
        payload.credits = (Number(payload.credits) || 0) + (images.credits || 0);
        payload.images = images.summary;
        db.prepare(`UPDATE intake_jobs SET payload_json = ?, tokens_used = tokens_used + ?, image_url = CASE WHEN ? != '' THEN ? ELSE image_url END, updated_at = ? WHERE id = ?`).run(
          JSON.stringify(payload),
          images.tokens || 0,
          images.urls?.[0] || '',
          images.urls?.[0] || '',
          new Date().toISOString(),
          req.params.id,
        );
      }
      res.json({ images, job: getIntakeJob(db, req.params.id) });
    } catch (error) {
      knownError(res, error);
    }
  }));
  // R109: P&L for Grok (QuickBooks fixed + variable costs, CFO brief, media-buyer text).
  mountPnlBot(app, db, intakeAuth);
  app.get('/bot/v1/spy/stores', intakeAuth, (_req, res) => {
    res.json({ stores: listSpyForBot(db) });
  });
  app.get('/bot/v1/spy/finds', intakeAuth, (req, res) => {
    const finds = listSpyFinds(db);
    if (req.query.id) {
      const find = finds.find((item) => String(item.id) === String(req.query.id));
      if (!find) return res.status(404).json({ error: 'Find not found.' });
      return res.json({ find });
    }
    res.json({ finds });
  });
  app.post('/api/kie/callback', (req, res) => {
    res.json(acceptKieCallback(req.body || {}));
  });
  app.get('/extension/fixture.html', (_req, res) => {
    res.type('html').send(`<!doctype html><html><head><title>Fixture coat</title></head><body data-moar-fixture='{"title":"Fixture coat","price":40,"currency":"CNY","images":["https://example.com/coat.jpg"],"variants":[{"name":"Black / M","sku":"BLK-M","stock":4,"price":40}]}'><h1>Fixture coat</h1><p class="price">40</p></body></html>`);
  });
  app.get('/extension-brandr.zip', (_req, res) => {
    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', 'attachment; filename="extension-brandr.zip"');
    res.send(zipDirectory(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extension-brandr')));
  });
  app.get('/extension.zip', (_req, res) => {
    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', 'attachment; filename="extension.zip"');
    res.send(zipDirectory(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extension')));
  });

  const bot = express.Router();
  bot.use((req, res, next) => requireBot(db, req, res, next));
  bot.get('/stores', (_req, res) => {
    res.json({ stores: listStores(db).map(toPublicStore) });
  });
  bot.get('/stores/:slug/settings', (req, res) => {
    const settings = readStoreSettings(db, req.params.slug);
    if (!settings) return res.status(404).json({ error: 'Store not found.' });
    res.json({ settings });
  });
  bot.patch('/stores/:slug/settings', (req, res) => {
    try {
      const settings = patchStoreSettings(db, req.params.slug, req.body || {});
      if (!settings) return res.status(404).json({ error: 'Store not found.' });
      res.json({ settings });
    } catch (error) {
      knownError(res, error);
    }
  });
  bot.put('/stores/:slug/shopify', (req, res) => {
    try {
      const saved = saveShopifyApp(db, req.params.slug, req.body || {});
      if (!saved) return res.status(404).json({ error: 'Store not found.' });
      afterShopifySaved(req.params.slug);
      res.json(saved);
    } catch (error) {
      knownError(res, error);
    }
  });
  bot.get('/stores/:slug/shopify/test', asyncRoute(async (req, res) => {
    const store = getStore(db, req.params.slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    res.json(await testShopConnection(store, { db }));
  }));
  bot.get('/picks', (req, res) => {
    res.json(listPicks(db, { store: String(req.query.store || ''), week: String(req.query.week || '') }));
  });
  bot.post('/picks/accept', (req, res) => {
    try {
      const ids = pickIds(req.body);
      if (!ids.length) return res.status(400).json({ error: 'Send id or ids.' });
      res.json(acceptPicks(db, ids));
    } catch (error) {
      knownError(res, error);
    }
  });
  bot.post('/picks/skip', (req, res) => {
    try { res.json(skipPick(db, Number(req.body?.id))); } catch (error) { knownError(res, error); }
  });
  bot.post('/picks/reassign', (req, res) => {
    try { res.json({ item: reassignPick(db, Number(req.body?.id), String(req.body?.store || '')) }); } catch (error) { knownError(res, error); }
  });
  bot.post('/picks/request-more', (req, res) => {
    try { res.json(requestMore(db, req.body || {})); } catch (error) { knownError(res, error); }
  });
  // Rolling shelf aliases
  bot.get('/shelf', (req, res) => {
    const seasonParam = req.query.season === 'all' ? 'all' : 'auto';
    res.json(listShelf(db, { store: String(req.query.store || ''), season: seasonParam }));
  });
  bot.post('/shelf/import', asyncRoute(async (req, res) => shelfImportRoute(req, res)));
  bot.post('/shelf/dismiss', (req, res) => shelfDismissRoute(req, res));
  bot.get('/candidates', (req, res) => listHandler(db, req, res));
  bot.post('/candidates/from-url', asyncRoute((req, res) => fromUrlHandler(db, req, res)));
  bot.post('/candidates/batch', (req, res) => batchHandler(db, req, res));
  bot.post('/candidates', (req, res) => createHandler(db, req, res));
  bot.post('/candidates/:id/approve', (req, res) => transition(db, req, res, 'approve'));
  bot.post('/candidates/:id/reject', (req, res) => transition(db, req, res, 'reject'));
  bot.post('/jobs', (req, res) => createJobHandler(db, req, res));
  bot.get('/spy/signals', (req, res) => {
    const since = String(req.query.since || `${mondayOf()}T00:00:00.000Z`);
    const season = String(req.query.season || 'fw');
    res.json({
      since,
      season,
      signals: listSpySignals(db, { since, cohort: String(req.query.cohort || ''), season }),
    });
  });
  bot.post('/spy/stores', (req, res) => {
    try {
      const body = req.body || {};
      const rows = Array.isArray(body.stores) ? body.stores : body.domain ? [body] : parseStoreCsv(body.csv || '');
      if (!rows.length) return res.status(400).json({ error: 'Send a domain or stores.' });
      const ids = addLegacyStores(rows);
      res.status(201).json({ ids, stores: listSpyStores(db).filter((store) => ids.includes(store.id)) });
    } catch (error) {
      knownError(res, error);
    }
  });
  bot.post('/spy/products/:id/class', (req, res) => {
    try {
      const product = overrideSpyClass(db, Number(req.params.id), req.body || {});
      res.json({ id: product.id, class_season: product.class_season, class_department: product.class_department, class_manual: true });
    } catch (error) {
      knownError(res, error);
    }
  });
  bot.get('/spy/suppliers', (_req, res) => {
    res.json({ suppliers: listSpySuppliers(db) });
  });
  bot.post('/spy/suppliers', (req, res) => {
    try {
      const body = req.body;
      const many = Array.isArray(body) || Array.isArray(body?.suppliers);
      const suppliers = addSpySuppliers(db, many ? (Array.isArray(body) ? body : body.suppliers) : body);
      res.status(201).json({ suppliers });
    } catch (error) {
      knownError(res, error);
    }
  });
  bot.post('/spy/finds', (req, res) => {
    try {
      const body = req.body || {};
      // Accept top-level array or { finds: [...] } or single find object
      const findsArray = Array.isArray(body) ? body : (Array.isArray(body.finds) ? body.finds : [body]);
      if (!findsArray.length) return res.status(400).json({ error: 'Send a find object or finds array.' });
      if (findsArray.length > 200) return res.status(400).json({ error: 'At most 200 finds per request.' });

      // Auto-create supplier from shop_url or supplier_ref (like plugin route)
      const shopUrl = body.shop_url || (Array.isArray(body) ? '' : '');
      const supplierRef = body.supplier_ref || (findsArray[0]?.supplier_ref || '');
      let host = supplierRef;
      if (shopUrl) {
        try { host = new URL(shopUrl).hostname.replace(/^www\./, '').toLowerCase(); } catch {
          return res.status(400).json({ error: 'shop_url is not a valid URL.' });
        }
      } else if (supplierRef && supplierRef.includes('://')) {
        try { host = new URL(supplierRef).hostname.replace(/^www\./, '').toLowerCase(); } catch { /* use as-is */ }
      }
      if (host) addSpySupplier(db, { shop_url: shopUrl || `https://${host}/` });

      const inputs = findsArray.map((f) => ({ ...f, supplier_ref: f.supplier_ref || host || '' }));
      const result = addSpyFinds(db, inputs);
      res.status(201).json({ added: result.added, updated: result.updated, finds: result.finds });
    } catch (error) {
      knownError(res, error);
    }
  });
  bot.post('/spy/approve', asyncRoute(async (req, res) => {
    try {
      const result = await approveSpyProduct(db, Number(req.body?.product_id), String(req.body?.store || defaultStore(db)));
      res.status(201).json({
        product_id: result.product_id,
        candidate_id: result.candidate.id,
        store: result.candidate.store_slug,
        idempotent: !result.created,
      });
    } catch (error) {
      knownError(res, error);
    }
  }));
  bot.get('/jobs/:id', (req, res) => jobHandler(db, req, res));
  bot.use(createBotV2Router(db));
  app.use('/bot/v1', bot);

  const api = express.Router();
  // Owner (ADMIN_PASSWORD) = full desk; support password = /cs/* only. See server/deskAuth.js.
  const requireAdmin = createRequireAdmin(db);
  api.use(requireAdmin);
  mountDeskSession(api, db);
  mountPulse(api, db);
  api.get('/feeds', asyncRoute(async (req, res) => {
    const linked = listSpyStores(db).filter((store) => store.cohort === 'own' && store.enabled);
    if (linked.length < listStores(db).filter((store) => store.feed_domain || store.shopify_domain).length) setOwnStores(db, true);
    // Ensure clone schema exists so feed enrichment queries don't fail
    try { const { ensureFeedCloneSchema } = await import('./importv2/feedCloneBatch.js'); ensureFeedCloneSchema(db); } catch {}
    res.json(listOwnFeed(db, String(req.query.store || '')));
  }));
  api.post('/feeds/refresh', asyncRoute(async (req, res) => {
    setOwnStores(db, true);
    const own = listSpyStores(db).filter((store) => store.cohort === 'own' && store.enabled);
    const results = [];
    for (const store of own) {
      try {
        const done = await enqueueSpyRefresh(db, store.id);
        results.push({ store: store.own_slug, domain: store.domain, products: done.products, via: done.store?.health_detail || '' });
      } catch (error) {
        results.push({ store: store.own_slug, domain: store.domain, error: String(error.message || error).slice(0, 160) });
      }
    }
    res.json({ results, ...listOwnFeed(db, '') });
  }));

  // R48: bulk clone
  api.post('/feeds/clone-batch', asyncRoute(async (req, res) => {
    const { planCloneBatch, runCloneBatch, ensureFeedCloneSchema } = await import('./importv2/feedCloneBatch.js');
    ensureFeedCloneSchema(db);
    const sourceIds = Array.isArray(req.body?.source_ids) ? req.body.source_ids : [];
    const destStores = Array.isArray(req.body?.dest_stores) ? req.body.dest_stores : [];
    if (!sourceIds.length || sourceIds.length > 40) return res.status(400).json({ error: 'source_ids must be 1–40 items.' });
    if (!destStores.length || destStores.length > 5) return res.status(400).json({ error: 'dest_stores must be 1–5 items.' });

    // Validate all source_ids belong to own spy stores
    for (const id of sourceIds) {
      const row = db.prepare(`
        SELECT p.id FROM spy_products p
        JOIN spy_stores s ON s.id = p.store_id
        WHERE p.id = ? AND s.cohort = 'own'
      `).get(Number(id));
      if (!row) return res.status(400).json({ error: `spy product ${id} not found or not own-store.` });
    }
    // Validate dest stores exist
    const allStoreSlugs = new Set(listStores(db).map((s) => s.slug));
    for (const slug of destStores) {
      if (!allStoreSlugs.has(slug)) return res.status(400).json({ error: `Unknown store: ${slug}` });
    }

    const isMock = process.env.IMPORT_V2_MOCK === '1';
    const plan = planCloneBatch(db, { source_ids: sourceIds.map(Number), dest_stores: destStores });

    // Start runCloneBatch in background, don't await
    runCloneBatch(db, plan.batch_id, { isMock }).catch((err) => {
      console.error('[clone-batch] run error:', err.message);
    });

    res.json({
      batch_id: plan.batch_id,
      queued: plan.queued,
      skipped: plan.skipped,
      capped: plan.capped,
      needs_1688: plan.needs_1688,
      rows: plan.rows,
    });
  }));

  api.get('/feeds/clone-batch/:id', asyncRoute(async (req, res) => {
    const { getBatchStatus, ensureFeedCloneSchema } = await import('./importv2/feedCloneBatch.js');
    ensureFeedCloneSchema(db);
    const status = getBatchStatus(db, req.params.id);
    res.json(status);
  }));

  api.get('/picks', (req, res) => {
    res.json(listPicks(db, { store: String(req.query.store || ''), week: String(req.query.week || '') }));
  });
  api.post('/picks/accept', (req, res) => {
    try {
      const ids = pickIds(req.body);
      if (!ids.length) return res.status(400).json({ error: 'Send id or ids.' });
      res.json(acceptPicks(db, ids));
    } catch (error) {
      knownError(res, error);
    }
  });
  api.post('/picks/undo', (req, res) => {
    try { res.json(undoAccept(db, pickIds(req.body))); } catch (error) { knownError(res, error); }
  });
  api.post('/picks/skip', (req, res) => {
    try { res.json(skipPick(db, Number(req.body?.id))); } catch (error) { knownError(res, error); }
  });
  api.post('/picks/reassign', (req, res) => {
    try { res.json({ item: reassignPick(db, Number(req.body?.id), String(req.body?.store || '')) }); } catch (error) { knownError(res, error); }
  });
  api.post('/picks/request-more', (req, res) => {
    try { res.json(requestMore(db, req.body || {})); } catch (error) { knownError(res, error); }
  });
  api.post('/picks/overflow', (req, res) => {
    try { res.json(addOverflow(db, String(req.body?.store || ''), Number(req.body?.add) || 50)); } catch (error) { knownError(res, error); }
  });

  // Admin shelf routes (phone shelf UI)
  api.get('/shelf', (req, res) => {
    try {
      const store = String(req.query.store || '');
      const seasonParam = req.query.season === 'all' ? 'all' : 'auto';
      const data = listShelf(db, { store, season: seasonParam });
      res.json(data);
    } catch (error) { knownError(res, error); }
  });
  api.post('/shelf/import', asyncRoute(async (req, res) => shelfImportRoute(req, res)));
  api.post('/shelf/dismiss', (req, res) => shelfDismissRoute(req, res));
  // R107: what the import will carry over from the competitor page (one fetch, no AI):
  // variants, colour thumbnails, size chart found or missing.
  api.get('/shelf/:id/source', asyncRoute(async (req, res) => {
    try {
      const { shelfSourceCheck } = await import('./picks/sourceCheck.js');
      res.json(await shelfSourceCheck(db, Number(req.params.id), { fetchImpl: opts.spyFetch }));
    } catch (error) { knownError(res, error); }
  }));
  // R98: Undo for the dismiss toast.
  api.post('/shelf/undo-dismiss', (req, res) => {
    try {
      const ids = pickIds(req.body).slice(0, 500);
      if (!ids.length) return res.status(400).json({ error: 'Send id or ids.' });
      res.json(undoDismiss(db, ids));
    } catch (error) { knownError(res, error); }
  });
  // R98: Ask for more (mode 'more', up to 24) / Refresh to full (mode 'full').
  // Only adds into free slots; never replaces open picks; does not move the R95 clock.
  api.post('/shelf/more', (req, res) => {
    try {
      const store = String(req.body?.store || '');
      if (!store) return res.status(400).json({ error: 'Send store.' });
      const full = req.body?.mode === 'full';
      const max = full ? null : Math.max(1, Math.min(80, Number(req.body?.limit) || 24));
      res.json(addMorePicks(db, { store, max }));
    } catch (error) { knownError(res, error); }
  });
  api.post('/shelf/refill', (req, res) => {
    try {
      const store = String(req.body?.store || '');
      if (!store) return res.status(400).json({ error: 'Send store.' });
      const fillToLimit = req.body?.fill_to_limit === true || req.body?.fill_to_limit === 'true';
      const result = refillShelf(db, { store, fillToLimit });
      res.json(result);
    } catch (error) { knownError(res, error); }
  });
  api.post('/shelf/promote-finds', (req, res) => {
    try {
      const store = String(req.body?.store || '');
      const find_ids = Array.isArray(req.body?.find_ids) ? req.body.find_ids.map(Number).filter((n) => n > 0) : [];
      if (!store) return res.status(400).json({ error: 'Send store.' });
      if (!find_ids.length) return res.status(400).json({ error: 'Send find_ids array.' });
      res.json(promoteFinds(db, { store, find_ids }));
    } catch (error) { knownError(res, error); }
  });

  // Fix 6: read-only shelf diagnostics (admin only). No side effects.
  api.get('/shelf/diag', (req, res) => {
    try {
      const stores = listStores(db);
      const storeProfs = storeProfiles(db);
      const overflowRows = db.prepare(`SELECT store_slug, overflow FROM pick_weeks WHERE week = 'shelf'`).all();
      const overflowOf = Object.fromEntries(overflowRows.map((r) => [r.store_slug, r.overflow || 0]));
      const statusCounts = db.prepare(
        `SELECT store_slug, status, COUNT(*) AS n FROM pick_items WHERE week = 'shelf' GROUP BY store_slug, status`,
      ).all();
      const skipCounts = db.prepare(`SELECT store_slug, COUNT(*) AS n FROM pick_skips GROUP BY store_slug`).all();
      const skipOf = Object.fromEntries(skipCounts.map((r) => [r.store_slug, r.n]));
      const newestOpen = db.prepare(
        `SELECT store_slug, MAX(created_at) AS newest, MIN(created_at) AS oldest FROM pick_items WHERE week = 'shelf' AND status = 'open' GROUP BY store_slug`,
      ).all();
      const newestOf = Object.fromEntries(newestOpen.map((r) => [r.store_slug, { newest: r.newest, oldest: r.oldest }]));

      const storesDiag = stores.map((store) => {
        const prof = storeProfs.find((p) => p.slug === store.slug);
        const quota = prof?.quota || 100;
        const overflow = overflowOf[store.slug] || 0;
        const statusMap = {};
        for (const row of statusCounts.filter((r) => r.store_slug === store.slug)) {
          statusMap[row.status] = row.n;
        }
        const { daily_cap, daily_used } = dailyCapInfo(db, store.slug);
        return {
          slug: store.slug,
          name: store.name,
          quota,
          overflow,
          status_counts: statusMap,
          open: statusMap.open || 0,
          pick_skips: skipOf[store.slug] || 0,
          daily_cap,
          daily_used,
          newest_open: newestOf[store.slug]?.newest || null,
          oldest_open: newestOf[store.slug]?.oldest || null,
        };
      });

      const spyProductCount = db.prepare(`SELECT COUNT(*) AS n FROM spy_products WHERE status != 'skipped'`).get().n;
      const newestFetch = db.prepare(`SELECT MAX(last_fetch_at) AS ts FROM spy_stores WHERE enabled = 1 AND cohort != 'own'`).get()?.ts || null;
      const jobRuns = db.prepare(`SELECT job, last_run_at FROM job_runs ORDER BY job`).all();

      res.json({ stores: storesDiag, spy_products: spyProductCount, newest_spy_fetch_at: newestFetch, job_runs: jobRuns });
    } catch (error) {
      knownError(res, error);
    }
  });

  api.get('/stores/:slug/settings', (req, res) => {
    const settings = readStoreSettings(db, req.params.slug);
    if (!settings) return res.status(404).json({ error: 'Store not found.' });
    res.json({ settings });
  });
  api.patch('/stores/:slug/settings', (req, res) => {
    try {
      const settings = patchStoreSettings(db, req.params.slug, req.body || {});
      if (!settings) return res.status(404).json({ error: 'Store not found.' });
      res.json({ settings });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.post('/stores/:slug/requote', (req, res) => {
    try {
      const store = getStore(db, req.params.slug);
      if (!store) return res.status(404).json({ error: 'Store not found.' });
      const requote = requoteUnpushedJobs(db, req.params.slug);
      res.json({ requote });
    } catch (error) {
      knownError(res, error);
    }
  });

  // R64: live FX rate status + manual refresh
  api.get('/fx-rates', (_req, res) => {
    try {
      res.json(getFxStatus(db));
    } catch (error) {
      knownError(res, error);
    }
  });
  api.post('/fx-rates/refresh', asyncRoute(async (_req, res) => {
    const status = await refreshFxRates(db);
    res.json(status);
  }));

  // R64: refresh Shopify inventoryItem.unitCost for already-pushed products
  api.post('/stores/:slug/refresh-shopify-costs', requireAdmin, asyncRoute(async (req, res) => {
    const store = getStore(db, req.params.slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    const dryRun = req.body?.dry_run !== false;
    const { refreshShopifyCosts } = await import('./importv2/shopifyCostRefresh.js');
    const result = await refreshShopifyCosts(db, store, { dryRun });
    res.json(result);
  }));

  api.get('/stores', (_req, res) => {
    res.json({ stores: listStores(db).map(toPublicStore), market_defaults: MARKETS });
  });
  api.get('/stores/:slug/setup-checklist', (req, res) => {
    const checklist = buildSetupChecklist(db, req.params.slug);
    if (!checklist) return res.status(404).json({ error: 'Store not found.' });
    res.json(checklist);
  });
  api.get('/composio/googleads-accounts', asyncRoute(async (_req, res) => {
    res.json(await listGoogleAdsAccounts(db));
  }));
  api.post('/stores', (req, res) => {
    try {
      const draft = validateStoreDraft(req.body);
      const store = createStore(db, draft);
      ensureStoreFeatures(db, store.slug); // R85 tracking rows + R86 importer/labels/ads/P&L rows
      res.status(201).json({ store: toPublicStore(store) });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.put('/stores/:slug', (req, res) => {
    try {
      const current = getStore(db, req.params.slug);
      if (!current) return res.status(404).json({ error: 'Store not found.' });
      const patch = {
        ...cleanStorePatch(req.body || {}),
        ...validateStoreSettings(req.body || {}),
      };
      const store = updateStore(db, current.slug, patch);
      res.json({ store: toPublicStore(store) });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.get('/brands/:slug', (req, res) => {
    const store = getStore(db, req.params.slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    res.json({ brand: readBrand(db, store), store: toPublicStore(store) });
  });
  api.put('/brands/:slug', (req, res) => {
    try {
      const store = getStore(db, req.params.slug);
      if (!store) return res.status(404).json({ error: 'Store not found.' });
      const brand = cleanBrand(req.body || {});
      res.json({ brand: updateBrand(db, store.slug, brand) });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.post('/stores/:slug/preview', asyncRoute(async (req, res) => {
    const store = getStore(db, req.params.slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    try {
    const saved = readBrand(db, store);
    const incoming = req.body?.brand ? cleanBrand({ ...saved, ...req.body.brand }) : saved;
    const candidate = {
      id: 'preview',
      keyword_title: String(req.body?.keyword_title || "Women's Wool Blend Crewneck Sweater").slice(0, 300),
      cost_cny: numberOr(req.body?.cost_cny, 45),
      margin_pct: numberOr(req.body?.margin_pct, 55),
      variant_map: req.body?.variant_map && typeof req.body.variant_map === 'object'
        ? req.body.variant_map
        : { Color: ['Black', 'Gray'], Size: ['S', 'M'] },
      notes: String(req.body?.notes || ''),
      category: String(req.body?.category || incoming.category || ''),
      aspect_ratio: incoming.aspect_ratio || '1:1',
      supplier_url: 'https://detail.1688.com/preview',
      supplier_image_url: '',
      size_chart_url: '',
    };
    const prompts = listActivePrompts(db, store.slug).filter((prompt) => prompt.kind === 'image');
    const pricing = priceFor(candidate, store);
    const copy = await generateCopy({
      candidate,
      brand: incoming,
      store,
      copyPrompts: readCopyPrompts(db),
      pricing,
      gemini: resolveGemini(db),
      vertex: resolveVertex(db),
      model: resolveModel(db),
      forceStub: req.body?.force_stub !== false,
    });
    res.json({
      store: store.slug,
      market: store.market,
      language: store.language,
      copy,
      pricing,
      prompts: prompts.map((p) => ({ id: p.id, kind: p.kind, name: p.name, store: p.store })),
      copy_prompts: ['listing', 'seo'],
    });
    } catch (error) {
      if (!res.headersSent) knownError(res, error);
      else throw error;
    }
  }));
  api.get('/prompts', (_req, res) => {
    res.json({ prompts: listPrompts(db).filter((prompt) => prompt.kind === 'image') });
  });
  api.get('/copy-prompts', (_req, res) => {
    res.json(readCopyPrompts(db));
  });
  api.put('/copy-prompts', (req, res) => {
    try {
      res.json(updateCopyPrompts(db, req.body || {}));
    } catch (error) {
      knownError(res, error);
    }
  });
  api.post('/copy-prompts/:id/restore', (req, res) => {
    try {
      res.json(restoreCopyPrompt(db, req.params.id));
    } catch (error) {
      knownError(res, error);
    }
  });
  api.post('/prompts', (req, res) => {
    try {
      const prompt = cleanPrompt(req.body || {}, listStores(db));
      res.status(201).json({ prompt: createPrompt(db, prompt) });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.put('/prompts/:id', (req, res) => {
    try {
      if (!getPrompt(db, req.params.id)) return res.status(404).json({ error: 'Prompt not found.' });
      const prompt = cleanPrompt(req.body || {}, listStores(db));
      res.json({ prompt: updatePrompt(db, req.params.id, prompt) });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.delete('/prompts/:id', (req, res) => {
    if (!deletePrompt(db, req.params.id)) return res.status(404).json({ error: 'Prompt not found.' });
    res.json({ ok: true });
  });
  api.get('/prompt-library', (_req, res) => {
    res.json({ categories: listLibrary(db), aspect_ratios: ['1:1', '4:5', '3:4', '9:16', '16:9'] });
  });
  api.put('/prompt-library/categories', (req, res) => {
    try {
      res.json({ category: saveLibraryCategory(db, req.body || {}) });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.post('/prompt-library/backgrounds', (req, res) => {
    try {
      res.status(201).json({ background: saveBackground(db, req.body || {}) });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.put('/prompt-library/backgrounds/:id', (req, res) => {
    try {
      res.json({ background: saveBackground(db, { ...(req.body || {}), id: req.params.id }) });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.delete('/prompt-library/backgrounds/:id', (req, res) => {
    if (!deleteBackground(db, req.params.id)) return res.status(404).json({ error: 'Background not found.' });
    res.json({ ok: true });
  });
  api.get('/brands/:slug/prompt-overrides', (req, res) => {
    if (!getStore(db, req.params.slug)) return res.status(404).json({ error: 'Store not found.' });
    res.json({ overrides: listOverrides(db, req.params.slug) });
  });
  api.put('/brands/:slug/prompt-overrides', (req, res) => {
    try {
      if (!getStore(db, req.params.slug)) return res.status(404).json({ error: 'Store not found.' });
      const override = savePromptOverride(db, req.params.slug, req.body || {});
      res.json({ override, overrides: listOverrides(db, req.params.slug) });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.get('/candidates', (req, res) => listHandler(db, req, res));
  api.post('/candidates/from-url', asyncRoute((req, res) => fromUrlHandler(db, req, res)));
  api.post('/candidates/batch', (req, res) => batchHandler(db, req, res));
  api.post('/candidates', (req, res) => createHandler(db, req, res));
  api.post('/candidates/:id/approve', (req, res) => transition(db, req, res, 'approve'));
  api.post('/candidates/:id/reject', (req, res) => transition(db, req, res, 'reject'));
  api.post('/candidates/:id/prepare', asyncRoute(async (req, res) => {
    const result = await prepareCandidate(db, req.params.id);
    if (!result) return res.status(404).json({ error: 'Candidate not found.' });
    res.json({
      candidate: presentCandidate(db, result.candidate),
      notes: result.notes,
      usage: result.usage,
    });
  }));
  api.put('/candidates/:id/curation', (req, res) => {
    try {
      const current = getCandidate(db, req.params.id);
      if (!current?.curation) return res.status(404).json({ error: 'Prepare images before changing the set.' });
      const curation = applyKeepOverride(current.curation, String(req.body?.id || ''), req.body?.keep !== false);
      const updated = saveCandidateWork(db, current.id, { curation });
      res.json({ candidate: presentCandidate(db, updated) });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.put('/candidates/:id/copy', (req, res) => {
    const current = getCandidate(db, req.params.id);
    const options = current?.copy_options;
    if (!options?.runners_up?.length) return res.status(404).json({ error: 'No other copy to swap in.' });
    const index = Number(req.body?.index);
    if (!Number.isInteger(index) || index < 0 || index >= options.runners_up.length) {
      return res.status(400).json({ error: 'Pick one of the saved titles.' });
    }
    const chosen = options.runners_up[index];
    const runners = options.runners_up.slice();
    runners[index] = options.chosen;
    const updated = saveCandidateWork(db, current.id, {
      copy_options: { ...options, pinned: true, chosen, runners_up: runners },
    });
    res.json({ candidate: presentCandidate(db, updated) });
  });
  api.put('/candidates/:id', (req, res) => {
    try {
      if (!getCandidate(db, req.params.id)) return res.status(404).json({ error: 'Candidate not found.' });
      const updated = updateCandidateReview(db, req.params.id, cleanReview(req.body || {}));
      res.json({ candidate: presentCandidate(db, updated) });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.post('/candidates/review', (req, res) => {
    try {
      const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((id) => String(id)) : [];
      if (!ids.length) return res.status(400).json({ error: 'Send ids.' });
      if (ids.length > 200) return res.status(400).json({ error: 'At most 200 ids per batch.' });
      const patch = cleanReview(req.body || {});
      const updated = [];
      const errors = [];
      for (const id of ids) {
        try {
          const row = updateCandidateReview(db, id, patch);
          if (!row) errors.push({ id, error: 'Candidate not found.' });
          else updated.push(id);
        } catch (error) {
          errors.push({ id, error: error.message });
        }
      }
      res.json({ updated: updated.length, ids: updated, errors });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.delete('/examples', (_req, res) => {
    const removed = removeExamples(db);
    res.json({ ok: true, removed });
  });
  api.post('/jobs', (req, res) => createJobHandler(db, req, res));
  api.get('/jobs/:id', (req, res) => jobHandler(db, req, res));
  api.get('/queue', (req, res) => {
    res.json(listIntake(db, { filter: String(req.query.filter || 'all'), actorId: 'desk' }));
  });
  api.get('/queue/summary', (_req, res) => {
    res.json(queueSummary(db));
  });
  api.post('/intake', (req, res) => {
    try {
      res.status(201).json(enqueueIntake(db, { ...(req.body || {}), source: req.body?.source || 'ui' }, { kind: 'desk', id: 'desk' }));
    } catch (error) {
      knownError(res, error);
    }
  });
  api.post('/queue/retry', asyncRoute(async (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    res.json(await retryIntake(db, ids));
  }));
  api.post('/queue/approve', asyncRoute(async (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    const result = await approveIntake(db, ids);
    const blocked = result.jobs.filter((job) => job.blocked);
    if (ids.length && blocked.length === result.jobs.length && blocked.length) {
      return res.status(409).json({ ...result, error: blocked[0].blocked_reason });
    }
    res.json(result);
  }));
  // Per-variant photos. Starts work and returns at once; the queue polls.
  const startVariants = (id, body = {}) => {
    const colors = Array.isArray(body.colors) ? body.colors.map(String) : [];
    return generateVariantImages(db, id, { colors, background: body.background }).catch((error) => {
      try {
        const row = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(id);
        const payload = JSON.parse(row?.payload_json || '{}');
        payload.variant_busy = [];
        payload.variant_error = error.message || 'Generation failed.';
        db.prepare('UPDATE intake_jobs SET payload_json = ? WHERE id = ?').run(JSON.stringify(payload), id);
      } catch { /* job gone */ }
    });
  };
  api.post('/queue/:id/variant-images', (req, res) => {
    if (!getIntakeJob(db, req.params.id)) return res.status(404).json({ error: 'Queue job not found.' });
    if (!(process.env.KIE_API_KEY || '').trim()) return res.status(409).json({ error: 'KIE_API_KEY is not set. No image was generated.' });
    startVariants(req.params.id, req.body || {});
    res.status(202).json({ job: getIntakeJob(db, req.params.id) });
  });
  api.post('/queue/background', (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).slice(0, 500) : [];
    res.json({ jobs: setJobBackground(db, ids, req.body?.background) });
  });
  // Bulk: apply a background and generate every colour, one product at a time.
  api.post('/queue/variant-images', (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).slice(0, 100) : [];
    if (!(process.env.KIE_API_KEY || '').trim()) return res.status(409).json({ error: 'KIE_API_KEY is not set. No image was generated.' });
    const found = ids.filter((id) => getIntakeJob(db, id));
    if (req.body?.background != null) setJobBackground(db, found, req.body.background);
    found.reduce((chain, id) => chain.then(() => startVariants(id, {})), Promise.resolve());
    res.status(202).json({ started: found.length });
  });
  api.post('/queue/:id/regenerate', asyncRoute(async (req, res) => {
    const job = await regenerateIntakeImage(db, req.params.id, { index: req.body?.index, variant: req.body?.variant });
    if (!job) return res.status(404).json({ error: 'Queue job not found.' });
    res.json({ job });
  }));
  api.post('/queue/:id/cost', (req, res) => {
    try {
      const job = setJobCost(db, req.params.id, req.body?.cogs);
      if (!job) return res.status(404).json({ error: 'Queue job not found.' });
      res.json({ job });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.post('/queue/reprice', (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    res.json(repriceIntakeJobs(db, ids));
  });
  api.post('/queue/:id/compare-tier', (req, res) => {
    try {
      const job = setJobCompareTier(db, req.params.id, String(req.body?.tier || ''));
      if (!job) return res.status(404).json({ error: 'Queue job not found.' });
      res.json({ job });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.post('/queue/:id/skip', (req, res) => {
    const job = skipIntake(db, req.params.id);
    if (!job) return res.status(404).json({ error: 'Queue job not found.' });
    res.json({ job });
  });
  api.delete('/queue/:id', (req, res) => {
    const result = deleteIntake(db, req.params.id);
    if (!result) return res.status(404).json({ error: 'Queue job not found.' });
    res.json(result);
  });
  api.get('/plugin-tokens', (_req, res) => {
    res.json({ tokens: listPluginTokens(db) });
  });
  api.post('/plugin-tokens', (req, res) => {
    res.status(201).json(mintPluginToken(db, req.body?.name));
  });
  api.delete('/plugin-tokens/:id', (req, res) => {
    try { res.json(revokePluginToken(db, req.params.id)); } catch (error) { knownError(res, error); }
  });
  api.get('/spy/home', (_req, res) => {
    res.json(spyHome(db));
  });
  api.post('/spy/folders', (req, res) => {
    try { res.status(201).json({ folder: createFolder(db, req.body || {}) }); } catch (error) { knownError(res, error); }
  });
  api.patch('/spy/folders/:id', (req, res) => {
    try { res.json({ folder: renameFolder(db, Number(req.params.id), req.body || {}) }); } catch (error) { knownError(res, error); }
  });
  api.post('/spy/stores/:id/folder', (req, res) => {
    try { res.json(moveStoreFolder(db, Number(req.params.id), req.body?.folder_id || null)); } catch (error) { knownError(res, error); }
  });
  api.get('/spy/folders', (_req, res) => {
    res.json({ folders: listFolders(db) });
  });
  api.get('/spy/stores', (_req, res) => {
    res.json({ stores: listSpyStores(db), monday: mondayOf() });
  });
  api.post('/spy/stores', (req, res) => {
    try {
      const body = req.body || {};
      // R96 form: { url | urls[], country, category, trustpilot_reviews, trustpilot_score, name }.
      if (body.url || Array.isArray(body.urls)) {
        const added = addCompetitors(db, body, { queue: crawlQueue });
        return res.status(201).json({ ...added, crawl: added.results.some((row) => row.status === 'added') ? 'queued' : 'none' });
      }
      const rows = body.csv ? parseStoreCsv(body.csv) : (Array.isArray(body.stores) ? body.stores : [body]);
      const ids = addLegacyStores(rows);
      res.status(201).json({ ids, stores: listSpyStores(db) });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.post('/spy/stores/preview', asyncRoute(async (req, res) => {
    try {
      res.json(await previewStore(db, String(req.body?.url || '').split(/\r?\n/)[0], { fetchImpl: opts.spyFetch || fetch }));
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  }));
  api.get('/spy/stores/:id', (req, res) => {
    const store = competitorStatus(db, Number(req.params.id));
    if (!store) return res.status(404).json({ error: 'Spy store not found.' });
    res.json({ store });
  });
  api.get('/spy/stores/:id/status', (req, res) => {
    const store = competitorStatus(db, Number(req.params.id));
    if (!store) return res.status(404).json({ error: 'Spy store not found.' });
    res.json({
      id: store.id,
      crawl_state: store.crawl_state,
      crawl_reason: store.crawl_reason,
      health: store.health,
      health_detail: store.health_detail,
      product_count: store.product_count,
      new_count: store.new_count,
      last_fetch_at: store.last_fetch_at,
      last_ok_at: store.last_ok_at,
      category: store.category,
      suggested_category: store.suggested_category,
    });
  });
  api.patch('/spy/stores/:id', (req, res) => {
    try {
      updateCompetitor(db, Number(req.params.id), req.body || {});
      res.json({ store: competitorStatus(db, Number(req.params.id)) });
    } catch (error) {
      res.status(error.status || 400).json({ error: error.message });
    }
  });
  api.delete('/spy/stores/:id', (req, res) => {
    try {
      res.json(removeCompetitor(db, Number(req.params.id)));
    } catch (error) {
      res.status(error.status || 400).json({ error: error.message });
    }
  });
  // Manual retry for failed or never-crawled stores. Returns at once; poll /status.
  api.post('/spy/stores/:id/crawl', (req, res) => {
    const store = competitorStatus(db, Number(req.params.id));
    if (!store) return res.status(404).json({ error: 'Spy store not found.' });
    if (store.crawl_state === 'queued' || store.crawl_state === 'crawling') return res.status(202).json({ crawl_state: store.crawl_state });
    if (store.crawl_state === 'ok') return res.status(409).json({ error: 'Crawled already. Stores refresh weekly.' });
    crawlQueue(store.id);
    res.status(202).json({ crawl_state: 'queued' });
  });
  api.post('/spy/own', (req, res) => {
    try {
      res.json({ stores: setOwnStores(db, req.body?.enabled !== false) });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.post('/spy/stores/:id/refresh', asyncRoute(async (req, res) => {
    try {
      const result = await enqueueSpyRefresh(db, Number(req.params.id));
      res.json(result);
    } catch (error) {
      knownError(res, error);
    }
  }));
  api.get('/spy/feed', (req, res) => {
    const feed = listSpyFeed(db, {
      tab: req.query.tab,
      store: req.query.store,
      cohort: req.query.cohort,
      audience: req.query.audience,
      department: req.query.department,
      season: req.query.season || '',
      signal: req.query.signal,
      from: req.query.from,
      to: req.query.to,
      week: req.query.week === '1',
      page: req.query.page,
      limit: req.query.limit,
    });
    res.json({ ...feed, monday: mondayOf() });
  });
  api.post('/spy/products/:id/class', (req, res) => {
    try {
      const product = overrideSpyClass(db, Number(req.params.id), req.body || {});
      res.json({
        id: product.id,
        class_season: product.class_season,
        class_department: product.class_department,
        class_confidence: product.class_confidence,
        class_manual: Boolean(product.class_manual),
      });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.get('/spy/suppliers', (_req, res) => {
    res.json({ suppliers: listSpySuppliers(db) });
  });
  api.post('/spy/suppliers', (req, res) => {
    try {
      res.status(201).json({ supplier: addSpySupplier(db, req.body || {}) });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.delete('/spy/suppliers/:id', (req, res) => {
    try {
      res.json(removeSpySupplier(db, Number(req.params.id)));
    } catch (error) {
      knownError(res, error);
    }
  });
  api.get('/spy/finds', (req, res) => {
    const store = getStore(db, String(req.query.store || defaultStore(db)));
    const statusFilter = String(req.query.status || 'new');
    const sortSource = String(req.query.sort_source || '');
    const finds = listSpyFinds(db, { status: statusFilter, sort_source: sortSource }).map((find) => {
      const quote = store ? quoteOffer(find.price_cny, store) : null;
      return {
        ...find,
        cogs: quote?.cogs ?? null,
        suggested_price: quote?.price ?? null,
        currency: store?.currency || '',
        currency_symbol: store?.currency_symbol || '',
        launch: Boolean(quote?.launch),
      };
    });
    res.json({ finds });
  });
  api.post('/spy/finds/import', (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isFinite) : [];
    const store = String(req.body?.store || '');
    if (!ids.length) return res.status(400).json({ error: 'Send ids array.' });
    if (!store) return res.status(400).json({ error: 'Send store.' });
    if (!getStore(db, store)) return res.status(400).json({ error: `Unknown store "${store}".` });
    const imported = [];
    const errors = [];
    for (const id of ids) {
      try {
        const find = db.prepare(`SELECT f.*, s.shop_url FROM spy_finds f JOIN spy_suppliers s ON s.id = f.supplier_id WHERE f.id = ?`).get(id);
        if (!find) { errors.push({ id, error: 'Find not found.' }); continue; }
        const { jobs } = enqueueIntake(db, {
          url: find.offer_url,
          source: 'finds',
          store_slug: store,
          scraped: { title: find.title, price: find.price_cny, currency: 'CNY', images: find.image_url ? [find.image_url] : [] },
        }, { kind: 'desk', id: 'desk' });
        setFindStatus(db, id, 'imported');
        imported.push({ id, job_id: jobs[0]?.id });
      } catch (err) {
        errors.push({ id, error: String(err.message || err) });
      }
    }
    res.status(201).json({ imported, errors });
  });
  api.post('/spy/finds/dismiss', (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isFinite) : [];
    if (!ids.length) return res.status(400).json({ error: 'Send ids array.' });
    const dismissed = [];
    const errors = [];
    for (const id of ids) {
      try {
        setFindStatus(db, id, 'dismissed');
        dismissed.push({ id });
      } catch (err) {
        errors.push({ id, error: String(err.message || err) });
      }
    }
    res.json({ dismissed, errors });
  });
  api.post('/spy/finds/:id/import', (req, res) => {
    try {
      const result = importSpyFind(db, Number(req.params.id), String(req.body?.store || defaultStore(db)));
      res.status(201).json({
        find_id: result.find_id,
        candidate_id: result.candidate.id,
        store: result.candidate.store_slug,
        idempotent: !result.created,
      });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.post('/spy/products/:id/approve', asyncRoute(async (req, res) => {
    try {
      const result = await approveSpyProduct(db, Number(req.params.id), String(req.body?.store || defaultStore(db)));
      res.status(201).json({ candidate_id: result.candidate.id, store: result.candidate.store_slug });
    } catch (error) {
      knownError(res, error);
    }
  }));
  // Spy → Import v2 (competitor price + spy copy prompt).
  api.post('/spy/products/:id/import', asyncRoute(async (req, res) => {
    const storeSlug = String(req.body?.store || '');
    if (!storeSlug) return res.status(400).json({ error: 'Pick a target store.' });
    const costUsd = req.body?.cost_usd;
    const { buildSpyV2Import } = await import('./spy/v2Import.js');
    const { createImportGroup } = await import('./importv2/pipeline.js');
    const { params, warnings } = await buildSpyV2Import(db, Number(req.params.id), storeSlug, {
      cogsOverride: costUsd != null && Number(costUsd) > 0 ? { amount: Number(costUsd), currency: 'USD' } : null,
      supplierUrl: req.body?.supplier_url || req.body?.link_1688 || null,
      generateImages: req.body?.generate_images === true,
      tags: Array.isArray(req.body?.tags) ? req.body.tags : [],
      sizeChartText: req.body?.size_chart_text || null,
    });
    const result = createImportGroup(db, params);
    setSpyProductStatus(db, Number(req.params.id), 'approved');
    // Attach spy warnings as flags on jobs so incomplete data surfaces in UI
    if (warnings?.length) {
      for (const job of result.jobs) {
        if (job.deduped) continue;
        try {
          const existing = JSON.parse(db.prepare('SELECT flags_json FROM intake_jobs WHERE id = ?').get(job.id)?.flags_json || '[]');
          for (const w of warnings) {
            existing.push({ code: `spy_${w.replace(/\s+/g, '_')}`, message: `Spy: ${w}` });
          }
          db.prepare('UPDATE intake_jobs SET flags_json = ? WHERE id = ?').run(JSON.stringify(existing), job.id);
        } catch { /* flags are non-critical */ }
      }
    }
    res.status(201).json({
      group_id: result.group_id,
      jobs: result.jobs.map((job) => ({ id: job.id, store: job.store_slug, deduped: job.deduped })),
      warnings: warnings || [],
    });
    const isMock = process.env.IMPORT_V2_MOCK === '1';
    for (const job of result.jobs) {
      if (job.deduped) continue;
      enqueueImportJob(db, job.id, { mock: isMock });
    }
  }));
  api.post('/spy/products/:id/skip', (req, res) => {
    try {
      setSpyProductStatus(db, Number(req.params.id), 'skipped');
      res.json({ ok: true });
    } catch (error) {
      knownError(res, error);
    }
  });

  // Bulk spy import — POST /api/spy/import
  api.post('/spy/import', asyncRoute(async (req, res) => {
    const { items } = req.body || {};
    if (!Array.isArray(items) || !items.length) {
      return res.status(400).json({ error: 'items array required' });
    }
    if (items.length > 50) {
      return res.status(400).json({ error: 'At most 50 items per request.' });
    }
    const { buildSpyV2Import } = await import('./spy/v2Import.js');
    const { createImportGroup } = await import('./importv2/pipeline.js');
    const isMock = process.env.IMPORT_V2_MOCK === '1';
    const results = [];

    for (const item of items) {
      const spyProductId = Number(item.spy_product_id);
      const storeIds = Array.isArray(item.store_ids) ? item.store_ids : [];
      if (!spyProductId || !storeIds.length) {
        results.push({ spy_product_id: spyProductId, error: 'spy_product_id and store_ids required' });
        continue;
      }
      try {
        let sharedGroupId = null;
        const productCache = new Map(); // one competitor page read per product, not per store
        for (const storeSlug of storeIds) {
          const { params, warnings } = await buildSpyV2Import(db, spyProductId, String(storeSlug), {
            productCache,
            cogsOverride: item.cogs_override || null,
            supplierUrl: item.supplier_url || null,
            generateImages: item.generate_images || false,
            sizeChartText: item.size_chart_text || null,
            tags: item.tags || [],
          });
          if (sharedGroupId) params.existing_group_id = sharedGroupId;
          const result = createImportGroup(db, params);
          if (!sharedGroupId) sharedGroupId = result.group_id;
          setSpyProductStatus(db, spyProductId, 'approved');
          // Attach spy warnings as flags
          if (warnings?.length) {
            for (const job of result.jobs) {
              if (job.deduped) continue;
              try {
                const existing = JSON.parse(db.prepare('SELECT flags_json FROM intake_jobs WHERE id = ?').get(job.id)?.flags_json || '[]');
                for (const w of warnings) existing.push({ code: `spy_${w.replace(/\s+/g, '_')}`, message: `Spy: ${w}` });
                db.prepare('UPDATE intake_jobs SET flags_json = ? WHERE id = ?').run(JSON.stringify(existing), job.id);
              } catch {}
            }
          }
          results.push({
            spy_product_id: spyProductId,
            store: storeSlug,
            group_id: result.group_id,
            jobs: result.jobs.map((j) => ({ id: j.id, store: j.store_slug, deduped: j.deduped })),
            warnings: warnings || [],
          });
          for (const job of result.jobs) {
            if (job.deduped) continue;
            enqueueImportJob(db, job.id, { mock: isMock });
          }
        }
      } catch (err) {
        results.push({ spy_product_id: spyProductId, error: err.message });
      }
    }
    res.json({ results });
  }));

  // My Feeds home: live product counts per store from the Shopify Admin API (read only).
  api.get('/progress', asyncRoute(async (req, res) => {
    res.json(await storeProgress(db, { fresh: req.query.fresh === '1' }));
  }));

  // Overview stats — GET /api/overview
  api.get('/overview', (_req, res) => {
    try {
      // Vancouver midnight = UTC-8
      const nowUtc = new Date();
      const vanOffset = -8 * 60;
      const vanNow = new Date(nowUtc.getTime() + vanOffset * 60000);
      const todayVan = vanNow.toISOString().slice(0, 10);
      const dayOfWeek = vanNow.getUTCDay() || 7; // 1=Mon..7=Sun
      const weekStartVan = new Date(vanNow);
      weekStartVan.setUTCDate(weekStartVan.getUTCDate() - dayOfWeek + 1);
      const weekStart = weekStartVan.toISOString().slice(0, 10);
      const monthStart = todayVan.slice(0, 8) + '01';

      const stores = listStores(db).map((s) => ({ slug: s.slug, name: s.name }));
      const pushed = {};
      for (const s of stores) {
        const countSince = (since) => {
          try {
            const row = db.prepare(
              `SELECT COUNT(*) AS n FROM intake_jobs WHERE store_slug = ? AND lane = 'done' AND updated_at >= ?`,
            ).get(s.slug, since + 'T00:00:00.000Z');
            return row?.n || 0;
          } catch { return 0; }
        };
        pushed[s.slug] = {
          today: countSince(todayVan),
          this_week: countSince(weekStart),
          this_month: countSince(monthStart),
        };
      }

      // Queue counts
      const queueCounts = { processing: 0, in_review: 0, failed: 0 };
      try {
        const rows = db.prepare(
          `SELECT lane, stage, COUNT(*) AS n FROM intake_jobs WHERE lane != 'done' GROUP BY lane, stage`,
        ).all();
        for (const row of rows) {
          if (row.lane === 'failed') queueCounts.failed += row.n;
          else if (row.lane === 'ready' || row.lane === 'check' || row.lane === 'doubt') queueCounts.in_review += row.n;
          else queueCounts.processing += row.n;
        }
      } catch { /* ok */ }

      // Goals from store_rules (default 100/week)
      const goals = {};
      for (const s of stores) {
        try {
          const rules = db.prepare('SELECT picks_per_week FROM store_rules WHERE store_slug = ?').get(s.slug);
          goals[s.slug] = { weekly: rules?.picks_per_week || 100, daily: Math.ceil((rules?.picks_per_week || 100) / 7) };
        } catch {
          goals[s.slug] = { weekly: 100, daily: 15 };
        }
      }

      res.json({ pushed, queue: queueCounts, goals, stores, date: todayVan });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  api.get('/settings', (req, res) => {
    res.json({ settings: presentSettings(db, req) });
  });
  api.put('/settings', (req, res) => {
    try {
      const clock = getReportingTz(db);
      const warnings = applySettings(db, req.body || {});
      if (getReportingTz(db) !== clock) {
        ensureSavedDays(db); // orders, refunds and changes: at once, from their exact times
        clearAttributionCache(db);
        // Snapshots and visits rebuild in the background (reads Google / Shopify).
        if (!process.env.NODE_TEST_CONTEXT) rebuildReportingHistory(db).catch((err) => console.warn('[reporting-tz] rebuild failed:', err?.message || err));
      }
      res.json({ ok: true, warnings, settings: presentSettings(db, req) });
    } catch (error) {
      knownError(res, error);
    }
  });
  api.post('/settings/test-gemini', asyncRoute(async (_req, res) => {
    const gemini = resolveGemini(db);
    res.json(await testGeminiConnection(gemini?.value || ''));
  }));
  api.post('/settings/test-vertex', asyncRoute(async (_req, res) => {
    res.json(await testVertexConnection(resolveVertex(db)));
  }));
  api.get('/copy-queue', (req, res) => {
    res.json(listPendingCopy(db, { store: req.query.store ? String(req.query.store) : undefined, limit: 50 }));
  });
  api.post('/copy-queue/release', (req, res) => {
    const jobId = req.body?.job_id ? String(req.body.job_id) : undefined;
    res.json({ released: releaseCopyQueue(db, { jobId, reason: 'Sent to Vertex from the desk.' }) });
  });
  api.post('/settings/test-claude', asyncRoute(async (_req, res) => {
    res.json(await testClaudeConnection(resolveClaude(db)));
  }));
  api.put('/stores/:slug/shopify', (req, res) => {
    try {
      const saved = saveShopifyApp(db, req.params.slug, req.body || {});
      if (!saved) return res.status(404).json({ error: 'Store not found.' });
      afterShopifySaved(req.params.slug);
      res.json(saved);
    } catch (error) {
      knownError(res, error);
    }
  });
  api.get('/stores/:slug/shopify/test', asyncRoute(async (req, res) => {
    const store = getStore(db, req.params.slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    res.json(await testShopConnection(store, { db }));
  }));
  api.post('/stores/:slug/test', asyncRoute(async (req, res) => {
    const store = getStore(db, req.params.slug);
    if (!store) return res.status(404).json({ error: 'Store not found.' });
    res.json(await testShopConnection(store, { db }));
  }));
  mountAds(api, db);
  mountCs(api, db);
  mountTracking(api, db, { fetchImpl: opts.trackingFetch });
  mountLabelizer(api, db);
  mountLookup(api, db);
  mountMetaLaunch(api, db);
  mountPnl(api, db);
  mountKit(api, db);
  mountMetricsAdmin(api, db);
  mountMetricsSyncAdmin(api, db);
  mountCommandCenter(api, db, buildMetricsDeps(opts.metricsDeps ?? {}));
  mountAttribution(api, db, buildMetricsDeps(opts.metricsDeps ?? {}));
  const geminiPool = createGeminiPool();
  const kiePool = createKiePool();
  api.use(createImportV2Router(db, { vertex: resolveVertex(db), geminiPool, kiePool }));
  // Same retries as the Retry button; server/index.js runs them on a timer (autoRetry.js).
  app.locals.importRetryHandlers = createRetryHandlers(db, { vertex: resolveVertex(db), geminiPool, kiePool });
  // Start the import job queue — must be after pools are created.
  startImportQueue(db, { vertex: resolveVertex(db), geminiPool, kiePool });
  import('./importv2/pipeline.js').then(({ requeueSharpFailures }) => {
    for (const id of requeueSharpFailures(db)) {
      enqueueImportJob(db, id);
    }
  }).catch(() => {});
  // BRANDR Chrome plugin: plugin token (minted in Settings) or the bot key. No admin password.
  app.get('/plugin/v1/ping', intakeAuth, (req, res) => {
    res.json({ ok: true, actor: req.actor.kind });
  });
  app.get('/plugin/v1/stores', intakeAuth, (_req, res) => {
    res.json({ stores: listStores(db).map((s) => ({ slug: s.slug, name: s.name, market: s.market, currency: s.currency })) });
  });
  app.get('/plugin/v1/prompts/scenes', intakeAuth, scenesHandler(db));
  // Taxonomy endpoint — fixed categories + style tags
  app.get('/plugin/v1/taxonomy', intakeAuth, (_req, res) => {
    let styles = [];
    try {
      const rows = db.prepare("SELECT DISTINCT name FROM image_backgrounds WHERE name != '' ORDER BY name").all();
      styles = rows.map((r) => r.name);
    } catch { /* table may not exist */ }
    res.json({ categories: FIXED_CATEGORIES, styles });
  });
  const pluginImport = v2ImportHandler(db, { vertex: resolveVertex(db), geminiPool, kiePool, forceSource: 'plugin' });
  app.post('/plugin/v1/import', intakeAuth, (req, res) => {
    const stores = Array.isArray(req.body?.stores) ? req.body.stores.map(String) : [];
    if (!stores.length) return res.status(400).json({ error: 'Pick at least one store.' });
    const unknown = stores.filter((slug) => !getStore(db, slug));
    if (unknown.length) return res.status(400).json({ error: `Unknown store: ${unknown.join(', ')}.` });
    req.body.stores = stores;
    return pluginImport(req, res);
  });
  app.post('/plugin/v1/spy/finds', intakeAuth, (req, res) => {
    try {
      const body = req.body || {};
      // Accept { shop_url, finds: [...] } or { supplier_ref, finds: [...] } or top-level array
      const findsArray = Array.isArray(body) ? body : (Array.isArray(body.finds) ? body.finds : [body]);
      const shopUrl = body.shop_url || (Array.isArray(body) ? '' : '');
      const supplierRef = body.supplier_ref || '';
      if (!shopUrl && !supplierRef) return res.status(400).json({ error: 'shop_url or supplier_ref is required.' });
      if (findsArray.length > 200) return res.status(400).json({ error: 'At most 200 finds per request. Batch them.' });

      // Auto-create supplier if needed
      let host = supplierRef;
      if (shopUrl) {
        try {
          host = new URL(shopUrl).hostname.replace(/^www\./, '').toLowerCase();
        } catch {
          return res.status(400).json({ error: 'shop_url is not a valid URL.' });
        }
      } else if (supplierRef && supplierRef.includes('://')) {
        try {
          host = new URL(supplierRef).hostname.replace(/^www\./, '').toLowerCase();
        } catch { /* use as-is */ }
      }
      // Ensure supplier exists
      addSpySupplier(db, { shop_url: shopUrl || `https://${host}/` });

      // Inject supplier_ref into each find
      const inputs = findsArray.map((f) => ({ ...f, supplier_ref: f.supplier_ref || host }));
      const result = addSpyFinds(db, inputs);
      res.status(201).json({ added: result.added, updated: result.updated, finds: result.finds });
    } catch (error) {
      knownError(res, error);
    }
  });
  // IMPORTED badge check — plugin sends offerId, spuCode, or url to see if already imported.
  app.get('/plugin/v1/import-check', intakeAuth, async (req, res) => {
    const { storeId, offerId, spuCode, offerIds, url } = req.query;
    const { lookupAllOfferStores } = await import('./importv2/importRegistry.js');
    const { extractOfferId } = await import('./lookup/sync.js');
    const { getSyncState } = await import('./lookup/sync.js');

    // Batch mode
    if (offerIds) {
      const ids = String(offerIds).split(',').map(s => s.trim()).filter(Boolean).slice(0, 50);
      if (!ids.length) return res.json({ results: {} });
      const results = {};
      for (const id of ids) {
        const stores = lookupAllOfferStores(db, id);
        results[id] = { imported: stores.some(s => s.imported), stores };
      }
      return res.json({ results });
    }

    // Single mode: resolve the offer ID from url if not directly provided
    let resolvedOfferId = String(spuCode || offerId || '').trim();
    if (!resolvedOfferId && url) {
      resolvedOfferId = extractOfferId(String(url));
    }
    if (!resolvedOfferId) return res.json({ imported: false, stores: [], offerId: '' });

    const found = lookupAllOfferStores(db, resolvedOfferId);
    const slug = String(storeId || '');
    const one = slug ? found.find(row => row.storeId === slug) : null;
    const pushedNames = found.filter(row => row.pushed).map(row => row.storeName);

    // Build per-store lookup info (syncedAt + productCount from lookup_sync_state)
    const lookupInfo = found.map(row => {
      try {
        const state = getSyncState(db, row.storeId) || {};
        return { storeId: row.storeId, syncedAt: state.last_sync_at || '', productCount: state.product_count || 0 };
      } catch { return { storeId: row.storeId, syncedAt: '', productCount: 0 }; }
    });

    return res.json({
      imported: one ? one.imported : found.some(s => s.imported),
      status: one?.status || '',
      shopifyProductId: one?.shopifyProductId || null,
      storeId: slug || null,
      storeName: one?.storeName || '',
      importedTo: one?.storeName || pushedNames[0] || '',
      stores: found,
      pushed: pushedNames,
      offerId: resolvedOfferId,
      lookup: lookupInfo,
    });
  });
  // Tracking webhooks and pixel endpoint — raw app, no admin auth, before API router.
  mountTrackingWebhooks(app, db);
  // Metrics API — Bearer token auth, no admin auth, separate from /api router.
  mountMetrics(app, db, buildMetricsDeps(opts.metricsDeps ?? {}));
  // Google redirects a plain browser here; the signed state is the auth.
  app.get('/api/cs/gmail/callback', csGmailCallback(db));
  // v7: signed customer-photo links for the supplier (the signature is the auth).
  app.get('/cs/photo/:token', csPhotoHandler(db));
  app.use('/api', api);

  // R43 MCP server — mount before SPA fallback and /api 404 handler
  mountMcp(app, db, { vertex: resolveVertex(db), geminiPool, kiePool });

  if (process.env.NODE_ENV === 'production') {
    const dist = path.resolve('dist');
    if (fs.existsSync(path.join(dist, 'index.html'))) {
      app.use(express.static(dist, { index: false }));
      app.use((req, res, next) => {
        if (req.method !== 'GET') return next();
        if (req.path.startsWith('/api') || req.path.startsWith('/bot') || req.path === '/health' || req.path === '/docs' || req.path === '/openapi.json') {
          return next();
        }
        res.sendFile(path.join(dist, 'index.html'));
      });
    } else {
      console.error('dist/ is missing. Run npm run build before npm start.');
    }
  }

  app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found.' }));
  app.use('/bot', (_req, res) => res.status(404).json({ error: 'Not found.' }));
  app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Request body is not valid JSON.' });
    }
    if (error?.status === 413) return res.status(413).json({ error: 'Request body is too large.' });
    console.error(error);
    res.status(500).json({ error: 'Internal error.' });
  });

  // A1: Auto-sync lookup index on startup (after 60 s) and every 6 h.
  // Kill switch: LOOKUP_AUTOSYNC=0
  if (String(process.env.LOOKUP_AUTOSYNC ?? '1') !== '0') {
    scheduleAutoSync(db);
  }

  return app;
}

/** A1: Kick off lookup sync for every Shopify-connected store. Never overlaps. */
function scheduleAutoSync(db) {
  const SIX_HOURS = 6 * 60 * 60 * 1000;
  let running = false;

  async function runAutoSync() {
    if (running) return;
    running = true;
    try {
      const { triggerSyncBackground } = await import('./lookup/sync.js');
      const { listStores } = await import('./db.js');
      const { shopifyConfigured } = await import('./shopify.js');
      const stores = listStores(db);
      for (const store of stores) {
        if (!store.shopify_domain || !shopifyConfigured(store)) continue;
        try {
          triggerSyncBackground(db, store.slug);
        } catch (err) {
          console.warn(`[autosync] failed to trigger sync for ${store.slug}:`, err.message);
        }
      }
    } catch (err) {
      console.warn('[autosync] auto-sync error:', err.message);
    } finally {
      running = false;
    }
  }

  // First run after 60 s, then every 6 h.
  // unref() so the timers don't prevent test-process exit.
  const startTimer = setTimeout(() => {
    void runAutoSync();
    const repeatTimer = setInterval(() => { void runAutoSync(); }, SIX_HOURS);
    if (repeatTimer?.unref) repeatTimer.unref();
  }, 60 * 1000);
  if (startTimer?.unref) startTimer.unref();
}

function requireBot(db, req, res, next) {
  const resolved = resolveBotKey(db);
  if (!resolved.value) return res.status(503).json({ error: 'BOT_API_KEY is not configured.' });
  const header = String(req.get('authorization') || '');
  const match = header.match(/^Bearer\s+(\S+)\s*$/i);
  if (!match) return res.status(401).json({ error: 'Missing Authorization: Bearer token.' });
  if (!keysMatch(match[1], resolved.value)) return res.status(401).json({ error: 'Invalid bearer token.' });
  next();
}

function presentCandidate(db, candidate) {
  return toPublicCandidate(candidate, getStore(db, candidate.store_slug), latestJob(db, candidate.id));
}

function listHandler(db, req, res) {
  const status = String(req.query.status || '').trim();
  const store = String(req.query.store || '').trim();
  const week = String(req.query.week || '').trim();
  const categoryPath = String(req.query.category_path || '').trim();
  if (status && !STATUSES.includes(status)) {
    return res.status(400).json({ error: `status must be one of: ${STATUSES.join(', ')}.` });
  }
  const rows = listCandidates(db, { status, store, week, categoryPath });
  res.json({
    candidates: rows.map((row) => presentCandidate(db, row)),
    counts: candidateCounts(db, store, { week, categoryPath }),
    facets: candidateFacets(db, store),
  });
}

function createHandler(db, req, res) {
  try {
    const input = validateCandidateInput(req.body);
    input.supplier_url = canonicalSupplierUrl(input.supplier_url);
    assertStore(db, input.store);
    const { candidate, created } = putCandidate(db, input);
    res.status(created ? 201 : 200).json({
      ...presentCandidate(db, candidate),
      idempotent: !created,
    });
  } catch (error) {
    knownError(res, error);
  }
}

async function fromUrlHandler(db, req, res) {
  try {
    const body = req.body || {};
    const store = String(body.store || '').trim().toLowerCase();
    if (!store) throw new Error('store is required.');
    assertStore(db, store);
    const keyword = String(body.keyword_title || '').trim().slice(0, 300);
    const margin = body.margin_pct == null || body.margin_pct === '' ? 55 : Number(body.margin_pct);
    if (!Number.isFinite(margin) || margin < 0 || margin > 90) throw new Error('margin_pct must be a number from 0 to 90.');
    const resolved = await resolveSupplier(db, body.supplier_url, {
      cacheApi: { getSupplierCache, saveSupplierCache },
    });
    const existing = findCandidateBySupplier(db, store, resolved.canonical);
    if (existing) {
      return res.status(200).json({
        ...presentCandidate(db, existing),
        idempotent: true,
        cache: resolved.cache,
        fetch_error: resolved.ok ? null : (resolved.error || null),
      });
    }
    const title = keyword || resolved.title;
    if (!title) {
      return res.status(422).json({
        error: resolved.error || 'No keyword_title and the supplier page did not include one.',
        supplier_url: resolved.canonical,
        cache: resolved.cache,
        fetch_error: resolved.error || null,
      });
    }
    const notes = resolved.ok
      ? `Supplier page cached (${resolved.cache}).`
      : `Supplier page was not usable (${resolved.error}). Title came from the request.`;
    const extra = optionalCandidateFields(body);
    const { candidate, created } = putCandidate(db, {
      store,
      supplier_url: resolved.canonical,
      supplier_image_url: resolved.image_url || '',
      cost_cny: resolved.price_cny || 0,
      cost_currency: 'CNY',
      keyword_title: title,
      variant_map: {},
      size_chart_url: '',
      aspect_ratio: extra.aspect_ratio,
      margin_pct: margin,
      keyword_volume: null,
      trend_score: null,
      notes,
      category: String(body.category || '').trim().slice(0, 80),
      ...extra,
    });
    res.status(created ? 201 : 200).json({
      ...presentCandidate(db, candidate),
      idempotent: !created,
      cache: resolved.cache,
      fetch_error: resolved.ok ? null : (resolved.error || null),
    });
  } catch (error) {
    knownError(res, error);
  }
}

function assertStore(db, slug) {
  if (!getStore(db, slug)) {
    const slugs = listStores(db).map((store) => store.slug);
    const error = new Error(`Unknown store "${slug}". Use one of: ${slugs.join(', ')}.`);
    error.statusCode = 400;
    throw error;
  }
}

function transition(db, req, res, action) {
  const row = getCandidate(db, req.params.id);
  if (!row) return res.status(404).json({ error: 'Candidate not found.' });
  const allowed = action === 'approve'
    ? ['candidate', 'rejected', 'approved', 'failed']
    : ['candidate', 'approved', 'rejected', 'failed'];
  if (!allowed.includes(row.status)) {
    return res.status(409).json({ error: `Cannot ${action} a candidate that is ${row.status}.` });
  }
  const next = action === 'approve' ? 'approved' : 'rejected';
  const updated = setCandidateStatus(db, row.id, next);
  res.json(presentCandidate(db, updated));
}

function batchHandler(db, req, res) {
  try {
    const body = req.body || {};
    const action = String(body.action || 'approve');
    if (action !== 'approve' && action !== 'reject') {
      return res.status(400).json({ error: 'action must be approve or reject.' });
    }
    const rows = selectBatch(db, body, action === 'approve' ? 'candidate' : 'candidate');
    const updated = [];
    for (const row of rows) {
      const allowed = action === 'approve'
        ? ['candidate', 'rejected', 'failed']
        : ['candidate', 'approved', 'failed'];
      if (!allowed.includes(row.status)) continue;
      setCandidateStatus(db, row.id, action === 'approve' ? 'approved' : 'rejected');
      updated.push(row.id);
    }
    res.json({ action, updated: updated.length, ids: updated });
  } catch (error) {
    knownError(res, error);
  }
}

function selectBatch(db, body, fallbackStatus) {
  if (Array.isArray(body.ids)) {
    if (body.ids.length > 200) throw new Error('At most 200 ids per batch.');
    return body.ids.map((id) => getCandidate(db, String(id))).filter(Boolean);
  }
  const store = String(body.store || '').trim();
  if (!store) throw new Error('Send ids or store.');
  assertStore(db, store);
  const limit = Math.min(200, Math.max(1, Number(body.limit) || 100));
  const status = String(body.status || fallbackStatus);
  return listCandidates(db, { store, status }).slice(0, limit);
}

function createJobHandler(db, req, res) {
  const body = req.body || {};
  const single = body.candidate_id && !body.candidate_ids && !body.store;
  try {
    let rows = [];
    if (Array.isArray(body.candidate_ids) || body.candidate_id) {
      const ids = Array.isArray(body.candidate_ids) ? body.candidate_ids : [body.candidate_id];
      if (ids.length > 200) return res.status(400).json({ error: 'At most 200 jobs per request.' });
      rows = ids.map((id) => ({ id: String(id || '').trim(), candidate: getCandidate(db, String(id || '').trim()) }));
    } else if (body.store) {
      const store = String(body.store).trim();
      assertStore(db, store);
      const limit = Math.min(200, Math.max(1, Number(body.limit) || 50));
      rows = listCandidates(db, { store, status: 'approved' }).slice(0, limit).map((candidate) => ({
        id: candidate.id,
        candidate,
      }));
    } else {
      return res.status(400).json({ error: 'Send candidate_id, candidate_ids, or store.' });
    }
    const jobs = [];
    const errors = [];
    for (const row of rows) {
      if (!row.candidate) {
        errors.push({ candidate_id: row.id, error: 'Candidate not found.' });
        continue;
      }
      const queued = queueCandidate(db, row.candidate);
      if (queued.error) errors.push(queued);
      else jobs.push(queued);
    }
    if (single) {
      if (!jobs[0]) {
        const message = errors[0]?.error || 'Candidate not found.';
        const status = /not found/i.test(message) ? 404 : 409;
        return res.status(status).json({ error: message });
      }
      return res.status(202).json(jobs[0]);
    }
    res.status(202).json({ jobs, errors });
  } catch (error) {
    knownError(res, error);
  }
}

function queueCandidate(db, candidate) {
  if (!['approved', 'failed', 'published'].includes(candidate.status)) {
    return {
      candidate_id: candidate.id,
      store: candidate.store_slug,
      error: `Approve the candidate before running a job. Current status: ${candidate.status}.`,
    };
  }
  const inflight = activeJob(db, candidate.id);
  if (inflight) {
    return { job_id: inflight.id, candidate_id: candidate.id, status: inflight.status, store: candidate.store_slug };
  }
  const job = createJob(db, candidate);
  enqueueJob(db, job.id);
  return { job_id: job.id, candidate_id: candidate.id, status: job.status, store: candidate.store_slug };
}

function jobHandler(db, req, res) {
  const job = getJob(db, req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  res.json(toPublicJob(job));
}

function cleanStorePatch(body) {
  const patch = {};
  if (body.name != null) {
    const name = String(body.name).trim();
    if (!name || name.length > 80) throw new Error('Shop name is required (max 80).');
    patch.name = name;
  }
  if (body.niche != null) patch.niche = String(body.niche).trim().slice(0, 160);
  if (body.market != null) {
    const market = String(body.market).trim().toUpperCase();
    if (!MARKET_CODES.includes(market)) throw new Error('market must be US, CA, UK, or DE.');
    patch.market = market;
  }
  if (body.language != null) {
    const language = String(body.language).trim();
    if (!LANGUAGES.includes(language)) throw new Error('language must be en, en-GB, or de.');
    patch.language = language;
  }
  if (body.currency != null) {
    const currency = String(body.currency).trim().toUpperCase();
    if (!CURRENCIES.includes(currency)) throw new Error('currency must be USD, CAD, GBP, or EUR.');
    patch.currency = currency;
  }
  if (body.currency_symbol != null) {
    const symbol = String(body.currency_symbol).trim();
    if (!symbol || symbol.length > 4) throw new Error('Currency symbol is required (max 4).');
    patch.currency_symbol = symbol;
  }
  if (body.shopify_domain != null) {
    patch.shopify_domain = body.shopify_domain ? normalizeShopDomain(body.shopify_domain) : '';
  }
  if (body.shipping_local != null) patch.shipping_local = bounded(body.shipping_local, 0, 100000, 'Shipping');
  if (body.duty_pct != null) patch.duty_pct = bounded(body.duty_pct, 0, 100, 'Duty');
  if (body.vat_pct != null) patch.vat_pct = bounded(body.vat_pct, 0, 100, 'VAT');
  if (body.payment_fee_pct != null) patch.payment_fee_pct = bounded(body.payment_fee_pct, 0, 40, 'Card fee');
  if (body.payment_fee_fixed != null) patch.payment_fee_fixed = bounded(body.payment_fee_fixed, 0, 100, 'Fixed card fee');
  if (body.platform_fee_pct != null) patch.platform_fee_pct = bounded(body.platform_fee_pct, 0, 40, 'Platform fee');
  if (body.listing_image_cap != null) {
    const cap = Number(body.listing_image_cap);
    if (!Number.isInteger(cap) || cap < 1 || cap > 24) throw new Error('Listing image cap must be a whole number from 1 to 24.');
    patch.listing_image_cap = cap;
  }
  if (body.copy_candidates != null) {
    const count = Number(body.copy_candidates);
    if (!Number.isInteger(count) || count < 1 || count > 5) throw new Error('Copy alternatives must be a whole number from 1 to 5.');
    patch.copy_candidates = count;
  }
  if (body.inventory_qty != null) {
    const qty = Number(body.inventory_qty);
    if (!Number.isInteger(qty) || qty < 0 || qty > 100000) {
      throw new Error('Inventory quantity must be a whole number from 0 to 100000.');
    }
    patch.inventory_qty = qty;
  }
  if (body.cny_per_currency != null) {
    patch.cny_per_currency = bounded(body.cny_per_currency, 0.0001, 1000, 'CNY per currency');
  }
  if (typeof body.access_token === 'string' && body.access_token.trim()) {
    patch.access_token = body.access_token.trim();
  }
  if (body.clear_access_token) patch.clear_access_token = true;
  return patch;
}

function cleanBrand(body) {
  const fromNames = (Array.isArray(body.names) ? body.names : String(body.names || '').split('\n'))
    .map((name) => String(name).trim())
    .filter(Boolean)
    .slice(0, 40);
  const contexts = Array.isArray(body.contexts)
    ? normalizeContexts(body.contexts)
    : (fromNames.length ? [blankContext(fromNames)] : []);
  const names = flattenBrandNames(contexts);
  if (!names.length) throw new Error('Add at least one brand name.');
  const aspect = String(body.aspect_ratio || '1:1').trim();
  if (!/^\d{1,2}:\d{1,2}$/.test(aspect)) throw new Error('aspect_ratio must look like 1:1.');
  const seo = String(body.seo_pattern || '{title} | {brand}').trim();
  if (!seo || seo.length > 160) throw new Error('SEO pattern is required (max 160).');
  return {
    names,
    contexts,
    title_rules: String(body.title_rules || '').trim().slice(0, 2000),
    description_tone: String(body.description_tone || '').trim().slice(0, 2000),
    seo_pattern: seo,
    category: String(body.category || 'Apparel').trim().slice(0, 80) || 'Apparel',
    aspect_ratio: aspect,
    variant_sort: String(body.variant_sort || '').trim().slice(0, 500),
  };
}

function cleanPrompt(body, stores) {
  const kind = String(body.kind || 'image').trim();
  if (kind !== 'image') {
    throw new Error('Prompts are image creatives. Title, description, and SEO prompts are edited on Copy.');
  }
  const name = String(body.name || '').trim();
  if (!name || name.length > 80) throw new Error('Prompt name is required (max 80).');
  const promptBody = String(body.body || '').trim();
  if (!promptBody || promptBody.length > 20000) throw new Error('Prompt body is required (max 20000).');
  const store = body.store ? String(body.store).trim() : null;
  if (store && !stores.some((item) => item.slug === store)) {
    throw new Error(`Unknown store "${store}" on prompt.`);
  }
  const tags = Array.isArray(body.tags)
    ? body.tags
    : String(body.tags || '').split(',');
  return {
    kind,
    name,
    body: promptBody,
    store,
    tags: tags.map((tag) => String(tag).trim()).filter(Boolean).slice(0, 12),
    active: body.active !== false,
  };
}

function cleanReview(body) {
  const patch = {};
  if (body.generate_images != null) patch.generate_images = Boolean(body.generate_images);
  if (body.background_key != null || body.background != null) {
    patch.background_key = String(body.background_key ?? body.background ?? '').trim().slice(0, 80);
  }
  if (body.aspect_ratio != null) patch.aspect_ratio = String(body.aspect_ratio || '').trim();
  if (body.import_decision != null) {
    const decision = String(body.import_decision);
    if (decision !== 'yes' && decision !== 'no' && decision !== '') {
      throw new Error('import_decision must be yes or no.');
    }
    if (decision) patch.import_decision = decision;
  }
  return patch;
}

function pickIds(body) {
  if (Array.isArray(body?.ids)) return body.ids.map((id) => Number(id)).filter((id) => id > 0);
  if (body?.id) return [Number(body.id)];
  return [];
}

function bounded(value, min, max, label) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`${label} must be between ${min} and ${max}.`);
  }
  return n;
}

function numberOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}
