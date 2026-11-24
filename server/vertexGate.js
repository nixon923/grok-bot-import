// Shared gate for Vertex / Gemini calls: at most N in flight (default 2)
// and up to 3 tries with backoff on 429, 503, and RESOURCE_EXHAUSTED.

let active = 0;
const waiting = [];

export function vertexConcurrency() {
  const n = Number(process.env.VERTEX_CONCURRENCY);
  return Number.isFinite(n) && n >= 1 ? Math.min(8, Math.round(n)) : 2;
}

function backoffMs(attempt) {
  const base = Number(process.env.VERTEX_BACKOFF_MS);
  const unit = Number.isFinite(base) && base >= 0 ? base : 1500;
  return unit * 2 ** attempt + Math.floor(Math.random() * unit * 0.25);
}

export function isRetryableModelError(error) {
  const text = String(error?.message || error || '');
  return /\b(404|429|503)\b|RESOURCE_EXHAUSTED|UNAVAILABLE|overloaded|not found/i.test(text);
}

async function acquire() {
  if (active < vertexConcurrency()) {
    active += 1;
    return;
  }
  await new Promise((resolve) => waiting.push(resolve));
  active += 1;
}

function release() {
  active -= 1;
  const next = waiting.shift();
  if (next) next();
}

export function vertexGateStats() {
  return { active, waiting: waiting.length, limit: vertexConcurrency() };
}

export async function withVertexGate(run, { tries = 3, sleep } = {}) {
  const wait = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let lastError;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    await acquire();
    try {
      return await run(attempt);
    } catch (error) {
      lastError = error;
      if (!isRetryableModelError(error) || attempt === tries - 1) throw error;
    } finally {
      release();
    }
    await wait(backoffMs(attempt));
  }
  throw lastError;
}
