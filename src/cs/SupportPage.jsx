import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, csAgentId, setCsAgentId } from '../api.js';
import { Seg } from '../Sheet.jsx';
import { QaDashboard } from './QaDashboard.jsx';
import { inDays, inHours, localInputToIso, tomorrowAt, whenLabel } from './time.js';

const PRESETS = [
  ['review', 'Needs review', 'drafted,needs_info'],
  ['ready', 'Ready to send', 'approved,qa_approved'],
  ['qa', 'QA hold', 'qa_hold'],
  ['esc', 'Escalated', 'escalated'],
  ['spam', 'Spam', 'spam'],
  ['closed', 'Closed', 'closed,sent'],
  ['all', 'All', ''],
];

// Queue chips (R91): server-side views, counted from /cs/summary.
const VIEWS = [
  ['mgr', 'Needs manager', 'needs_manager'],
  ['snoozed', 'Snoozed', 'snoozed'],
  ['sched', 'Scheduled', 'scheduled'],
  ['likely', 'Likely spam', 'likely_spam'],
];

const MONEY_ACTIONS = new Set(['offer_partial_refund_30', 'offer_partial_refund_50', 'issue_refund', 'cancel_order']);
const MANAGER_TIP = 'Manager approval required';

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

const CLOSED = new Set(['sent', 'closed', 'spam']);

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

function parseAction(ticket) {
  if (ticket.action && typeof ticket.action === 'object') return ticket.action;
  try { return JSON.parse(ticket.action_json || 'null'); } catch { return null; }
}

function actionLabel(ticket) {
  const label = ACTION_LABELS[ticket.action_type] || ticket.action_type || '—';
  const action = parseAction(ticket);
  if (action?.amount) return `${label} · ${money(action.amount, action.currency)}`;
  return label;
}

function trackUrl(tracking) {
  if (!tracking?.number) return '';
  return tracking.url || `https://t.17track.net/en#nums=${tracking.number}`;
}

function initials(name) {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words.map((w) => w[0]).join('') : String(name || '?').slice(0, 2)).slice(0, 2).toUpperCase();
}

// Claude drafting queue: who wrote the draft, and how long until Gemini takes over.
function minutesLeft(ticket, fallback) {
  const queued = Date.parse(ticket.claude_queued_at);
  if (!Number.isFinite(queued)) return fallback;
  return Math.max(0, Math.ceil(fallback - (Date.now() - queued) / 60000));
}

function isNonEnglish(ticket, locale) {
  const lang = String(ticket?.customer_language || '').trim().toLowerCase();
  if (lang && !lang.startsWith('en')) return true;
  return Boolean(locale) && !String(locale).toLowerCase().startsWith('en');
}

function DraftBadges({ ticket, source, fallback }) {
  const waiting = ticket.draft_status === 'pending_claude';
  return (
    <>
      {waiting ? <span className="cs-tag cs-wait" title={`Gemini takes over after ${fallback} min`}>Waiting for Claude… {minutesLeft(ticket, fallback)}m</span> : null}
      {!waiting && source === 'claude' ? <span className="cs-tag">Drafted by Claude</span> : null}
      {!waiting && (source === 'gemini' || source === 'template') ? <span className="cs-tag cs-dim">Drafted by Gemini</span> : null}
      {ticket.needs_manager ? <span className="cs-tag cs-risk" title={ticket.manager_reason || ''}>Needs manager</span> : null}
      {ticket.claude_is_spam ? <span className="cs-tag cs-risk">Claude: looks like spam</span> : null}
      {ticket.manager_escalated ? <span className="cs-tag cs-risk" title={ticket.manager_reason || ''}>Escalated to manager</span> : null}
      {ticket.auto_sent ? <span className="cs-tag">Auto-sent</span> : null}
    </>
  );
}

function slaLabel(sla) {
  if (!sla || sla.state === 'ok' || sla.state === 'done') return '';
  return sla.state === 'overdue' ? 'overdue' : 'due soon';
}

// Overdue first, then oldest inbound first: the order a person works the queue in.
function sortReview(rows) {
  const rank = (t) => (t.sla?.state === 'overdue' ? 0 : 1);
  return [...rows].sort((a, b) => rank(a) - rank(b) || String(a.last_inbound_at).localeCompare(String(b.last_inbound_at)));
}

function stamp(iso) {
  return String(iso || '').slice(0, 16).replace('T', ' ');
}

export function SupportPage() {
  const [summary, setSummary] = useState(null);
  const [storeData, setStoreData] = useState(null);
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
  const [context, setContext] = useState(null);
  const [macros, setMacros] = useState([]);
  const [fallback, setFallback] = useState(30);
  const [agents, setAgents] = useState([]);
  const [agentId, setAgentId] = useState(() => csAgentId());
  const [assigned, setAssigned] = useState('');
  const [showQa, setShowQa] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [busy, setBusy] = useState(false);
  const editorRef = useRef(null);
  const rowsRef = useRef([]);
  const seq = useRef(0);

  const flash = useCallback((message) => {
    setToast(message);
    setTimeout(() => setToast(''), 3500);
  }, []);

  const loadSummary = useCallback(() => api('/api/cs/summary').then(setSummary).catch(() => {}), []);
  const loadStores = useCallback(() => api('/api/cs/stores').then(setStoreData).catch(() => {}), []);
  const loadAgents = useCallback(() => api('/api/cs/agents').then((body) => {
    const active = (body.agents || []).filter((a) => a.active);
    setAgents(active);
    if (agentId && !active.some((a) => String(a.id) === String(agentId))) { setCsAgentId(''); setAgentId(''); }
  }).catch(() => {}), [agentId]);
  useEffect(() => { loadAgents(); }, [loadAgents]);
  const me = agents.find((a) => String(a.id) === String(agentId)) || null;
  const canManage = !me || me.role === 'manager'; // Admin acts as manager; workflow role only
  useEffect(() => { api('/api/cs/claude-queue/status').then((body) => setFallback(body.fallback_minutes || 30)).catch(() => {}); }, []);

  const load = useCallback(() => {
    const id = ++seq.current;
    const params = new URLSearchParams();
    if (store) params.set('store', store);
    const status = PRESETS.find(([key]) => key === preset)?.[2];
    const view = VIEWS.find(([key]) => key === preset)?.[2];
    if (status) params.set('status', status);
    if (view) params.set('view', view);
    if (preset === 'all') params.set('snoozed', 'include');
    if (assigned) params.set('assigned', assigned);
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
  }, [store, preset, intent, q, assigned, agentId]);

  useEffect(() => { loadSummary(); loadStores(); }, [loadSummary, loadStores]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const timer = setTimeout(() => setQ(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);

  const rows = useMemo(() => {
    const list = tickets || [];
    return preset === 'review' ? sortReview(list) : list;
  }, [tickets, preset]);
  rowsRef.current = rows;

  const loadContext = useCallback((id, fresh = false) => {
    api(`/api/cs/tickets/${id}/context${fresh ? '?fresh=1' : ''}`).then(setContext).catch(() => setContext({ order: { found: false }, history: [], error: 'Could not load order context.' }));
  }, []);

  const openTicket = useCallback((id) => {
    setOpenId(id);
    setDetail(null);
    setContext(null);
    setMacros([]);
    api(`/api/cs/tickets/${id}`).then(setDetail).catch((err) => flash(err.message || 'Could not open the ticket.'));
    loadContext(id);
    api(`/api/cs/macros?ticket=${id}`).then((body) => setMacros(body.macros || [])).catch(() => {});
  }, [flash, loadContext]);

  const reloadDetail = useCallback((id = openId) => {
    if (id) api(`/api/cs/tickets/${id}`).then(setDetail).catch(() => {});
  }, [openId]);

  const refresh = useCallback(async (keepOpen = true) => {
    await Promise.all([load(), loadSummary()]);
    if (keepOpen) reloadDetail();
  }, [load, loadSummary, reloadDetail]);

  // While the open ticket waits for Claude, check every 30 s so the draft appears without a reload.
  const waitingOpen = detail?.ticket?.draft_status === 'pending_claude';
  useEffect(() => {
    if (!waitingOpen) return undefined;
    const timer = setInterval(() => { reloadDetail(); load(); }, 30000);
    return () => clearInterval(timer);
  }, [waitingOpen, reloadDetail, load]);

  // POST helper: every button on this page goes through here (one place that handles busy + errors).
  async function post(pathname, body, done) {
    setBusy(true);
    try {
      const result = await api(pathname, { method: 'POST', body: body || {} });
      if (done) flash(done);
      await refresh();
      return result;
    } catch (err) {
      flash(err.message || 'Action failed');
      return null;
    } finally {
      setBusy(false);
    }
  }

  const approve = useCallback((id, editedBody) => post(`/api/cs/tickets/${id}/approve`, editedBody ? { edited_body: editedBody } : {}, 'Approved'), [refresh]); // eslint-disable-line react-hooks/exhaustive-deps

  // Approve & Send: one explicit click. Money/risk comes back as qa_hold and needs a second click.
  async function approveSend(id, { editedBody, qaConfirm = false } = {}) {
    setBusy(true);
    try {
      const body = {};
      if (editedBody) body.edited_body = editedBody;
      if (qaConfirm) body.qa_confirm = true;
      const result = await api(`/api/cs/tickets/${id}/approve-send`, { method: 'POST', body });
      if (result.status === 'qa_hold') flash('Held for QA (money/risk)');
      else flash(result.warning ? `Sent · ${result.warning}` : (result.sent === 'mock' ? 'Recorded (mock)' : 'Sent'));
      const index = rowsRef.current.findIndex((t) => t.id === id);
      await Promise.all([load(), loadSummary()]);
      if (result.status === 'sent') {
        const next = rowsRef.current.filter((t) => t.id !== id)[Math.max(0, index)] || null;
        if (next && preset === 'review') openTicket(next.id); else reloadDetail(id);
      } else {
        reloadDetail(id);
      }
    } catch (err) {
      flash(err.message || 'Send failed');
      reloadDetail(id);
    } finally {
      setBusy(false);
    }
  }

  async function runNow() {
    setBusy(true);
    flash('Running…');
    try {
      const body = await api('/api/cs/run', { method: 'POST', body: store ? { store_slug: store } : {} });
      const results = body.result.status ? [body.result] : Object.values(body.result);
      const runs = results.filter((run, index) => results.findIndex((other) => other.id === run.id) === index);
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
    setBusy(true);
    try {
      const list = (await api('/api/cs/tickets?status=approved,qa_approved')).tickets.map((t) => t.id);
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
    const body = await post('/api/cs/tickets/bulk-approve', { ids });
    if (body) {
      flash(`${body.results.filter((row) => row.status).length} approved`);
      setPicked(new Set());
    }
  }

  function closeTicket() {
    setOpenId(null);
    setDetail(null);
    setContext(null);
  }

  // Keyboard: J/K move, A approve (no send), E edit, S spam, Esc close.
  useEffect(() => {
    function onKey(event) {
      const tag = event.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || event.metaKey || event.ctrlKey) {
        if (event.key === 'Escape') event.target.blur();
        return;
      }
      const key = event.key.toLowerCase();
      const list = rowsRef.current;
      if (key === 'j' || key === 'k') {
        event.preventDefault();
        const next = key === 'j' ? Math.min(list.length - 1, cursor + 1) : Math.max(0, cursor - 1);
        setCursor(next);
        if (list[next] && (openId || window.innerWidth >= 1100)) openTicket(list[next].id);
      } else if (key === 'escape') {
        closeTicket();
      } else if (list[cursor]) {
        const current = openId || list[cursor].id;
        if (key === 'enter' && !openId) openTicket(list[cursor].id);
        else if (key === 'a' && !busy) approve(current);
        else if (key === 's' && !busy) post(`/api/cs/tickets/${current}/spam`, {}, 'Marked spam');
        else if (key === 'e') {
          if (!openId) openTicket(list[cursor].id);
          setTimeout(() => editorRef.current?.focus(), 50);
        }
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cursor, openId, busy, approve, openTicket]); // eslint-disable-line react-hooks/exhaustive-deps

  function onPick(id) {
    setPicked((old) => {
      const next = new Set(old);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  function switchAgent(next) {
    setCsAgentId(next);
    setAgentId(next);
    setAssigned((old) => (old === 'me' && !next ? '' : old));
  }

  // Send later runs the same approval as Approve & Send but never sends now.
  async function scheduleSend(id, at, editedBody) {
    setBusy(true);
    try {
      const result = await api(`/api/cs/tickets/${id}/schedule-send`, { method: 'POST', body: { at, ...(editedBody ? { edited_body: editedBody } : {}) } });
      flash(result.scheduled ? `Scheduled · ${whenLabel(at)}` : 'Held for QA — a manager must confirm first');
      await refresh();
    } catch (err) {
      flash(err.message || 'Could not schedule');
    } finally {
      setBusy(false);
    }
  }

  const csStores = storeData?.stores || [];
  const storeIndex = (slug) => Math.max(0, csStores.findIndex((s) => s.store_slug === slug));
  const storeName = (slug) => csStores.find((s) => s.store_slug === slug)?.display_name || slug;
  const counts = summary?.counts?.[store || '_all'] || {};
  const viewCount = (view) => summary?.views?.[view] || 0;
  const presetCount = (statuses) => (statuses ? statuses.split(',').reduce((sum, s) => sum + (counts[s] || 0), 0) : Object.values(counts).reduce((a, b) => a + b, 0));
  const lastRun = summary?.last_run;
  const readyCount = summary?.ready_to_send || 0;
  const storeOptions = [['', 'All'], ...csStores.map((s) => [s.store_slug, s.display_name || s.store_slug])];
  const siblings = openId && detail?.ticket
    ? csStores.filter((s) => (s.mailbox_slug || s.store_slug) === ((csStores.find((x) => x.store_slug === detail.ticket.store_slug)?.mailbox_slug) || detail.ticket.store_slug))
    : [];

  return (
    <div className="cs cs3">
      <header className="spy2-head">
        <div className="spy2-title">
          <h1>Support</h1>
          <p>
            {lastRun ? `Last run ${timeAgoShort(lastRun.finished_at || lastRun.started_at)} ago · ${lastRun.pulled} pulled · ${lastRun.drafted} drafted · ${lastRun.spam} spam` : 'No runs yet'}
            {summary?.overdue ? <span className="cs-overdue-count"> · {summary.overdue} overdue</span> : null}
            {summary?.mock ? <span className="ads-sample cs-mock"> Sample mail</span> : null}
          </p>
        </div>
        <label className="cs-as">
          <span className="cs-dim">Working as</span>
          <select aria-label="Working as" value={agentId} onChange={(event) => switchAgent(event.target.value)}>
            <option value="">Admin</option>
            {agents.map((a) => <option key={a.id} value={a.id}>{a.name} · {a.role === 'manager' ? 'Manager' : 'VA'}</option>)}
          </select>
        </label>
        <button type="button" className={`spy2-text ${showQa ? 'cs-on' : ''}`} onClick={() => setShowQa((on) => !on)}>{showQa ? 'Tickets' : 'QA'}</button>
        <button type="button" className="spy2-text" disabled={busy} onClick={runNow}>Run now</button>
        <button type="button" className="spy2-primary cs-send" disabled={busy || !readyCount} onClick={sendApproved}>
          Send approved{readyCount ? ` (${readyCount})` : ''}
        </button>
      </header>

      {showQa ? <QaDashboard /> : null}
      <div className={`cs3-grid ${openId ? 'cs3-open' : ''}`} hidden={showQa}>
        <div className="cs3-list" role="region" aria-label="Tickets">
          <div className="cs3-filters">
            <Seg label="Store" value={store} options={storeOptions} onChange={(next) => { setStore(next); setPicked(new Set()); }} />
            <Seg
              label="Preset"
              value={preset}
              options={PRESETS.map(([key, label, statuses]) => [key, label, presetCount(statuses)])}
              onChange={(next) => { setPreset(next); setPicked(new Set()); setCursor(0); }}
            />
            <Seg
              label="Queues"
              value={preset}
              options={VIEWS.map(([key, label, view]) => [key, label, viewCount(view)])}
              onChange={(next) => { setPreset(next); setPicked(new Set()); setCursor(0); }}
            />
            <div className="cs-filters">
              <select aria-label="Assigned to" value={assigned} onChange={(event) => setAssigned(event.target.value)}>
                <option value="">Everyone</option>
                <option value="unassigned">Unassigned</option>
                {agentId ? <option value="me">Me</option> : null}
                {agents.map((a) => <option key={a.id} value={String(a.id)}>{a.name}</option>)}
              </select>
              <select aria-label="Intent" value={intent} onChange={(event) => setIntent(event.target.value)}>
                {INTENTS.map((value) => <option key={value} value={value}>{value || 'All intents'}</option>)}
              </select>
              <input className="spy-search cs-search" type="search" placeholder="Search email, subject or order #" value={search} onChange={(event) => setSearch(event.target.value)} />
            </div>
          </div>

          {error ? <p className="spy2-error" role="alert">{error}</p> : null}
          {tickets === null && !error ? <p className="spy2-empty">Loading…</p> : null}
          {tickets && rows.length === 0 ? (
            <p className="spy2-empty">No tickets here · <button type="button" className="ads-clear" onClick={() => { setPreset('all'); setIntent(''); setSearch(''); }}>Clear</button></p>
          ) : null}

          <ul className="cs3-rows">
            {rows.map((ticket, index) => (
              <li key={ticket.id}>
                <div
                  role="button"
                  tabIndex={0}
                  className={`cs3-row ${index === cursor ? 'cs-cursor' : ''} ${openId === ticket.id ? 'cs-open' : ''}`}
                  onClick={() => { setCursor(index); openTicket(ticket.id); }}
                  onKeyDown={(event) => { if (event.key === 'Enter') openTicket(ticket.id); }}
                >
                  <input
                    type="checkbox"
                    className="cs3-check"
                    aria-label="Select ticket"
                    checked={picked.has(ticket.id)}
                    onClick={(event) => event.stopPropagation()}
                    onChange={() => onPick(ticket.id)}
                  />
                  <div className="cs3-row-body">
                    <p className="cs3-row-top">
                      <b>{ticket.customer_name || ticket.customer_email || '—'}</b>
                      <span className="cs-dim">{timeAgoShort(ticket.last_inbound_at)}</span>
                    </p>
                    <p className="cs3-row-preview">{ticket.subject || ticket.draft_preview || '(no subject)'}{ticket.draft_preview ? <span className="cs-dim"> — {ticket.draft_preview}</span> : null}</p>
                    <p className="cs3-badges">
                      <span className={`cs-store-badge cs-sb-${storeIndex(ticket.store_slug) % 4}`} title={storeName(ticket.store_slug)}>{initials(storeName(ticket.store_slug))}</span>
                      <span className={`cs-status cs-${ticket.status}`}>{ticket.status.replace('_', ' ')}</span>
                      <DraftBadges ticket={ticket} source={ticket.draft_source} fallback={fallback} />
                      {ticket.intent ? <span className="cs-tag">{ticket.intent}</span> : null}
                      {ticket.action_type && ticket.action_type !== 'none' ? <span className="cs-tag cs-dim">{actionLabel(ticket)}</span> : null}
                      {ticket.assignee_name ? <span className="cs-tag" title={`Assigned to ${ticket.assignee_name}`}>@{ticket.assignee_name.split(' ')[0]}</span> : null}
                      {ticket.snoozed_until && ticket.snoozed_until > new Date().toISOString() ? <span className="cs-tag cs-dim">Snoozed · {whenLabel(ticket.snoozed_until)}</span> : null}
                      {ticket.scheduled_send_at && ['approved', 'qa_approved'].includes(ticket.status) ? <span className="cs-tag">Scheduled · {whenLabel(ticket.scheduled_send_at)}</span> : null}
                      {slaLabel(ticket.sla) ? <span className={`cs-sla cs-sla-${ticket.sla.state}`}>{slaLabel(ticket.sla)}</span> : null}
                      {ticket.risk && ticket.risk !== 'none' ? <span className="cs-risk-dot" title={`risk: ${ticket.risk}`} /> : null}
                    </p>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </div>

        <section className="cs3-center" aria-label="Conversation">
          {!openId ? <p className="spy2-empty cs3-placeholder">Select a ticket</p> : (
            <Conversation
              key={openId}
              detail={detail}
              busy={busy}
              mock={Boolean(summary?.mock)}
              fallback={fallback}
              editorRef={editorRef}
              macros={macros}
              siblings={siblings}
              mailboxes={storeData?.mailboxes || []}
              storeIndex={storeIndex}
              onBack={closeTicket}
              onApproveSend={(opts) => approveSend(openId, opts)}
              onApprove={(editedBody) => approve(openId, editedBody)}
              onReject={() => post(`/api/cs/tickets/${openId}/reject`, { note: 'rejected from desk' }, 'Rejected')}
              agents={agents}
              canManage={canManage}
              onAssign={(id) => post(`/api/cs/tickets/${openId}/assign`, { agent_id: id ? Number(id) : null })}
              onEscalate={(reason) => post(`/api/cs/tickets/${openId}/escalate-manager`, { reason }, 'Escalated to manager')}
              onResolve={() => post(`/api/cs/tickets/${openId}/resolve-manager`, {}, 'Manager review resolved')}
              onSnooze={(at) => post(`/api/cs/tickets/${openId}/snooze`, { until: at }, `Snoozed · ${whenLabel(at)}`)}
              onUnsnooze={() => post(`/api/cs/tickets/${openId}/unsnooze`, {}, 'Awake')}
              onSchedule={(at, editedBody) => scheduleSend(openId, at, editedBody)}
              onCancelSchedule={() => post(`/api/cs/tickets/${openId}/cancel-schedule`, {}, 'Schedule cancelled')}
              onNotSpam={() => post(`/api/cs/tickets/${openId}/not-spam`, {}, 'Not spam')}
              onSpam={() => post(`/api/cs/tickets/${openId}/spam`, {}, 'Marked spam')}
              onRedraft={async (instruction) => { if (await post(`/api/cs/tickets/${openId}/redraft`, { instruction }, 'New draft')) loadContext(openId); }}
              onQueueClaude={(instruction) => post(`/api/cs/tickets/${openId}/queue-claude`, { instruction }, 'Queued for Claude')}
              onMove={async (slug) => { if (await post(`/api/cs/tickets/${openId}/move`, { store_slug: slug }, 'Moved')) loadContext(openId, true); }}
              onNote={(text) => post(`/api/cs/tickets/${openId}/notes`, { body: text, author: 'desk' })}
            />
          )}
        </section>

        {openId ? (
          <div className="cs3-side" role="region" aria-label="Context">
            <ContextPane detail={detail} context={context} onRefresh={() => loadContext(openId, true)} />
          </div>
        ) : null}
      </div>

      {picked.size ? (
        <div className="spy2-bar">
          <span>{picked.size} selected</span>
          <button type="button" className="ghost" onClick={() => setPicked(new Set())}>Clear</button>
          <button type="button" className="primary" disabled={busy} onClick={bulkApprove}>Approve</button>
        </div>
      ) : null}

      {toast ? <div className="spy2-toast">{toast}</div> : null}
    </div>
  );
}

function Conversation({ detail, busy, mock, fallback, editorRef, macros, siblings, mailboxes, storeIndex, agents, canManage, onAssign, onResolve, onSnooze, onUnsnooze, onSchedule, onCancelSchedule, onNotSpam, onBack, onApproveSend, onApprove, onReject, onEscalate, onSpam, onRedraft, onQueueClaude, onMove, onNote }) {
  const ticket = detail?.ticket;
  const [body, setBody] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [regen, setRegen] = useState(false);
  const [regenMode, setRegenMode] = useState('gemini');
  const [instruction, setInstruction] = useState('');
  const [note, setNote] = useState('');
  const [menu, setMenu] = useState(null); // 'snooze' | 'later' | 'escalate'
  const [custom, setCustom] = useState('');
  const [reason, setReason] = useState('');
  const [trView, setTrView] = useState(() => (typeof window !== 'undefined' && window.innerWidth >= 1100 ? 'both' : 'orig'));

  useEffect(() => { setBody(detail?.draft?.body || ''); setConfirming(false); }, [detail?.draft?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (ticket && ticket.status !== 'qa_hold') setConfirming(false); }, [ticket?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!ticket) return <p className="spy2-empty">Loading…</p>;

  const store = detail.store || {};
  const action = ticket.action;
  const edited = body !== (detail.draft?.body || '');
  const done = CLOSED.has(ticket.status);
  const held = ticket.status === 'qa_hold';
  const waiting = ticket.draft_status === 'pending_claude';
  const nonEnglish = isNonEnglish(ticket, store.locale);
  const unresolved = body.match(/\{\{\w+\}\}/g) || [];
  const sendAs = mailboxes.flatMap((m) => m.send_as?.addresses || []).find((a) => a.store_slug === ticket.store_slug);
  const aliasMissing = sendAs?.status === 'missing';
  const fromLine = `${store.agent_name || 'Support'} <${store.support_email || 'no address set'}>`;
  const sendLabel = mock ? 'Approve & Record (mock)' : 'Approve & Send';
  const primary = held ? 'QA approve & send' : sendLabel;
  const managerOnly = !canManage && (MONEY_ACTIONS.has(ticket.action_type) || held);
  const tip = managerOnly ? MANAGER_TIP : undefined;
  const storeTz = store.timezone || 'America/Vancouver';
  const snoozedNow = ticket.snoozed_until && ticket.snoozed_until > new Date().toISOString();
  const scheduledNow = ticket.scheduled_send_at && ['approved', 'qa_approved'].includes(ticket.status);
  const needsManager = Boolean(ticket.needs_manager || ticket.manager_escalated || ticket.status === 'escalated');
  const lastInId = [...(detail.messages || [])].reverse().find((m) => m.direction === 'in')?.id;
  const draftEdited = Boolean(detail.draft) && body !== (detail.draft.body || '');
  const confirmText = action?.amount
    ? `This offers ${action.pct ? `${action.pct}% = ` : ''}${money(action.amount, action.currency)} — send now?`
    : `${ticket.risk && ticket.risk !== 'none' ? `Risk: ${ticket.risk}` : 'QA sample'} — send now?`;

  // Thread + internal notes, oldest first.
  const items = [
    ...(detail.messages || []).map((m) => ({ kind: 'msg', at: m.sent_at || m.created_at, m })),
    ...(detail.notes || []).map((n) => ({ kind: 'note', at: n.created_at, n })),
  ].sort((a, b) => String(a.at).localeCompare(String(b.at)));

  function insertMacro(text) {
    const el = editorRef.current;
    if (!el) { setBody((old) => `${old}${old ? '\n\n' : ''}${text}`); return; }
    const start = el.selectionStart ?? body.length;
    const end = el.selectionEnd ?? body.length;
    const next = `${body.slice(0, start)}${text}${body.slice(end)}`;
    setBody(next);
    setTimeout(() => { el.focus(); el.setSelectionRange(start + text.length, start + text.length); }, 0);
  }

  function clickPrimary() {
    if (held && !confirming) { setConfirming(true); return; }
    setConfirming(false);
    onApproveSend({ editedBody: edited ? body : undefined, qaConfirm: held });
  }

  function submitRegen(event) {
    event.preventDefault();
    if (regenMode === 'claude') onQueueClaude(instruction.trim());
    else onRedraft(instruction.trim());
    setRegen(false);
    setInstruction('');
  }

  function openRegen(mode) {
    if (regen && regenMode === mode) { setRegen(false); return; }
    setRegenMode(mode);
    setRegen(true);
  }

  function pickTime(kind, iso) {
    setMenu(null);
    setCustom('');
    if (!iso) return;
    if (kind === 'snooze') onSnooze(iso); else onSchedule(iso, edited ? body : undefined);
  }

  function submitEscalate(event) {
    event.preventDefault();
    if (!reason.trim()) return;
    onEscalate(reason.trim().slice(0, 300));
    setReason('');
    setMenu(null);
  }

  function timeMenu(kind) {
    const presets = kind === 'snooze'
      ? [['4 hours', inHours(4)], ['Tomorrow 9:00', tomorrowAt(storeTz)], ['3 days', inDays(3)]]
      : [['In 1 hour', inHours(1)], ['Tomorrow 9:00', tomorrowAt(storeTz)]];
    return (
      <div className="cs3-menu" role="group" aria-label={kind === 'snooze' ? 'Snooze until' : 'Send later'}>
        {presets.map(([label, iso]) => <button type="button" key={label} className="ghost" disabled={busy} onClick={() => pickTime(kind, iso)}>{label}</button>)}
        <input type="datetime-local" value={custom} aria-label="Custom date and time" onChange={(event) => setCustom(event.target.value)} />
        <button type="button" className="spy2-text" disabled={busy || !custom} onClick={() => pickTime(kind, localInputToIso(custom))}>Set</button>
        <button type="button" className="ghost" onClick={() => setMenu(null)}>Cancel</button>
      </div>
    );
  }

  function submitNote(event) {
    event.preventDefault();
    if (!note.trim()) return;
    onNote(note.trim());
    setNote('');
  }

  return (
    <div className="cs3-conv">
      <header className="cs3-conv-head">
        <button type="button" className="spy2-text cs3-back" onClick={onBack} aria-label="Back to list">‹ Back</button>
        <div className="cs3-conv-title">
          <h2>{ticket.subject || '(no subject)'}</h2>
          <p className="cs-dim">
            {ticket.customer_name} · {ticket.customer_email} ·{' '}
            <span className={`cs-store-badge cs-sb-${storeIndex(ticket.store_slug) % 4}`}>{store.display_name || ticket.store_slug}</span>{' '}
            <span className={`cs-status cs-${ticket.status}`}>{ticket.status.replace('_', ' ')}</span>
          </p>
        </div>
        <label className="cs3-move">
          <span className="cs-dim">Assigned</span>
          <select aria-label="Assign to" value={ticket.assigned_to || ''} disabled={busy} onChange={(event) => onAssign(event.target.value)}>
            <option value="">Unassigned</option>
            {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
        {siblings.length > 1 && ticket.status !== 'sent' ? (
          <label className="cs3-move">
            <span className="cs-dim">Move to</span>
            <select aria-label="Move to store" value={ticket.store_slug} disabled={busy} onChange={(event) => onMove(event.target.value)}>
              {siblings.map((s) => <option key={s.store_slug} value={s.store_slug}>{s.display_name || s.store_slug}</option>)}
            </select>
          </label>
        ) : null}
      </header>

      {needsManager ? (
        <p className="cs3-banner cs-risk">
          Needs manager{ticket.manager_reason ? ` · ${ticket.manager_reason}` : ''}
          <button type="button" className="spy2-text" disabled={busy || !canManage} title={canManage ? undefined : MANAGER_TIP} onClick={onResolve}>Resolve</button>
        </p>
      ) : null}
      {snoozedNow ? <p className="cs3-banner">Snoozed until {whenLabel(ticket.snoozed_until)} <button type="button" className="spy2-text" disabled={busy} onClick={onUnsnooze}>Wake now</button></p> : null}
      {scheduledNow ? <p className="cs3-banner">Scheduled · {whenLabel(ticket.scheduled_send_at)} <button type="button" className="spy2-text" disabled={busy} onClick={onCancelSchedule}>Cancel</button></p> : null}
      {ticket.claude_is_spam && ticket.status !== 'spam' ? (
        <p className="cs3-banner cs-risk">
          Likely spam
          <button type="button" className="spy2-text" disabled={busy} onClick={onSpam}>Mark spam</button>
          <button type="button" className="spy2-text" disabled={busy} onClick={onNotSpam}>Not spam</button>
        </p>
      ) : null}
      {nonEnglish ? (
        <div className="cs3-viewtoggle"><Seg label="Translation view" value={trView} options={[['orig', 'Original'], ['en', 'English'], ['both', 'Both']]} onChange={setTrView} /></div>
      ) : null}

      <div className="cs3-thread">
        {items.map((item) => (item.kind === 'msg' ? (
          <article key={`m${item.m.id}`} className={`cs3-bubble cs3-bubble-${item.m.direction}`}>
            <p className="cs-dim">{item.m.direction === 'in' ? item.m.from_email || 'Customer' : (item.m.from_email || 'Support')} · {stamp(item.at)}</p>
            {nonEnglish && item.m.direction === 'in' ? (
              <div className="cs3-split" data-view={trView}>
                <div className="cs3-orig"><pre>{item.m.body_text}</pre></div>
                <div className="cs3-tr"><p className="cs-dim">English</p><pre>{item.m.translation_en || (item.m.id === lastInId ? ticket.customer_translation_en : '') || 'No translation yet.'}</pre></div>
              </div>
            ) : <pre>{item.m.body_text}</pre>}
          </article>
        ) : (
          <article key={`n${item.n.id}`} className="cs3-note">
            <p className="cs-dim">Internal note · {item.n.author || 'desk'} · {stamp(item.at)}</p>
            <pre>{item.n.body}</pre>
          </article>
        )))}
        <form className="cs3-note-form" onSubmit={submitNote}>
          <input type="text" value={note} placeholder="Add an internal note (never sent)" aria-label="Internal note" onChange={(event) => setNote(event.target.value)} />
          <button type="submit" className="spy2-text" disabled={busy || !note.trim()}>Add note</button>
        </form>
      </div>

      {detail.draft && !done ? (
        <div className="cs3-composer">
          <p className="cs-dim cs3-draft-meta">
            Draft v{detail.draft.version} · {detail.draft.model}{' '}
            <DraftBadges ticket={ticket} source={detail.draft.draft_source} fallback={fallback} />
            {detail.draft.qa_ok ? ' · QA ok' : <span className="cs-risk"> · QA: {detail.draft.qa_reasons || 'flagged'}</span>}
          </p>
          <p className={`cs3-from ${aliasMissing ? 'cs3-from-warn' : ''}`}>
            From: <b>{fromLine}</b>
            {aliasMissing ? <span> — this address is not a verified Send-as alias in Gmail; Gmail may send from the main address instead.</span> : null}
          </p>
          {macros.length ? (
            <div className="cs3-macros" role="group" aria-label="Macros">
              {macros.map((m) => <button type="button" key={m.id} className="cs3-macro" title={m.rendered} onClick={() => insertMacro(m.rendered || m.body)}>{m.title}</button>)}
            </div>
          ) : null}
          <div className={nonEnglish ? 'cs3-split cs3-compose' : ''} data-view={trView}>
            <div className="cs3-orig"><textarea ref={editorRef} rows={11} value={body} onChange={(event) => setBody(event.target.value)} aria-label="Draft reply" /></div>
            {nonEnglish ? (
              <div className="cs3-tr">
                <p className="cs-dim">Draft (English){draftEdited ? ' · Translation is for the original draft' : ''}</p>
                <pre>{detail.draft.draft_translation_en || 'No translation yet.'}</pre>
              </div>
            ) : null}
          </div>
          {unresolved.length ? <p className="cs3-unresolved">Fill in {[...new Set(unresolved)].join(' ')} before sending.</p> : null}
          {regen ? (
            <form className="cs3-regen" onSubmit={submitRegen}>
              <input type="text" autoFocus value={instruction} placeholder="e.g. shorter, firmer, friendlier" aria-label="Regenerate instruction" onChange={(event) => setInstruction(event.target.value)} />
              <button type="submit" className="spy2-text" disabled={busy}>{regenMode === 'claude' ? 'Queue for Claude' : 'Regenerate'}</button>
              <button type="button" className="ghost" onClick={() => setRegen(false)}>Cancel</button>
            </form>
          ) : null}
          {menu === 'snooze' || menu === 'later' ? timeMenu(menu === 'snooze' ? 'snooze' : 'later') : null}
          {menu === 'escalate' ? (
            <form className="cs3-regen" onSubmit={submitEscalate}>
              <input type="text" autoFocus maxLength={300} value={reason} placeholder="Why does a manager need to look?" aria-label="Escalation reason" onChange={(event) => setReason(event.target.value)} />
              <button type="submit" className="spy2-text" disabled={busy || !reason.trim()}>Escalate</button>
              <button type="button" className="ghost" onClick={() => setMenu(null)}>Cancel</button>
            </form>
          ) : null}
          {confirming ? (
            <div className="cs3-confirm" role="alert">
              <span>{confirmText}</span>
              <button type="button" className="spy2-primary" disabled={busy} onClick={clickPrimary}>Send now</button>
              <button type="button" className="ghost" onClick={() => setConfirming(false)}>Cancel</button>
            </div>
          ) : null}
          <div className="cs-actions cs3-actions">
            <button type="button" className="spy2-primary cs3-primary" title={tip} disabled={busy || !body.trim() || unresolved.length > 0 || confirming || managerOnly} onClick={clickPrimary}>
              {primary}{store.support_email ? ` · ${store.support_email}` : ''}
            </button>
            {!held ? <button type="button" className="ghost" title={tip} disabled={busy || managerOnly} onClick={() => onApprove(edited ? body : undefined)}>{edited ? 'Edit & approve' : 'Approve'}</button> : null}
            {!held ? <button type="button" className="ghost" title={tip} disabled={busy || managerOnly || !body.trim() || unresolved.length > 0} onClick={() => setMenu(menu === 'later' ? null : 'later')}>Send later</button> : null}
            <button type="button" className="ghost" disabled={busy} onClick={() => setMenu(menu === 'snooze' ? null : 'snooze')}>Snooze</button>
            <button type="button" className="ghost" disabled={busy} onClick={() => openRegen('gemini')}>Regenerate</button>
            <button type="button" className="ghost" disabled={busy || done} onClick={() => openRegen('claude')}>Queue for Claude</button>
            <button type="button" className="ghost" disabled={busy} onClick={onReject}>Reject</button>
            <button type="button" className="ghost" disabled={busy} onClick={() => setMenu(menu === 'escalate' ? null : 'escalate')}>Escalate to manager</button>
            <button type="button" className="ghost cs-danger" disabled={busy} onClick={onSpam}>Spam</button>
          </div>
        </div>
      ) : (
        <>
          <p className="spy2-empty">
            {done ? `This ticket is ${ticket.status}.` : waiting ? `Waiting for Claude… Gemini takes over after ${minutesLeft(ticket, fallback)} min.` : 'No draft.'}
          </p>
          {!done ? (
            <div className="cs-actions cs3-actions">
              {regen ? (
                <form className="cs3-regen" onSubmit={submitRegen}>
                  <input type="text" autoFocus value={instruction} placeholder="Optional style note" aria-label="Queue instruction" onChange={(event) => setInstruction(event.target.value)} />
                  <button type="submit" className="spy2-text" disabled={busy}>Queue for Claude</button>
                  <button type="button" className="ghost" onClick={() => setRegen(false)}>Cancel</button>
                </form>
              ) : <button type="button" className="ghost" disabled={busy} onClick={() => openRegen('claude')}>Queue for Claude</button>}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

function Copy({ text }) {
  const [done, setDone] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setDone(true);
      setTimeout(() => setDone(false), 1800);
    } catch {
      setDone(false);
    }
  }
  return <button type="button" className="spy2-text" onClick={copy}>{done ? 'Copied' : 'Copy'}</button>;
}

function ContextPane({ detail, context, onRefresh }) {
  const [open, setOpen] = useState(() => typeof window === 'undefined' || window.innerWidth >= 1100);
  const ticket = detail?.ticket;
  if (!ticket) return null;
  const action = ticket.action;
  const order = context?.order;
  const currency = order?.currency || detail.store?.currency;
  const sla = detail.sla;

  return (
    <details className="cs3-ctx" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Context</summary>
      <div className="cs3-ctx-body">
        <div className="cs3-ctx-head">
          <b>Context</b>
          <button type="button" className="spy2-text" onClick={onRefresh}>Refresh</button>
        </div>

        <section className="cs3-card">
          <h3>Customer</h3>
          <p>{ticket.customer_name || '—'}</p>
          <p className="cs-dim">{ticket.customer_email}</p>
          <p className="cs-dim">{context ? `${context.history?.length || 0} order${(context.history?.length || 0) === 1 ? '' : 's'} on file` : 'Loading…'}</p>
        </section>

        <section className="cs3-card">
          <h3>Decision</h3>
          <p><b>{ticket.intent || '—'}</b> · {actionLabel(ticket)}</p>
          <p className="cs-dim">Risk: {ticket.risk || 'none'}{action?.reason ? ` · ${action.reason}` : ''}</p>
          {action?.include_full_return ? <p className="cs-dim">Full-return option required.</p> : null}
          {sla ? <p className={`cs-dim cs3-sla-${sla.state}`}>SLA: {sla.state === 'done' ? 'done' : `${sla.state.replace('_', ' ')}${sla.hours_left != null ? ` · ${sla.hours_left > 0 ? `${sla.hours_left}h left` : `${Math.abs(sla.hours_left)}h late`}` : ''}`}</p> : null}
        </section>

        <section className="cs3-card">
          <h3>Order</h3>
          {!context ? <p className="cs-dim">Loading…</p> : null}
          {context?.error ? <p className="cs-risk">{context.error}</p> : null}
          {order?.found ? (
            <>
              {order.has_open_dispute ? <p className="cs3-dispute">OPEN DISPUTE</p> : null}
              <p>
                {context.admin_url
                  ? <a href={context.admin_url} target="_blank" rel="noreferrer"><b>{order.order_number}</b></a>
                  : <b>{order.order_number}</b>}
                {' '}· {order.financial_status} / {order.fulfillment_status}
              </p>
              <ul className="cs3-items">
                {(order.line_items || []).map((item, index) => <li key={`${item.title}-${index}`}>{item.qty}× {item.title}</li>)}
              </ul>
              <p>Total {money(order.paid_total, currency)}{context.refunded_total ? <span className="cs-dim"> · refunded {money(context.refunded_total, currency)}</span> : null}</p>
              {order.shipping_address ? (
                <p className="cs-dim">{[order.shipping_address.name, order.shipping_address.address1, order.shipping_address.address2, order.shipping_address.city, order.shipping_address.province, order.shipping_address.zip, order.shipping_address.country].filter(Boolean).join(', ')}</p>
              ) : null}
              {order.tracking?.number ? (
                <p className="cs-dim">Tracking <a href={trackUrl(order.tracking)} target="_blank" rel="noreferrer">{order.tracking.number}</a></p>
              ) : <p className="cs-dim">No tracking yet.</p>}
              <p className="cs-dim">
                {order.tracking?.shipped_at ? `Shipped ${String(order.tracking.shipped_at).slice(0, 10)}` : 'Not shipped'}
                {order.delivered_at ? ` · delivered ${String(order.delivered_at).slice(0, 10)}` : ''}
              </p>
            </>
          ) : (context && !context.error ? <p className="cs-dim">No order matched.</p> : null)}
        </section>

        {context?.history?.length ? (
          <section className="cs3-card">
            <h3>Recent orders</h3>
            <ul className="cs3-history">
              {context.history.map((row) => (
                <li key={row.name}>
                  <b>{row.name}</b> <span className="cs-dim">{String(row.createdAt || '').slice(0, 10)} · {money(row.total, row.currency)} · {row.fulfillmentStatus || row.financialStatus}</span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {(ticket.claude_supplier_note || context?.supplier_note) ? (
          <section className="cs3-card">
            <h3>Supplier note</h3>
            <pre className="cs3-supplier">{ticket.claude_supplier_note || context.supplier_note}</pre>
            <div className="cs3-supplier-row">
              <Copy text={ticket.claude_supplier_note || context.supplier_note} />
              <span className="cs-dim">Send it yourself in WhatsApp.</span>
            </div>
          </section>
        ) : null}
      </div>
    </details>
  );
}
