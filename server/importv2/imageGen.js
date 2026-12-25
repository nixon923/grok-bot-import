/**
 * Import v2 — Kie image generation.
 *
 * Clothing / shoes / bags: 1 image per unique variant colour.
 * Home / generic: 1 lifestyle image.
 * Uses resolveForCandidate with parent-path fallback.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createKieClient } from '../kie.js';
import { colourAliases, colourMatches, normColour, resolveVariantMedia } from './colourMatch.js';
import { getLibraryCategory, resolveFromParts, listOverrides, pickOverride } from '../promptLibrary.js';
import { cropToFile, dataDirectory } from '../media.js';
import { isColorOptionName } from './locale.js';

/** Map v2 category id to prompt library path, with fallback chain. */
const CATEGORY_PATH_MAP = {
  'women-dresses': ['WOMEN>CLOTHING'],
  'women-tops': ['WOMEN>CLOTHING'],
  'women-outerwear': ['WOMEN>CLOTHING'],
  'women-bottoms': ['WOMEN>BOTTOMS', 'WOMEN>CLOTHING'],
  'women-skirts': ['WOMEN>BOTTOMS', 'WOMEN>CLOTHING'],
  'women-swimwear': ['WOMEN>CLOTHING'],
  'women-heels': ['WOMEN>SHOES>HEELS', 'WOMEN>SHOES', 'WOMEN>CLOTHING'],
  'women-sandals': ['WOMEN>SHOES>SANDALS', 'WOMEN>SHOES', 'WOMEN>CLOTHING'],
  'women-flats': ['WOMEN>SHOES>FLATS', 'WOMEN>SHOES', 'WOMEN>CLOTHING'],
  'women-sneakers': ['WOMEN>SHOES>SNEAKERS', 'WOMEN>SHOES', 'WOMEN>CLOTHING'],
  'women-boots': ['WOMEN>SHOES>BOOTS', 'WOMEN>SHOES', 'WOMEN>CLOTHING'],
  'women-loafers': ['WOMEN>SHOES>LOAFERS', 'WOMEN>SHOES', 'WOMEN>CLOTHING'],
  'women-bags-shoulder': ['WOMEN>BAGS>SHOULDER', 'WOMEN>BAGS', 'WOMEN>CLOTHING'],
  'women-bags-tote': ['WOMEN>BAGS>TOTE', 'WOMEN>BAGS', 'WOMEN>CLOTHING'],
  'women-bags-crossbody': ['WOMEN>BAGS>CROSSBODY', 'WOMEN>BAGS', 'WOMEN>CLOTHING'],
  'women-bags-backpack': ['WOMEN>BAGS>BACKPACK', 'WOMEN>BAGS', 'WOMEN>CLOTHING'],
  'women-bags-clutch': ['WOMEN>BAGS>CLUTCH', 'WOMEN>BAGS', 'WOMEN>CLOTHING'],
  'women-jewellery': ['WOMEN>JEWELLERY', 'WOMEN>CLOTHING'],
  'women-belts': ['WOMEN>ACCESSORIES', 'WOMEN>CLOTHING'],
  'women-hats': ['WOMEN>ACCESSORIES', 'WOMEN>CLOTHING'],
  'women-scarves': ['WOMEN>ACCESSORIES', 'WOMEN>CLOTHING'],
  'men-tops': ['MEN>CLOTHING'],
  'men-bottoms': ['MEN>BOTTOMS', 'MEN>CLOTHING'],
  'men-outerwear': ['MEN>CLOTHING'],
  'men-sneakers': ['MEN>SHOES>SNEAKERS', 'MEN>SHOES', 'MEN>CLOTHING'],
  'men-loafers': ['MEN>SHOES>LOAFERS', 'MEN>SHOES', 'MEN>CLOTHING'],
  'men-formal': ['MEN>CLOTHING'],
  'men-boots': ['MEN>SHOES>BOOTS', 'MEN>SHOES', 'MEN>CLOTHING'],
  'men-sandals': ['MEN>SHOES>SANDALS', 'MEN>SHOES', 'MEN>CLOTHING'],
  'men-bags': ['MEN>BAGS', 'MEN>CLOTHING'],
  'men-belts': ['MEN>ACCESSORIES', 'MEN>CLOTHING'],
  'men-watches': ['MEN>ACCESSORIES', 'MEN>CLOTHING'],
  'men-wallets': ['MEN>ACCESSORIES', 'MEN>CLOTHING'],
  'men-hats': ['MEN>ACCESSORIES', 'MEN>CLOTHING'],
  'kids-shoes': ['KIDS>SHOES', 'MISC>ALL'],
  'kids-tops': ['KIDS>CLOTHING', 'MISC>ALL'],
  'kids-bottoms': ['KIDS>CLOTHING', 'MISC>ALL'],
  'home-cushions': ['HOME>DECOR', 'MISC>ALL'],
  'home-throws': ['HOME>DECOR', 'MISC>ALL'],
  'home-decor': ['HOME>DECOR', 'MISC>ALL'],
  'unisex-other': ['MISC>ALL'],
};

const HOME_CATEGORIES = new Set(['home-cushions', 'home-throws', 'home-decor', 'unisex-other']);
const APPAREL_CATEGORIES = new Set([
  'women-dresses', 'women-tops', 'women-outerwear', 'women-bottoms', 'women-skirts', 'women-swimwear',
  'women-heels', 'women-sandals', 'women-flats', 'women-sneakers', 'women-boots', 'women-loafers',
  'women-bags-shoulder', 'women-bags-tote', 'women-bags-crossbody', 'women-bags-backpack', 'women-bags-clutch',
  'women-jewellery', 'women-belts', 'women-hats', 'women-scarves',
  'men-tops', 'men-bottoms', 'men-outerwear', 'men-sneakers', 'men-loafers', 'men-formal', 'men-boots',
  'men-sandals', 'men-bags', 'men-belts', 'men-watches', 'men-wallets', 'men-hats',
  'kids-shoes', 'kids-tops', 'kids-bottoms',
]);

// Reverse-lookup table: library path → fallback chain starting from that path.
// E.g. 'WOMEN>BOTTOMS' → ['WOMEN>BOTTOMS', 'WOMEN>CLOTHING']
function buildPathFallbackChains() {
  const chains = new Map();
  for (const pathList of Object.values(CATEGORY_PATH_MAP)) {
    for (let i = 0; i < pathList.length; i++) {
      const p = pathList[i];
      if (!chains.has(p)) chains.set(p, pathList.slice(i));
    }
  }
  return chains;
}
const PATH_FALLBACK_CHAINS = buildPathFallbackChains();

/**
 * Returns the fallback path chain starting from a library path.
 * E.g. 'WOMEN>BOTTOMS' → ['WOMEN>BOTTOMS', 'WOMEN>CLOTHING']
 * Used by scenesHandler to walk up to a parent category with scenes.
 */
export function pathFallbackChain(libraryPath) {
  const p = String(libraryPath || '').trim().toUpperCase();
  return PATH_FALLBACK_CHAINS.get(p) || [libraryPath];
}

/**
 * Resolve a prompt from the library with parent-path fallback.
 * Never throws — returns null if no path works.
 *
 * @param {string|null} backgroundName — name of the scene chosen by the user (case-insensitive).
 *   Pass null/undefined to use the first available scene (existing "AI decides" behaviour).
 */
export function resolvePromptWithFallback(db, categoryId, storeSlug, aspect, backgroundName = null) {
  const paths = CATEGORY_PATH_MAP[categoryId] || ['MISC>ALL'];
  for (const path of paths) {
    const category = getLibraryCategory(db, path);
    if (!category) continue;
    const override = storeSlug
      ? pickOverride(listOverrides(db, storeSlug, path), null)
      : null;
    const result = resolveFromParts({
      category,
      backgrounds: category.backgrounds,
      override,
      backgroundName: backgroundName || null,
      aspectRatio: aspect || '4:5',
    });
    if (result.ok) return result;
  }
  return null;
}

/**
 * Supplier colour options only — never Stage 1 invented colours.
 */
export function supplierColourOptions(payload = {}) {
  const cleaned = payload._cleanedColours;
  if (Array.isArray(cleaned) && cleaned.length) {
    return cleaned.map((c) => String(c).trim()).filter(Boolean);
  }
  const colorOpt = (payload.shopifyOptions || []).find((o) => isColorOptionName(o.name || ''));
  if (colorOpt?.values?.length) {
    return colorOpt.values
      .map((v) => String(v.name || v.value || '').trim())
      .filter(Boolean);
  }
  const fromCombos = new Set();
  for (const combo of payload.variantCombinations || []) {
    const label = combo.label || '';
    const colour = (label.split('/')[0] || combo.optionValues?.[0] || '').trim();
    if (colour) fromCombos.add(colour);
  }
  const renames = payload._colourRenames || {};
  return [...fromCombos].map((c) => renames[c] || c).filter(Boolean);
}

/**
 * Generate Kie images for a v2 job.
 *
 * @param {Object} params
 * @param {Object} params.db — SQLite
 * @param {Object} params.stage1 — Stage 1 output (category, variants, keyword_phrase)
 * @param {Object} params.payload — raw scraped payload
 * @param {Object} params.kiePool — Kie key pool (from keyPool.js)
 * @param {Object} params.storeRules — store_rules row
 * @param {string} params.storeSlug
 * @returns {Promise<{ urls: string[], errors: string[] }>}
 */
export function resolveV2GenAspect(payload, storeRules = {}) {
  const RATIO = /^[0-9]+:[0-9]+$/;
  // Uncropped imports stamp image_pipeline.shape = '1:1' as a placeholder; it must
  // not override the crop/aspect the person picked in the plugin.
  const pipeShape = payload?.image_pipeline?.shape;
  const pipeUncropped = String(payload?.image_pipeline?.shape_reason || '') === 'uncropped';
  if (payload?.settings?.shape_locked) {
    const locked = payload?.settings?.shape || payload?.settings?.aspect;
    if (locked && locked !== 'auto' && /^[0-9]+:[0-9]+$/.test(String(locked))) return locked;
  }
  const settingsAspect = payload?.settings?.aspect;
  if (settingsAspect && settingsAspect !== 'auto' && /^[0-9]+:[0-9]+$/.test(String(settingsAspect))) {
    return settingsAspect;
  }
  const settingsShape = payload?.settings?.shape;
  if (settingsShape && settingsShape !== 'auto' && /^[0-9]+:[0-9]+$/.test(String(settingsShape))) {
    return settingsShape;
  }
  const dockAspect = payload?.settings?.imageAspectRatio;
  if (dockAspect && /^[0-9]+:[0-9]+$/.test(String(dockAspect))) return dockAspect;
  if (pipeShape && !pipeUncropped && RATIO.test(String(pipeShape))) return pipeShape;
  if (storeRules?.default_aspect && payload?.settings?.shape_locked) {
    return storeRules.default_aspect;
  }
  return '1:1';
}

function mimeForFile(file) {
  const ext = path.extname(String(file || '')).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}

function referenceFromImage(img) {
  if (!img) return null;
  const remote = [img.source_url, img.url].find((u) => /^https:\/\//i.test(String(u || '')));
  if (remote) return { url: remote };
  if (img.file && fs.existsSync(img.file)) return { bytes: fs.readFileSync(img.file), mime: mimeForFile(img.file) };
  return null;
}

/**
 * The supplier photo to show Kie for ONE colour: the thumbnail the plugin picked for that
 * colour, else a gallery photo tagged with it, else a photo whose URL names the colour.
 * Only when none of those exist does it fall back to the first image, so a multi-colour
 * product never feeds every colour the same picture when a specific one is known.
 * @returns {{ reference: {url?: string, bytes?: Buffer, mime?: string} | null, source: string }}
 */
export function colourReference(payload = {}, colour = '', heroUrl = null) {
  if (colour) {
    const resolved = resolveVariantMedia(payload, colour);
    if (resolved) {
      if (resolved.fetchUrl) return { reference: { url: resolved.fetchUrl }, source: 'colour_pick' };
      const viaFile = referenceFromImage({ file: resolved.filePath });
      if (viaFile) return { reference: viaFile, source: 'colour_pick' };
    }
    const wanted = colourAliases(colour, payload._colourRenames);
    const pool = [...(payload.image_pipeline?.gallery || []), ...(payload.generated_images || [])];
    const tagged = pool.find((img) => img?.colour && colourMatches(wanted, img.colour) && referenceFromImage(img));
    if (tagged) return { reference: referenceFromImage(tagged), source: 'colour_tag' };
    const lower = colour.toLowerCase();
    const named = (payload.images || []).find((img) => String(img?.url || '').toLowerCase().includes(lower));
    if (named?.url && /^https:\/\//i.test(named.url)) return { reference: { url: named.url }, source: 'url_match' };
  }
  return { reference: heroUrl ? { url: heroUrl } : null, source: 'hero' };
}

export async function generateV2Images({ db, stage1, payload, kiePool, storeRules, storeSlug, onlyColours = null }) {
  if (!kiePool) return { urls: [], images: [], errors: ['No Kie keys configured.'] };

  const categoryId = stage1?.category || 'unisex-other';
  const aspect = resolveV2GenAspect(payload, storeRules);
  const isHome = HOME_CATEGORIES.has(categoryId);
  const dir = dataDirectory();

  // Background name chosen on the plugin BACKGROUND pill (settings.backgrounds[0])
  // or legacy settings.background / payload.background. Empty → "AI decides" (first scene).
  const bgSettings = payload?.settings;
  const backgroundName = (Array.isArray(bgSettings?.backgrounds) && bgSettings.backgrounds[0])
    ? String(bgSettings.backgrounds[0])
    : (bgSettings?.background ? String(bgSettings.background)
      : (bgSettings?.background_key ? String(bgSettings.background_key)
        : (payload?.background ? String(payload.background) : null)));

  let promptResult = resolvePromptWithFallback(db, categoryId, storeSlug, aspect, backgroundName);
  if (!promptResult) {
    // Generic fallback: clean white-background product photo
    promptResult = {
      ok: true,
      prompt: 'Professional product photo on clean white background, soft natural lighting, high detail.',
    };
  }

  const urls = [];
  const errors = [];

  // Pick a hero supplier image as reference (first gallery image)
  const heroUrl = (payload.images || []).find((img) => img.url)?.url || null;

  async function saveImage(bytes) {
    const stored = await cropToFile(dir, bytes, { aspect, focus: null });
    return `/m/${stored.token}`;
  }

  if (isHome) {
    // Home: 1 lifestyle image
    await kiePool.call(async (apiKey) => {
      const kie = createKieClient({ apiKey, model: process.env.KIE_IMAGE_MODEL || 'nano-banana-2-1' });
      const result = await kie.generateImage({
        prompt: promptResult.prompt,
        reference: heroUrl ? { url: heroUrl } : null,
        aspect,
      });
      urls.push(await saveImage(result.bytes));
    }).catch((err) => errors.push(err.message));
  } else {
    // Apparel: 1 image per unique colour
    const allColours = supplierColourOptions(payload);

    // AI_COLOUR_IMAGE_MAX: 0 = no cap (default), >0 = hard cap
    const maxColours = parseInt(process.env.AI_COLOUR_IMAGE_MAX || '0', 10);
    let skipped = [];
    let colours = allColours;
    if (maxColours > 0 && colours.length > maxColours) {
      skipped = colours.slice(maxColours).map((c) => c);
      colours = colours.slice(0, maxColours);
    }

    if (Array.isArray(onlyColours) && onlyColours.length) {
      const wanted = new Set(onlyColours.map(normColour));
      // Filter from the FULL (pre-cap) colour list so a capped colour can still be regenerated
      colours = allColours.filter((c) => wanted.has(normColour(c)));
      skipped = [];
      if (!colours.length) return { urls: [], images: [], errors: ['No matching colour to regenerate.'], skipped: [] };
    }

    const tasks = colours.length ? colours : [''];
    const images = [];

    for (const colour of tasks) {
      const prompt = colour
        ? `${promptResult.prompt} The garment is ${colour.replace(/\s+\d+$/, '').toLowerCase()} coloured.`
        : promptResult.prompt;

      // This colour's own supplier photo (the plugin's colour thumbnail), not the first image.
      const { reference, source: referenceSource } = colourReference(payload, colour, heroUrl);

      let attemptErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        attemptErr = null;
        await kiePool.call(async (apiKey) => {
          const kie = createKieClient({ apiKey, model: process.env.KIE_IMAGE_MODEL || 'nano-banana-2-1' });
          const result = await kie.generateImage({ prompt, reference, aspect });
          const url = await saveImage(result.bytes);
          urls.push(url);
          images.push({ url, type: 'generated', colour: colour || null, reference_source: referenceSource });
        }).catch((err) => { attemptErr = err.message; });
        if (!attemptErr) break;
      }
      if (attemptErr) errors.push(`${colour || 'image'}: ${attemptErr}`);
    }
    return { urls, images, errors, skipped };
  }

  return { urls, images: urls.map((url) => ({ url, type: 'generated', colour: null })), errors, skipped: [] };
}

export const _test = { resolveV2GenAspect, supplierColourOptions };
