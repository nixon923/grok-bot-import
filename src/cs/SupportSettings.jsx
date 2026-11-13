import { useEffect, useState } from 'react';
import { api } from '../api.js';

const FIELDS = [
  ['signature', 'Signature', 'text'],
  ['support_email', 'Support email', 'text'],
  ['return_address', 'Return address', 'textarea'],
  ['refund_policy_url', 'Refund policy URL', 'text'],
  ['ships_from_statement', 'Ships-from statement', 'textarea'],
  ['delay_code', 'Delay code', 'text'],
  ['delay_code_pct', 'Delay code %', 'number'],
  ['ladder_first_pct', 'First offer %', 'number'],
  ['ladder_label_pct', 'Label-request offer %', 'number'],
  ['cancel_window_hours', 'Cancel window (hours)', 'number'],
  ['return_window_days', 'Return window (days)', 'number'],
  ['delay_comp_threshold_days', 'Delay threshold (days)', 'number'],
  ['vip_order_value', 'VIP order value', 'number'],
  ['qa_sample_rate', 'QA sample rate (0–1)', 'number'],
  ['jurisdiction', 'Jurisdiction', 'text'],
  ['currency', 'Currency', 'text'],
  ['ai_disclosure_mode', 'AI disclosure (on_ask / footer / off)', 'text'],
  ['tone_profile', 'Tone', 'text'],
];

export function SupportSettings() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  function flash(message) {
    setToast(message);
    setTimeout(() => setToast(''), 3500);
  }

  function load() {
    return api('/api/cs/stores').then(setData).catch((err) => setError(err.message || 'Could not load support settings.'));
  }

  useEffect(() => { load(); }, []);

  if (error) return <p className="spy2-error" role="alert">{error}</p>;
  if (!data) return <p className="spy2-empty">Loading…</p>;

  return (
    <div className="cs-settings">
      {data.mock ? <p className="ads-sample cs-mock">Sample mail mode — nothing real connects or sends.</p> : null}
      {data.stores.map((store) => (
        <StoreCard
          key={store.store_slug}
          store={store}
          gmailClientSet={data.gmail_client_set}
          onSaved={() => { load(); flash('Saved'); }}
          onError={(message) => flash(message)}
        />
      ))}
      {toast ? <div className="spy2-toast">{toast}</div> : null}
    </div>
  );
}

function StoreCard({ store, gmailClientSet, onSaved, onError }) {
  const [form, setForm] = useState(() => Object.fromEntries(FIELDS.map(([key]) => [key, store[key] ?? ''])));
  const [enabled, setEnabled] = useState(Boolean(store.enabled));
  const [saving, setSaving] = useState(false);

  const set = (key) => (event) => setForm((old) => ({ ...old, [key]: event.target.value }));

  async function save() {
    setSaving(true);
    try {
      const body = { ...form, enabled };
      for (const [key, , type] of FIELDS) {
        if (type === 'number') body[key] = Number(form[key]);
      }
      await api(`/api/cs/stores/${store.store_slug}`, { method: 'PUT', body });
      onSaved();
    } catch (err) {
      onError(err.message || 'Save failed');
    } finally {
      setSaving(false);
    }
  }

  async function pickName() {
    setSaving(true);
    try {
      const body = await api(`/api/cs/stores/${store.store_slug}/pick-name`, { method: 'POST', body: {} });
      setForm((old) => ({ ...old, signature: body.store.signature }));
      onSaved();
    } catch (err) {
      onError(err.message || 'Could not pick a name');
    } finally {
      setSaving(false);
    }
  }

  async function connectGmail() {
    try {
      const body = await api(`/api/cs/gmail/start?store=${store.store_slug}`);
      window.location.href = body.url;
    } catch (err) {
      onError(err.message || 'Gmail OAuth is not configured');
    }
  }

  return (
    <section className="cs-store">
      <header className="cs-store-head">
        <div>
          <h2>{store.store_slug === 'adler-bay' ? 'Adler Bay' : 'Adler House'}</h2>
          <p className="cs-dim">
            Agent <b>{store.agent_name}</b>
            <button type="button" className="ads-clear cs-pick" onClick={pickName} disabled={saving}>Pick a new name</button>
          </p>
        </div>
        <label className="cs-kill">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          Enabled
        </label>
      </header>

      <p className="cs-gmail">
        Gmail:{' '}
        {store.gmail?.connected
          ? <b className="good">{store.gmail.email || 'connected'}</b>
          : <span className="cs-dim">not connected</span>}
        {store.gmail?.last_error ? <span className="cs-risk"> · {store.gmail.last_error}</span> : null}
        <button type="button" className="spy2-text" onClick={connectGmail} disabled={!gmailClientSet}>
          {store.gmail?.connected ? 'Reconnect' : 'Connect Gmail'}
        </button>
        {!gmailClientSet ? <span className="cs-dim"> set GMAIL_OAUTH_CLIENT_ID first</span> : null}
      </p>

      <div className="cs-grid">
        {FIELDS.map(([key, label, type]) => (
          <label key={key} className={`cs-field ${type === 'textarea' ? 'cs-field-wide' : ''}`}>
            <span>{label}</span>
            {type === 'textarea'
              ? <textarea rows={2} value={form[key]} onChange={set(key)} />
              : <input type={type} step={key === 'qa_sample_rate' ? '0.05' : undefined} value={form[key]} onChange={set(key)} />}
          </label>
        ))}
      </div>

      <div className="cs-actions">
        <button type="button" className="spy2-primary" disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save'}</button>
      </div>
    </section>
  );
}
