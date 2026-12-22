import { useEffect, useState } from 'react';
import { api } from '../api.js';

// R108: the one card a person needs. Plain words, four numbers, what to fix.
// "Copy AI brief" gives Claude / Grok every number in one text block.
const STATE = {
  live: { label: 'Sending', color: '#3fb950' },
  test: { label: 'Test only', color: '#e3b341' },
  stopped: { label: 'Stopped', color: '#f85149' },
  off: { label: 'Off', color: '#8b949e' },
};

function Pill({ state }) {
  const s = STATE[state] || STATE.off;
  return <span style={{ color: s.color, fontWeight: 600 }}>● {s.label}</span>;
}

function Num({ label, value, sub }) {
  return (
    <div style={{ minWidth: 0 }}>
      <div style={{ fontSize: 11, color: '#8b949e' }}>{label}</div>
      <div style={{ fontSize: 17, fontWeight: 600, color: '#e6edf3' }}>{value}</div>
      {sub && <div style={{ fontSize: 10, color: '#6e7681' }}>{sub}</div>}
    </div>
  );
}

export function TrackingSummary({ store, refreshKey = 0 }) {
  const [s, setS] = useState(null);
  const [copied, setCopied] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    api(`/api/tracking/summary/${encodeURIComponent(store)}?days=7`)
      .then((b) => { if (alive) setS(b); })
      .catch(() => { if (alive) setS(null); });
    return () => { alive = false; };
  }, [store, refreshKey]);

  if (!s) return null;
  const g = s.google;
  const m = s.meta;
  const c = s.composio;
  const copy = () => {
    navigator.clipboard?.writeText(s.brief).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => {});
  };
  const callsColor = c.projected > c.budget ? '#f85149' : c.pct > 70 ? '#e3b341' : '#8b949e';

  return (
    <div style={{ background: '#161b22', border: '1px solid #30363d', borderRadius: 8, padding: '14px 16px', marginBottom: 16 }}>
      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center', fontSize: 13, marginBottom: 12 }}>
        <span>Google <Pill state={g.state} /></span>
        <span>Meta <Pill state={m.state} /></span>
        <span style={{ marginLeft: 'auto', fontSize: 11, color: callsColor }} title={`Composio calls this month by source: ${JSON.stringify(c.by_source)}`}>
          Composio {c.used.toLocaleString()} / {c.budget.toLocaleString()} this month
        </span>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 12, marginBottom: 10 }}>
        <Num label="Orders (7 days)" value={g.orders} />
        <Num label="Sent to Google" value={`${g.sent_pct}%`} sub={`${g.sent} of ${g.orders}`} />
        <Num label="Matched to a Google click" value={`${g.click_match_pct}%`} sub="the rest go by email / phone" />
        <Num label="Sent to Meta" value={`${m.sent_pct}%`} sub={`${m.sent} of ${m.orders}`} />
      </div>

      {s.fixes.length > 0 ? (
        <div style={{ fontSize: 12, color: '#e3b341', display: 'grid', gap: 3 }}>
          {s.fixes.map((f) => <div key={f}>• {f}</div>)}
        </div>
      ) : (
        <div style={{ fontSize: 12, color: '#3fb950' }}>All good. Every order is being sent.</div>
      )}

      <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
        <button className="btn btn-sm" onClick={() => setOpen((v) => !v)} style={{ fontSize: 11 }}>
          {open ? 'Hide detail' : 'Detail'}
        </button>
        <button className="btn btn-sm" onClick={copy} style={{ fontSize: 11 }} title="Copy every number as text for Claude or Grok">
          {copied ? 'Copied' : 'Copy AI brief'}
        </button>
      </div>

      {open && (
        <div style={{ marginTop: 10, fontSize: 12, color: '#8b949e', display: 'grid', gap: 4 }}>
          <div>Google: {g.sent_with_click} with an ad click · {g.sent_email_phone_only} by email / phone only · {g.sent_not_matched} Google could not match to an ad</div>
          <div>Email or phone on {g.with_email_or_phone_pct}% · products on {g.with_products_pct}% · Merchant Center {g.merchant_center ? 'linked' : 'not linked'}</div>
          {g.not_sent.length > 0 && <div>Not sent yet: {g.not_sent.map((x) => `${x.n} ${x.why.toLowerCase()}`).join(' · ')}</div>}
          {g.top_errors.length > 0 && <div style={{ color: '#ff7b72' }}>Google said: {g.top_errors.map((e) => `${e.n}× ${e.error}`).join(' | ')}</div>}
          <div>UK shoppers with no cookie answer: Google sends everything · Meta {m.uk_no_answer === 'hold' ? 'holds them' : 'sends them'}</div>
          <div>Last sent to Google: {g.last_sent ? new Date(g.last_sent).toLocaleString() : 'never'} · Composio projected {c.projected.toLocaleString()} this month</div>
          <pre style={{ whiteSpace: 'pre-wrap', fontSize: 11, background: '#0d1117', padding: 8, borderRadius: 6, margin: '6px 0 0', color: '#8b949e' }}>{s.brief}</pre>
        </div>
      )}
    </div>
  );
}
