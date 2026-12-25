/**
 * Import jobs for the same product (one per store) share one image result, so the files on
 * disk can be named by more than one job. Two rules keep every store's images working:
 *
 *  1. adoptPipelineFiles: a job copies the shared pipeline files into its OWN folder.
 *  2. liveReferences / unreferencedTokens: nothing is deleted while another live job
 *     still points at it (a pushed job cleans up only what nobody else uses).
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { dataDirectory } from '../media.js';
import { linkOrCopyFile } from './fileWrite.js';

const PIPELINE_URL = /\/m\/pipeline\/([^/"\\?#]+)\//g;
const PIPELINE_FILE = /pipeline-images[\\/]+([^\\/"]+)[\\/]+([^\\/"?#]+)/g;
const PIPELINE_URL_FILE = /\/m\/pipeline\/([^/"\\?#]+)\/([^/"\\?#]+)/g;
const MEDIA_TOKEN = /\/m\/([a-f0-9]{16,64})(?![a-f0-9])/gi;

function safeId(jobId) {
  return path.basename(String(jobId || ''));
}

function pipelineRoot(dataDir) {
  return path.resolve(dataDir || dataDirectory(), 'pipeline-images');
}

/** Folder + file names and /m/ tokens named anywhere in raw payload JSON text. */
export function referencesInText(text) {
  const files = new Map(); // job dir -> Set(file names)
  const tokens = new Set();
  const add = (dir, name) => {
    if (!dir || !name) return;
    if (!files.has(dir)) files.set(dir, new Set());
    files.get(dir).add(name);
  };
  const raw = String(text || '');
  for (const m of raw.matchAll(PIPELINE_FILE)) add(m[1], m[2]);
  for (const m of raw.matchAll(PIPELINE_URL_FILE)) add(m[1], m[2]);
  for (const m of raw.matchAll(MEDIA_TOKEN)) tokens.add(m[1].toLowerCase());
  return { files, tokens };
}

/**
 * What other live jobs still use from this job's folder, and which of `tokens` they use.
 * @returns {{ files: Set<string>, tokens: Set<string> }}
 */
export function liveReferences(db, jobId, tokens = []) {
  const files = new Set();
  const usedTokens = new Set();
  const id = String(jobId || '');
  const wanted = [...new Set((tokens || []).map((t) => String(t).toLowerCase()).filter(Boolean))];
  const needles = [id, ...wanted].filter(Boolean);
  if (!needles.length) return { files, tokens: usedTokens };
  let rows = [];
  try {
    const where = needles.map(() => 'payload_json LIKE ?').join(' OR ');
    rows = db.prepare(`SELECT payload_json FROM intake_jobs WHERE id != ? AND (${where})`)
      .all(id, ...needles.map((n) => `%${n}%`));
  } catch { return { files, tokens: usedTokens }; }

  // Also scan source_galleries: a snapshot may still reference files from this job's
  // pipeline folder or /m/ tokens from its generated images.
  let galRows = [];
  try {
    const where2 = needles.map(() => 'gallery_json LIKE ?').join(' OR ');
    galRows = db.prepare(`SELECT gallery_json FROM source_galleries WHERE (${where2})`)
      .all(...needles.map((n) => `%${n}%`));
  } catch { /* table may not exist in very old DBs */ }

  // Also scan import_groups: generated_images_json and images_json may reference tokens
  // that have not yet been copied per-job (e.g. the second store's job hasn't processed yet).
  let groupRows = [];
  try {
    const where3 = needles.map(() => '(images_json LIKE ? OR generated_images_json LIKE ?)').join(' OR ');
    const params = needles.flatMap((n) => [`%${n}%`, `%${n}%`]);
    groupRows = db.prepare(`SELECT images_json, generated_images_json FROM import_groups WHERE (${where3})`)
      .all(...params);
  } catch { /* table may not exist */ }

  const allTexts = [
    ...rows.map((r) => r.payload_json),
    ...galRows.map((r) => r.gallery_json),
    ...groupRows.flatMap((r) => [r.images_json, r.generated_images_json].filter(Boolean)),
  ];
  for (const text of allTexts) {
    const refs = referencesInText(text);
    for (const name of refs.files.get(safeId(id)) || []) files.add(name);
    for (const token of refs.tokens) if (wanted.includes(token)) usedTokens.add(token);
  }
  return { files, tokens: usedTokens };
}

/** Tokens nobody else uses, safe to delete. */
export function unreferencedTokens(db, jobId, tokens = []) {
  const { tokens: used } = liveReferences(db, jobId, tokens);
  return (tokens || []).filter((t) => t && !used.has(String(t).toLowerCase()));
}

/**
 * Remove a job's pipeline folder, except files another live job still uses.
 * Returns the names kept.
 */
export function removePipelineFolder(db, jobId, dataDir) {
  const root = pipelineRoot(dataDir);
  const dir = path.resolve(root, safeId(jobId));
  if (!dir.startsWith(root + path.sep) || !fs.existsSync(dir)) return [];
  const { files: keep } = liveReferences(db, jobId);
  if (!keep.size) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    return [];
  }
  const kept = [];
  for (const name of fs.readdirSync(dir)) {
    if (keep.has(name)) { kept.push(name); continue; }
    try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); } catch { /* ignore */ }
  }
  return kept;
}

/**
 * After a job is deleted, folders of OTHER (already finished) jobs that it was borrowing
 * from can go too, once nobody uses them. Folders of jobs that still exist are left alone.
 */
export function sweepBorrowedFolders(db, jobId, payloadText, dataDir) {
  const { files } = referencesInText(payloadText);
  for (const dirId of files.keys()) {
    if (dirId === safeId(jobId)) continue;
    let owner = null;
    try { owner = db.prepare('SELECT id FROM intake_jobs WHERE id = ?').get(dirId); } catch { owner = null; }
    if (owner) continue;
    removePipelineFolder(db, dirId, dataDir);
  }
}

function foreignDirOf(file, jobId, root) {
  if (!file) return '';
  const resolved = path.resolve(String(file));
  const parent = path.dirname(resolved);
  if (path.dirname(parent) !== root) return '';
  const dir = path.basename(parent);
  return dir && dir !== safeId(jobId) ? dir : '';
}

function fileForPipelineUrl(url, root) {
  const m = String(url || '').split('?')[0].match(/\/m\/pipeline\/([^/]+)\/([^/]+)$/);
  if (!m) return '';
  const file = path.join(root, m[1], m[2]);
  return file.startsWith(root + path.sep) ? file : '';
}

/**
 * Give this job its own copy of any pipeline files that live in another job's folder, and
 * point the paths at the copy. Returns a new pipeline object (the shared one is untouched).
 * A file that cannot be copied keeps its old path; the desk falls back to the supplier URL.
 */
export function adoptPipelineFiles(payload, pipeline, jobId, dataDir) {
  if (!pipeline || !jobId) return pipeline;
  const root = pipelineRoot(dataDir);
  const ownDir = path.join(root, safeId(jobId));
  const own = JSON.parse(JSON.stringify(pipeline));
  const rewritten = new Set();
  const failed = new Set();

  for (const list of ['gallery', 'dropped', 'supplier_tray']) {
    for (const img of own[list] || []) {
      const fromFile = img.file && fs.existsSync(img.file) ? img.file : '';
      const source = fromFile || fileForPipelineUrl(img.pipeline_url, root) || fileForPipelineUrl(img.url, root);
      const foreign = foreignDirOf(source || img.file, jobId, root)
        || (() => { const m = String(img.pipeline_url || '').match(/\/m\/pipeline\/([^/]+)\//); return m && m[1] !== safeId(jobId) ? m[1] : ''; })();
      if (!foreign) continue;
      if (!source || !fs.existsSync(source)) { failed.add(foreign); continue; }
      try {
        fs.mkdirSync(ownDir, { recursive: true });
        const dest = path.join(ownDir, path.basename(source));
        // Always overwrite: a later crop writes the same filename on the origin job,
        // and the sibling must receive the new cropped bytes, not the first uncropped copy.
        linkOrCopyFile(source, dest);
        if (img.file) img.file = dest;
        rewritten.add(foreign);
      } catch { failed.add(foreign); }
    }
  }
  for (const dir of failed) rewritten.delete(dir);
  if (!rewritten.size) return own;

  let text = JSON.stringify(own);
  for (const foreign of rewritten) {
    text = text.split(`/m/pipeline/${foreign}/`).join(`/m/pipeline/${safeId(jobId)}/`);
  }
  const next = JSON.parse(text);
  if (payload) {
    for (const key of ['shopifyOptions', 'variantCombinations', 'generated_images']) {
      if (!payload[key]) continue;
      let json = JSON.stringify(payload[key]);
      for (const foreign of rewritten) json = json.split(`/m/pipeline/${foreign}/`).join(`/m/pipeline/${safeId(jobId)}/`);
      payload[key] = JSON.parse(json);
    }
  }
  return next;
}

/**
 * Give each job its own copy of its AI-generated images so deleting one job
 * never breaks another. Copies `data/media/<token>.jpg` to a new unique token
 * and rewrites all references in-place on the payload.
 *
 * Also copies the cropped version if it exists in another job's pipeline folder.
 *
 * Safe to call multiple times: entries that already reference a fresh token
 * (i.e. NOT referenced by any other job's payload) are left alone.
 *
 * @param {object} payload  — mutated in-place
 * @param {string} jobId
 * @param {string} [dataDir]
 */
export function adoptGeneratedImages(payload, jobId, dataDir) {
  if (!payload || !jobId) return;
  const generated = Array.isArray(payload.generated_images) ? payload.generated_images : [];
  if (!generated.length) return;

  const dir = dataDir || dataDirectory();
  const mediaRoot = path.resolve(dir, 'media');
  const pipeRoot = pipelineRoot(dir);
  const ownId = safeId(jobId);
  const ownPipeDir = path.join(pipeRoot, ownId);

  // old bare URL → new bare URL (media tokens and pipeline crop files alike)
  const rewriteMap = new Map();
  const tokenOf = (u) => String(u || '').split('?')[0].match(/\/m\/([a-f0-9]{20,64})$/i)?.[1] || '';

  // Copy a media token to a fresh one (once per old token). Returns new bare URL, or '' if the file is gone.
  const ownToken = (oldUrl, token) => {
    if (rewriteMap.has(oldUrl)) return rewriteMap.get(oldUrl);
    const srcFile = path.join(mediaRoot, `${token}.jpg`);
    if (!fs.existsSync(srcFile)) return '';
    const newToken = randomBytes(18).toString('hex');
    try {
      linkOrCopyFile(srcFile, path.join(mediaRoot, `${newToken}.jpg`));
      rewriteMap.set(oldUrl, `/m/${newToken}`);
      return `/m/${newToken}`;
    } catch { return ''; } // leave as-is; the original token still resolves
  };

  for (const entry of generated) {
    // (a) own the source token (bare url and/or source_url)
    for (const field of ['url', 'source_url']) {
      const oldUrl = String(entry[field] || '').split('?')[0];
      const token = tokenOf(oldUrl);
      if (!token) continue;
      const fresh = ownToken(oldUrl, token);
      if (fresh) {
        entry[field] = fresh;
        if (entry.id === token) entry.id = fresh.replace(/^\/m\//, '');
      } else if (field === 'url' && !fs.existsSync(path.join(mediaRoot, `${token}.jpg`))) {
        entry.missing = true; // file is gone — the UI offers Regenerate
      }
    }

    // (b) own the crop file living in another job's pipeline folder
    const pipeRef = [entry.pipeline_url, entry.url]
      .map((u) => String(u || '').match(/^(\/m\/pipeline\/([^/?#]+)\/([^/?#]+))(\?[^#]*)?$/))
      .find((m) => m && m[2] !== ownId);
    if (!pipeRef) continue;
    const [, oldBare, srcDir, file, query = ''] = pipeRef;
    const srcPath = path.join(pipeRoot, srcDir, file);
    let newBare = rewriteMap.get(oldBare) || '';
    if (!newBare && srcPath.startsWith(pipeRoot + path.sep) && fs.existsSync(srcPath)) {
      try {
        fs.mkdirSync(ownPipeDir, { recursive: true });
        linkOrCopyFile(srcPath, path.join(ownPipeDir, file)); // always replace
        newBare = `/m/pipeline/${ownId}/${file}`;
        rewriteMap.set(oldBare, newBare);
      } catch { /* fall through to (c) */ }
    }
    if (newBare) {
      if (entry.url && String(entry.url).split('?')[0] === oldBare) entry.url = newBare + query;
      if (entry.pipeline_url && String(entry.pipeline_url).split('?')[0] === oldBare) entry.pipeline_url = newBare + query;
      if (entry.file) entry.file = path.join(ownPipeDir, file);
    } else {
      // (c) crop file unavailable — fall back to the uncropped original, never dangle
      const back = resetToOriginal(entry, mediaRoot);
      if (back) rewriteMap.set(oldBare, back);
      else entry.missing = true;
    }
  }

  if (!rewriteMap.size) return;
  payload.generated_images = generated;
  rewriteThumbRefs(payload, rewriteMap);
}

/** Point a cropped AI entry back at its uncropped original. Returns the original URL or ''. */
function resetToOriginal(entry, mediaRoot) {
  const token = String(entry.source_url || '').split('?')[0].match(/\/m\/([a-f0-9]{20,64})$/i)?.[1];
  if (!token || !fs.existsSync(path.join(mediaRoot, `${token}.jpg`))) return '';
  entry.url = entry.source_url;
  for (const k of ['pipeline_url', 'file', 'filename', 'crop_box', 'crop_rev']) delete entry[k];
  delete entry.missing;
  return String(entry.source_url).split('?')[0];
}

/** Rewrite option thumbs, variantImages and colour_thumbs whose bare URL is in the map. */
function rewriteThumbRefs(payload, rewriteMap) {
  const swap = (v) => rewriteMap.get(String(v || '').split('?')[0]);
  for (const opt of payload.shopifyOptions || []) {
    for (const val of opt.values || []) {
      const n = val && val.imageUrl && swap(val.imageUrl);
      if (n) val.imageUrl = n;
    }
  }
  const variantImages = payload.image_pipeline?.variantImages;
  if (variantImages && typeof variantImages === 'object') {
    for (const [k, v] of Object.entries(variantImages)) {
      const n = swap(v);
      if (n) variantImages[k] = n;
    }
  }
  for (const thumb of payload.colour_thumbs || []) {
    const n = thumb && thumb.imageUrl && swap(thumb.imageUrl);
    if (n) thumb.imageUrl = n;
  }
}

/**
 * Repair AI entries that point at a missing crop file, or whose crop file is shared by
 * entries with different source tokens (the old shared `img-crop.jpg` collision). Such
 * entries go back to the uncropped original (or `missing` if even that is gone).
 * Mutates payload; returns true if anything changed.
 */
export function healGeneratedImages(payload, jobId, dataDir) {
  const generated = Array.isArray(payload?.generated_images) ? payload.generated_images : [];
  if (!generated.length) return false;
  const dir = dataDir || dataDirectory();
  const mediaRoot = path.resolve(dir, 'media');
  const pipeRoot = pipelineRoot(dir);
  const refOf = (e) => [e.pipeline_url, e.url]
    .map((u) => String(u || '').split('?')[0].match(/^\/m\/pipeline\/([^/]+)\/([^/]+)$/))
    .find(Boolean);
  const tokenOf = (e) => String(e.source_url || '').split('?')[0].match(/\/m\/([a-f0-9]{20,64})$/i)?.[1] || '';

  const tokensByFile = new Map();
  for (const e of generated) {
    const m = refOf(e);
    if (!m) continue;
    const key = `${m[1]}/${m[2]}`;
    if (!tokensByFile.has(key)) tokensByFile.set(key, new Set());
    tokensByFile.get(key).add(tokenOf(e));
  }

  const map = new Map();
  let changed = false;
  for (const e of generated) {
    const m = refOf(e);
    if (!m) continue;
    const file = path.join(pipeRoot, m[1], m[2]);
    const absent = !file.startsWith(pipeRoot + path.sep) || !fs.existsSync(file);
    const collides = tokensByFile.get(`${m[1]}/${m[2]}`).size > 1;
    if (!absent && !collides) continue;
    const oldBare = `/m/pipeline/${m[1]}/${m[2]}`;
    const back = resetToOriginal(e, mediaRoot);
    if (back) map.set(oldBare, back); else e.missing = true;
    changed = true;
  }
  if (map.size) rewriteThumbRefs(payload, map);
  return changed;
}

export const _test = { referencesInText, PIPELINE_URL };
