import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';

function StatusTag({ status }) {
  const color = status === 'Live' ? '#3fb950' : status === 'Test mode' ? '#d29922' : '#8b949e';
  return <span style={{ color, fontWeight: 600 }}>{status}</span>;
}

export function MetaCapiSection({ store }) {
  const [metaCfg, setMetaCfg] = useState(null);
  const [status, setStatus] = useState(null);
  const [testCode, setTestCode] = useState('');
  const [datasetId, setDatasetId] = useState('');
  const [saving, setSaving] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendResult, setSendResult] = useState(null);
  const [runningQueue, setRunningQueue] = useState(false);
  const [queueResult, setQueueResult] = useState(null);
  const [backfilling, setBackfilling] = useState(false);
  const [backfillResult, setBackfillResult] = useState(null);
  const [goingLive, setGoingLive] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    setError('');
    api(`/api/tracking/meta-config/${store}`)
      .then((data) => {
        setMetaCfg(data.settings || {});
        setStatus(data.status || null);
        setTestCode(data.settings?.test_event_code || '');
        setDatasetId(data.settings?.dataset_id || '');
      })
      .catch((err) => setError(err.message));
  }, [store]);

  useEffect(() => { load(); }, [load]);

  const save = async (patch) => {
    setSaving(true);
    setError('');
    try {
      await api(`/api/tracking/meta-config/${store}`, {
        method: 'PUT', body: patch,
      });
      load();
    } catch (err) { setError(err.message); }
    setSaving(false);
  };

  const statusLabel = metaCfg?.live ? 'Live' : metaCfg?.test_event_code ? 'Test mode' : 'Off';
  const hasToken = Boolean(metaCfg?.token_configured ?? metaCfg?.has_token);

  return (
    <div>
      {error && <div style={{ color: '#f85149', marginBottom: 10, fontSize: 12 }}>{error}</div>}

      <div style={{ display: 'flex', gap: 16, alignItems: 'center', marginBottom: 16, flexWrap: 'wrap' }}>
        <StatusTag status={statusLabel} />
        <span style={{ fontSize: 12, color: hasToken ? '#3fb950' : '#f85149' }}>
          Token {hasToken ? '✓' : '✗'}
        </span>
        {statusLabel === 'Test mode' && (
          <span style={{ fontSize: 11, color: '#8b949e' }}>Test events still count in Meta</span>
        )}
      </div>

      <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 12, flexWrap: 'wrap' }}>
        <label style={{ fontSize: 12, color: '#8b949e' }}>Dataset (Pixel) ID</label>
        <input
          value={datasetId}
          onChange={(e) => setDatasetId(e.target.value)}
          style={{ width: 160, fontSize: 12 }}
          className="form-control form-control-sm"
          placeholder="e.g. 1234567890"
        />
        <label style={{ fontSize: 12, color: '#8b949e' }}>Test event code</label>
        <input
          value={testCode}
          onChange={(e) => setTestCode(e.target.value)}
          style={{ width: 120, fontSize: 12 }}
          className="form-control form-control-sm"
          placeholder="TEST12345"
        />
        <button
          className="btn btn-sm"
          onClick={() => save({ dataset_id: datasetId, test_event_code: testCode })}
          disabled={saving}
          style={{ fontSize: 12 }}
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>

      {(metaCfg?.dataset_source || metaCfg?.dataset_id_source) && (
        <div style={{ fontSize: 11, color: '#6e7681', marginBottom: 12 }}>
          Dataset source: {metaCfg.dataset_source || metaCfg.dataset_id_source}
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 16 }}>
        <button
          className="btn btn-sm btn-primary"
          onClick={async () => {
            setSending(true); setSendResult(null);
            try {
              const r = await api(`/api/tracking/meta-test-event/${store}`, { method: 'POST', body: {} });
              setSendResult(r);
              load();
            } catch (err) { setSendResult({ error: err.message }); }
            setSending(false);
          }}
          disabled={sending}
          style={{ fontSize: 12 }}
        >
          {sending ? 'Sending…' : 'Send test event'}
        </button>

        <button
          className="btn btn-sm"
          onClick={async () => {
            setRunningQueue(true); setQueueResult(null);
            try {
              const r = await api(`/api/tracking/run-meta-queue/${store}`, { method: 'POST', body: {} });
              setQueueResult(r);
              load();
            } catch (err) { setQueueResult({ error: err.message }); }
            setRunningQueue(false);
          }}
          disabled={runningQueue}
          style={{ fontSize: 12 }}
        >
          {runningQueue ? 'Running…' : 'Run queue now'}
        </button>

        <button
          className="btn btn-sm"
          onClick={async () => {
            setBackfilling(true); setBackfillResult(null);
            try {
              const r = await api(`/api/tracking/meta-backfill/${store}`, {
                method: 'POST', body: { days: 7 },
              });
              setBackfillResult(r);
            } catch (err) { setBackfillResult({ error: err.message }); }
            setBackfilling(false);
          }}
          disabled={backfilling}
          style={{ fontSize: 12 }}
        >
          {backfilling ? 'Backfilling…' : 'Backfill (7d)'}
        </button>
      </div>

      {sendResult && (
        <div style={{ fontSize: 12, marginBottom: 10, color: sendResult.error ? '#f85149' : '#3fb950' }}>
          {sendResult.error || `Test event sent. events_received: ${sendResult.events_received ?? '—'}`}
        </div>
      )}
      {queueResult && (
        <div style={{ fontSize: 12, marginBottom: 10, color: queueResult.error ? '#f85149' : '#e6edf3' }}>
          {queueResult.error || `Processed ${queueResult.processed ?? 0}, sent ${queueResult.sent ?? 0}, errors ${queueResult.errors ?? 0}`}
        </div>
      )}
      {backfillResult && (
        <div style={{ fontSize: 12, marginBottom: 10, color: backfillResult.error ? '#f85149' : '#e6edf3' }}>
          {backfillResult.error || `Ingested ${backfillResult.ingested ?? 0} of ${backfillResult.found ?? 0} orders`}
        </div>
      )}

      {/* Go live toggle */}
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 16, padding: '10px 0', borderTop: '1px solid #21262d' }}>
        <span style={{ fontSize: 13 }}>Go live</span>
        <button
          className={`btn btn-sm ${metaCfg?.live ? 'btn-danger' : 'btn-primary'}`}
          onClick={async () => {
            const on = !metaCfg?.live;
            if (on && !confirm('Turn on live Meta CAPI sends? Orders will be sent to Meta.')) return;
            setGoingLive(true);
            try {
              await api(`/api/tracking/meta-go-live/${store}`, {
                method: 'POST', body: { on },
              });
              load();
            } catch (err) { setError(err.message); }
            setGoingLive(false);
          }}
          disabled={goingLive}
          style={{ fontSize: 12 }}
        >
          {goingLive ? '…' : metaCfg?.live ? 'Turn OFF' : 'Turn ON'}
        </button>
      </div>

      {/* Dedupe warning */}
      <div style={{ fontSize: 11, color: '#d29922', marginBottom: 16 }}>
        Meta deduplicates by event_id (= order ID). Check Shopify's Facebook & Instagram app data sharing so Purchases aren't double-sent. Confirm "Deduplicated" in Events Manager before Go live.
      </div>

      {/* R80: optional funnel forwarding */}
      <div style={{ marginBottom: 16 }}>
        <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>Funnel events (optional)</div>
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, marginBottom: 4 }}>
          <input
            type="checkbox"
            checked={Boolean(metaCfg?.forward_atc)}
            disabled={saving}
            onChange={() => save({ forward_atc: !metaCfg?.forward_atc })}
          />
          Send AddToCart to Meta
        </label>
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, marginBottom: 6 }}>
          <input
            type="checkbox"
            checked={Boolean(metaCfg?.forward_ic)}
            disabled={saving}
            onChange={() => save({ forward_ic: !metaCfg?.forward_ic })}
          />
          Send InitiateCheckout to Meta
        </label>
        <div style={{ fontSize: 11, color: '#d29922', marginBottom: 6 }}>
          Only turn on if Meta's own browser pixel is NOT already sending AddToCart / InitiateCheckout — our event ids are Shopify's and won't dedupe against it. Needs the pixel re-pasted for best match (fbp/fbc). Respects consent; never sends email/phone.
        </div>
        {status?.funnel && (['atc', 'ic']).map((k) => {
          const f = status.funnel[k] || {};
          const sentN = (f.sent || 0) + (f.test_sent || 0);
          return (
            <div key={k} style={{ fontSize: 11, color: '#8b949e' }}>
              {k === 'atc' ? 'AddToCart' : 'InitiateCheckout'}: sent {sentN} · queued {(f.queued || 0) + (f.retrying || 0)} · rejected {f.rejected || 0}
            </div>
          );
        })}
      </div>

      {/* Recent sends */}
      {status?.recent?.length > 0 && (
        <div style={{ marginBottom: 16 }}>
          <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>Recent sends</div>
          <div style={{ fontSize: 11 }}>
            {status.recent.map((r, i) => (
              <div key={i} style={{ padding: '3px 0', borderBottom: '1px solid #21262d', display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                <span style={{ color: r.status === 'sent' || r.status === 'test_sent' ? '#3fb950' : r.status === 'rejected' ? '#f85149' : '#8b949e' }}>{r.status}</span>
                <span>{r.order_name || r.order_id}</span>
                <span>{r.value ? `${r.currency} ${r.value}` : ''}</span>
                <span style={{ color: '#6e7681' }}>{r.fields_present || ''}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Match quality hints */}
      {status?.match_hints && (
        <div style={{ fontSize: 11, color: '#8b949e' }}>
          Match hints: {Object.entries(status.match_hints).map(([k, v]) => `${k}: ${v}`).join(', ')}
        </div>
      )}

      {/* Counts */}
      {status?.counts && (
        <div style={{ fontSize: 11, color: '#8b949e', marginTop: 6 }}>
          Total: {status.counts.total || 0} | Sent: {status.counts.sent || 0} | Test: {status.counts.test_sent || 0} | Queued: {status.counts.queued || 0} | Rejected: {status.counts.rejected || 0}
        </div>
      )}
    </div>
  );
}
