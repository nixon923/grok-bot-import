import { Fragment, useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { MetaCapiSection } from './MetaCapiSection.jsx';
import { AttributionSection } from './AttributionSection.jsx';
import { HealthSection } from './HealthSection.jsx';

import { SetupCard } from './SetupCard.jsx';
import { HealthStrip, OnePerClickBanner, SilentStoreBanner } from './HealthStrip.jsx';
import { ReconciliationPanel } from './ReconciliationPanel.jsx';
import { TrackingSummary } from './TrackingSummary.jsx';

const STORE_KEY = 'tracking.store';
function savedStore() {
  try { return window.localStorage.getItem(STORE_KEY) || ''; } catch { return ''; }
}


function StateTag({ state }) {
  const color = state === 'ok' ? '#3fb950' : state === 'warn' ? '#d29922' : '#f85149';
  return <span style={{ color, fontWeight: 600, marginRight: 6 }}>{state.toUpperCase()}</span>;
}

function StatusBadge({ status }) {
  const colors = {
    accepted: '#3fb950', validated: '#58a6ff', queued: '#8b949e',
    retrying: '#d29922', rejected: '#f85149', no_click_id: '#6e7681', expired: '#484f58',
  };
  return (
    <span style={{
      background: colors[status] || '#8b949e',
      color: '#0d1117', borderRadius: 3, padding: '1px 6px', fontSize: 11, fontWeight: 600,
    }}>
      {status}
    </span>
  );
}

function StepDot({ done, warn }) {
  if (done) return <span style={{ color: '#3fb950', fontSize: 16, lineHeight: 1 }}>✓</span>;
  if (warn) return <span style={{ color: '#d29922', fontSize: 16, lineHeight: 1 }}>⚠</span>;
  return <span style={{ color: '#484f58', fontSize: 16, lineHeight: 1 }}>○</span>;
}

function SetupRow({ done, warn, label, detail, action, last }) {
  return (
    <div style={{
      display: 'flex', alignItems: 'flex-start', gap: 10, padding: '10px 0',
      borderBottom: last ? 'none' : '1px solid #21262d', flexWrap: 'wrap',
    }}>
      <StepDot done={done} warn={warn} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontWeight: 500, fontSize: 13 }}>{label}</div>
        {detail && <div style={{ fontSize: 12, color: '#8b949e', marginTop: 2 }}>{detail}</div>}
        {action && <div style={{ marginTop: 6 }}>{action}</div>}
      </div>
    </div>
  );
}

function ToggleSwitch({ on, onClick, disabled, color }) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      style={{
        width: 36, height: 20, borderRadius: 10, border: 'none', cursor: disabled ? 'not-allowed' : 'pointer',
        background: on ? (color || '#238636') : '#30363d',
        flexShrink: 0, opacity: disabled ? 0.5 : 1,
      }}
    />
  );
}

export function TrackingPage() {
  const [store, setStoreState] = useState(() => savedStore() || 'adler-house');
  const [stores, setStores] = useState([]); // [{ slug, name }] from /api/stores
  const storeLabel = (slug) => stores.find((x) => x.slug === slug)?.name || slug;
  function setStore(slug) {
    setStoreState(slug);
    try { window.localStorage.setItem(STORE_KEY, slug); } catch { /* ignore */ }
  }
  useEffect(() => {
    api('/api/stores').then((body) => {
      const list = (body.stores || []).map((x) => ({ slug: x.slug, name: x.name }));
      setStores(list);
      setStoreState((cur) => {
        if (list.some((x) => x.slug === cur)) return cur;
        return (list.find((x) => x.slug === 'adler-house') || list[0])?.slug || cur;
      });
    }).catch(() => {});
  }, []);
  const [config, setConfig] = useState(null);
  const [pixelLoader, setPixelLoader] = useState('');
  const [adsAccount, setAdsAccount] = useState(null);
  const [configEdit, setConfigEdit] = useState({});
  const [saving, setSaving] = useState(false);
  const [discovery, setDiscovery] = useState(null);
  const [running, setRunning] = useState(false);
  const [stats, setStats] = useState(null);
  const [log, setLog] = useState([]);
  const [logTotal, setLogTotal] = useState(0);
  const [tab, setTab] = useState('health');
  // R108: setup + raw numbers fold away once a store is live; the summary card is enough.
  const [setupOpen, setSetupOpen] = useState(null);
  const [registerUrl, setRegisterUrl] = useState(() => {
    try { return window.location.origin; } catch { return ''; }
  });
  const [registerResult, setRegisterResult] = useState(null);
  const [webhookStatus, setWebhookStatus] = useState(null);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  // Create conversion action state
  const [createConfirm, setCreateConfirm] = useState('');
  const [creating, setCreating] = useState(false);
  const [createResult, setCreateResult] = useState(null);
  // Run queue state
  const [runningQueue, setRunningQueue] = useState(false);
  const [queueResult, setQueueResult] = useState(null);
  // Account detection state
  const [detectingAccounts, setDetectingAccounts] = useState(false);
  const [backfillDays, setBackfillDays] = useState(7);
  const [backfilling, setBackfilling] = useState(false);
  const [backfillResult, setBackfillResult] = useState(null);
  const [detectedAccounts, setDetectedAccounts] = useState(null);
  const [managerId, setManagerId] = useState('');
  // Conversion actions table toggle
  const [showAllActions, setShowAllActions] = useState(false);
  // R57: reconciliation
  const [reconData, setReconData] = useState(null);
  const [reconRunning, setReconRunning] = useState(false);
  // R52: theme snippet + diagnostics
  const [themeSnippet, setThemeSnippet] = useState('');
  const [diag, setDiag] = useState(null);
  const [health, setHealth] = useState(null);
  const [healthKey, setHealthKey] = useState(0);

  function showToast(msg) {
    setToast(msg);
    setTimeout(() => setToast(''), 3000);
  }

  const loadConfig = useCallback(() => {
    api(`/api/tracking/config/${store}`)
      .then((body) => {
        setConfig(body.config);
        setPixelLoader(body.pixel_loader || '');
        setThemeSnippet(body.theme_snippet || '');
        setAdsAccount(body.ads_account || null);
        setManagerId(body.ads_account?.login_customer_id || '');
        setConfigEdit({
          ads_customer_id: body.config?.ads_customer_id || body.ads_account?.customer_id || '',
          conversion_action_id: body.config?.conversion_action_id || '',
        });
      })
      .catch((err) => setError(err.message || 'Failed to load config.'));
  }, [store]);

  const loadDiag = useCallback(() => {
    api(`/api/tracking/diag/${store}`)
      .then((body) => setDiag(body))
      .catch(() => setDiag(null));
  }, [store]);

  const loadRecon = useCallback(() => {
    api(`/api/tracking/recon/${store}?days=14`)
      .then((body) => setReconData(body?.rows || []))
      .catch(() => setReconData(null));
  }, [store]);

  const loadStats = useCallback(() => {
    api(`/api/tracking/stats/${store}`)
      .then((body) => setStats(body))
      .catch(() => {});
  }, [store]);

  const loadLog = useCallback(() => {
    api(`/api/tracking/log/${store}?limit=50`)
      .then((body) => { setLog(body.rows || []); setLogTotal(body.total || 0); })
      .catch(() => {});
  }, [store]);

  const loadWebhooks = useCallback(() => {
    const base = encodeURIComponent(registerUrl || (typeof window !== 'undefined' ? window.location.origin : 'https://moarbrands.com'));
    api(`/api/tracking/webhooks/${store}?base_url=${base}`)
      .then((body) => setWebhookStatus(body))
      .catch(() => setWebhookStatus(null));
  }, [store, registerUrl]);

  const loadDiscovery = useCallback(() => {
    api(`/api/tracking/discovery/${store}`)
      .then((body) => setDiscovery(body))
      .catch(() => setDiscovery(null));
  }, [store]);

  useEffect(() => {
    setDiscovery(null); setStats(null); setLog([]); setConfig(null); setError('');
    setCreateResult(null); setCreateConfirm(''); setQueueResult(null);
    setDetectedAccounts(null); setAdsAccount(null); setManagerId(''); setBackfillResult(null); setBackfillDays(7); setPixelLoader('');
    setRegisterResult(null); setWebhookStatus(null); setDiag(null); setReconData(null);
    loadConfig(); loadDiscovery(); loadStats(); loadLog(); loadWebhooks(); loadDiag(); loadRecon();
  }, [store, loadConfig, loadDiscovery, loadStats, loadLog, loadWebhooks, loadDiag]);

  async function runDiscovery() {
    setRunning(true);
    setError('');
    try {
      const body = await api(`/api/tracking/discovery/${store}`, { method: 'POST' });
      setDiscovery(body);
      loadConfig(); // refresh to pick up auto-filled conversion_action_id
    } catch (err) {
      setError(err.message || 'Discovery failed.');
    } finally {
      setRunning(false);
    }
  }

  async function saveConfig() {
    setSaving(true);
    try {
      const body = await api(`/api/tracking/config/${store}`, {
        method: 'PUT', body: configEdit,
      });
      setConfig(body.config);
      showToast('Config saved.');
    } catch (err) {
      setError(err.message || 'Save failed.');
    } finally {
      setSaving(false);
    }
  }

  async function toggleFlag(flag) {
    const current = config?.[flag];
    const patch = { [flag]: !current };
    if (flag === 'live' && !current) {
      if (!confirm(`Enable live uploads for ${storeLabel(store)}? Conversions will be sent to Google Ads.`)) return;
    }
    if (flag === 'kill_switch' && !current) {
      if (!confirm(`Activate kill switch for ${storeLabel(store)}? This stops all uploads immediately.`)) return;
    }
    try {
      const body = await api(`/api/tracking/config/${store}`, { method: 'PUT', body: patch });
      setConfig(body.config);
      showToast(`${flag.replace(/_/g, ' ')} ${!current ? 'on' : 'off'}`);
    } catch (err) {
      setError(err.message || 'Update failed.');
    }
  }

  async function registerWebhooks() {
    if (!registerUrl.trim()) return;
    try {
      const body = await api(`/api/tracking/webhooks/register/${store}`, {
        method: 'POST', body: { base_url: registerUrl.trim() },
      });
      setRegisterResult(body);
      loadWebhooks();
    } catch (err) {
      setError(err.message || 'Webhook registration failed.');
    }
  }

  async function createConversionAction() {
    setCreating(true);
    setError('');
    try {
      const body = await api(`/api/tracking/create-conversion-action/${store}`, {
        method: 'POST', body: { confirm: createConfirm.trim() },
      });
      setCreateResult(body);
      loadConfig();
      showToast('Conversion action created.');
    } catch (err) {
      setError(err.message || 'Failed to create conversion action.');
    } finally {
      setCreating(false);
    }
  }

  async function runQueueNow() {
    setRunningQueue(true);
    setQueueResult(null);
    setError('');
    try {
      const body = await api(`/api/tracking/run-queue/${store}`, { method: 'POST' });
      setQueueResult(body);
      loadStats();
      loadLog();
    } catch (err) {
      setError(err.message || 'Queue run failed.');
    } finally {
      setRunningQueue(false);
    }
  }

  async function runBackfill() {
    const days = Math.min(90, Math.max(1, Math.floor(Number(backfillDays) || 7)));
    setBackfilling(true);
    setBackfillResult(null);
    setError('');
    try {
      const body = await api(`/api/tracking/backfill/${store}`, { method: 'POST', body: { days } });
      setBackfillResult(body);
      loadStats();
      loadLog();
    } catch (err) {
      setError(err.message || 'Backfill failed.');
    } finally {
      setBackfilling(false);
    }
  }


  async function detectAccounts() {
    setDetectingAccounts(true);
    setDetectedAccounts(null);
    try {
      const body = await api(`/api/ads/detect-accounts/${store}`, {
        method: 'POST',
        body: { composio_googleads_account: adsAccount?.composio_googleads_account || '' },
      });
      const composio = body.composio_googleads_account || '';
      const accounts = (Array.isArray(body.accounts) && body.accounts.length
        ? body.accounts
        : (body.customer_ids || []).map((id) => ({ customer_id: id, name: '', login_customer_id: '', is_manager: false }))
      ).map((a) => ({ ...a, composio_googleads_account: a.composio_googleads_account || composio }));
      setDetectedAccounts(accounts);
    } catch (err) {
      setError(err.message || 'Could not detect accounts.');
    } finally {
      setDetectingAccounts(false);
    }
  }

  async function selectAccount(account) {
    const id = typeof account === 'string' ? account : account.customer_id;
    const login = typeof account === 'string' ? '' : (account.login_customer_id || '');
    try {
      const composio = typeof account === 'string' ? '' : (account.composio_googleads_account || '');
      await api(`/api/ads/accounts/${store}`, { method: 'PUT', body: { customer_id: id, login_customer_id: login, ...(composio ? { composio_googleads_account: composio } : {}) } });
      await api(`/api/tracking/config/${store}`, { method: 'PUT', body: { ads_customer_id: id, login_customer_id: login } });
      loadConfig();
      setDetectedAccounts(null);
      showToast('Account saved.');
    } catch (err) {
      setError(err.message || 'Could not save account.');
    }
  }

  async function saveManagerId() {
    const login = String(managerId || '').replace(/\D/g, '');
    try {
      await api(`/api/ads/accounts/${store}`, {
        method: 'PUT',
        body: { customer_id: adsAccount?.customer_id || '', login_customer_id: login },
      });
      await api(`/api/tracking/config/${store}`, { method: 'PUT', body: { login_customer_id: login } });
      loadConfig();
      showToast('Manager ID saved.');
    } catch (err) {
      setError(err.message || 'Could not save manager ID.');
    }
  }

  const liveMode = Boolean(config?.live && !config?.kill_switch);
  const canCreate = createConfirm.trim() === 'Purchase (Server)';

  // Computed values for checklist
  const actionsCheck = discovery?.checks?.find(c => c.id === 'conversion_actions');
  const serverAction = actionsCheck?.actions?.find(a => a.name === 'Purchase (Server)');
  const otherPrimaryPurchase = actionsCheck?.actions?.find(
    a => a.category === 'PURCHASE' && a.primary && a.name !== 'Purchase (Server)'
  );
  const scopesCheck = discovery?.checks?.find(c => c.id === 'shopify_scopes');
  const hasProtectedData = scopesCheck?.has_protected_customer_data || false;
  const connectionOk = discovery && discovery.summary?.fail === 0;
  const step1Ok = Boolean(adsAccount?.customer_id);
  const step2Ok = Boolean(connectionOk);
  const step3Ok = hasProtectedData;
  const step4Ok = Boolean(serverAction || config?.conversion_action_id || config?.conversion_action_created_at);
  const step5Ok = Boolean(webhookStatus?.ok || registerResult?.registered?.length > 0 || registerResult?.existing?.length > 0);
  // Step 6: Install pixel — ticks when pixel_last_event_at is set. NOT part of allStepsOk.
  const step6Ok = Boolean(config?.pixel_last_event_at);
  // Step 7: Test mode (was 6)
  const step7Ok = Boolean(config?.enabled);
  const allStepsOk = step1Ok && step2Ok && step3Ok && step4Ok && step5Ok && step7Ok;
  const showSetup = setupOpen ?? !liveMode;

  return (
    <div className="page tracking-page" style={{ maxWidth: 900, margin: '0 auto', padding: '24px 16px' }}>
      {toast && (
        <div style={{ position: 'fixed', bottom: 24, right: 24, background: '#238636', color: '#fff', padding: '8px 16px', borderRadius: 6, zIndex: 9999 }}>
          {toast}
        </div>
      )}

      <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 24 }}>
        <h1 style={{ margin: 0, fontSize: 18 }}>Tracking</h1>
        <div style={{ display: 'flex', gap: 4 }}>
          {(stores.length ? stores : [{ slug: store, name: store }]).map((x) => (
            <button
              key={x.slug}
              className={store === x.slug ? 'btn btn-sm active' : 'btn btn-sm'}
              onClick={() => setStore(x.slug)}
            >
              {x.name}
            </button>
          ))}
        </div>
        {liveMode && (
          <span style={{ background: '#1f6feb', color: '#fff', borderRadius: 3, padding: '2px 8px', fontSize: 11, fontWeight: 700 }}>
            LIVE
          </span>
        )}
        {config?.kill_switch && (
          <span style={{ background: '#da3633', color: '#fff', borderRadius: 3, padding: '2px 8px', fontSize: 11, fontWeight: 700 }}>
            KILL SWITCH ON
          </span>
        )}
      </div>

      <TrackingSummary store={store} refreshKey={healthKey} />

      <HealthStrip store={store} onSelect={setStore} refreshKey={healthKey} onHealth={setHealth} />
      <OnePerClickBanner health={health} store={store} />
      <SilentStoreBanner health={health} store={store} />

      {error && (
        <div style={{ background: '#160b0b', border: '1px solid #da3633', borderRadius: 6, padding: '10px 14px', marginBottom: 16, color: '#ff7b72' }}>
          {error}
        </div>
      )}

      {/* Double-count warning */}
      {otherPrimaryPurchase && (
        <div style={{ background: '#272115', border: '1px solid #9e6a03', borderRadius: 6, padding: '10px 14px', marginBottom: 16, fontSize: 13, color: '#e3b341' }}>
          {serverAction?.primary
            ? <>Two purchase goals count for bidding: <b>Purchase (Server)</b> and <b>{otherPrimaryPurchase.name}</b>. Google counts each sale twice. In Google Ads set <b>{otherPrimaryPurchase.name}</b> to Secondary.</>
            : <>Bidding uses <b>{otherPrimaryPurchase.name}</b>. It only sees browser sales. Set <b>Purchase (Server)</b> to Primary and <b>{otherPrimaryPurchase.name}</b> to Secondary so Google learns from every sale.</>}
        </div>
      )}

      <button className="btn btn-sm" onClick={() => setSetupOpen(!showSetup)} style={{ fontSize: 11, marginBottom: 12 }}>
        {showSetup ? 'Hide setup' : 'Setup and raw numbers'}
      </button>

      {showSetup && (<>
      <SetupCard
        store={store}
        storeName={storeLabel(store)}
        themeSnippet={themeSnippet}
        pixelLoader={pixelLoader}
        onSaved={loadConfig}
        showToast={showToast}
      />

      {/* Setup checklist — always first so it cannot be missed */}
      <div style={{ background: '#0d1117', border: '2px solid #1f6feb', borderRadius: 8, padding: '16px 18px', marginBottom: 24 }}>
        <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 4 }}>Start here: set up {storeLabel(store)}</div>
        <div style={{ fontSize: 12, color: '#8b949e', marginBottom: 14 }}>Follow these steps in order. The tabs below are only for extra detail.</div>

        {/* Step 1: Connect Google Ads */}
        <SetupRow
          done={step1Ok}
          label="Connect Google Ads"
          detail={
            adsAccount?.customer_id
              ? `ID ${adsAccount.customer_id}${adsAccount.login_customer_id ? ' · manager ' + adsAccount.login_customer_id : ''}${adsAccount.composio_googleads_account ? ' · ' + adsAccount.composio_googleads_account : ''}`
              : 'No account set — click Detect accounts and pick the ID for this store'
          }
          action={
            <div>
              {detectedAccounts !== null ? (
                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 4 }}>
                  {detectedAccounts.length === 0 && <span style={{ fontSize: 12, color: '#8b949e' }}>No accounts found</span>}
                  {detectedAccounts.map((a) => (
                    <button
                      key={a.customer_id + (a.login_customer_id || '')}
                      className="btn btn-sm"
                      onClick={() => selectAccount(a)}
                      style={{ fontSize: 11 }}
                    >
                      {a.customer_id}{a.name ? ` — ${a.name}` : ''}{a.login_customer_id ? ` (via manager ${a.login_customer_id})` : ''} — Save
                    </button>
                  ))}
                  <button className="btn btn-sm" onClick={() => setDetectedAccounts(null)} style={{ fontSize: 11 }}>Cancel</button>
                </div>
              ) : (
                <button className="btn btn-sm" onClick={detectAccounts} disabled={detectingAccounts} style={{ fontSize: 11 }}>
                  {detectingAccounts ? 'Detecting…' : 'Detect accounts'}
                </button>
              )}
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginTop: 8 }}>
                <label style={{ fontSize: 11, color: '#8b949e' }}>Manager ID (only if Google asks for one)</label>
                <input
                  className="input"
                  value={managerId}
                  onChange={(e) => setManagerId(e.target.value)}
                  placeholder="optional"
                  inputMode="numeric"
                  style={{ fontSize: 11, padding: '2px 6px', width: 140 }}
                />
                <button className="btn btn-sm" onClick={saveManagerId} style={{ fontSize: 11 }}>Save manager ID</button>
              </div>
            </div>
          }
        />

        {/* Step 2: Check connection */}
        <SetupRow
          done={step2Ok}
          warn={Boolean(discovery && !step2Ok)}
          label="Check connection"
          detail={discovery ? (step2Ok ? `${discovery.summary?.ok || 0} checks passed` : `${discovery.summary?.fail || 0} failed · ${discovery.summary?.warn || 0} warnings`) : 'Not run yet'}
          action={
            <button className="btn btn-sm" onClick={runDiscovery} disabled={running} style={{ marginLeft: 8, fontSize: 11 }}>
              {running ? 'Running…' : 'Run check'}
            </button>
          }
        />

        {/* Step 3: Shopify customer data access */}
        <SetupRow
          done={step3Ok}
          warn={Boolean(discovery && !step3Ok)}
          label="Shopify customer data access"
          detail={
            !discovery ? 'Run check first' :
            (scopesCheck?.detail || (step3Ok ? 'Customer data is available for this store.' : 'Not available yet'))
          }
        />

        {/* Step 4: Server purchase goal */}
        <SetupRow
          done={step4Ok}
          label="Server purchase goal"
          detail={
            step4Ok
              ? `Purchase (Server) · ID: ${serverAction?.id || config?.conversion_action_id || '(auto-filled)'}`
              : 'Not created yet'
          }
          action={!step4Ok && (
            <span style={{ marginLeft: 8, display: 'inline-flex', gap: 8, alignItems: 'center' }}>
              <input
                className="input"
                value={createConfirm}
                onChange={(e) => setCreateConfirm(e.target.value)}
                placeholder='Type "Purchase (Server)"'
                style={{ fontSize: 11, padding: '2px 6px', width: 180 }}
              />
              <button
                className="btn btn-sm btn-primary"
                onClick={createConversionAction}
                disabled={!canCreate || creating}
                style={{ fontSize: 11 }}
              >
                {creating ? 'Creating…' : 'Create'}
              </button>
            </span>
          )}
        />

        {/* Step 5: Order webhooks */}
        <SetupRow
          done={step5Ok}
          label="Order webhooks"
          detail={
            step5Ok
              ? `Registered: ${(webhookStatus?.webhooks || []).map((w) => w.topic).join(', ')
                || (registerResult?.registered?.map((w) => w.topic) || []).concat(registerResult?.existing?.map((w) => w.topic) || []).join(', ')}`
              : 'Not registered'
          }
          action={
            <span style={{ marginLeft: 8, display: 'inline-flex', gap: 6, alignItems: 'center' }}>
              <input
                className="input"
                value={registerUrl}
                onChange={(e) => setRegisterUrl(e.target.value)}
                placeholder="https://your-app.up.railway.app"
                style={{ fontSize: 11, padding: '2px 6px', width: 200 }}
              />
              <button className="btn btn-sm" onClick={registerWebhooks} style={{ fontSize: 11 }}>Register</button>
            </span>
          }
        />

        {/* Step 6: Install pixel */}
        <SetupRow
          done={step6Ok}
          warn={!step6Ok}
          label="Install pixel"
          detail={
            step6Ok
              ? `Pixel seen: last event at ${new Date(config.pixel_last_event_at).toLocaleString('en-CA', { timeZone: 'America/Vancouver' })}`
              : 'Not seen yet — paste the script, then open the storefront once.'
          }
          action={
            <div style={{ marginTop: 6 }}>
              <div style={{ fontSize: 11, color: '#8b949e', marginBottom: 6 }}>
                Shopify Admin → Settings → Customer events → open <b>MOAR Tracking</b> (or Add custom pixel and name it that) → delete any old script → paste this whole script → Save → Connect.
                Leave the WeTracked pixel in place. Then open the storefront once and refresh this page.
              </div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
                <textarea
                  readOnly
                  value={pixelLoader}
                  rows={14}
                  style={{
                    flex: 1, fontSize: 10, fontFamily: 'monospace', background: '#161b22',
                    border: '1px solid #30363d', borderRadius: 4, color: '#e6edf3',
                    padding: '6px 8px', resize: 'vertical', wordBreak: 'break-word', whiteSpace: 'pre',
                  }}
                  onClick={(e) => e.target.select()}
                />
                <button
                  className="btn btn-sm"
                  style={{ fontSize: 11, flexShrink: 0 }}
                  onClick={() => navigator.clipboard?.writeText(pixelLoader).then(() => showToast('Copied!')).catch(() => {})}
                >
                  Copy
                </button>
              </div>
              {themeSnippet && (
                <div style={{ marginTop: 8 }}>
                  <button
                    className="btn btn-sm"
                    style={{ fontSize: 11 }}
                    onClick={() => navigator.clipboard?.writeText(themeSnippet).then(() => showToast('Theme snippet copied!')).catch(() => {})}
                  >
                    Copy theme snippet
                  </button>
                  <span style={{ fontSize: 11, color: '#8b949e', marginLeft: 8 }}>
                    Paste into theme.liquid before &lt;/head&gt; — reads click IDs from URL + cookies and writes cart attributes.
                  </span>
                </div>
              )}
            </div>
          }
        />

        {/* Step 7: Test mode (was step 6) */}
        <SetupRow
          done={step7Ok}
          label="Test mode"
          detail={
            step7Ok
              ? (liveMode ? 'Live — conversions will be sent' : 'Validate-only — no conversions recorded')
              : "Disabled — queue won't process"
          }
          action={
            <span style={{ marginLeft: 8, display: 'inline-flex', gap: 8, alignItems: 'center' }}>
              <ToggleSwitch on={Boolean(config?.enabled)} onClick={() => toggleFlag('enabled')} />
              {config?.enabled && (
                <button className="btn btn-sm" onClick={runQueueNow} disabled={runningQueue} style={{ fontSize: 11 }}>
                  {runningQueue ? 'Running…' : 'Run queue now'}
                  {!liveMode && <span style={{ marginLeft: 4, color: '#8b949e' }}>(validate-only)</span>}
                </button>
              )}
              {queueResult && !queueResult.reason && (
                <span style={{ fontSize: 11, color: '#8b949e' }}>
                  {queueResult.processed} processed{queueResult.validated > 0 ? ` · ${queueResult.validated} validated` : ''}{queueResult.accepted > 0 ? ` · ${queueResult.accepted} accepted` : ''}
                </span>
              )}
            </span>
          }
        />

        <div style={{ padding: '10px 0 2px 26px', fontSize: 12, color: '#8b949e' }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ fontWeight: 500, color: '#e6edf3' }}>Backfill past orders</span>
            <label style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
              Last
              <input
                className="input"
                type="number"
                min={1}
                max={90}
                value={backfillDays}
                onChange={(e) => setBackfillDays(e.target.value)}
                style={{ fontSize: 11, padding: '2px 6px', width: 56 }}
              />
              days
            </label>
            <button className="btn btn-sm" onClick={runBackfill} disabled={backfilling} style={{ fontSize: 11 }}>
              {backfilling ? 'Backfilling…' : 'Backfill past orders'}
            </button>
          </div>
          {backfillResult?.message && (
            <div style={{ marginTop: 6, color: '#8b949e' }}>{backfillResult.message}</div>
          )}
        </div>

        {/* Step 8: Go live */}
        <SetupRow
          done={liveMode}
          label="Go live"
          detail={liveMode ? 'Live uploads enabled' : 'Enable once steps 1–7 are complete'}
          last
          action={
            <span style={{ marginLeft: 8, display: 'inline-flex', gap: 8, alignItems: 'center' }}>
              <ToggleSwitch
                on={Boolean(config?.live)}
                onClick={() => toggleFlag('live')}
                disabled={!allStepsOk && !config?.live}
                color={config?.live ? '#1f6feb' : undefined}
              />
              <button
                onClick={() => toggleFlag('kill_switch')}
                style={{
                  background: '#da3633', color: '#fff', border: 'none', borderRadius: 4,
                  padding: '2px 10px', fontSize: 11, cursor: 'pointer',
                }}
                title="Kill switch — stops all uploads immediately"
              >
                {config?.kill_switch ? 'Kill switch ON — click to deactivate' : 'Kill switch'}
              </button>
            </span>
          }
        />
      </div>

      {/* Account banner */}
      {(adsAccount?.customer_id || adsAccount?.composio_googleads_account) && (
        <div style={{ background: '#161b22', border: '1px solid #30363d', borderRadius: 6, padding: '8px 14px', marginBottom: 16, fontSize: 12, color: '#8b949e', display: 'flex', gap: 16, flexWrap: 'wrap' }}>
          <span>Using Google Ads account:</span>
          {adsAccount.customer_id && <span style={{ color: '#e6edf3' }}>ID: {adsAccount.customer_id}</span>}
          {adsAccount.login_customer_id && <span style={{ color: '#e6edf3' }}>Manager: {adsAccount.login_customer_id}</span>}
          {adsAccount.composio_googleads_account && <span style={{ color: '#e6edf3' }}>Composio: {adsAccount.composio_googleads_account}</span>}
        </div>
      )}

      {/* R52: Capture summary line */}
      {diag && (
        <div style={{
          background: '#161b22', border: '1px solid #30363d', borderRadius: 6,
          padding: '8px 14px', marginBottom: 16, fontSize: 12,
          color: diag.paid_likely_capture_rate_pct < 85 ? '#f85149' : '#8b949e',
        }}>
          Capture rate {diag.capture_rate_pct}%
          {diag.paid_likely > 0 && <span> (paid-likely {diag.paid_likely_capture_rate_pct}%)</span>}
          {' · '}cart snippet seen {diag.theme_snippet_seen}
          {' · '}pixel events 3d {diag.pixel?.events_3d ?? 0}
          {' · '}no consent {diag.no_consent}
        </div>
      )}

      {/* Stats cards */}
      {stats && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 10, marginBottom: 24 }}>
          {[
            { label: 'Conversions', value: stats.total_conversions },
            { label: 'With click ID', value: `${stats.with_click_id} (${stats.capture_rate_pct}%)`, hint: 'How many orders matched to an ad click. Higher is better.' },
            { label: 'Accepted', value: stats.accepted },
            { label: 'Queued', value: stats.queued },
            { label: 'Rejected', value: stats.rejected },
            { label: 'No click ID', value: stats.no_click_id },
          ].map((card) => (
            <div key={card.label} style={{ background: '#161b22', border: '1px solid #30363d', borderRadius: 6, padding: '12px 14px' }}>
              <div style={{ fontSize: 11, color: '#8b949e', marginBottom: 4 }}>{card.label}</div>
              <div style={{ fontWeight: 600, fontSize: 15 }}>{card.value}</div>
              {card.hint && <div style={{ fontSize: 10, color: '#6e7681', marginTop: 3 }}>{card.hint}</div>}
            </div>
          ))}
        </div>
      )}

      </>)}

      {/* Tabs — neutral pill style consistent with the rest of the app */}
      <div style={{ display: 'flex', gap: 4, marginBottom: 20 }}>
        {[['health', 'Health'], ['log', 'Google log'], ['meta', 'Meta'], ['recon', 'Daily check'], ['attribution', 'Attribution'], ['config', 'Settings'], ['discovery', 'Checks']].map(([id, label]) => (
          <button
            key={id}
            className={tab === id ? 'btn btn-sm active' : 'btn btn-sm'}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Discovery tab */}
      {tab === 'discovery' && (
        <div>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 16 }}>
            <button className="btn btn-primary" onClick={runDiscovery} disabled={running}>
              {running ? 'Running…' : 'Run Phase 0 Discovery'}
            </button>
            {discovery?.ran_at && (
              <span style={{ fontSize: 12, color: '#8b949e' }}>
                Last ran {new Date(discovery.ran_at).toLocaleString()}
              </span>
            )}
          </div>

          {discovery ? (
            <div>
              <div style={{ display: 'flex', gap: 16, marginBottom: 16, fontSize: 13, color: '#8b949e' }}>
                <span style={{ color: '#3fb950' }}>✓ {discovery.summary?.ok || 0} ok</span>
                <span style={{ color: '#d29922' }}>⚠ {discovery.summary?.warn || 0} warn</span>
                <span style={{ color: '#f85149' }}>✗ {discovery.summary?.fail || 0} fail</span>
                <span>transport: {discovery.transport || '—'}</span>
              </div>

              {(discovery.checks || []).map((check) => {
                const otherStoreNames = stores.filter((x) => x.slug !== store).map((x) => String(x.name || '').toLowerCase()).filter(Boolean);
                const purchaseActions = (check.actions || []).filter(a => a.category === 'PURCHASE');
                const otherActions = (check.actions || []).filter(a => a.category !== 'PURCHASE');
                const visibleActions = showAllActions ? check.actions : purchaseActions;

                return (
                  <div key={check.id} style={{
                    background: '#161b22', border: '1px solid #30363d', borderRadius: 6,
                    padding: '12px 14px', marginBottom: 8,
                  }}>
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                      <StateTag state={check.state} />
                      <div style={{ flex: 1 }}>
                        <div style={{ fontWeight: 500, marginBottom: 4 }}>{check.label}</div>
                        <div style={{ fontSize: 12, color: '#8b949e', lineHeight: 1.5 }}>{check.detail}</div>
                        {check.raw_detail && (
                          <details style={{ marginTop: 6, fontSize: 11, color: '#6e7681' }}>
                            <summary style={{ cursor: 'pointer' }}>Technical details</summary>
                            <pre style={{ whiteSpace: 'pre-wrap', margin: '6px 0 0', fontSize: 11 }}>{check.raw_detail}</pre>
                          </details>
                        )}
                        {check.id === 'conversion_actions' && check.actions?.length > 0 && (
                          <div style={{ marginTop: 10 }}>
                            <div style={{ fontSize: 11, color: '#8b949e', marginBottom: 6 }}>
                              Showing PURCHASE actions ({purchaseActions.length}).
                              {otherActions.length > 0 && (
                                <>
                                  {' '}
                                  <button
                                    onClick={() => setShowAllActions(v => !v)}
                                    style={{ background: 'none', border: 'none', color: '#58a6ff', cursor: 'pointer', fontSize: 11, padding: 0 }}
                                  >
                                    {showAllActions ? 'Show fewer' : `Show all ${check.actions.length}`}
                                  </button>
                                </>
                              )}
                              {' '}· One Google Ads account can hold goals for several stores.
                            </div>
                            <table style={{ fontSize: 12, borderCollapse: 'collapse', width: '100%' }}>
                              <thead>
                                <tr style={{ color: '#8b949e' }}>
                                  <th style={{ textAlign: 'left', padding: '2px 8px 2px 0' }}>Name</th>
                                  <th style={{ textAlign: 'left', padding: '2px 8px 2px 0' }}>Category</th>
                                  <th style={{ textAlign: 'left', padding: '2px 8px 2px 0' }}>Primary</th>
                                  <th style={{ textAlign: 'left', padding: '2px 8px 2px 0' }}>Type</th>
                                  <th style={{ textAlign: 'left', padding: '2px 8px 2px 0' }}>Counting</th>
                                </tr>
                              </thead>
                              <tbody>
                                {(visibleActions || []).map((a) => {
                                  const isOtherStore = otherStoreNames.some((n) => a.name.toLowerCase().includes(n));
                                  return (
                                    <tr key={a.id} style={{ borderTop: '1px solid #21262d' }}>
                                      <td style={{ padding: '3px 8px 3px 0' }}>
                                        {a.name}
                                        {isOtherStore && (
                                          <span style={{ marginLeft: 6, fontSize: 10, color: '#6e7681', background: '#21262d', borderRadius: 3, padding: '1px 4px' }}>other store?</span>
                                        )}
                                      </td>
                                      <td style={{ padding: '3px 8px 3px 0' }}>{a.category}</td>
                                      <td style={{ padding: '3px 8px 3px 0', color: a.primary ? '#3fb950' : '#8b949e' }}>{a.primary ? '✓ primary' : '—'}</td>
                                      <td style={{ padding: '3px 8px 3px 0' }}>{a.type}</td>
                                      <td style={{ padding: '3px 8px 3px 0' }}>{a.counting}</td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div style={{ color: '#8b949e', fontSize: 13 }}>
              Run discovery to check Composio tools, conversion actions, Shopify scopes, and click-ID capture rate.
            </div>
          )}
        </div>
      )}

      {/* Config tab */}
      {tab === 'config' && config && (
        <div style={{ maxWidth: 480 }}>
          <div style={{ fontSize: 12, color: '#8b949e', marginBottom: 12 }}>These fields are mirrored in the Setup checklist above.</div>
          <div style={{ display: 'grid', gap: 14 }}>
            <label>
              <div style={{ fontSize: 12, color: '#8b949e', marginBottom: 4 }}>Google Ads Customer ID</div>
              <input
                className="input"
                value={configEdit.ads_customer_id || ''}
                onChange={(e) => setConfigEdit((p) => ({ ...p, ads_customer_id: e.target.value }))}
                placeholder="e.g. 1234567890"
                style={{ width: '100%' }}
              />
            </label>
            <label>
              <div style={{ fontSize: 12, color: '#8b949e', marginBottom: 4 }}>Conversion Action ID</div>
              <input
                className="input"
                value={configEdit.conversion_action_id || ''}
                onChange={(e) => setConfigEdit((p) => ({ ...p, conversion_action_id: e.target.value }))}
                placeholder="From Phase 0 discovery report"
                style={{ width: '100%' }}
              />
            </label>
          </div>

          <div style={{ marginTop: 16, display: 'flex', gap: 10 }}>
            <button className="btn btn-primary" onClick={saveConfig} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
          </div>

          <div style={{ marginTop: 24, display: 'grid', gap: 10 }}>
            {[
              { key: 'enabled', label: 'Enabled', help: 'Queue incoming orders for upload.' },
              { key: 'live', label: 'Live uploads', help: 'Send validated conversions to Google Ads (secondary action only).' },
              { key: 'kill_switch', label: 'Kill switch', help: 'Stop all uploads immediately. Queue continues to fill.' },
              { key: 'allow_google_referrer_evidence', label: 'Count Google referrer', help: 'A bare google.com referrer (no click ID, no earlier Google click) counts as Google evidence for hashed-only uploads.' },
            ].map(({ key, label, help }) => (
              <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 14, background: '#161b22', border: '1px solid #30363d', borderRadius: 6, padding: '12px 14px' }}>
                <button
                  onClick={() => toggleFlag(key)}
                  style={{
                    width: 36, height: 20, borderRadius: 10, border: 'none', cursor: 'pointer',
                    background: config[key] ? (key === 'kill_switch' ? '#da3633' : '#238636') : '#30363d',
                    flexShrink: 0,
                  }}
                />
                <div>
                  <div style={{ fontWeight: 500, fontSize: 13 }}>{label}</div>
                  <div style={{ fontSize: 12, color: '#8b949e' }}>{help}</div>
                </div>
              </div>
            ))}
          </div>

          {/* R102: every Google-click order is sent with full data, whatever the cookie choice */}
          <div style={{ marginTop: 10, background: '#161b22', border: '1px solid #30363d', borderRadius: 6, padding: '12px 14px' }}>
            <div style={{ fontWeight: 500, fontSize: 13 }}>Orders with a Google click</div>
            <div style={{ fontSize: 12, color: '#8b949e' }}>
              Always sent to Google, whatever the cookie choice: click, value, order id, hashed email and phone, cart. Braid clicks (iOS) send no email or phone.
            </div>
            {/* R103 */}
            <div style={{ fontWeight: 500, fontSize: 13, marginTop: 8 }}>Every other order</div>
            <div style={{ fontSize: 12, color: '#8b949e' }}>
              Organic, direct, Shop app, email, Meta: sent hashed-only (email / phone, value, order id). Google credits only what it matches to an ad.
            </div>
          </div>

          {/* Create conversion action panel */}
          <div style={{ marginTop: 24, background: '#161b22', border: '1px solid #30363d', borderRadius: 6, padding: '16px' }}>
            <div style={{ fontWeight: 500, fontSize: 13, marginBottom: 6 }}>Create conversion action</div>
            {config.conversion_action_created_at ? (
              <div style={{ fontSize: 12, color: '#3fb950' }}>
                Created {new Date(config.conversion_action_created_at).toLocaleString()}
                {config.conversion_action_id && <span style={{ color: '#8b949e' }}> · ID: {config.conversion_action_id}</span>}
              </div>
            ) : (
              <>
                <div style={{ fontSize: 12, color: '#8b949e', marginBottom: 10 }}>
                  Creates a secondary PURCHASE action named "Purchase (Server)" via Composio. One-time only. Type the name to confirm.
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    className="input"
                    value={createConfirm}
                    onChange={(e) => setCreateConfirm(e.target.value)}
                    placeholder='Type "Purchase (Server)" to confirm'
                    style={{ flex: 1 }}
                  />
                  <button
                    className="btn btn-primary"
                    onClick={createConversionAction}
                    disabled={!canCreate || creating}
                  >
                    {creating ? 'Creating…' : 'Create'}
                  </button>
                </div>
                {createResult && (
                  <div style={{ marginTop: 8, fontSize: 12, color: '#3fb950' }}>
                    Created · Action ID: {createResult.conversion_action_id || '(see discovery)'}
                  </div>
                )}
              </>
            )}
          </div>

          <div style={{ marginTop: 24 }}>
            <div style={{ fontSize: 12, color: '#8b949e', marginBottom: 8 }}>Register Shopify Webhooks</div>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="input"
                value={registerUrl}
                onChange={(e) => setRegisterUrl(e.target.value)}
                placeholder="https://your-app.up.railway.app"
                style={{ flex: 1 }}
              />
              <button className="btn" onClick={registerWebhooks}>Register</button>
            </div>
            {registerResult && (
              <div style={{ marginTop: 8, fontSize: 12, color: '#8b949e' }}>
                {registerResult.registered?.length > 0 && <div style={{ color: '#3fb950' }}>Registered: {registerResult.registered.map((w) => w.topic).join(', ')}</div>}
                {registerResult.existing?.length > 0 && <div>Already registered: {registerResult.existing.map((w) => w.topic).join(', ')}</div>}
                {registerResult.errors?.length > 0 && <div style={{ color: '#f85149' }}>Errors: {registerResult.errors.map((e) => `${e.topic}: ${e.error}`).join('; ')}</div>}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Upload log tab */}
      {tab === 'log' && (
        <div>
          <div style={{ fontSize: 12, color: '#8b949e', marginBottom: 10 }}>{logTotal} total rows</div>
          {log.length === 0 ? (
            <div style={{ color: '#8b949e', fontSize: 13 }}>No upload queue rows yet.</div>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
              <thead>
                <tr style={{ color: '#8b949e', borderBottom: '1px solid #30363d' }}>
                  <th style={{ textAlign: 'left', padding: '4px 8px 4px 0' }}>Order</th>
                  <th style={{ textAlign: 'left', padding: '4px 8px 4px 0' }}>Type</th>
                  <th style={{ textAlign: 'left', padding: '4px 8px 4px 0' }}>Value</th>
                  <th style={{ textAlign: 'left', padding: '4px 8px 4px 0' }}>Click ID</th>
                  <th style={{ textAlign: 'left', padding: '4px 8px 4px 0' }}>Consent</th>
                  <th style={{ textAlign: 'left', padding: '4px 8px 4px 0' }}>Status</th>
                  <th style={{ textAlign: 'left', padding: '4px 8px 4px 0' }}>Error</th>
                </tr>
              </thead>
              <tbody>
                {log.map((row) => (
                  <tr key={row.id} style={{ borderBottom: '1px solid #21262d' }}>
                    <td style={{ padding: '5px 8px 5px 0' }}>
                      <div>{row.order_name || row.order_id}</div>
                      <div style={{ color: '#8b949e' }}>{row.conversion_time?.slice(0, 10)}</div>
                    </td>
                    <td style={{ padding: '5px 8px 5px 0' }}>{row.event_type}</td>
                    <td style={{ padding: '5px 8px 5px 0' }}>{row.currency} {Number(row.value).toFixed(2)}</td>
                    <td style={{ padding: '5px 8px 5px 0', color: row.click_id_type || row.hashed_only ? '#e6edf3' : '#484f58' }}>
                      {row.click_id_type ? `${row.click_id_type} · ${row.click_source}` : row.hashed_only ? 'hashed-only' : '—'}
                    </td>
                    <td style={{ padding: '5px 8px 5px 0', color: '#8b949e', fontSize: 11 }}>
                      {row.consent_ad_user_data !== 'UNSPECIFIED' ? row.consent_ad_user_data : '—'}
                    </td>
                    <td style={{ padding: '5px 8px 5px 0' }}><StatusBadge status={row.status} />
                      {row.status === 'accepted' && row.google_day && row.google_day !== row.conversion_time?.slice(0, 10) && (
                        <div style={{ color: '#8b949e', fontSize: 11, marginTop: 2 }}>in Google Ads on {row.google_day} (ad click)</div>
                      )}
                    </td>
                    <td title={row.error || ''} style={{ padding: '5px 8px 5px 0', color: row.unmatched ? '#8b949e' : '#f85149', maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {row.unmatched ? 'not matched to an ad' : row.error ? row.error.slice(0, 80) : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {tab === 'recon' && (
        <div>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 16 }}>
            <button
              className="btn btn-primary"
              onClick={async () => {
                setReconRunning(true);
                try {
                  await api(`/api/tracking/recon/${store}/run`, { method: 'POST', body: { days: 14 } });
                  loadRecon();
                } catch (err) {
                  setError(String(err?.message || err));
                }
                setReconRunning(false);
              }}
              disabled={reconRunning}
              style={{ fontSize: 12 }}
            >
              {reconRunning ? 'Running…' : 'Run check now'}
            </button>
          </div>

          {reconData && reconData.length > 0 ? (
            <div style={{ fontSize: 12, overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr style={{ color: '#8b949e', textAlign: 'right' }}>
                    {['', 'Day', 'Shopify', 'Captured', 'Sent to Google', 'Missed'].map((h, i) => (
                      <th key={h || i} style={{ fontWeight: 500, padding: '4px 8px', textAlign: i < 2 ? 'left' : 'right' }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {reconData.map((row) => {
                    const statusColor = row.status === 'ok' ? '#3fb950' : row.status === 'warn' ? '#d29922' : '#8b949e';
                    const missedList = row.missed_list || [];
                    const cell = { padding: '4px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' };
                    return (
                      <Fragment key={row.date}>
                        <tr style={{ borderTop: '1px solid #21262d' }}>
                          <td style={{ ...cell, textAlign: 'left', color: statusColor, width: 20 }}>
                            {row.status === 'ok' ? '✓' : row.status === 'warn' ? '⚠' : '✗'}
                          </td>
                          <td style={{ ...cell, textAlign: 'left' }}>{row.date?.slice(5)}</td>
                          <td style={cell}>{row.error ? '—' : row.shopify_orders}</td>
                          <td style={cell}>{row.error ? '—' : row.with_evidence}</td>
                          <td style={cell}>{row.error ? '—' : row.accepted}</td>
                          <td style={{ ...cell, color: row.missed > 0 ? '#f85149' : '#8b949e' }}>{row.error ? '—' : row.missed}</td>
                        </tr>
                        {row.error && (
                          <tr><td colSpan={7} style={{ padding: '0 8px 6px 36px', color: '#8b949e', fontSize: 11 }}>{row.error.slice(0, 80)}</td></tr>
                        )}
                        {missedList.length > 0 && (
                          <tr>
                            <td colSpan={7} style={{ padding: '0 8px 6px 36px', color: '#8b949e', fontSize: 11 }}>
                              {missedList.map((m) => (
                                <div key={`${m.name}-${m.reason}`}>
                                  <span style={{ color: '#e6edf3' }}>{m.name}</span> · {m.reason}
                                </div>
                              ))}
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div style={{ color: '#8b949e', fontSize: 13 }}>No reconciliation data yet. Press "Run check now" to start.</div>
          )}

          <ReconciliationPanel
            store={store}
            refreshKey={healthKey}
            onChanged={() => { loadRecon(); loadLog(); loadStats(); setHealthKey((k) => k + 1); }}
          />
        </div>
      )}

      {/* Meta CAPI tab */}
      {tab === 'meta' && <MetaCapiSection store={store} />}

      {/* Attribution tab */}
      {tab === 'attribution' && <AttributionSection store={store} />}

      {tab === 'health' && <HealthSection store={store} />}
    </div>
  );
}
