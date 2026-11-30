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
import { dataDirectory } from '../media.js';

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

  const allTexts = [
    ...rows.map((r) => r.payload_json),
    ...galRows.map((r) => r.gallery_json),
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
        fs.copyFileSync(source, dest);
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

export const _test = { referencesInText, PIPELINE_URL };
