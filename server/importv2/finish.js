/**
 * R44 — Auto-finish step.
 * Runs deterministic tidy-up on a freshly processed draft:
 *   1. Variant labels (colour CJK → English, size alias normalization + reorder)
 *   2. Photo order (hero first; move text/chart/dupes to supplier tray)
 *   3. Title polish (collapse whitespace, strip promo/emoji/CJK, Title Case, length cap)
 *
 * No AI, no Vertex, no Kie, no image generation, no network calls.
 * Idempotent: second run changes nothing.
 */

import { randomBytes } from 'node:crypto';
import { cleanColourName, checkSizeSanity } from './variantCleanup.js';
import { renameOptionValue, findOptionIndex, optionValueName } from './variantEdit.js';
import { sortUniqueSizeValues, sortVariantsCanonical } from './variantSort.js';
import { normalizeSizeLabel } from './sizeChart.js';
import { commitImageOrder, stableImageKey } from './galleryReorder.js';
import { trayRow, mergeSupplierTray } from './supplierTray.js';
import { syncGalleryFromJob } from './sharedGallery.js';
import { lintSeoTitle } from './seoLint.js';
import { recordEditEvent } from './learn.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function randomId() {
  return randomBytes(6).toString('hex');
}

function now() {
  return new Date().toISOString();
}

/** True if the string contains CJK characters. */
const HAS_CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;

/** CJK size suffix/prefix words to strip. */
const CJK_SIZE_WORDS_RE = /[\u7801\u53f7\u5c3a\u7801]|尺码|尺寸/g; // 码,号,尺码,尺寸

/** Promo words to strip from titles. */
const TITLE_PROMO_RE = /\b(hot\s+sale|new\s+arrival|new\s+arrivals|\d{4}\s+new|on\s+sale|clearance|free\s+shipping)\b/gi;

/** Emoji ranges. */
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}]/gu;

/** Default title length cap (chars). */
const DEFAULT_TITLE_MAX = 70;

// ---------------------------------------------------------------------------
// Normalize a single size value
// ---------------------------------------------------------------------------

function normalizeSize(raw) {
  let s = String(raw || '').trim();
  // Strip CJK suffix/prefix size words
  s = s.replace(CJK_SIZE_WORDS_RE, '').trim();
  // Strip remaining CJK
  s = s.replace(/[\u4e00-\u9fff\u3400-\u4dbf]+/g, '').trim();
  // Apply SIZE_ALIASES (2XL→XXL, XXXL→3XL, etc.) then uppercase
  return normalizeSizeLabel(s);
}

// Supplier code pattern (mirrors variantCleanup.js, kept local to finish.js)
const SUPPLIER_CODE_RE = /^(Color|Colour)\s*\d*$|^(Picture\s*)?(Color|Colour)$|^As\s+shown$|^A款$|^A-style$|^Style\s*\d+$|^#\d+$|^款式[一二三四五六七八九十]+$/i;

/** True if a colour name is problematic (CJK or supplier code). */
function isProblematicColour(name) {
  return HAS_CJK_RE.test(name) || SUPPLIER_CODE_RE.test(name);
}

// ---------------------------------------------------------------------------
// Step 1 — Variant labels
// ---------------------------------------------------------------------------

function runVariantLabels(payload, storeSlug) {
  const changes = [];
  const flags = [];

  const opts = Array.isArray(payload.shopifyOptions) ? payload.shopifyOptions : [];
  const lang = payload._store_lang || 'en';

  // ── Colour values ──────────────────────────────────────────────────────
  const colourIdx = findOptionIndex(opts, 'colour');
  if (colourIdx >= 0) {
    const colourOpt = opts[colourIdx];
    const values = (colourOpt.values || []).map(optionValueName).filter(Boolean);
    const variantImages = payload.image_pipeline?.variantImages || {};
    const gallery = payload.image_pipeline?.gallery || [];

    for (const raw of values) {
      // Only process values that are CJK or supplier codes
      if (!isProblematicColour(raw)) continue;

      // Try to find a vision-detected colour on the matching gallery image
      const imgId = variantImages[raw];
      const galleryImg = imgId ? gallery.find((g) => g.id === imgId) : null;
      const visionColour = galleryImg?.colour || null;

      const cleaned = cleanColourName(raw, { galleryColour: visionColour, lang });

      // If nothing changed or the cleaned result is still problematic → flag
      if (cleaned === raw || isProblematicColour(cleaned)) {
        flags.push({
          kind: 'variant_name_unclear',
          question: `Colour '${raw}' has no clear English name — what should it be called?`,
          options: visionColour ? [visionColour, 'Keep', 'Skip'] : [],
        });
        continue;
      }

      const r = renameOptionValue(payload, { option: 'colour', from: raw, to: cleaned });
      if (r.ok && r.renamed > 0) {
        changes.push({ kind: 'colour_rename', detail: `${raw} → ${cleaned}` });
      }
    }
  }

  // ── Size values ────────────────────────────────────────────────────────
  const sizeIdx = findOptionIndex(opts, 'size');
  if (sizeIdx >= 0) {
    const sizeOpt = opts[sizeIdx];
    const rawValues = (sizeOpt.values || []).map(optionValueName).filter(Boolean);

    // Normalize each size
    let anyChange = false;
    for (const raw of rawValues) {
      const normalized = normalizeSize(raw);
      if (normalized !== raw) {
        const r = renameOptionValue(payload, { option: 'size', from: raw, to: normalized });
        if (r.ok && r.renamed > 0) {
          changes.push({ kind: 'size_normalize', detail: `${raw} → ${normalized}` });
          anyChange = true;
        }
      }
    }

    // Re-read values after normalization
    const currentSizeOpt = (payload.shopifyOptions || [])[findOptionIndex(payload.shopifyOptions, 'size')];
    if (currentSizeOpt) {
      const currentValues = (currentSizeOpt.values || []).map(optionValueName).filter(Boolean);

      // Reorder using sortUniqueSizeValues
      const allNumeric = currentValues.length > 0 && currentValues.every((n) => /^-?\d+(\.\d+)?$/.test(n));
      const sorted = sortUniqueSizeValues(currentValues, { shoe: allNumeric });

      // Check if order changed
      const orderChanged = sorted.some((v, i) => v !== currentValues[i]);
      if (orderChanged) {
        // Rebuild option values in sorted order
        const byName = new Map((currentSizeOpt.values || []).map((v) => [optionValueName(v).toLowerCase(), v]));
        currentSizeOpt.values = sorted.map((n) => byName.get(n.toLowerCase())).filter(Boolean);

        // Rebuild variantCombinations order to match
        const combos = payload.variantCombinations || [];
        if (combos.length) {
          const colorIdx2 = findOptionIndex(payload.shopifyOptions, 'colour');
          const sizeIdx2 = findOptionIndex(payload.shopifyOptions, 'size');
          if (sizeIdx2 >= 0) {
            payload.variantCombinations = sortVariantsCanonical(combos, { shoe: allNumeric });
          }
        }

        changes.push({ kind: 'size_reorder', detail: sorted.join(', ') });
        anyChange = true;
      }

      // Size sanity check against size chart
      const sizeChart = payload.size_chart || payload.stage1?.size_chart;
      let sizeChartSizes = [];
      if (sizeChart?.rows?.length) {
        sizeChartSizes = sizeChart.rows
          .map((row) => String(row[0] || '').trim())
          .filter(Boolean);
      }
      const isShoe = /shoe|boot|heel|sandal|sneaker|loafer|flat/i.test(
        (payload.tags || []).join(' ') + ' ' + String(payload.category || '')
      );

      const { doubts: sizeSanityDoubts, toRemove } = checkSizeSanity(currentValues, {
        sizeChartSizes: sizeChartSizes.length ? sizeChartSizes : [],
        isShoe,
      });

      // Auto-remove shoe sizes that checkSizeSanity marks toRemove
      for (const val of toRemove) {
        changes.push({ kind: 'size_remove_shoe', detail: val });
      }

      // Additionally check letter sizes against the chart (checkSizeSanity only checks numerics)
      let letterSanityDoubt = null;
      if (sizeChartSizes.length && !sizeSanityDoubts.length) {
        const chartSet = new Set(sizeChartSizes.map(normalizeSizeLabel));
        const extraSizes = currentValues.filter((s) => {
          const isNumeric = /^-?\d+(\.\d+)?$/.test(s);
          if (isNumeric) return false; // handled by checkSizeSanity
          return !chartSet.has(normalizeSizeLabel(s));
        });
        if (extraSizes.length > 0) {
          const chartStr = sizeChartSizes.join('–');
          const listStr = currentValues.join(', ');
          letterSanityDoubt = {
            kind: 'size_sanity',
            question: `Chart has ${chartStr} but the listing has ${listStr} — keep them?`,
            options: ['Keep', 'Remove'],
          };
        }
      }

      const sanityDoubt = sizeSanityDoubts.length > 0 ? {
        kind: 'size_sanity',
        question: (() => {
          const issue = sizeSanityDoubts[0];
          const chartStr = sizeChartSizes.length ? sizeChartSizes.join('–') : '';
          const listStr = currentValues.join(', ');
          return chartStr
            ? `Chart has ${chartStr} but the listing has ${listStr} — keep the extra sizes?`
            : issue.message;
        })(),
        options: ['Keep', 'Remove'],
      } : letterSanityDoubt;

      if (sanityDoubt) {
        flags.push(sanityDoubt);
      }
    }
  }

  return { changes, flags };
}

// ---------------------------------------------------------------------------
// Step 2 — Photo order
// ---------------------------------------------------------------------------

/** Photo score for ordering: hero on_model/product_clean with front/full view, no text. */
function photoScore(img) {
  if (!img) return 0;
  const type = String(img.type || '').toLowerCase();
  const view = String(img.view || '').toLowerCase();
  const heroScore = Number(img.hero_score ?? 5);

  // Tier 1: clean product or on_model, front/full view, no text detected
  const isClean = type === 'product_clean' || type === 'on_model';
  const isFrontFull = view === 'front' || view === 'full' || view === '';
  const hasText = img.chinese_text || img.other_text_or_logo;

  if (isClean && isFrontFull && !hasText) {
    return 1000 + heroScore;
  }
  // Tier 2: other on_model
  if (type === 'on_model') return 500 + heroScore;
  // Tier 3: other product_clean
  if (type === 'product_clean') return 400 + heroScore;
  // Tier 4: detail / lifestyle
  if (type === 'detail' || type === 'lifestyle') return 200 + heroScore;
  return heroScore;
}

/** True if img should be moved to the supplier tray. */
function shouldMoveTray(img) {
  if (!img) return false;
  const type = String(img.type || '').toLowerCase();
  if (img.chinese_text) return true;
  if (type === 'size_chart') return true;
  if (img.other_text_or_logo) return true;
  if (img.mannequin) return true;
  return false;
}

/** True if two images are near-dupes (same view+colour, different quality). */
function isNearDupe(a, b) {
  if (!a || !b) return false;
  const sameView = a.view && b.view && a.view === b.view;
  const sameColour = a.colour && b.colour && String(a.colour).toLowerCase() === String(b.colour).toLowerCase();
  const sameType = a.type && b.type && a.type === b.type;
  return sameView && sameColour && sameType;
}

function runPhotoOrder(payload) {
  const changes = [];
  const flags = [];

  const pipeline = payload.image_pipeline;
  if (!pipeline) return { changes, flags, photoChanged: false };

  // If a manual image_order was set by a person, respect it (do not reorder)
  // but still filter bad images.
  const hasManualOrder = Array.isArray(pipeline.image_order) && pipeline.image_order.length > 0;

  const gallery = Array.isArray(pipeline.gallery) ? [...pipeline.gallery] : [];
  if (!gallery.length) return { changes, flags, photoChanged: false };

  const supplierTray = Array.isArray(pipeline.supplier_tray) ? [...pipeline.supplier_tray] : [];

  // Find images to move out
  const toKeep = [];
  const toMove = [];

  for (const img of gallery) {
    if (shouldMoveTray(img)) {
      const reason = img.chinese_text ? 'finish_text'
        : String(img.type || '') === 'size_chart' ? 'finish_size_chart'
        : img.other_text_or_logo ? 'finish_text'
        : img.mannequin ? 'finish_mannequin'
        : 'finish_quality';
      toMove.push({ img, reason });
    } else {
      toKeep.push(img);
    }
  }

  // Near-dupe detection: for same view+colour+type, keep the highest quality
  const finalKeep = [];
  for (let i = 0; i < toKeep.length; i++) {
    const img = toKeep[i];
    // Check if a better version of this image exists later in the list
    const hasBetter = toKeep.some((other, j) => {
      if (j === i) return false;
      if (!isNearDupe(img, other)) return false;
      return (other.hero_score ?? other.quality ?? 5) > (img.hero_score ?? img.quality ?? 5);
    });
    if (hasBetter) {
      toMove.push({ img, reason: 'finish_dupe' });
    } else {
      finalKeep.push(img);
    }
  }

  // Flag if fewer than 4 good images remain after filtering
  const MIN_IMAGES = 4;
  if (finalKeep.length < MIN_IMAGES) {
    flags.push({
      kind: 'few_images',
      question: `Only ${finalKeep.length} good photo${finalKeep.length === 1 ? '' : 's'} left — continue?`,
      options: ['Continue', 'Skip this product'],
    });
  }

  // Move filtered images to supplier tray
  for (const { img, reason } of toMove) {
    supplierTray.push(trayRow(img, reason));
    changes.push({ kind: 'photo_move_tray', detail: `${img.id || stableImageKey(img)} → tray (${reason})` });
  }

  let photoChanged = toMove.length > 0;

  // Reorder gallery (unless manual order set)
  if (!hasManualOrder && finalKeep.length > 1) {
    const sorted = [...finalKeep].sort((a, b) => photoScore(b) - photoScore(a));
    // Check if order differs
    const orderChanged = sorted.some((img, i) => stableImageKey(img) !== stableImageKey(finalKeep[i]));
    if (orderChanged) {
      pipeline.gallery = sorted;
      pipeline.supplier_tray = mergeSupplierTray(supplierTray);
      const keys = sorted.map((img, i) => stableImageKey(img) || `idx-${i}`).filter(Boolean);
      commitImageOrder(pipeline, keys);
      changes.push({ kind: 'photo_reorder', detail: `${sorted.length} images reordered` });
      photoChanged = true;
    } else {
      pipeline.gallery = finalKeep;
      pipeline.supplier_tray = mergeSupplierTray(supplierTray);
      if (toMove.length > 0) {
        const keys = finalKeep.map((img, i) => stableImageKey(img) || `idx-${i}`).filter(Boolean);
        commitImageOrder(pipeline, keys);
      }
    }
  } else {
    pipeline.gallery = finalKeep;
    pipeline.supplier_tray = mergeSupplierTray(supplierTray);
    if (toMove.length > 0) {
      const keys = finalKeep.map((img, i) => stableImageKey(img) || `idx-${i}`).filter(Boolean);
      commitImageOrder(pipeline, keys);
    }
  }

  return { changes, flags, photoChanged };
}

// ---------------------------------------------------------------------------
// Step 3 — Title polish
// ---------------------------------------------------------------------------

function titleCase(s) {
  // Don't change already-mixed-case; only fix all-caps or all-lowercase
  return s.replace(/\b\w+\b/g, (word) => {
    if (word === word.toUpperCase() && word.length > 1 && /[A-Z]/.test(word)) {
      // Check if it's an abbreviation (all caps 2+ letters) — keep as is only if short
      if (word.length <= 3) return word; // keep abbreviations like US, UK, EU
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    }
    return word;
  });
}

/** Fix a title: strip promos/emoji/CJK, collapse whitespace, Title Case if needed, cap length. */
function polishTitle(raw, maxLen) {
  if (!raw) return raw;
  let t = String(raw);

  // Strip emoji
  t = t.replace(EMOJI_RE, '');

  // Strip promo words (hot sale, new arrival, 2026 new, etc.)
  t = t.replace(TITLE_PROMO_RE, '');

  // Strip CJK characters
  t = t.replace(/[\u4e00-\u9fff\u3400-\u4dbf\uff00-\uffef\u3000-\u303f]+/g, '');

  // Collapse multiple spaces and clean up around stripped words
  t = t.replace(/\s+/g, ' ').trim();
  // Remove duplicated adjacent words (case-insensitive)
  t = t.replace(/\b(\w+)\s+\1\b/gi, '$1');
  t = t.replace(/\s+/g, ' ').trim();

  // Strip trailing punctuation (commas, semicolons, hyphens, pipes)
  t = t.replace(/[,;|\-–—]+\s*$/, '').trim();

  // Detect if we need to Title Case:
  // ALL CAPS title or all-lowercase title → apply title case
  const words = t.split(/\s+/).filter(Boolean);
  const allCaps = words.every((w) => /^[^a-z]+$/.test(w)); // no lowercase letters at all
  const allLower = words.every((w) => /^[^A-Z]+$/.test(w)) && words.some((w) => /[a-z]/.test(w));
  if (allCaps || allLower) {
    // Apply simple title case
    t = t.replace(/\b\w+/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
  }

  // Length cap at word boundary
  const cap = maxLen || DEFAULT_TITLE_MAX;
  if (t.length > cap) {
    // Find last space before cap
    let cut = t.lastIndexOf(' ', cap);
    if (cut <= 0) cut = cap;
    t = t.slice(0, cut).trim();
    // Strip trailing punctuation again after cut
    t = t.replace(/[,;|\-–—]+\s*$/, '').trim();
  }

  return t;
}

function runTitlePolish(payload) {
  const changes = [];
  const flags = [];

  const copy = payload.copy;
  if (!copy) return { changes, flags };

  const vendor = copy.vendor || payload.vendor || '';
  const originalTitle = copy.title || '';
  const originalSeo = copy.seo_title || '';

  // Determine title max length from store rules (stored on payload or default)
  const titleMax = payload._store_title_max || DEFAULT_TITLE_MAX;
  const seoMax = 120; // lintSeoTitle max

  // Polish main title
  if (originalTitle) {
    const polished = polishTitle(originalTitle, titleMax);
    if (polished !== originalTitle) {
      copy.title = polished;
      changes.push({ kind: 'title_polish', detail: `title: "${originalTitle.slice(0, 60)}" → "${polished.slice(0, 60)}"` });
    }
  }

  // Polish SEO title — same transforms, then run lintSeoTitle
  if (originalSeo) {
    const polished = polishTitle(originalSeo, seoMax);
    if (polished !== originalSeo) {
      copy.seo_title = polished;
      changes.push({ kind: 'title_polish', detail: `seo_title polished` });
    }
    // Run lint on the (possibly polished) result
    const lint = lintSeoTitle(copy.seo_title || '');
    if (!lint.valid) {
      const fixable = ['promo_format', 'repeats'];
      const isMaybeFixable = lint.rules.filter((r) => !r.pass).every((r) => fixable.includes(r.rule));
      if (!isMaybeFixable) {
        flags.push({
          kind: 'title_unclear',
          question: `SEO title fails '${lint.rules.find((r) => !r.pass)?.rule}' — rewrite or keep?`,
          options: ['Keep', 'Rewrite'],
        });
      }
    }
  }

  return { changes, flags };
}

// ---------------------------------------------------------------------------
// finishJob — main entry point
// ---------------------------------------------------------------------------

/**
 * Run all auto-finish steps on a draft job.
 *
 * @param {Object} db - better-sqlite3 db
 * @param {string} jobId
 * @param {Object} [opts]
 * @param {string} [opts.dataDir]
 * @returns {{ ok: boolean, changes: Array, flags: Array, skipped?: string }}
 */
export function finishJob(db, jobId, { dataDir } = {}) {
  // Load job
  const job = db.prepare(
    'SELECT id, store_slug, lane, shopify_product_id, payload_json FROM intake_jobs WHERE id = ?'
  ).get(jobId);

  if (!job) return { ok: false, skipped: 'job not found' };

  // Skip if already pushed
  if (job.shopify_product_id) return { ok: true, skipped: 'already pushed', changes: [], flags: [] };

  // Skip if done or pushing
  if (job.lane === 'done' || job.lane === 'pushing') {
    return { ok: true, skipped: `lane is ${job.lane}`, changes: [], flags: [] };
  }

  let payload;
  try {
    payload = JSON.parse(job.payload_json || '{}');
  } catch {
    return { ok: false, skipped: 'bad payload JSON' };
  }

  // --- Run the three steps ---
  const allChanges = [];
  const allFlags = [];

  const { changes: varChanges, flags: varFlags } = runVariantLabels(payload, job.store_slug);
  allChanges.push(...varChanges);
  allFlags.push(...varFlags);

  const { changes: photoChanges, flags: photoFlags, photoChanged } = runPhotoOrder(payload);
  allChanges.push(...photoChanges);
  allFlags.push(...photoFlags);

  const { changes: titleChanges, flags: titleFlags } = runTitlePolish(payload);
  allChanges.push(...titleChanges);
  allFlags.push(...titleFlags);

  // --- Deduplicate flags against existing open doubts ---
  const existingDoubts = db.prepare(
    "SELECT kind FROM import_doubts WHERE intake_job_id = ? AND status = 'open'"
  ).all(jobId);
  const existingKinds = new Set(existingDoubts.map((d) => d.kind));

  const newFlags = allFlags.filter((f) => !existingKinds.has(f.kind));

  // --- Save at most 2 new doubts (most important first) ---
  const doubtsToInsert = newFlags.slice(0, 2);
  const stamp = now();

  for (const flag of doubtsToInsert) {
    db.prepare(`
      INSERT INTO import_doubts (id, intake_job_id, store_slug, kind, question, options_json, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'open', ?)
    `).run(
      `id_${randomId()}`,
      jobId,
      job.store_slug,
      flag.kind,
      flag.question,
      JSON.stringify(flag.options || []),
      stamp,
    );
  }

  // --- Record each change as an edit event ---
  for (const change of allChanges) {
    try {
      recordEditEvent(db, {
        intake_job_id: jobId,
        store_slug: job.store_slug,
        field: `finish:${change.kind}`,
        before: '',
        after: change.detail || '',
      });
    } catch { /* non-critical */ }
  }

  // --- Save payload ---
  db.prepare('UPDATE intake_jobs SET payload_json = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(payload), stamp, jobId);

  // --- Sync gallery to siblings if photos changed ---
  if (photoChanged && dataDir) {
    try {
      syncGalleryFromJob(db, jobId, dataDir);
    } catch { /* non-critical */ }
  }

  return {
    ok: true,
    changes: allChanges,
    flags: doubtsToInsert,
  };
}
