// R101: the ONE Refresh control, shared by Command Center, Attribution, P&L and Performance.
// Pages only read saved rows; this button is the only on-demand path to
// Composio / Google Ads / Shopify / Meta. It refreshes every store at once, side by side
// (today + yesterday: Shopify orders, Google, Meta, the P&L ledger, payouts, FX and
// product Performance when a day is missing) and shares a 60 s cooldown across pages.
import { useEffect, useState } from 'react';
import { api } from './api.js';
import { timeAgo } from './ads/format.js';
import { Icon } from './ui.jsx';
import './metrics.css';

const COOL_KEY = 'metrics.refresh.until';
/** Fired on window after any refresh finishes; every metrics page and the bell reload on it. */
export const METRICS_REFRESHED = 'moar:metrics-refreshed';
const COOLDOWN_MS = 60_000;
const POLL_MS = 2_000;
const POLL_MAX_MS = 180_000;
const listeners = new Set();
let busy = false;
let busySince = 0;
let doneAt = 0;

export const REFRESH_SCOPE = 'Shopify orders · Google Ads · Meta · P&L ledger · payouts · FX · Performance';
const TIP = `Pulls today and yesterday for every store at once: ${REFRESH_SCOPE}. Pages also update by themselves early each morning (Vancouver).`;

function readUntil() {
  try { return Number(localStorage.getItem(COOL_KEY)) || 0; } catch { return 0; }
}
function writeUntil(ms) {
  try { localStorage.setItem(COOL_KEY, String(ms)); } catch { /* ignore */ }
  for (const fn of listeners) fn();
}

function announce() {
  try { window.dispatchEvent(new Event(METRICS_REFRESHED)); } catch { /* ignore */ }
}

/**
 * The one refresh path. Pulls every store (60 s shared cooldown); while cooling down
 * it only re-reads saved rows. Always announces, so every open page reloads.
 */
export async function refreshAllMetrics() {
  if (busy || readUntil() > Date.now()) { announce(); return { status: 'reloaded' }; }
  busy = true;
  busySince = Date.now();
  writeUntil(Date.now() + COOLDOWN_MS);
  try {
    // Start it, then poll: a phone that sleeps or a dropped connection during the
    // ~30 s pull never loses the result (the server keeps going either way).
    // The server also accepts '/api/metrics/refresh?wait=1' (one long request) for scripts.
    const res = await api('/api/metrics/refresh', { method: 'POST', body: {} });
    if (res?.status === 'cooldown') {
      writeUntil(Date.now() + (res.retry_after_sec || 60) * 1000);
      return res;
    }
    const until = Date.now() + POLL_MAX_MS;
    let misses = 0;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      let st;
      try { st = await api('/api/metrics/refresh-status'); misses = 0; } catch (e) {
        if (++misses >= 10) throw e; // ~20 s with no answer at all
        continue;
      }
      const job = st?.refresh;
      if (!job || job.id !== res.refresh_id || !job.running) {
        if (job?.status === 'error') throw new Error(job.error || 'Refresh failed');
        break;
      }
    }
    doneAt = Date.now();
    return res;
  } finally {
    busy = false;
    for (const fn of listeners) fn();
    announce();
  }
}

/** Fresh (< 2 h) · aging (< 6 h) · stale · never — the dot beside "Synced …". */
function freshness(syncedAt) {
  if (!syncedAt) return 'never';
  const age = Date.now() - Date.parse(syncedAt);
  if (!Number.isFinite(age)) return 'never';
  return age < 2 * 3600_000 ? 'fresh' : age < 6 * 3600_000 ? 'aging' : 'stale';
}

export function RefreshButton({ syncedAt, onDone, onError }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const bump = () => setTick((n) => n + 1);
    listeners.add(bump);
    const iv = setInterval(bump, 1000);
    // DB-only: picks up a cooldown started in another tab or by the server.
    api('/api/metrics/refresh-status').then((s) => {
      if (s?.retry_after_sec > 0) writeUntil(Math.max(readUntil(), Date.now() + s.retry_after_sec * 1000));
    }).catch(() => {});
    return () => { listeners.delete(bump); clearInterval(iv); };
  }, []);

  const until = readUntil();
  const left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
  const cooling = left > 0 && !busy;
  const justDone = !busy && doneAt && Date.now() - doneAt < 4000;

  const run = async () => {
    if (busy || cooling) return;
    try {
      await refreshAllMetrics();
      onDone?.();
    } catch (e) {
      onError?.(`Refresh failed: ${e.message || e}`);
    }
  };

  const secs = busy ? Math.max(0, Math.round((Date.now() - busySince) / 1000)) : 0;
  const label = busy ? `Refreshing${secs ? ` ${secs}s` : '…'}` : justDone ? 'Up to date' : cooling ? `Wait ${left}s` : 'Refresh';
  const synced = syncedAt ? `Synced ${timeAgo(syncedAt) || 'just now'}` : 'Not synced yet';
  const fresh = freshness(syncedAt);
  return (
    <div className="rf" title={TIP}>
      <span className={`rf-when rf-${fresh}`} title={syncedAt ? new Date(syncedAt).toLocaleString() : undefined}>
        <i aria-hidden="true" />{synced}
      </span>
      <button
        type="button"
        className={`rf-btn${busy ? ' busy' : ''}${justDone ? ' done' : ''}`}
        onClick={run}
        disabled={busy || cooling}
        aria-busy={busy}
        aria-label={busy ? 'Refreshing all stores' : 'Refresh all stores'}
        title={TIP}
      >
        <span className={busy ? 'ux-spin' : ''}><Icon name={justDone ? 'check' : 'refresh'} size={14} /></span>
        <span>{label}</span>
      </button>
    </div>
  );
}
