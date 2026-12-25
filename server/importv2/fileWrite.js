/**
 * Image files shared by the stores of one import group are hard links (one copy on disk).
 * Two rules keep them safe:
 *
 *  - linkOrCopyFile: give a job its own name for a file. Never writes through an existing
 *    name, so it cannot change a file another job also names.
 *  - writeFileReplacing: every edit (crop, re-crop, tray add) writes a temp file and renames
 *    it over the job's own name. The rename swaps only that name; a sibling store keeps its
 *    own copy of the old bytes.
 *
 * Deleting a job's file removes only that job's name: the bytes stay while any other job
 * still names them, so pushing one store never takes the photos away from another.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export function writeFileReplacing(filePath, data) {
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function sameFile(a, b) {
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    return sa.ino === sb.ino && sa.dev === sb.dev;
  } catch { return false; }
}

/** Hard-link src to dest (replacing what dest named); copy when links are not possible. */
export function linkOrCopyFile(src, dest) {
  if (path.resolve(src) === path.resolve(dest) || sameFile(src, dest)) return 'same';
  const tmp = path.join(path.dirname(dest), `.${path.basename(dest)}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.linkSync(src, tmp);
    fs.renameSync(tmp, dest);
    return 'link';
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
  // A different disk or no link support: a real copy, still written by replace.
  fs.copyFileSync(src, tmp);
  try {
    fs.renameSync(tmp, dest);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
  return 'copy';
}
