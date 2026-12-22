import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';

const MODE = {
  live: { label: 'LIVE', bg: '#1f6feb' },
  validate: { label: 'VALIDATE', bg: '#9e6a03' },
  off: { label: 'OFF', bg: '#484f58' },
  kill_switch: { label: 'KILL SWITCH', bg: '#da3633' },
};
const WARN_TEXT = {
  recon_warn: 'Latest daily check has a warning',
  one_per_click: '"Purchase (Server)" counts One per click',
  rejected: 'Google rejected some orders',
  retrying: 'Some orders are retrying',
  not_live: 'Not live: uploads are validate-only',
  kill_switch: 'Kill switch is on',
  nothing_sent_48h: 'Nothing sent to Google in 48h although orders had a Google click',
};

// All-stores health strip. `refreshKey` changes to force a reload (e.g. after a re-send).
export function HealthStrip({ store, onSelect, refreshKey = 0, onHealth }) {
  const [data, setData] = useState(null);
  const load = useCallback(() => {
    api('/api/tracking/health?days=7').then((b) => { setData(b); onHealth?.(b); }).catch(() => setData(null));
  }, [onHealth]);
  useEffect(() => { load(); }, [load, store, refreshKey]);
  if (!data?.stores?.length) return null;
  return (
    <div style={{ marginBottom: 16 }}>
      <div style={{ color: '#8b949e', fontSize: 11, marginBottom: 4 }}>All stores · last {data.days} days</div>
      <div style={{ display: 'flex', gap: 8, overflowX: 'auto', paddingBottom: 4 }}>
        {data.stores.map((s) => {
          const m = MODE[s.mode] || MODE.off;
          const sel = s.slug === store;
          const warns = s.warnings || [];
          return (
            <button
              key={s.slug}
              onClick={() => onSelect(s.slug)}
              title={warns.length ? warns.map((w) => WARN_TEXT[w] || w).join('\n') : 'No warnings'}
              style={{
                flex: '0 0 auto', minWidth: 210, textAlign: 'left', cursor: 'pointer', color: '#e6edf3',
                background: sel ? '#161b22' : '#0d1117', border: `1px solid ${sel ? '#1f6feb' : '#30363d'}`,
                borderRadius: 6, padding: '8px 10px', fontSize: 12,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                <b style={{ fontSize: 13 }}>{s.name}</b>
                <span style={{ background: m.bg, color: '#fff', borderRadius: 3, padding: '0 5px', fontSize: 10, fontWeight: 700 }}>{m.label}</span>
                {warns.length > 0 && <span style={{ color: '#d29922', marginLeft: 'auto' }}>⚠ {warns.length}</span>}
              </div>
              <div style={{ color: '#8b949e' }}>
                Capture {s.capture_pct == null ? '—' : `${s.capture_pct}%`}
              </div>
              <div style={{ color: '#8b949e', fontVariantNumeric: 'tabular-nums' }}>
                <span style={{ color: '#3fb950' }}>{s.counts.accepted}</span> sent · {s.counts.queued} queued ·{' '}
                <span style={{ color: s.counts.retrying ? '#d29922' : undefined }}>{s.counts.retrying}</span> retrying ·{' '}
                <span style={{ color: s.counts.rejected ? '#f85149' : undefined }}>{s.counts.rejected}</span> rejected ·{' '}
                <span title="Held: declined / banner not answered">{s.counts.held_declined ?? s.counts.no_consent} declined · {s.counts.held_unanswered ?? 0} unanswered</span>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function OnePerClickBanner({ health, store }) {
  const s = health?.stores?.find((x) => x.slug === store);
  if (!s) return null;
  if (s.one_per_click?.state === 'unknown') {
    return <div style={{ color: '#8b949e', fontSize: 12, marginBottom: 12 }}>Counting not checked yet — run Phase 0 Discovery.</div>;
  }
  if (s.one_per_click?.state !== 'yes') return null;
  return (
    <div style={{ background: '#272115', border: '1px solid #9e6a03', borderRadius: 6, padding: '10px 14px', marginBottom: 16, fontSize: 13, color: '#e3b341' }}>
      <div>⚠ "Purchase (Server)" counts <b>One</b> per click. iPhone (gbraid/wbraid) orders are refused by Google and fall back to hashed email/phone.</div>
      <div style={{ marginTop: 6 }}>
        Fix: 1. Google Ads → Goals → Conversions → Summary → click <b>Purchase (Server)</b>. 2. <b>Edit settings</b> → <b>Count</b> → <b>Every</b>. 3. <b>Save</b>.
        Then press Run check on Phase 0 Discovery so this warning updates.
      </div>
    </div>
  );
}

// R100: a live store with Google-click orders that sent nothing to Google for 48 hours.
export function SilentStoreBanner({ health, store }) {
  const s = health?.stores?.find((x) => x.slug === store);
  if (!s?.silent) return null;
  return (
    <div style={{ background: '#160b0b', border: '1px solid #da3633', borderRadius: 6, padding: '10px 14px', marginBottom: 16, fontSize: 13, color: '#ff7b72' }}>
      ● {s.silent.message}{s.silent.held ? ' Check "UK orders without a cookie answer" and run Fix held orders on the Reconciliation tab.' : ' Check the queue log for errors.'}
    </div>
  );
}
