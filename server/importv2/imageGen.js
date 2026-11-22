/**
 * Import v2 — Kie image generation.
 *
 * Clothing / shoes / bags: 1 image per unique variant colour.
 * Home / generic: 1 lifestyle image.
 * Uses resolveForCandidate with parent-path fallback.
 */

import { createKieClient } from '../kie.js';
import { getLibraryCategory, resolveFromParts, listOverrides, pickOverride } from '../promptLibrary.js';
import { cropToFile, dataDirectory } from '../media.js';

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

/**
 * Resolve a prompt from the library with parent-path fallback.
 * Never throws — returns null if no path works.
 */
export function resolvePromptWithFallback(db, categoryId, storeSlug, aspect) {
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
      backgroundName: null,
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
    return cleaned.map((c) => String(c).trim()).filter(Boolean).slice(0, 6);
  }
  const colorOpt = (payload.shopifyOptions || []).find((o) => /color|colour|颜色/i.test(o.name || ''));
  if (colorOpt?.values?.length) {
    return colorOpt.values
      .map((v) => String(v.name || v.value || '').trim())
      .filter(Boolean)
      .slice(0, 6);
  }
  const fromCombos = new Set();
  for (const combo of payload.variantCombinations || []) {
    const label = combo.label || '';
    const colour = (label.split('/')[0] || combo.optionValues?.[0] || '').trim();
    if (colour) fromCombos.add(colour);
  }
  const renames = payload._colourRenames || {};
  return [...fromCombos].map((c) => renames[c] || c).filter(Boolean).slice(0, 6);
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
  const pipeShape = payload?.image_pipeline?.shape;
  if (pipeShape && /^[0-9]+:[0-9]+$/.test(String(pipeShape))) return pipeShape;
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
  if (storeRules?.default_aspect && payload?.settings?.shape_locked) {
    return storeRules.default_aspect;
  }
  return '1:1';
}

export async function generateV2Images({ db, stage1, payload, kiePool, storeRules, storeSlug }) {
  if (!kiePool) return { urls: [], images: [], errors: ['No Kie keys configured.'] };

  const categoryId = stage1?.category || 'unisex-other';
  const aspect = resolveV2GenAspect(payload, storeRules);
  const isHome = HOME_CATEGORIES.has(categoryId);
  const dir = dataDirectory();

  const promptResult = resolvePromptWithFallback(db, categoryId, storeSlug, aspect);
  if (!promptResult) {
    return { urls: [], images: [], errors: [`No image prompt found for category ${categoryId}.`] };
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
    const colours = supplierColourOptions(payload);
    const tasks = colours.length ? colours : [''];
    const images = [];

    for (const colour of tasks) {
      const prompt = colour
        ? `${promptResult.prompt} The garment is ${colour.toLowerCase()} coloured.`
        : promptResult.prompt;

      // Find the reference image for this colour if available
      const colourLower = colour.toLowerCase();
      const colourRef = (payload.images || []).find((img) => {
        const urlLower = (img.url || '').toLowerCase();
        return colourLower && urlLower.includes(colourLower);
      })?.url || heroUrl;

      await kiePool.call(async (apiKey) => {
        const kie = createKieClient({ apiKey, model: process.env.KIE_IMAGE_MODEL || 'nano-banana-2-1' });
        const result = await kie.generateImage({
          prompt,
          reference: colourRef ? { url: colourRef } : null,
          aspect,
        });
        const url = await saveImage(result.bytes);
        urls.push(url);
        images.push({ url, type: 'generated', colour: colour || null });
      }).catch((err) => errors.push(`${colour || 'image'}: ${err.message}`));
    }
    return { urls, images, errors };
  }

  return { urls, images: urls.map((url) => ({ url, type: 'generated', colour: null })), errors };
}

export const _test = { resolveV2GenAspect, supplierColourOptions };
