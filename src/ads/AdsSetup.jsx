import { useState } from 'react';
import { api } from '../api.js';

const STORE_LABELS = { 'adler-house': 'Adler House', 'adler-bay': 'Adler Bay' };

// Ads settings sheet (spec §9.4.8): account fields, setup checklist, sync buttons.
// The Composio key itself lives only in env; the sheet just says whether it's set.
export function AdsSetup({ store, info, account, syncing, onSync, onSaved }) {
  const [form, setForm] = useState({
    customer_id: account?.customer_id || '',
    composio_connected_account_id: account?.composio_connected_account_id || '',
    composio_googleads_account: account?.composio_googleads_account || '',
    composio_user_id: account?.composio_user_id || '',
    login_customer_id: account?.login_customer_id || '',
    exclude_label_index: account?.exclude_label_index ?? 4,
    exclude_label_value: account?.exclude_label_value || 'exclude',
    roas_red_below: account?.roas_red_below ?? 1.5,
    roas_green_from: account?.roas_green_from ?? 3,
    enabled: account ? Boolean(account.enabled) : true,
  });
  const [busy, setBusy] = useState('');
  const [checks, setChecks] = useState(null);
  const [error, setError] = useState('');
  const [detectedIds, setDetectedIds] = useState(null);

  const field = (key) => (event) => setForm((old) => ({ ...old, [key]: event.target.value }));

  async function save() {
    setBusy('save');
    setError('');
    try {
      await api(`/api/ads/accounts/${store}`, { method: 'PUT', body: { ...form, enabled: form.enabled } });
      onSaved?.();
    } catch (err) {
      setError(err.message || 'Could not save.');
    } finally {
      setBusy('');
    }
  }

  async function detectAccounts() {
    setBusy('detect');
    setError('');
    setDetectedIds(null);
    try {
      const body = await api(`/api/ads/detect-accounts/${store}`, {
        method: 'POST',
        body: { composio_googleads_account: form.composio_googleads_account },
      });
      setDetectedIds(body.customer_ids || []);
    } catch (err) {
      setError(err.message || 'Could not detect accounts.');
    } finally {
      setBusy('');
    }
  }

  async function runCheck() {
    setBusy('check');
    setError('');
    try {
      await api(`/api/ads/accounts/${store}`, { method: 'PUT', body: { ...form, enabled: form.enabled } });
      onSaved?.();
      const body = await api(`/api/ads/setup-check/${store}`, { method: 'POST', body: {} });
      setChecks(body.checks || []);
    } catch (err) {
      setError(err.message || 'Setup check failed.');
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="ads-setup">
      <p className="sheet2-note">
        Composio key on server: <b>{info?.composio_key_set ? 'set' : 'not set'}</b>
        {info?.mock ? ' · sample data (mock)' : ''}
      </p>

      <div className="ads-setup-grid">
        <label className="sheet2-label">Customer ID
          <input type="text" inputMode="numeric" placeholder="5957841942" value={form.customer_id} onChange={field('customer_id')} />
          <button
            type="button" className="ghost" style={{ marginTop: 6, fontSize: 11 }}
            disabled={Boolean(busy)} onClick={detectAccounts}
          >
            {busy === 'detect' ? 'Detecting…' : 'Detect accounts'}
          </button>
          {detectedIds !== null && (
            detectedIds.length ? (
              <div style={{ marginTop: 4, display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                {detectedIds.map((id) => (
                  <button
                    key={id}
                    type="button"
                    className="ghost"
                    style={{ fontSize: 11, padding: '1px 7px' }}
                    onClick={() => setForm((old) => ({ ...old, customer_id: id }))}
                  >
                    {id}
                  </button>
                ))}
              </div>
            ) : (
              <div style={{ fontSize: 11, color: '#8b949e', marginTop: 4 }}>No accessible accounts found.</div>
            )
          )}
        </label>
        <label className="sheet2-label">Composio connected account
          <input type="text" placeholder="ca_…" value={form.composio_connected_account_id} onChange={field('composio_connected_account_id')} />
        </label>
        <label className="sheet2-label">Google Ads Composio account
          <select value={form.composio_googleads_account} onChange={field('composio_googleads_account')}>
            <option value="">Default (env)</option>
            <option value="googleads_coft-refall">googleads_coft-refall</option>
            <option value="googleads_chest-damped">googleads_chest-damped</option>
          </select>
        </label>
        <label className="sheet2-label">Composio user ID (optional)
          <input type="text" value={form.composio_user_id} onChange={field('composio_user_id')} />
        </label>
        <label className="sheet2-label">Manager (MCC) ID (optional)
          <input type="text" inputMode="numeric" value={form.login_customer_id} onChange={field('login_customer_id')} />
        </label>
        <label className="sheet2-label">Exclude label index (0–4)
          <input type="number" min="0" max="4" value={form.exclude_label_index} onChange={field('exclude_label_index')} />
        </label>
        <label className="sheet2-label">Exclude label value
          <input type="text" value={form.exclude_label_value} onChange={field('exclude_label_value')} />
        </label>
        <label className="sheet2-label">ROAS red below
          <input type="number" step="0.1" value={form.roas_red_below} onChange={field('roas_red_below')} />
        </label>
        <label className="sheet2-label">ROAS green from
          <input type="number" step="0.1" value={form.roas_green_from} onChange={field('roas_green_from')} />
        </label>
      </div>

      {error ? <p className="spy2-error" role="alert">{error}</p> : null}

      {checks ? (
        <ul className="ads-checklist">
          {checks.map((check) => (
            <li key={check.id} className={check.state}>
              <span className="ads-check-dot" aria-hidden="true" />
              <span className="ads-check-label">{check.label}</span>
              <span className="ads-check-detail">{check.detail}</span>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="sheet2-actions">
        <button type="button" className="ghost" disabled={Boolean(busy)} onClick={save}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
        <button type="button" className="spy2-primary" disabled={Boolean(busy)} onClick={runCheck}>
          {busy === 'check' ? 'Checking…' : 'Run setup check'}
        </button>
      </div>
      <div className="sheet2-actions">
        <button type="button" className="ghost" disabled={syncing} onClick={() => onSync?.({})}>{syncing ? 'Syncing…' : 'Sync now'}</button>
        <button type="button" className="ghost" disabled={syncing} onClick={() => onSync?.({ backfill: true })}>Backfill 30 days</button>
      </div>
    </div>
  );
}
