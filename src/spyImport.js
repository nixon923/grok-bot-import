// R96: honest bulk import helpers for Spy (chunking, per-product outcome, toast text).

export const IMPORT_CHUNK = 50; // POST /api/spy/import accepts at most 50 items per request

export function chunkItems(items, size = IMPORT_CHUNK) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// A product counts as imported only if at least one of its store results succeeded.
export function importOutcome(items, results = []) {
  const ok = [];
  const failed = {};
  for (const item of items) {
    const id = item.spy_product_id;
    const mine = results.filter((row) => Number(row.spy_product_id) === Number(id));
    if (mine.some((row) => !row.error)) ok.push(id);
    else failed[id] = mine.find((row) => row.error)?.error || 'Import failed';
  }
  return { ok, failed };
}

// Counts products, not product × store rows.
export function importToast(okCount, failCount, storeNames = []) {
  const parts = [];
  if (okCount) parts.push(`${okCount} imported${storeNames.length ? ` to ${storeNames.join(', ')}` : ''}`);
  if (failCount) parts.push(`${failCount} failed`);
  return parts.join(' · ');
}

// Runs items in ordered batches of ≤ 50; onProgress(done, total) before each batch.
export async function importInChunks(items, send, onProgress) {
  const ok = [];
  const failed = {};
  let done = 0;
  for (const batch of chunkItems(items)) {
    onProgress?.(done + batch.length, items.length);
    try {
      const data = await send(batch);
      const outcome = importOutcome(batch, data?.results || []);
      ok.push(...outcome.ok);
      Object.assign(failed, outcome.failed);
    } catch (error) {
      for (const item of batch) failed[item.spy_product_id] = error?.message || 'Import failed';
    }
    done += batch.length;
  }
  return { ok, failed };
}

// Tags of the first selected card (grid order) copied to the selected cards only.
export function copyTagsToSelected(products, picked, tagsOf) {
  const selected = products.filter((product) => picked.has(product.id));
  if (!selected.length) return null;
  const tags = [...(tagsOf(selected[0].id) || [])];
  return { tags, ids: selected.slice(1).map((product) => product.id) };
}
