// Store Kit photos — Kie only (same client as the import pipeline).
// Hero banners, seasonal banners, scenes, collection thumbnails and UGC-style
// photos for a connected Shopify store. Each request fans out into one row per
// image and runs in the background, three at a time. Files land in the media folder (/m/<token>).
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { createKieClient } from '../kie.js';
import { dataDirectory, mediaDir } from '../media.js';
import { resolveKieKey, resolveKieModel } from '../settings.js';
import { cleanCountries, settingFor } from './countries.js';
import { fill, getPrompt, presetById, seasonLook } from './prompts.js';
import { iso, newId } from './repo.js';
import { ensureKitSchema } from './schema.js';
import { studioStore } from './stores.js';

const CONCURRENCY = 3;
const MAX_PER_REQUEST = 24;
const ASPECTS = new Set(['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9']);
const queue = [];
let active = 0;
let clientFactory = null;

/** Test hook: replace the Kie client factory. */
export function setKitImageClient(factory) {
  clientFactory = factory;
}

export function imageMock() {
  return (process.env.MOAR_MODEL_MOCK || '').trim() === '1';
}

export function imagesReady(db) {
  return Boolean(clientFactory || imageMock() || resolveKieKey().value) && Boolean(db);
}

function kieClient(db) {
  if (clientFactory) return clientFactory();
  if (imageMock()) return null;
  return createKieClient({ apiKey: resolveKieKey().value, model: resolveKieModel(db) });
}

function present(row) {
  let product = {};
  try { product = JSON.parse(row.product_json); } catch { product = {}; }
  return {
    id: row.id,
    store: row.store_slug,
    kind: row.kind,
    preset: row.preset,
    product,
    country: row.country,
    prompt: row.prompt,
    aspect: row.aspect,
    status: row.status,
    url: row.token ? `/m/${row.token}` : '',
    width: row.width,
    height: row.height,
    error: row.error,
    credits: row.credits,
    mock: Boolean(row.mock),
    created_at: row.created_at,
  };
}

export function listImages(db, storeSlug, { kind, limit = 120 } = {}) {
  ensureKitSchema(db);
  const rows = kind
    ? db.prepare('SELECT * FROM kit_images WHERE store_slug = ? AND kind = ? ORDER BY created_at DESC LIMIT ?').all(storeSlug, kind, limit)
    : db.prepare('SELECT * FROM kit_images WHERE store_slug = ? ORDER BY created_at DESC LIMIT ?').all(storeSlug, limit);
  return rows.map(present);
}

function productPhrase(product, preset) {
  if (product?.title) return `the ${product.title.replace(/\s+/g, ' ').trim()} shown in the reference image`;
  if (preset.kind === 'scenes') return '';
  return 'stylish, understated outfits in neutral tones';
}

/** Build the final Kie prompt for one image. `store` is { name, niche }. */
export function imagePrompt(db, store, preset, { product, country, person, season, note } = {}) {
  const body = fill(getPrompt(db, `image:${preset.id}`), {
    brand: store.name,
    niche: store.niche || 'fashion',
    product: productPhrase(product, preset),
    person: person || preset.person || 'a person',
    setting: settingFor(country),
    season_look: seasonLook(season) || 'natural, timeless light',
  });
  return note ? `${body}\n${String(note).slice(0, 600)}` : body;
}

/** Queue images for a store. products × count, spread across the chosen countries. */
export function requestImages(db, storeSlug, body = {}) {
  const store = studioStore(db, storeSlug);
  const preset = presetById(body.preset);
  if (!preset) throw new Error('Pick a style.');
  if (!imagesReady(db)) throw new Error('Kie is not connected. Add KIE_API_KEY to the server.');
  const products = (Array.isArray(body.products) ? body.products : [])
    .map((p) => ({ id: String(p?.id || '').slice(0, 80), title: String(p?.title || '').slice(0, 200), image_url: /^https:\/\//i.test(String(p?.image_url || '')) ? String(p.image_url) : '' }))
    .filter((p) => p.title || p.image_url)
    .slice(0, 12);
  if (preset.product === 'required' && !products.length) throw new Error('Pick at least one product.');
  const count = Math.min(8, Math.max(1, Math.round(Number(body.count) || 1)));
  const countries = cleanCountries(body.countries?.length ? body.countries : store.countries);
  const aspect = ASPECTS.has(body.aspect) ? body.aspect : preset.aspect;
  const targets = products.length ? products : [null];
  const total = targets.length * count;
  if (total > MAX_PER_REQUEST) throw new Error(`That's ${total} images. Keep it to ${MAX_PER_REQUEST} per run.`);
  const insert = db.prepare(`INSERT INTO kit_images (id, brand_id, store_slug, kind, preset, product_json, country, prompt, aspect, status, mock, created_at)
    VALUES (?, '', ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`);
  const ids = [];
  let n = 0;
  for (const product of targets) {
    for (let i = 0; i < count; i += 1) {
      const country = countries[n % countries.length];
      n += 1;
      const prompt = imagePrompt(db, store, preset, { product, country, person: body.person, season: body.season, note: body.note });
      const id = newId('ki');
      insert.run(id, store.slug, preset.kind, preset.id, JSON.stringify(product || {}), country, prompt, aspect, imageMock() && !clientFactory ? 1 : 0, iso());
      ids.push(id);
    }
  }
  for (const id of ids) enqueue(db, id);
  return { queued: ids.length, ids };
}

export function retryImage(db, id) {
  const row = db.prepare('SELECT * FROM kit_images WHERE id = ?').get(id);
  if (!row) throw new Error('Image not found.');
  db.prepare("UPDATE kit_images SET status = 'queued', error = '', finished_at = NULL WHERE id = ?").run(id);
  enqueue(db, id);
  return present(db.prepare('SELECT * FROM kit_images WHERE id = ?').get(id));
}

export function deleteImage(db, id) {
  const row = db.prepare('SELECT * FROM kit_images WHERE id = ?').get(id);
  if (!row) return false;
  if (row.token) {
    const file = path.join(mediaDir(dataDirectory()), `${row.token}.jpg`);
    try { fs.unlinkSync(file); } catch { /* already gone */ }
  }
  db.prepare('DELETE FROM kit_images WHERE id = ?').run(id);
  return true;
}

/** On boot: anything left mid-run goes back in the queue. */
export function resumeImages(db) {
  ensureKitSchema(db);
  db.prepare("UPDATE kit_images SET status = 'queued' WHERE status = 'working'").run();
  for (const row of db.prepare("SELECT id FROM kit_images WHERE status = 'queued' ORDER BY created_at").all()) enqueue(db, row.id);
}

function enqueue(db, id) {
  if (!queue.some((q) => q.id === id)) queue.push({ db, id });
  pump();
}

function pump() {
  while (active < CONCURRENCY && queue.length) {
    const { db, id } = queue.shift();
    active += 1;
    runOne(db, id).finally(() => {
      active -= 1;
      pump();
    });
  }
}

async function mockBytes(row) {
  const [w, h] = row.aspect.split(':').map(Number);
  const W = 1024;
  const H = Math.round((W * h) / w);
  const hue = (parseInt(row.id.slice(-4), 16) || 0) % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue},28%,62%)"/><stop offset="1" stop-color="hsl(${(hue + 40) % 360},22%,28%)"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><text x="50%" y="50%" text-anchor="middle" font-family="Helvetica" font-size="${Math.round(W / 16)}" fill="rgba(255,255,255,.75)">MOCK · ${row.preset}</text></svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 80 }).toBuffer();
}

export async function runOne(db, id) {
  const row = db.prepare('SELECT * FROM kit_images WHERE id = ?').get(id);
  if (!row || row.status !== 'queued') return;
  db.prepare("UPDATE kit_images SET status = 'working' WHERE id = ?").run(id);
  try {
    let bytes;
    let credits = null;
    const client = kieClient(db);
    if (!client) {
      bytes = await mockBytes(row);
    } else {
      const product = JSON.parse(row.product_json || '{}');
      const result = await client.generateImage({
        prompt: row.prompt,
        reference: product.image_url ? { url: product.image_url } : null,
        aspect: row.aspect,
        resolution: '2K',
      });
      bytes = result.bytes;
      credits = result.cost?.credits ?? null;
    }
    const out = await sharp(bytes, { failOn: 'none' }).jpeg({ quality: 90 }).toBuffer({ resolveWithObject: true });
    const token = randomBytes(18).toString('hex');
    fs.writeFileSync(path.join(mediaDir(dataDirectory()), `${token}.jpg`), out.data);
    db.prepare("UPDATE kit_images SET status = 'done', token = ?, width = ?, height = ?, credits = ?, error = '', finished_at = ? WHERE id = ?")
      .run(token, out.info.width, out.info.height, credits, iso(), id);
  } catch (error) {
    db.prepare("UPDATE kit_images SET status = 'failed', error = ?, finished_at = ? WHERE id = ?")
      .run(String(error?.message || error).slice(0, 300), iso(), id);
  }
}

/** Wait until the queue is empty (tests). */
export async function drainImages() {
  while (active || queue.length) await new Promise((r) => setTimeout(r, 10));
}
