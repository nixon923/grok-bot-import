// R101: the ONE Refresh control, shared by Command Center and Attribution.
// Pages only read saved rows; this button is the only on-demand path to
// Composio / Google Ads / Shopify / Meta. It refreshes every store once
// (today + yesterday) and shares a 60 s cooldown across both pages.
import { useEffect, useState } from 'react';
import { api } from './api.js';
import { timeAgo } from './ads/format.js';
import { Icon } from './ui.jsx';

const COOL_KEY = 'metrics.refresh.until';
/** Fired on window after any refresh finishes; every metrics page and the bell reload on it. */
export const METRICS_REFRESHED = 'moar:metrics-refreshed';
const COOLDOWN_MS = 60_000;
const listeners = new Set();
let busy = false;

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
  writeUntil(Date.now() + COOLDOWN_MS);
  try {
    const res = await api('/api/metrics/refresh?wait=1', { method: 'POST', body: {} });
    if (res?.status === 'cooldown') writeUntil(Date.now() + (res.retry_after_sec || 60) * 1000);
    return res;
  } finally {
    busy = false;
    for (const fn of listeners) fn();
    announce();
  }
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
  const cooling = left > 0;

  const run = async () => {
    if (busy || cooling) return;
    try {
      await refreshAllMetrics();
      onDone?.();
    } catch (e) {
      onError?.(`Refresh failed: ${e.message || e}`);
    }
  };

  const label = busy ? 'Refreshing all stores…' : cooling ? `Refresh in ${left}s` : 'Refresh all stores';
  const synced = syncedAt ? `Synced ${timeAgo(syncedAt) || 'just now'}` : 'Not synced yet';
  return (
    <div className="cc-refresh">
      <span className="cc-refresh-when" title={syncedAt ? new Date(syncedAt).toLocaleString() : undefined}>{synced}</span>
      <button type="button" className="cc-refresh-btn" onClick={run} disabled={busy || cooling} aria-busy={busy} title="Pull today and yesterday for every store. Pages otherwise update once a day, early morning Vancouver time.">
        <span className={busy ? 'ux-spin' : ''}><Icon name="refresh" /></span>
        <span>{label}</span>
      </button>
    </div>
  );
}
