import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';

const STORES = ['adler-house', 'adler-bay'];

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

export function TrackingPage() {
  const [store, setStore] = useState('adler-house');
  const [config, setConfig] = useState(null);
  const [configEdit, setConfigEdit] = useState({});
  const [saving, setSaving] = useState(false);
  const [discovery, setDiscovery] = useState(null);
  const [running, setRunning] = useState(false);
  const [stats, setStats] = useState(null);
  const [log, setLog] = useState([]);
  const [logTotal, setLogTotal] = useState(0);
  const [tab, setTab] = useState('discovery');
  const [registerUrl, setRegisterUrl] = useState('');
  const [registerResult, setRegisterResult] = useState(null);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  // Create conversion action state
  const [createConfirm, setCreateConfirm] = useState('');
  const [creating, setCreating] = useState(false);
  const [createResult, setCreateResult] = useState(null);
  // Run queue state
  const [runningQueue, setRunningQueue] = useState(false);
  const [queueResult, setQueueResult] = useState(null);

  function showToast(msg) {
    setToast(msg);
    setTimeout(() => setToast(''), 3000);
  }

  const loadConfig = useCallback(() => {
    api(`/api/tracking/config/${store}`)
      .then((body) => {
        setConfig(body.config);
        setConfigEdit({
          ads_customer_id: body.config?.ads_customer_id || '',
          conversion_action_id: body.config?.conversion_action_id || '',
        });
      })
      .catch((err) => setError(err.message || 'Failed to load config.'));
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

  const loadDiscovery = useCallback(() => {
    api(`/api/tracking/discovery/${store}`)
      .then((body) => setDiscovery(body))
      .catch(() => setDiscovery(null));
  }, [store]);

  useEffect(() => {
    setDiscovery(null); setStats(null); setLog([]); setConfig(null); setError('');
    setCreateResult(null); setCreateConfirm(''); setQueueResult(null);
    loadConfig(); loadDiscovery(); loadStats(); loadLog();
  }, [store, loadConfig, loadDiscovery, loadStats, loadLog]);

  async function runDiscovery() {
    setRunning(true);
    setError('');
    try {
      const body = await api(`/api/tracking/discovery/${store}`, { method: 'POST' });
      setDiscovery(body);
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
      if (!confirm(`Enable live uploads for ${store}? Conversions will be sent to Google Ads.`)) return;
    }
    if (flag === 'kill_switch' && !current) {
      if (!confirm(`Activate kill switch for ${store}? This stops all uploads immediately.`)) return;
    }
    try {
      const body = await api(`/api/tracking/config/${store}`, { method: 'PUT', body: patch });
      setConfig(body.config);
      showToast(`${flag.replace('_', ' ')} ${!current ? 'on' : 'off'}`);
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

  const liveMode = Boolean(config?.live && !config?.kill_switch);
  const canCreate = createConfirm.trim() === 'Purchase (Server)';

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
          {STORES.map((s) => (
            <button
              key={s}
              className={store === s ? 'btn btn-sm active' : 'btn btn-sm'}
              onClick={() => setStore(s)}
            >
              {s}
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

      {error && (
        <div style={{ background: '#160b0b', border: '1px solid #da3633', borderRadius: 6, padding: '10px 14px', marginBottom: 16, color: '#ff7b72' }}>
          {error}
        </div>
      )}

      {/* Stats cards */}
      {stats && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 10, marginBottom: 24 }}>
          {[
            { label: 'Conversions', value: stats.total_conversions },
            { label: 'With click ID', value: `${stats.with_click_id} (${stats.capture_rate_pct}%)` },
            { label: 'Accepted', value: stats.accepted },
            { label: 'Queued', value: stats.queued },
            { label: 'Rejected', value: stats.rejected },
            { label: 'No click ID', value: stats.no_click_id },
          ].map((card) => (
            <div key={card.label} style={{ background: '#161b22', border: '1px solid #30363d', borderRadius: 6, padding: '12px 14px' }}>
              <div style={{ fontSize: 11, color: '#8b949e', marginBottom: 4 }}>{card.label}</div>
              <div style={{ fontWeight: 600, fontSize: 15 }}>{card.value}</div>
            </div>
          ))}
        </div>
      )}

      {/* Tabs — neutral pill style consistent with the rest of the app */}
      <div style={{ display: 'flex', gap: 4, marginBottom: 20 }}>
        {[['discovery', 'Phase 0 Discovery'], ['config', 'Config'], ['log', 'Upload Log']].map(([id, label]) => (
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

              {(discovery.checks || []).map((check) => (
                <div key={check.id} style={{
                  background: '#161b22', border: '1px solid #30363d', borderRadius: 6,
                  padding: '12px 14px', marginBottom: 8,
                }}>
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                    <StateTag state={check.state} />
                    <div>
                      <div style={{ fontWeight: 500, marginBottom: 4 }}>{check.label}</div>
                      <div style={{ fontSize: 12, color: '#8b949e', lineHeight: 1.5 }}>{check.detail}</div>
                      {check.id === 'conversion_actions' && check.actions?.length > 0 && (
                        <table style={{ marginTop: 10, fontSize: 12, borderCollapse: 'collapse', width: '100%' }}>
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
                            {check.actions.map((a) => (
                              <tr key={a.id} style={{ borderTop: '1px solid #21262d' }}>
                                <td style={{ padding: '3px 8px 3px 0' }}>{a.name}</td>
                                <td style={{ padding: '3px 8px 3px 0' }}>{a.category}</td>
                                <td style={{ padding: '3px 8px 3px 0', color: a.primary ? '#3fb950' : '#8b949e' }}>{a.primary ? '✓ primary' : '—'}</td>
                                <td style={{ padding: '3px 8px 3px 0' }}>{a.type}</td>
                                <td style={{ padding: '3px 8px 3px 0' }}>{a.counting}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>
                  </div>
                </div>
              ))}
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

          {/* Run queue now */}
          <div style={{ marginTop: 24, background: '#161b22', border: '1px solid #30363d', borderRadius: 6, padding: '16px' }}>
            <div style={{ fontWeight: 500, fontSize: 13, marginBottom: 4 }}>Run queue now</div>
            <div style={{ fontSize: 12, color: '#8b949e', marginBottom: 10 }}>
              Mode: <b style={{ color: liveMode ? '#1f6feb' : '#d29922' }}>{liveMode ? 'Live — conversions sent to Google Ads' : 'Validate-only — no conversions recorded'}</b>
            </div>
            {!config?.enabled ? (
              <div style={{ fontSize: 12, color: '#8b949e' }}>Enabled must be on to process the queue.</div>
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <button
                  className="btn btn-primary"
                  onClick={runQueueNow}
                  disabled={runningQueue}
                >
                  {runningQueue ? 'Running…' : 'Run queue now'}
                </button>
                {queueResult && (
                  <span style={{ fontSize: 12, color: '#8b949e' }}>
                    {queueResult.reason ? (
                      <span>Skipped — {queueResult.reason}</span>
                    ) : (
                      <span>
                        {queueResult.processed} processed ·{' '}
                        {queueResult.accepted > 0 && <span style={{ color: '#3fb950' }}>{queueResult.accepted} accepted · </span>}
                        {queueResult.validated > 0 && <span style={{ color: '#58a6ff' }}>{queueResult.validated} validated · </span>}
                        {queueResult.retrying > 0 && <span style={{ color: '#d29922' }}>{queueResult.retrying} retrying · </span>}
                        {queueResult.rejected > 0 && <span style={{ color: '#f85149' }}>{queueResult.rejected} rejected · </span>}
                        {queueResult.expired > 0 && <span style={{ color: '#484f58' }}>{queueResult.expired} expired</span>}
                      </span>
                    )}
                  </span>
                )}
              </div>
            )}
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
                    <td style={{ padding: '5px 8px 5px 0', color: row.click_id_type ? '#e6edf3' : '#484f58' }}>
                      {row.click_id_type ? `${row.click_id_type} · ${row.click_source}` : '—'}
                    </td>
                    <td style={{ padding: '5px 8px 5px 0', color: '#8b949e', fontSize: 11 }}>
                      {row.consent_ad_user_data !== 'UNSPECIFIED' ? row.consent_ad_user_data : '—'}
                    </td>
                    <td style={{ padding: '5px 8px 5px 0' }}><StatusBadge status={row.status} /></td>
                    <td style={{ padding: '5px 8px 5px 0', color: '#f85149', maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {row.error ? row.error.slice(0, 80) : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
}
