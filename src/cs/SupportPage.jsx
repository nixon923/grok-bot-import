import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import { Seg } from '../Sheet.jsx';

const PRESETS = [
  ['review', 'Needs review', 'drafted,needs_info'],
  ['ready', 'Ready to send', 'approved,qa_approved'],
  ['qa', 'QA hold', 'qa_hold'],
  ['esc', 'Escalated', 'escalated'],
  ['spam', 'Spam', 'spam'],
  ['closed', 'Closed', 'closed,sent'],
  ['all', 'All', ''],
];

const INTENTS = ['', 'WISMO', 'DELAY', 'CANCEL', 'MODIFY', 'RETURN_COM', 'SIZE', 'NAD', 'DEFECT', 'WRONG_ITEM', 'MISSING_ITEM', 'BILLING', 'SIZE_LABEL', 'ORIGIN', 'DISPUTE', 'NOISE', 'OTHER'];

const ACTION_LABELS = {
  offer_partial_refund_30: 'Offer 30%',
  offer_partial_refund_50: 'Offer 50%',
  ask_order_number: 'Ask order #',
  ask_photo: 'Ask photo',
  provide_tracking: 'Tracking',
  cancel_order: 'Cancel',
  update_address: 'Address',
  issue_discount_code: 'Code',
  escalate_dispute: 'Dispute',
  escalate_other: 'Escalate',
  none: '—',
};

export function timeAgoShort(iso) {
  if (!iso) return '';
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const h = Math.floor(ms / 3600000);
  if (h < 1) return `${Math.max(1, Math.floor(ms / 60000))}m`;
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function money(amount, currency) {
  const symbol = { USD: '$', GBP: '£', EUR: '€' }[currency] || '';
  return `${symbol}${Number(amount).toFixed(2)}`;
}

function actionLabel(ticket) {
  const label = ACTION_LABELS[ticket.action_type] || ticket.action_type || '—';
  try {
    const action = typeof ticket.action === 'object' && ticket.action ? ticket.action : JSON.parse(ticket.action_json || 'null');
    if (action?.amount) return `${label} · ${money(action.amount, action.currency)}`;
  } catch { /* no action json */ }
  return label;
}

export function SupportPage() {
  const [summary, setSummary] = useState(null);
  const [tickets, setTickets] = useState(null);
  const [store, setStore] = useState('');
  const [preset, setPreset] = useState('review');
  const [intent, setIntent] = useState('');
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState(new Set());
  const [cursor, setCursor] = useState(0);
  const [openId, setOpenId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [busy, setBusy] = useState(false);
  const editorRef = useRef(null);
  const seq = useRef(0);

  const flash = useCallback((message) => {
    setToast(message);
    setTimeout(() => setToast(''), 3500);
  }, []);

  const loadSummary = useCallback(() => api('/api/cs/summary').then(setSummary).catch(() => {}), []);

  const load = useCallback(() => {
    const id = ++seq.current;
    const params = new URLSearchParams();
    if (store) params.set('store', store);
    const status = PRESETS.find(([key]) => key === preset)?.[2];
    if (status) params.set('status', status);
    if (intent) params.set('intent', intent);
    if (q) params.set('q', q);
    return api(`/api/cs/tickets?${params}`)
      .then((body) => {
        if (id !== seq.current) return;
        setTickets(body.tickets);
        setError('');
        setCursor((index) => Math.min(index, Math.max(0, body.tickets.length - 1)));
      })
      .catch((err) => { if (id === seq.current) setError(err.message || 'Could not load tickets.'); });
  }, [store, preset, intent, q]);

  useEffect(() => { loadSummary(); }, [loadSummary]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const timer = setTimeout(() => setQ(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);

  const openTicket = useCallback((id) => {
    setOpenId(id);
    setDetail(null);
    api(`/api/cs/tickets/${id}`).then(setDetail).catch((err) => flash(err.message || 'Could not open the ticket.'));
  }, [flash]);

  const refresh = useCallback(async (keepOpen = true) => {
    await Promise.all([load(), loadSummary()]);
    if (keepOpen && openId) {
      api(`/api/cs/tickets/${openId}`).then(setDetail).catch(() => {});
    }
  }, [load, loadSummary, openId]);

  async function act(pathname, body, done) {
    setBusy(true);
    try {
      await api(pathname, { method: 'POST', body: body || {} });
      if (done) flash(done);
      await refresh();
    } catch (err) {
      flash(err.message || 'Action failed');
    } finally {
      setBusy(false);
    }
  }

  const approve = useCallback((id, editedBody) => {
    const body = editedBody ? { edited_body: editedBody } : {};
    return act(`/api/cs/tickets/${id}/approve`, body, 'Approved');
  }, [refresh]); // eslint-disable-line react-hooks/exhaustive-deps

  async function runNow() {
    setBusy(true);
    flash('Running…');
    try {
      const body = await api('/api/cs/run', { method: 'POST', body: store ? { store_slug: store } : {} });
      const runs = body.result.status ? [body.result] : Object.values(body.result);
      const pulled = runs.reduce((sum, run) => sum + (run.pulled || 0), 0);
      const drafted = runs.reduce((sum, run) => sum + (run.drafted || 0), 0);
      flash(`Run done · ${pulled} pulled · ${drafted} drafted`);
      await refresh(false);
    } catch (err) {
      flash(err.message || 'Run failed');
    } finally {
      setBusy(false);
    }
  }

  async function sendApproved() {
    const ready = (tickets || []).filter((t) => ['approved', 'qa_approved'].includes(t.status)).map((t) => t.id);
    const ids = ready.length ? ready : null;
    setBusy(true);
    try {
      const list = ids || (await api('/api/cs/tickets?status=approved,qa_approved')).tickets.map((t) => t.id);
      if (!list.length) { flash('Nothing ready to send'); return; }
      const body = await api('/api/cs/tickets/bulk-send', { method: 'POST', body: { ids: list } });
      const sent = body.results.filter((row) => row.sent).length;
      const failed = body.results.length - sent;
      flash(failed ? `${sent} sent · ${failed} failed` : `${sent} sent${summary?.mock ? ' (mock)' : ''}`);
      await refresh();
    } catch (err) {
      flash(err.message || 'Send failed');
    } finally {
      setBusy(false);
    }
  }

  async function bulkApprove() {
    const ids = [...picked];
    if (!ids.length) return;
    setBusy(true);
    try {
      const body = await api('/api/cs/tickets/bulk-approve', { method: 'POST', body: { ids } });
      const ok = body.results.filter((row) => row.status).length;
      flash(`${ok} approved`);
      setPicked(new Set());
      await refresh();
    } catch (err) {
      flash(err.message || 'Approve failed');
    } finally {
      setBusy(false);
    }
  }

  // Keyboard: J/K move, A approve, E edit, S spam, Esc close.
  useEffect(() => {
    function onKey(event) {
      const tag = event.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || event.metaKey || event.ctrlKey) {
        if (event.key === 'Escape') event.target.blur();
        return;
      }
      const rows = tickets || [];
      const key = event.key.toLowerCase();
      if (key === 'j' || key === 'k') {
        event.preventDefault();
        const next = key === 'j' ? Math.min(rows.length - 1, cursor + 1) : Math.max(0, cursor - 1);
        setCursor(next);
        if (openId && rows[next]) openTicket(rows[next].id);
      } else if (key === 'escape') {
        setOpenId(null);
        setDetail(null);
      } else if (rows[cursor]) {
        const current = openId || rows[cursor].id;
        if (key === 'enter' && !openId) openTicket(rows[cursor].id);
        else if (key === 'a' && !busy) approve(current);
        else if (key === 's' && !busy) act(`/api/cs/tickets/${current}/spam`, {}, 'Marked spam');
        else if (key === 'e') {
          if (!openId) openTicket(rows[cursor].id);
          setTimeout(() => editorRef.current?.focus(), 50);
        }
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [tickets, cursor, openId, busy, approve, openTicket]); // eslint-disable-line react-hooks/exhaustive-deps

  function onPick(id) {
    setPicked((old) => {
      const next = new Set(old);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  const counts = summary?.counts?.[store || '_all'] || {};
  const presetCount = (statuses) => (statuses ? statuses.split(',').reduce((sum, s) => sum + (counts[s] || 0), 0) : Object.values(counts).reduce((a, b) => a + b, 0));
  const lastRun = summary?.last_run;
  const readyCount = summary?.ready_to_send || 0;
  const rows = tickets || [];
  const showStoreColumn = !store;

  return (
    <div className="cs">
      <header className="spy2-head">
        <div className="spy2-title">
          <h1>Support</h1>
          <p>
            {lastRun ? `Last run ${timeAgoShort(lastRun.finished_at || lastRun.started_at)} ago · ${lastRun.pulled} pulled · ${lastRun.drafted} drafted · ${lastRun.spam} spam` : 'No runs yet'}
            {summary?.mock ? <span className="ads-sample cs-mock"> Sample mail</span> : null}
          </p>
        </div>
        <button type="button" className="spy2-text" disabled={busy} onClick={runNow}>Run now</button>
        <button type="button" className="spy2-primary cs-send" disabled={busy || !readyCount} onClick={sendApproved}>
          Send approved{readyCount ? ` (${readyCount})` : ''}
        </button>
      </header>

      <Seg
        label="Store"
        value={store}
        options={[['', 'All'], ['adler-house', 'Adler House'], ['adler-bay', 'Adler Bay']]}
        onChange={(next) => { setStore(next); setPicked(new Set()); }}
      />

      <div className="ads-presets">
        <Seg
          label="Preset"
          value={preset}
          options={PRESETS.map(([key, label, statuses]) => [key, label, presetCount(statuses)])}
          onChange={(next) => { setPreset(next); setPicked(new Set()); setCursor(0); }}
        />
      </div>

      <div className="cs-filters">
        <select aria-label="Intent" value={intent} onChange={(event) => setIntent(event.target.value)}>
          {INTENTS.map((value) => <option key={value} value={value}>{value || 'All intents'}</option>)}
        </select>
        <input
          className="spy-search cs-search"
          type="search"
          placeholder="Search email, subject or order #"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      </div>

      {error ? <p className="spy2-error" role="alert">{error}</p> : null}
      {tickets === null && !error ? <p className="spy2-empty">Loading…</p> : null}
      {tickets && rows.length === 0 ? (
        <p className="spy2-empty">No tickets here · <button type="button" className="ads-clear" onClick={() => { setPreset('all'); setIntent(''); setSearch(''); }}>Clear</button></p>
      ) : null}

      {rows.length > 0 ? (
        <table className="cs-table">
          <thead>
            <tr>
              <th className="cs-check" aria-label="Select" />
              {showStoreColumn ? <th>Store</th> : null}
              <th>Customer</th>
              <th>Order</th>
              <th>Intent</th>
              <th>Action</th>
              <th>Age</th>
              <th>Status</th>
              <th className="cs-preview-col">Draft</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((ticket, index) => (
              <tr
                key={ticket.id}
                className={`${index === cursor ? 'cs-cursor' : ''} ${openId === ticket.id ? 'cs-open' : ''}`}
                onClick={() => { setCursor(index); openTicket(ticket.id); }}
              >
                <td className="cs-check" onClick={(event) => event.stopPropagation()}>
                  <input type="checkbox" aria-label="Select ticket" checked={picked.has(ticket.id)} onChange={() => onPick(ticket.id)} />
                </td>
                {showStoreColumn ? <td className="cs-dim">{ticket.store_slug === 'adler-bay' ? 'Bay' : 'House'}</td> : null}
                <td>
                  <span className="cs-name">{ticket.customer_name || '—'}</span>
                  <span className="cs-dim cs-email">{ticket.customer_email}</span>
                </td>
                <td className="cs-dim">{ticket.order_number || '—'}</td>
                <td>{ticket.intent || '—'}</td>
                <td className="cs-dim">{actionLabel(ticket)}</td>
                <td className="cs-dim">{timeAgoShort(ticket.last_inbound_at)}</td>
                <td><span className={`cs-status cs-${ticket.status}`}>{ticket.status.replace('_', ' ')}</span></td>
                <td className="cs-preview-col cs-dim">{ticket.draft_preview}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}

      {rows.length > 0 ? (
        <ul className="cs-cards">
          {rows.map((ticket) => (
            <li key={ticket.id}>
              <button type="button" className="cs-card" onClick={() => openTicket(ticket.id)}>
                <span className="cs-card-top">
                  <b>{ticket.customer_name || ticket.customer_email || '—'}</b>
                  <span className={`cs-status cs-${ticket.status}`}>{ticket.status.replace('_', ' ')}</span>
                </span>
                <span className="cs-card-mid">{ticket.subject || '(no subject)'}</span>
                <span className="cs-card-sub cs-dim">
                  {ticket.intent || '—'} · {actionLabel(ticket)} · {ticket.order_number || 'no order'} · {timeAgoShort(ticket.last_inbound_at)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {picked.size ? (
        <div className="spy2-bar">
          <span>{picked.size} selected</span>
          <button type="button" className="ghost" onClick={() => setPicked(new Set())}>Clear</button>
          <button type="button" className="primary" disabled={busy} onClick={bulkApprove}>Approve</button>
        </div>
      ) : null}

      {openId ? (
        <TicketDetail
          detail={detail}
          busy={busy}
          editorRef={editorRef}
          onClose={() => { setOpenId(null); setDetail(null); }}
          onApprove={(editedBody) => approve(openId, editedBody)}
          onReject={(note) => act(`/api/cs/tickets/${openId}/reject`, { note }, 'Rejected')}
          onEscalate={() => act(`/api/cs/tickets/${openId}/reject`, { escalate: true, note: 'escalated from desk' }, 'Escalated')}
          onSpam={() => act(`/api/cs/tickets/${openId}/spam`, {}, 'Marked spam')}
          onQa={(decision) => act(`/api/cs/tickets/${openId}/qa`, { decision }, decision === 'approve' ? 'QA approved' : 'QA rejected')}
        />
      ) : null}

      {toast ? <div className="spy2-toast">{toast}</div> : null}
    </div>
  );
}

function TicketDetail({ detail, busy, editorRef, onClose, onApprove, onReject, onEscalate, onSpam, onQa }) {
  const ticket = detail?.ticket;
  const [body, setBody] = useState('');
  useEffect(() => { setBody(detail?.draft?.body || ''); }, [detail?.draft?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const facts = ticket?.facts;
  const action = ticket?.action;
  const edited = body !== (detail?.draft?.body || '');

  return (
    <div className="cs-detail" role="dialog" aria-modal="true" aria-label="Ticket">
      <button className="scrim" type="button" aria-label="Close ticket" onClick={onClose} />
      <section className="cs-pane">
        {!ticket ? <p className="spy2-empty">Loading…</p> : (
          <>
            <header className="cs-pane-head">
              <div>
                <h2>{ticket.subject || '(no subject)'}</h2>
                <p className="cs-dim">{ticket.customer_name} · {ticket.customer_email} · <span className={`cs-status cs-${ticket.status}`}>{ticket.status.replace('_', ' ')}</span></p>
              </div>
              <button type="button" className="spy2-icon" aria-label="Close" onClick={onClose}>✕</button>
            </header>

            <div className="cs-facts">
              <p className="cs-facts-line">
                <b>{ticket.intent || '—'}</b> · {actionLabel(ticket)}
                {ticket.risk && ticket.risk !== 'none' ? <span className="cs-risk"> · risk: {ticket.risk}</span> : null}
              </p>
              {facts?.found ? (
                <p className="cs-dim">
                  {facts.order_number} · {facts.financial_status} / {facts.fulfillment_status} · {money(facts.paid_total, facts.currency)}
                  {facts.tracking ? <> · <a href={facts.tracking.url || `https://t.17track.net/en#nums=${facts.tracking.number}`} target="_blank" rel="noreferrer">{facts.tracking.number}</a></> : null}
                  {facts.delivered_at ? ` · delivered ${String(facts.delivered_at).slice(0, 10)}` : ''}
                  {facts.has_open_dispute ? ' · OPEN DISPUTE' : ''}
                </p>
              ) : <p className="cs-dim">No order matched.</p>}
              {action?.include_full_return ? <p className="cs-dim">Full-return option required ({ticket.store_slug === 'adler-bay' ? 'UK' : 'EU'} rules).</p> : null}
            </div>

            <div className="cs-thread">
              {(detail.messages || []).map((message) => (
                <article key={message.id} className={`cs-msg cs-msg-${message.direction}`}>
                  <p className="cs-dim">{message.direction === 'in' ? message.from_email || 'Customer' : 'Support'} · {String(message.sent_at || '').slice(0, 16).replace('T', ' ')}</p>
                  <pre>{message.body_text}</pre>
                </article>
              ))}
            </div>

            {detail.draft ? (
              <div className="cs-editor">
                <p className="cs-dim">
                  Draft v{detail.draft.version} · {detail.draft.model}
                  {detail.draft.qa_ok ? ' · QA ok' : ` · QA: ${detail.draft.qa_reasons || 'flagged'}`}
                </p>
                <textarea ref={editorRef} rows={10} value={body} onChange={(event) => setBody(event.target.value)} aria-label="Draft reply" />
              </div>
            ) : <p className="spy2-empty">No draft.</p>}

            <div className="cs-actions">
              {ticket.status === 'qa_hold' ? (
                <>
                  <button type="button" className="spy2-primary" disabled={busy} onClick={() => onQa('approve')}>QA approve</button>
                  <button type="button" className="ghost" disabled={busy} onClick={() => onQa('reject')}>QA reject</button>
                </>
              ) : (
                <>
                  <button type="button" className="spy2-primary" disabled={busy || !detail.draft} onClick={() => onApprove(edited ? body : undefined)}>
                    {edited ? 'Edit & approve' : 'Approve'}
                  </button>
                  <button type="button" className="ghost" disabled={busy} onClick={() => onReject('rejected from desk')}>Reject</button>
                </>
              )}
              <button type="button" className="ghost" disabled={busy} onClick={onEscalate}>Escalate</button>
              <button type="button" className="ghost cs-danger" disabled={busy} onClick={onSpam}>Spam</button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
