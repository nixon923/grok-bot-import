// R97: Tracking health — attributed share, how orders were matched, install coverage,
// consent losses, Shopify capture, Meta-reported vs server, and the post-purchase survey.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';

const LEVEL_COLOR = { error: '#f85149', warn: '#d29922', info: '#8b949e' };
const RULE_LABELS = {
  click_id: 'Ad click ID', utm: 'UTM', referrer: 'Referrer', identity_paid_click: 'Returning customer',
  direct: 'No signal', shop_app: 'Shop app / POS', unknown: 'Unknown',
};
const CH_LABELS = {
  google: 'Google', meta: 'Meta', tiktok: 'TikTok', microsoft: 'Microsoft', pinterest: 'Pinterest', snapchat: 'Snapchat',
  reddit: 'Reddit', x: 'X', linkedin: 'LinkedIn', email: 'Email', organic: 'Organic', direct: 'Direct', shop_app: 'Shop App',
  other: 'Other', influencer: 'Influencer', word_of_mouth: 'Word of mouth', returning: 'Returning',
};

const fmtPct = (v) => (v == null ? '—' : `${v}%`);

function Tile({ label, value, sub, color }) {
  return (
    <div style={{ background: '#161b22', border: '1px solid #21262d', borderRadius: 6, padding: '8px 12px', minWidth: 110, flex: '1 1 110px' }}>
      <div style={{ fontSize: 10, color: '#8b949e', marginBottom: 2 }}>{label}</div>
      <div style={{ fontWeight: 600, fontSize: 16, color: color || '#e6edf3' }}>{value}</div>
      {sub && <div style={{ fontSize: 10, color: '#6e7681', marginTop: 2 }}>{sub}</div>}
    </div>
  );
}

function Bar({ items }) {
  const total = items.reduce((a, b) => a + b.n, 0) || 1;
  return (
    <div>
      {items.map((it) => (
        <div key={it.key} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, marginBottom: 4 }}>
          <div style={{ width: 120, color: '#c9d1d9' }}>{it.label}</div>
          <div style={{ flex: 1, background: '#21262d', borderRadius: 2, height: 6 }}>
            <div style={{ width: `${(it.n / total) * 100}%`, background: it.color || '#58a6ff', height: 6, borderRadius: 2 }} />
          </div>
          <div style={{ width: 70, textAlign: 'right', color: '#8b949e' }}>{it.n} · {Math.round((it.n / total) * 100)}%</div>
        </div>
      ))}
    </div>
  );
}

function SurveyCard({ store }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const load = useCallback(() => {
    api(`/api/tracking/survey/${store}?days=30`).then((d) => { setData(d); setError(''); }).catch((e) => setError(e.message));
  }, [store]);
  useEffect(() => { load(); }, [load]);
  async function toggle() {
    setSaving(true);
    try { await api(`/api/tracking/survey/${store}`, { method: 'PUT', body: { enabled: !data.enabled } }); load(); }
    catch (e) { setError(e.message); }
    finally { setSaving(false); }
  }
  if (error) return <div style={{ color: '#f85149', fontSize: 12 }}>{error}</div>;
  if (!data) return null;
  const r = data.report || {};
  const answers = (data.options || []).map((o) => ({ key: o.id, label: o.label, n: r.answers?.[o.id] || 0 })).filter((a) => a.n > 0);
  return (
    <div style={{ borderTop: '1px solid #21262d', paddingTop: 12, marginTop: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
        <div style={{ fontSize: 13, fontWeight: 600, flex: 1 }}>Post-purchase survey</div>
        <button className={data.enabled ? 'btn btn-sm active' : 'btn btn-sm'} onClick={toggle} disabled={saving}>
          {data.enabled ? 'On' : 'Off'}
        </button>
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
        <Tile label="Answered (30d)" value={r.answered ?? 0} sub={`${fmtPct(r.response_rate_pct)} of orders`} />
        <Tile label="Recovered" value={r.recovered ?? 0} sub="direct / organic given a source" />
        <Tile label="Agrees with tracking" value={fmtPct(r.agreement_pct)} sub="paid orders" />
      </div>
      {answers.length > 0 && <Bar items={answers} />}
      <div style={{ fontSize: 11, color: '#8b949e', margin: '10px 0 4px', display: 'flex', alignItems: 'center', gap: 8 }}>
        Shopify → Settings → Notifications → Order confirmation → paste near the bottom:
        <button
          className="btn btn-sm" style={{ fontSize: 10, padding: '1px 6px' }}
          onClick={() => { navigator.clipboard.writeText(data.liquid); setCopied(true); setTimeout(() => setCopied(false), 1500); }}
        >{copied ? 'Copied' : 'Copy'}</button>
      </div>
      <pre style={{ fontSize: 10, background: '#161b22', padding: 8, borderRadius: 4, overflowX: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: 0 }}>
        {data.liquid}
      </pre>
      <div style={{ fontSize: 10, color: '#6e7681', marginTop: 4 }}>
        The link is signed per order. Turn the survey on first, then place a test order to check the link opens.
      </div>
    </div>
  );
}

// R100: what happened to each order's Google upload, with the reason.
const GROUPS = [
  ['uploaded', 'Uploaded', '#3fb950'], ['queued', 'Queued', undefined], ['held_unanswered', 'Held: not answered', '#d29922'],
  ['held_declined', 'Held: declined', '#8b949e'], ['no_click_id', 'No click id', '#6e7681'], ['rejected', 'Rejected', '#f85149'],
];
function UploadsCard({ uploads }) {
  const [filter, setFilter] = useState('');
  if (!uploads) return null;
  const c = uploads.counts;
  const shown = (uploads.orders || []).filter((o) => !filter || o.group === filter);
  return (
    <div style={{ marginBottom: 16 }}>
      <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>Google uploads · last {uploads.days}d</div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
        {GROUPS.map(([k, label, color]) => (
          <button key={k} onClick={() => setFilter(filter === k ? '' : k)} style={{ all: 'unset', cursor: 'pointer', flex: '1 1 110px' }}>
            <Tile label={label} value={c[k] || 0} color={c[k] ? color : undefined}
              sub={k === 'uploaded' && (c.click_only || c.hashed_only)
                ? [c.hashed_only ? `${c.hashed_only} hashed-only` : '', c.click_only ? `${c.click_only} click only` : ''].filter(Boolean).join(' · ')
                : (filter === k ? 'showing' : '')} />
          </button>
        ))}
      </div>
      {shown.length > 0 && (
        <div style={{ maxHeight: 260, overflowY: 'auto', fontSize: 12 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <tbody>
              {shown.slice(0, 200).map((o) => (
                <tr key={`${o.order_id}-${o.order_name}`} style={{ borderTop: '1px solid #21262d' }}>
                  <td style={{ padding: '3px 6px', whiteSpace: 'nowrap' }}>{o.order_name}</td>
                  <td style={{ padding: '3px 6px', color: '#8b949e', whiteSpace: 'nowrap' }}>{o.order_date}</td>
                  <td style={{ padding: '3px 6px', whiteSpace: 'nowrap' }}>{o.value} {o.currency}</td>
                  <td style={{ padding: '3px 6px' }}>{o.label}</td>
                  <td style={{ padding: '3px 6px', color: '#6e7681' }}>{o.consent_decision || ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function HealthSection({ store }) {
  const [days, setDays] = useState(7);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const load = useCallback(() => {
    setLoading(true);
    api(`/api/tracking/diagnostics/${store}?days=${days}`)
      .then((d) => { setData(d); setError(''); })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [store, days]);
  useEffect(() => { load(); }, [load]);

  const s = data?.orders_summary;
  const channelItems = s ? Object.entries(s.by_channel).sort((a, b) => b[1].orders - a[1].orders)
    .map(([ch, v]) => ({ key: ch, label: CH_LABELS[ch] || ch, n: v.orders, color: ch === 'direct' ? '#6e7681' : undefined })) : [];
  const ruleItems = s ? Object.entries(s.by_rule).sort((a, b) => b[1] - a[1])
    .map(([rule, n]) => ({ key: rule, label: RULE_LABELS[rule] || rule, n, color: rule === 'direct' ? '#6e7681' : '#3fb950' })) : [];
  const m = data?.meta_check;

  return (
    <div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 14 }}>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} className="form-control form-control-sm" style={{ width: 70, fontSize: 12 }}>
          {[1, 7, 14, 30, 90].map((d) => <option key={d} value={d}>{d}d</option>)}
        </select>
        <button className="btn btn-sm" onClick={load} disabled={loading} style={{ fontSize: 12 }}>{loading ? '…' : 'Refresh'}</button>
      </div>
      {error && <div style={{ color: '#f85149', fontSize: 12, marginBottom: 10 }}>{error}</div>}

      {data && (
        <>
          {data.alerts.length > 0 && (
            <div style={{ marginBottom: 14 }}>
              {data.alerts.map((a) => (
                <div key={a.code} style={{ fontSize: 12, color: LEVEL_COLOR[a.level] || '#8b949e', marginBottom: 4 }}>
                  {a.level === 'error' ? '●' : a.level === 'warn' ? '▲' : '·'} {a.message}
                </div>
              ))}
            </div>
          )}

          <UploadsCard uploads={data.uploads} />

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 16 }}>
            <Tile label="Orders" value={s.orders} />
            <Tile label="Attributed" value={fmtPct(s.attributed_pct)} sub={`${fmtPct(data.attributed_with_survey_pct)} with survey`}
              color={s.attributed_pct >= 80 ? '#3fb950' : s.attributed_pct >= 65 ? '#d29922' : s.orders ? '#f85149' : undefined} />
            <Tile label="Paid ads" value={fmtPct(s.paid.share_pct)} sub={`${s.paid.orders} orders`} />
            <Tile label="No source" value={fmtPct(s.direct.share_pct)} sub={`${s.direct.orders} orders`} />
            <Tile label="Shopify capture" value={fmtPct(data.capture?.capture_pct)} sub={data.capture ? `${data.capture.tracker_orders}/${data.capture.shopify_orders}` : 'no recon yet'} />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 20, marginBottom: 16 }}>
            <div>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>Source (last paid click)</div>
              {channelItems.length ? <Bar items={channelItems} /> : <div style={{ fontSize: 12, color: '#6e7681' }}>No orders.</div>}
            </div>
            <div>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>Matched by</div>
              {ruleItems.length ? <Bar items={ruleItems} /> : <div style={{ fontSize: 12, color: '#6e7681' }}>No orders.</div>}
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
            <Tile label="Theme snippet" value={fmtPct(s.install.snippet_pct)} sub={`${s.install.measured} orders measured`}
              color={s.install.snippet_pct != null && s.install.snippet_pct < data.thresholds.snippet_pct ? '#f85149' : undefined} />
            <Tile label="Pixel" value={fmtPct(s.install.pixel_pct)}
              color={s.install.pixel_pct != null && s.install.pixel_pct < data.thresholds.pixel_pct ? '#f85149' : undefined} />
            <Tile label="Declined cookies" value={fmtPct(s.consent.denied_pct)} sub={`${s.consent.denied} orders`} />
            <Tile label="Banner not answered" value={fmtPct(s.consent.unanswered_pct)} sub={`${s.consent.unanswered || 0} orders`} />
            <Tile label="Opted out of sale" value={s.consent.sale_opted_out} sub="US / GPC" />
            {m && (
              <Tile label="Meta reported / server" value={m.reported_purchases == null ? '—' : `${m.reported_purchases} / ${m.server_orders}`}
                sub={m.gap_pct == null ? (m.note || 'server orders') : `${m.gap_pct > 0 ? '+' : ''}${m.gap_pct}% gap`} />
            )}
          </div>
          {s.install.measured < s.orders && (
            <div style={{ fontSize: 10, color: '#6e7681' }}>
              Snippet / pixel coverage counts orders attributed after this update ({s.install.measured} of {s.orders}).
            </div>
          )}
        </>
      )}

      <SurveyCard store={store} />
    </div>
  );
}
