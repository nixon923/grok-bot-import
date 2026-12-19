import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';

const CHANNELS = ['google', 'meta', 'tiktok', 'microsoft', 'pinterest', 'snapchat', 'reddit', 'x', 'linkedin', 'email', 'organic', 'direct', 'shop_app', 'other'];
const CH_LABELS = {
  google: 'Google', meta: 'Meta', email: 'Email', organic: 'Organic', direct: 'Direct', shop_app: 'Shop App', other: 'Other',
  tiktok: 'TikTok', microsoft: 'Microsoft', pinterest: 'Pinterest', snapchat: 'Snapchat', reddit: 'Reddit', x: 'X', linkedin: 'LinkedIn',
};

const UTM_TEMPLATES = {
  google: 'utm_source=google&utm_medium=cpc&utm_campaign={campaignid}&utm_id={campaignid}&utm_content={creative}&utm_term={keyword}&gadid={adgroupid}&gnet={network}&gdev={device}',
  meta: 'utm_source=facebook&utm_medium=paid&utm_campaign={{campaign.id}}&utm_id={{campaign.id}}&utm_content={{ad.id}}&utm_term={{adset.id}}&fb_placement={{placement}}&fb_site={{site_source_name}}',
  email: 'utm_source=klaviyo&utm_medium=email&utm_campaign=<flow-or-campaign>',
  tiktok: 'utm_source=tiktok&utm_medium=paid&utm_campaign=__CAMPAIGN_ID__&utm_id=__CAMPAIGN_ID__&utm_content=__CID__&utm_term=__AID__',
};

function CopyBtn({ text }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="btn btn-sm"
      style={{ fontSize: 10, padding: '1px 6px' }}
      onClick={() => { navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); }}
    >
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

export function AttributionSection({ store }) {
  const [model, setModel] = useState('last_paid_click');
  const [days, setDays] = useState(7);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [backfilling, setBackfilling] = useState(false);
  const [backfillResult, setBackfillResult] = useState(null);
  const [config, setConfig] = useState(null);
  const [savingConfig, setSavingConfig] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    api(`/api/tracking/attribution/${store}?days=${days}`)
      .then((d) => { setData(d); setError(''); })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, [store, days]);

  const loadConfig = useCallback(() => {
    api(`/api/tracking/config/${store}`)
      .then((d) => setConfig(d.config))
      .catch(() => {});
  }, [store]);

  useEffect(() => { load(); loadConfig(); }, [load, loadConfig]);

  const channels = data?.channels?.[model] || {};
  const roas = data?.channels?.roas?.[model] || {};

  return (
    <div>
      {error && <div style={{ color: '#f85149', marginBottom: 10, fontSize: 12 }}>{error}</div>}

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 16, flexWrap: 'wrap' }}>
        {['last_click', 'last_paid_click'].map((m) => (
          <button
            key={m}
            className={model === m ? 'btn btn-sm active' : 'btn btn-sm'}
            onClick={() => setModel(m)}
            style={{ fontSize: 12 }}
          >
            {m === 'last_click' ? 'Last click' : `Last paid click (${config?.attribution_window_days || 7}d)`}
          </button>
        ))}
        <select
          value={days}
          onChange={(e) => setDays(Number(e.target.value))}
          className="form-control form-control-sm"
          style={{ width: 70, fontSize: 12 }}
        >
          {[1, 3, 7, 14, 30].map((d) => <option key={d} value={d}>{d}d</option>)}
        </select>
        <button className="btn btn-sm" onClick={load} disabled={loading} style={{ fontSize: 12 }}>
          {loading ? '…' : 'Refresh'}
        </button>
      </div>

      {/* Channel table */}
      <table style={{ width: '100%', fontSize: 12, borderCollapse: 'collapse', marginBottom: 16 }}>
        <thead>
          <tr style={{ borderBottom: '1px solid #30363d', color: '#8b949e' }}>
            <th style={{ textAlign: 'left', padding: '4px 6px' }}>Channel</th>
            <th style={{ textAlign: 'right', padding: '4px 6px' }}>Orders</th>
            <th style={{ textAlign: 'right', padding: '4px 6px' }}>Revenue</th>
            <th style={{ textAlign: 'right', padding: '4px 6px' }}>New</th>
            <th style={{ textAlign: 'right', padding: '4px 6px' }}>Returning</th>
            <th style={{ textAlign: 'right', padding: '4px 6px' }}>ROAS</th>
          </tr>
        </thead>
        <tbody>
          {CHANNELS.map((ch) => {
            const c = channels[ch] || { orders: 0, revenue: 0, new: 0, returning: 0 };
            const r = ch === 'google' ? roas.google_server_roas : ch === 'meta' ? roas.meta_server_roas : null;
            if (c.orders === 0 && ch !== 'google' && ch !== 'meta') return null;
            return (
              <tr key={ch} style={{ borderBottom: '1px solid #21262d' }}>
                <td style={{ padding: '4px 6px', fontWeight: ch === 'google' || ch === 'meta' ? 600 : 400 }}>{CH_LABELS[ch]}</td>
                <td style={{ textAlign: 'right', padding: '4px 6px' }}>{c.orders}</td>
                <td style={{ textAlign: 'right', padding: '4px 6px' }}>{c.revenue.toFixed(2)}</td>
                <td style={{ textAlign: 'right', padding: '4px 6px' }}>{c.new}</td>
                <td style={{ textAlign: 'right', padding: '4px 6px' }}>{c.returning}</td>
                <td style={{ textAlign: 'right', padding: '4px 6px', color: r ? '#e6edf3' : '#484f58' }}>{r != null ? r.toFixed(2) : '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {/* Recovered count */}
      {data?.recovered > 0 && (
        <div style={{ fontSize: 12, color: '#3fb950', marginBottom: 12 }}>
          {data.recovered} orders recovered by returning-customer credit ({days}d)
        </div>
      )}

      {/* Settings */}
      <div style={{ padding: '10px 0', borderTop: '1px solid #21262d', marginBottom: 12 }}>
        <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>Settings</div>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', fontSize: 12 }}>
          <label style={{ color: '#8b949e' }}>Window (days)</label>
          <input
            type="number" min="1" max="30"
            value={config?.attribution_window_days || 7}
            onChange={(e) => setConfig(c => ({ ...c, attribution_window_days: parseInt(e.target.value) || 7 }))}
            className="form-control form-control-sm"
            style={{ width: 60, fontSize: 12 }}
          />
          <label style={{ color: '#8b949e' }}>Google upload scope</label>
          <select
            value={config?.google_upload_scope || 'any_google_click'}
            onChange={(e) => setConfig(c => ({ ...c, google_upload_scope: e.target.value }))}
            className="form-control form-control-sm"
            style={{ width: 150, fontSize: 12 }}
          >
            <option value="any_google_click">Any Google click</option>
            <option value="attributed_only">Attributed only</option>
          </select>
          <button
            className="btn btn-sm"
            disabled={savingConfig}
            onClick={async () => {
              setSavingConfig(true);
              try {
                await api(`/api/tracking/config/${store}`, {
                  method: 'PUT',
                  body: {
                    attribution_window_days: config?.attribution_window_days || 7,
                    google_upload_scope: config?.google_upload_scope || 'any_google_click',
                  },
                });
                loadConfig();
              } catch (err) { setError(err.message); }
              setSavingConfig(false);
            }}
            style={{ fontSize: 12 }}
          >
            {savingConfig ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>

      {/* Attribution backfill */}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 16 }}>
        <button
          className="btn btn-sm"
          onClick={async () => {
            setBackfilling(true); setBackfillResult(null);
            try {
              const r = await api(`/api/tracking/attribution/backfill/${store}`, {
                method: 'POST', body: { days: 30 },
              });
              setBackfillResult(r);
              load();
            } catch (err) { setBackfillResult({ error: err.message }); }
            setBackfilling(false);
          }}
          disabled={backfilling}
          style={{ fontSize: 12 }}
        >
          {backfilling ? 'Running…' : 'Attribution backfill (30d)'}
        </button>
        {backfillResult && (
          <span style={{ fontSize: 11, color: backfillResult.error ? '#f85149' : '#e6edf3' }}>
            {backfillResult.error || `${backfillResult.attributed} attributed of ${backfillResult.total}`}
          </span>
        )}
      </div>

      {/* Top campaigns */}
      {data?.top_campaigns?.length > 0 && (
        <div style={{ marginBottom: 16 }}>
          <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>Top campaigns</div>
          <div style={{ fontSize: 11 }}>
            {data.top_campaigns.slice(0, 10).map((c, i) => (
              <div key={i} style={{ padding: '3px 0', borderBottom: '1px solid #21262d', display: 'flex', gap: 10 }}>
                <span style={{ color: '#8b949e' }}>{c.channel}</span>
                <span>{c.utm_campaign || '(none)'}</span>
                <span>{c.orders} orders</span>
                <span>{(c.revenue || 0).toFixed(2)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Recent orders */}
      {data?.orders?.length > 0 && (
        <div style={{ marginBottom: 16 }}>
          <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>Recent orders</div>
          <div style={{ fontSize: 11, maxHeight: 300, overflow: 'auto' }}>
            {data.orders.map((o, i) => (
              <div key={i} style={{ padding: '3px 0', borderBottom: '1px solid #21262d', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <span>{o.order_name}</span>
                <span style={{ color: '#8b949e' }}>{o.last_click_channel}</span>
                <span style={{ color: '#58a6ff' }}>{o.last_paid_channel}</span>
                <span>{o.currency} {(o.value || 0).toFixed(2)}</span>
                {o.is_returning ? <span style={{ color: '#d29922', fontSize: 10 }}>returning</span> : null}
                {o.rule && <span style={{ color: '#6e7681', fontSize: 10 }}>{o.rule}</span>}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* UTM templates */}
      <div style={{ padding: '10px 0', borderTop: '1px solid #21262d' }}>
        <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>UTM templates</div>
        {Object.entries(UTM_TEMPLATES).map(([key, val]) => (
          <div key={key} style={{ marginBottom: 8 }}>
            <div style={{ fontSize: 11, color: '#8b949e', marginBottom: 2 }}>
              {key === 'google' ? 'Google Ads (Final URL suffix)' : key === 'meta' ? 'Meta Ads (URL parameters)' : key === 'tiktok' ? 'TikTok Ads (URL parameters)' : 'Email / Klaviyo'}
              <CopyBtn text={val} />
            </div>
            <code style={{ fontSize: 10, color: '#e6edf3', background: '#161b22', padding: '2px 6px', borderRadius: 3, wordBreak: 'break-all', display: 'block' }}>
              {val}
            </code>
          </div>
        ))}
        <div style={{ fontSize: 10, color: '#6e7681', marginTop: 4 }}>
          IDs are used on purpose. Names change and break joins; the app maps IDs to names from the ad APIs.
        </div>
      </div>
    </div>
  );
}
