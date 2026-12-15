import { useCallback, useEffect, useState } from 'react';
import { ComposioAccountSelect } from '../ComposioAccountSelect.jsx';
import { api } from '../api.js';

// R85: compact per-store setup card. Works for any store; status comes from /api/tracking/setup/:slug.
const CHIP = { ok: '#3fb950', warn: '#d29922', off: '#6e7681' };

function Chip({ state, children }) {
  const color = CHIP[state] || CHIP.off;
  return (
    <span style={{ border: `1px solid ${color}`, color, borderRadius: 10, padding: '1px 8px', fontSize: 11, whiteSpace: 'nowrap' }}>
      {children}
    </span>
  );
}

function installState(s) {
  return s === 'installed' ? 'ok' : s === 'stale' ? 'warn' : 'off';
}

function ago(iso) {
  if (!iso) return 'never';
  const mins = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (mins < 60) return `${mins}m ago`;
  if (mins < 1440) return `${Math.round(mins / 60)}h ago`;
  return `${Math.round(mins / 1440)}d ago`;
}

export function SetupCard({ store, storeName, themeSnippet, pixelLoader, onSaved, showToast }) {
  const [setup, setSetup] = useState(null);
  const [fields, setFields] = useState({ ads_customer_id: '', conversion_action_id: '', composio_googleads_account: '', dataset_id: '' });
  const [busy, setBusy] = useState('');
  const [open, setOpen] = useState('');
  const [err, setErr] = useState('');

  const load = useCallback(() => {
    setErr('');
    Promise.all([
      api(`/api/tracking/setup/${store}`),
      api(`/api/tracking/config/${store}`).catch(() => null),
      api(`/api/tracking/meta-config/${store}`).catch(() => null),
    ]).then(([s, c, m]) => {
      setSetup(s);
      setFields({
        ads_customer_id: c?.config?.ads_customer_id || c?.ads_account?.customer_id || '',
        conversion_action_id: c?.config?.conversion_action_id || '',
        composio_googleads_account: c?.ads_account?.composio_googleads_account || '',
        dataset_id: m?.settings?.dataset_id || m?.config?.dataset_id || '',
      });
    }).catch((e) => setErr(e.message || 'Could not load setup.'));
  }, [store]);

  useEffect(() => { setSetup(null); load(); }, [load]);

  const set = (k) => (e) => setFields((f) => ({ ...f, [k]: e.target.value }));

  async function saveGoogle() {
    setBusy('google');
    try {
      await api(`/api/tracking/config/${store}`, {
        method: 'PUT',
        body: {
          ads_customer_id: fields.ads_customer_id,
          conversion_action_id: fields.conversion_action_id,
          composio_googleads_account: fields.composio_googleads_account,
        },
      });
      showToast?.('Saved');
      onSaved?.();
      load();
    } catch (e) { setErr(e.message || 'Save failed.'); }
    setBusy('');
  }

  async function saveMeta() {
    setBusy('meta');
    try {
      await api(`/api/tracking/meta-config/${store}`, { method: 'PUT', body: { dataset_id: fields.dataset_id } });
      showToast?.('Saved');
      load();
    } catch (e) { setErr(e.message || 'Save failed.'); }
    setBusy('');
  }

  async function registerWebhooks() {
    setBusy('hooks');
    try {
      const r = await api(`/api/tracking/webhooks/register/${store}`, {
        method: 'POST', body: { base_url: 'https://moarbrands.com' },
      });
      showToast?.(`Webhooks: ${r.registered?.length || 0} new, ${r.existing?.length || 0} existing${r.errors?.length ? `, ${r.errors.length} errors` : ''}`);
      load();
    } catch (e) { setErr(e.message || 'Webhook registration failed.'); }
    setBusy('');
  }

  const copy = (text, label) => navigator.clipboard?.writeText(text || '').then(() => showToast?.(`${label} copied`)).catch(() => {});

  if (!setup) {
    return <div style={{ fontSize: 12, color: '#8b949e', marginBottom: 16 }}>{err || 'Loading setup…'}</div>;
  }

  const g = setup.google_ads;
  const hooksOk = setup.webhooks.checked && setup.webhooks.missing.length === 0;
  const input = { fontSize: 12, padding: '3px 6px', width: '100%', boxSizing: 'border-box' };
  const field = { display: 'flex', flexDirection: 'column', gap: 2, fontSize: 11, color: '#8b949e', minWidth: 150, flex: 1 };

  return (
    <div style={{ background: '#0d1117', border: '1px solid #30363d', borderRadius: 8, padding: '12px 14px', marginBottom: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
        <b style={{ fontSize: 14 }}>Setup · {storeName}</b>
        <Chip state={setup.shopify_connected ? 'ok' : 'warn'}>Shopify {setup.shopify_connected ? 'connected' : 'not connected'}</Chip>
        <Chip state={hooksOk ? 'ok' : 'warn'}>
          Webhooks {setup.webhooks.checked ? `${setup.webhooks.registered.length}/${setup.webhooks.registered.length + setup.webhooks.missing.length}` : 'unchecked'}
        </Chip>
        <Chip state={g.customer_id_set && g.conversion_action_id_set && g.connection_set ? 'ok' : 'warn'}>Google Ads</Chip>
        <Chip state={setup.meta.dataset_id_set && setup.meta.token_set ? (setup.meta.live ? 'ok' : 'warn') : 'off'}>
          Meta {setup.meta.live ? 'live' : setup.meta.dataset_id_set ? 'test' : 'off'}
        </Chip>
        <Chip state={installState(setup.theme_snippet.status)}>Theme {setup.theme_snippet.status.replace('_', ' ')}</Chip>
        <Chip state={installState(setup.pixel.status)}>Pixel {setup.pixel.status.replace('_', ' ')}</Chip>
        <span style={{ fontSize: 11, color: '#8b949e' }}>
          last event {ago(setup.last_event_seen_at)} · last webhook {ago(setup.last_webhook_at)}
        </span>
      </div>

      {setup.not_configured && (
        <div style={{ background: '#272115', border: '1px solid #9e6a03', borderRadius: 6, padding: '6px 10px', marginBottom: 10, fontSize: 12, color: '#e3b341' }}>
          {setup.not_configured.replace(/^not_configured:\s*/, 'Not configured: ')}. Uploads are paused and orders stay queued.
        </div>
      )}
      {err && <div style={{ color: '#ff7b72', fontSize: 12, marginBottom: 8 }}>{err}</div>}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 8 }}>
        <label style={field}>Google Ads customer ID
          <input className="input" style={input} value={fields.ads_customer_id} onChange={set('ads_customer_id')} inputMode="numeric" placeholder="1234567890" />
        </label>
        <label style={field}>Conversion action ID
          <input className="input" style={input} value={fields.conversion_action_id} onChange={set('conversion_action_id')} placeholder="Purchase (Server) ID" />
        </label>
        <label style={field}>Composio Google Ads connection
          <ComposioAccountSelect className="input" style={input} value={fields.composio_googleads_account} onChange={(v) => setFields((f) => ({ ...f, composio_googleads_account: v }))} />
        </label>
        <button className="btn btn-sm" onClick={saveGoogle} disabled={busy === 'google'}>{busy === 'google' ? 'Saving…' : 'Save'}</button>
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 8 }}>
        <label style={field}>Meta dataset ID
          <input className="input" style={input} value={fields.dataset_id} onChange={set('dataset_id')} inputMode="numeric" placeholder="optional" />
        </label>
        <button className="btn btn-sm" onClick={saveMeta} disabled={busy === 'meta'}>Save</button>
        <button className="btn btn-sm" onClick={registerWebhooks} disabled={busy === 'hooks' || !setup.shopify_connected}>
          {busy === 'hooks' ? 'Registering…' : 'Register webhooks'}
        </button>
        <button className="btn btn-sm" onClick={() => copy(themeSnippet, 'Theme snippet')}>Copy theme snippet</button>
        <button className="btn btn-sm" onClick={() => copy(pixelLoader, 'Pixel code')}>Copy pixel code</button>
        <button className="btn btn-sm" onClick={() => setOpen(open ? '' : 'help')}>{open ? 'Hide steps' : 'How to paste'}</button>
      </div>

      {open && (
        <div style={{ fontSize: 12, color: '#8b949e', lineHeight: 1.6 }}>
          <div><b>Theme snippet:</b> Shopify admin → Online Store → Themes → Edit code → paste into <code>moar-click-capture.liquid</code> (snippets) and render it in <code>theme.liquid</code>.</div>
          <div><b>Pixel:</b> Settings → Customer events → Add custom pixel → paste the code → Save → Connect.</div>
        </div>
      )}
    </div>
  );
}
