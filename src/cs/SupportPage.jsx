import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, csAgentId, setCsAgentId } from '../api.js';
import { Seg } from '../Sheet.jsx';
import { QaDashboard } from './QaDashboard.jsx';
import { inDays, inHours, localInputToIso, tomorrowAt, whenLabel } from './time.js';

// R99 desk: two columns. Left = tickets waiting for us (oldest first), right = the
// open ticket with one obvious decision: Send, Revise or Skip. Money always asks twice.

const VIEWS = [
  ['open', 'Open'],
  ['escalated', 'Needs manager'],
  ['snoozed', 'Snoozed'],
  ['scheduled', 'Scheduled'],
  ['closed', 'Closed'],
  ['spam', 'Spam'],
  ['all', 'All'],
];

const DOT_LABEL = { ready: 'Draft ready', drafting: 'Drafting', manager: 'Needs manager', escalated: 'Escalated', failed: 'Draft failed' };
const SAFETY_ICON = { green: '✓', amber: '!', red: '⛔' };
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

function minutesLabel(minutes) {
  if (minutes === null || minutes === undefined) return '—';
  if (minutes < 60) return `${Math.max(1, Math.round(minutes))}m`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / 1440)}d`;
}

function money(amount, currency) {
  const symbol = { USD: '$', GBP: '£', EUR: '€', CAD: '$', AUD: '$' }[currency] || '';
  return `${symbol}${Number(amount || 0).toFixed(2)}`;
}

function pct(value) {
  return value === null || value === undefined ? '—' : `${Math.round(value * 100)}%`;
}

function initials(name) {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words.map((w) => w[0]).join('') : String(name || '?').slice(0, 2)).slice(0, 2).toUpperCase();
}

function trackUrl(tracking) {
  if (!tracking?.number) return '';
  return tracking.url || `https://t.17track.net/en#nums=${tracking.number}`;
}

function stamp(iso) {
  return String(iso || '').slice(0, 16).replace('T', ' ');
}

function isNonEnglish(ticket, locale) {
  const lang = String(ticket?.customer_language || '').trim().toLowerCase();
  if (lang && !lang.startsWith('en')) return true;
  return Boolean(locale) && !String(locale).toLowerCase().startsWith('en');
}

// One-tap revisions that fit this case. Each one protects margin by default.
function quickRevisions(detail) {
  const ticket = detail?.ticket || {};
  const store = detail?.store || {};
  const intent = ticket.intent || '';
  const chips = [];
  if (['RETURN_COM', 'SIZE', 'NAD', 'DEFECT', 'WRONG_ITEM', 'MISSING_ITEM'].includes(intent) && detail?.refund?.options?.length) {
    chips.push(`Offer ${store.ladder_first_pct || 30}% to keep it`);
    chips.push(`Offer ${store.ladder_label_pct || 50}% to keep it, no return`);
  }
  if (['DEFECT', 'WRONG_ITEM', 'MISSING_ITEM', 'NAD'].includes(intent)) chips.push('Ask for a photo of the item and the label');
  if (['WISMO', 'DELAY'].includes(intent) && ticket.facts?.tracking?.number) chips.push('Add the tracking link');
  chips.push('Shorter', 'Warmer', 'Firmer, still polite', 'Apologise more');
  return chips.slice(0, 6);
}

export function SupportPage() {
  const [health, setHealth] = useState(null);
  const [metrics, setMetrics] = useState(null);
  const [range, setRange] = useState('7');
  const [view, setView] = useState('open');
  const [store, setStore] = useState('');
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [list, setList] = useState(null);
  const [storeData, setStoreData] = useState(null);
  const [openId, setOpenId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [context, setContext] = useState(null);
  const [macros, setMacros] = useState([]);
  const [agents, setAgents] = useState([]);
  const [agentId, setAgentId] = useState(() => csAgentId());
  const [showQa, setShowQa] = useState(false);
  const [toast, setToast] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const editorRef = useRef(null);
  const reviseRef = useRef(null);
  const rowsRef = useRef([]);
  const openRef = useRef(null);
  const seq = useRef(0);
  const sendRef = useRef(null);

  const flash = useCallback((message) => {
    setToast(message);
    setTimeout(() => setToast(''), 3500);
  }, []);

  const loadHealth = useCallback(() => api('/api/cs/desk/health').then(setHealth).catch(() => {}), []);
  const loadMetrics = useCallback(() => {
    const params = new URLSearchParams({ days: range });
    if (store) params.set('store', store);
    return api(`/api/cs/desk/metrics?${params}`).then(setMetrics).catch(() => {});
  }, [range, store]);
  const loadStores = useCallback(() => api('/api/cs/stores').then(setStoreData).catch(() => {}), []);
  const loadAgents = useCallback(() => api('/api/cs/agents').then((body) => {
    const active = (body.agents || []).filter((a) => a.active);
    setAgents(active);
    if (agentId && !active.some((a) => String(a.id) === String(agentId))) { setCsAgentId(''); setAgentId(''); }
  }).catch(() => {}), [agentId]);

  const loadList = useCallback(() => {
    const id = ++seq.current;
    const params = new URLSearchParams({ view, limit: '200' });
    if (store) params.set('store', store);
    if (q) params.set('q', q);
    return api(`/api/cs/desk/tickets?${params}`)
      .then((body) => {
        if (id !== seq.current) return null;
        setList(body);
        setError('');
        return body;
      })
      .catch((err) => { if (id === seq.current) setError(err.message || 'Could not load tickets.'); return null; });
  }, [view, store, q]);

  useEffect(() => { loadHealth(); loadStores(); }, [loadHealth, loadStores]);
  useEffect(() => { loadAgents(); }, [loadAgents]);
  useEffect(() => { loadMetrics(); }, [loadMetrics]);
  useEffect(() => { loadList(); }, [loadList]);
  useEffect(() => {
    const timer = setTimeout(() => setQ(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);
  // Quiet refresh: new mail shows up without a reload.
  useEffect(() => {
    const timer = setInterval(() => { loadList(); loadHealth(); }, 60000);
    return () => clearInterval(timer);
  }, [loadList, loadHealth]);

  const rows = list?.tickets || [];
  rowsRef.current = rows;
  openRef.current = openId;
  const me = agents.find((a) => String(a.id) === String(agentId)) || null;
  const canManage = !me || me.role === 'manager';
  const csStores = storeData?.stores || [];
  const storeIndex = (slug) => Math.max(0, csStores.findIndex((s) => s.store_slug === slug));
  const storeName = (slug) => csStores.find((s) => s.store_slug === slug)?.display_name || slug;

  const loadDetail = useCallback((id) => api(`/api/cs/desk/tickets/${id}`).then((body) => {
    if (openRef.current === id) setDetail(body);
    return body;
  }).catch((err) => { flash(err.message || 'Could not open the ticket.'); return null; }), [flash]);

  const loadContext = useCallback((id, fresh = false) => {
    api(`/api/cs/tickets/${id}/context${fresh ? '?fresh=1' : ''}`)
      .then((body) => { if (openRef.current === id) setContext(body); })
      .catch(() => { if (openRef.current === id) setContext({ order: { found: false }, history: [], error: 'Could not load the order.' }); });
  }, []);

  const openTicket = useCallback((id) => {
    if (!id) return;
    openRef.current = id;
    setOpenId(id);
    setDetail(null);
    setContext(null);
    setMacros([]);
    loadDetail(id);
    loadContext(id);
    api(`/api/cs/macros?ticket=${id}`).then((body) => { if (openRef.current === id) setMacros(body.macros || []); }).catch(() => {});
  }, [loadDetail, loadContext]);

  // Desktop: open the oldest waiting ticket straight away, so work starts with zero clicks.
  useEffect(() => {
    if (!openId && rows.length && typeof window !== 'undefined' && window.innerWidth >= 900) openTicket(rows[0].id);
  }, [rows, openId, openTicket]);

  // A Claude revision is on its way: look again every 20 s.
  const waitingOpen = detail?.ticket?.draft_status === 'pending_claude';
  useEffect(() => {
    if (!waitingOpen || !openId) return undefined;
    const timer = setInterval(() => loadDetail(openId), 20000);
    return () => clearInterval(timer);
  }, [waitingOpen, openId, loadDetail]);

  function closeTicket() {
    openRef.current = null;
    setOpenId(null);
    setDetail(null);
    setContext(null);
  }

  function step(delta) {
    const listNow = rowsRef.current;
    if (!listNow.length) return;
    const index = listNow.findIndex((t) => t.id === openRef.current);
    const next = listNow[Math.min(listNow.length - 1, Math.max(0, (index < 0 ? -1 : index) + delta))];
    if (next) openTicket(next.id);
  }

  // After a send (or skip) the next waiting ticket opens by itself.
  async function openNextAfter(id) {
    const before = rowsRef.current;
    const index = before.findIndex((t) => t.id === id);
    const fresh = await loadList();
    const after = fresh?.tickets || [];
    const next = after.filter((t) => t.id !== id)[Math.max(0, index)] || after.find((t) => t.id !== id) || null;
    if (next) openTicket(next.id); else closeTicket();
  }

  async function post(pathname, body, done, { reload = true } = {}) {
    setBusy(true);
    try {
      const result = await api(pathname, { method: 'POST', body: body || {} });
      if (done) flash(done);
      if (reload) {
        await loadList();
        if (openRef.current) loadDetail(openRef.current);
      }
      return result;
    } catch (err) {
      flash(err.message || 'Action failed');
      return null;
    } finally {
      setBusy(false);
    }
  }

  // Send = approve-send: the one human click. Money/risk stops at QA and needs a second click.
  async function send(id, { editedBody, qaConfirm = false } = {}) {
    setBusy(true);
    try {
      const body = { reviewer: me?.name || 'admin' };
      if (editedBody) body.edited_body = editedBody;
      if (qaConfirm) body.qa_confirm = true;
      const result = await api(`/api/cs/tickets/${id}/approve-send`, { method: 'POST', body });
      if (result.status === 'qa_hold') {
        flash(result.reason ? `Held: ${result.reason}` : 'Held for a manager check');
        loadDetail(id);
        return result;
      }
      flash(result.warning ? `Sent · ${result.warning}` : (result.sent === 'mock' ? 'Recorded (sample mode)' : 'Sent ✓'));
      loadMetrics();
      await openNextAfter(id);
      return result;
    } catch (err) {
      flash(err.message || 'Send failed');
      loadDetail(id);
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function checkNow() {
    setBusy(true);
    flash('Checking email…');
    try {
      const body = await api('/api/cs/run', { method: 'POST', body: store ? { store_slug: store } : {} });
      const results = body.result.status ? [body.result] : Object.values(body.result);
      const runs = results.filter((run, index) => results.findIndex((other) => other.id === run.id) === index);
      const pulled = runs.reduce((sum, run) => sum + (run.pulled || 0), 0);
      const failed = runs.find((run) => run.status === 'error');
      flash(failed ? `Check failed: ${failed.error || 'see the banner'}` : `${pulled} new`);
      await Promise.all([loadList(), loadHealth(), loadMetrics()]);
    } catch (err) {
      flash(err.message || 'Check failed');
    } finally {
      setBusy(false);
    }
  }

  // Keyboard: j/k or arrows move, e edit, r revise, n skip, Cmd/Ctrl+Enter send, Esc back.
  useEffect(() => {
    function onKey(event) {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        sendRef.current?.();
        return;
      }
      const tag = event.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        if (event.key === 'Escape') event.target.blur();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const key = event.key;
      if (key === 'j' || key === 'ArrowDown') { event.preventDefault(); step(1); }
      else if (key === 'k' || key === 'ArrowUp') { event.preventDefault(); step(-1); }
      else if (key === 'n' && openRef.current) { event.preventDefault(); step(1); }
      else if (key === 'e' && openRef.current) { event.preventDefault(); editorRef.current?.focus(); }
      else if (key === 'r' && openRef.current) { event.preventDefault(); reviseRef.current?.focus(); }
      else if (key === 'Escape') closeTicket();
      else if (key === 'Enter' && !openRef.current && rowsRef.current[0]) openTicket(rowsRef.current[0].id);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }); // eslint-disable-line react-hooks/exhaustive-deps

  function switchAgent(next) {
    setCsAgentId(next);
    setAgentId(next);
  }

  const counts = list?.counts || {};
  const storeOptions = [['', 'All stores'], ...csStores.map((s) => [s.store_slug, s.display_name || s.store_slug])];
  const position = openId ? rows.findIndex((t) => t.id === openId) : -1;
  const siblings = detail?.ticket
    ? csStores.filter((s) => (s.mailbox_slug || s.store_slug) === (csStores.find((x) => x.store_slug === detail.ticket.store_slug)?.mailbox_slug || detail.ticket.store_slug))
    : [];
  const mailbox = health?.mailboxes?.[0];

  return (
    <div className="cs csd">
      <header className="csd-head">
        <div className="csd-title">
          <h1>Support</h1>
          <p className="cs-dim">
            {health?.mock ? 'Sample mail · ' : ''}
            {mailbox?.email || 'No mailbox'}
            {health?.last_ok_at ? ` · checked ${timeAgoShort(health.last_ok_at)} ago` : ' · not checked yet'}
            {health?.poll_minutes ? ` · every ${minutesLabel(health.poll_minutes)}` : ' · auto-check off'}
          </p>
        </div>
        <button type="button" className="spy2-text" disabled={busy} onClick={checkNow}>Check now</button>
        <button type="button" className={`spy2-text ${showQa ? 'cs-on' : ''}`} onClick={() => setShowQa((on) => !on)}>{showQa ? 'Desk' : 'QA'}</button>
        <label className="csd-as">
          <select aria-label="Working as" value={agentId} onChange={(event) => switchAgent(event.target.value)}>
            <option value="">Admin</option>
            {agents.map((a) => <option key={a.id} value={a.id}>{a.name} · {a.role === 'manager' ? 'Manager' : 'VA'}</option>)}
          </select>
        </label>
      </header>

      {health?.banner ? (
        <p className={`csd-banner csd-banner-${health.banner.level}`} role="alert">
          <b>{health.banner.text}</b> <span>{health.banner.reason}</span> <a href="#support-settings">Support settings</a>
        </p>
      ) : null}

      <MetricsStrip metrics={metrics} range={range} onRange={setRange} />

      {showQa ? <QaDashboard /> : null}
      <div className={`csd-grid ${openId ? 'csd-open' : ''}`} hidden={showQa}>
        <section className="csd-list" aria-label="Tickets">
          <div className="csd-tools">
            <input className="csd-search" type="search" placeholder="Search name, email, order #" value={search} onChange={(event) => setSearch(event.target.value)} />
            <select aria-label="Store" value={store} onChange={(event) => setStore(event.target.value)}>
              {storeOptions.map(([slug, name]) => <option key={slug} value={slug}>{name}</option>)}
            </select>
            <select aria-label="View" value={view} onChange={(event) => { setView(event.target.value); closeTicket(); }}>
              {VIEWS.map(([key, label]) => <option key={key} value={key}>{label}{counts[key] !== undefined ? ` (${counts[key]})` : ''}</option>)}
            </select>
          </div>
          {error ? <p className="spy2-error" role="alert">{error}</p> : null}
          {list === null && !error ? <p className="spy2-empty">Loading…</p> : null}
          {list && !rows.length ? <p className="spy2-empty csd-empty">{view === 'open' ? (health?.banner ? 'No emails coming in yet.' : 'Inbox zero. Nice work.') : 'Nothing here.'}</p> : null}
          <ul className="csd-rows">
            {rows.map((t) => (
              <li key={t.id}>
                <button type="button" className={`csd-row ${openId === t.id ? 'csd-row-on' : ''}`} onClick={() => openTicket(t.id)}>
                  <span className={`cs-store-badge cs-sb-${storeIndex(t.store_slug) % 4}`} title={storeName(t.store_slug)}>{initials(storeName(t.store_slug))}</span>
                  <span className="csd-row-main">
                    <span className="csd-row-top"><b>{t.customer || '—'}</b><em className={t.wait.late ? 'csd-late' : ''}>{t.wait.label}</em></span>
                    <span className="csd-row-sub">{t.subject || t.preview || '(no subject)'}</span>
                  </span>
                  <i className={`csd-dot csd-dot-${t.dot}`} title={DOT_LABEL[t.dot] || t.dot} />
                </button>
              </li>
            ))}
          </ul>
          {list && list.total > rows.length ? <p className="cs-dim csd-more">Showing {rows.length} of {list.total}. Search or filter to narrow.</p> : null}
        </section>

        <section className="csd-pane" aria-label="Ticket">
          {!openId ? <p className="spy2-empty csd-placeholder">{rows.length ? 'Pick a ticket, or press Enter.' : ''}</p> : (
            <TicketView
              key={openId}
              detail={detail}
              context={context}
              macros={macros}
              busy={busy}
              mock={Boolean(health?.mock)}
              onFlash={flash}
              canManage={canManage}
              agents={agents}
              siblings={siblings}
              storeIndex={storeIndex}
              position={position}
              total={rows.length}
              editorRef={editorRef}
              reviseRef={reviseRef}
              sendRef={sendRef}
              onBack={closeTicket}
              onSkip={() => step(1)}
              onSend={(opts) => send(openId, opts)}
              onPost={(pathname, body, done, opts) => post(pathname.replace(':id', openId), body, done, opts)}
              onReloadContext={() => loadContext(openId, true)}
              onAfterClose={() => openNextAfter(openId)}
            />
          )}
        </section>
      </div>
      {toast ? <div className="spy2-toast">{toast}</div> : null}
    </div>
  );
}

function MetricsStrip({ metrics, range, onRange }) {
  if (!metrics) return null;
  const refunds = metrics.refunds || {};
  const offers = metrics.partial_offers || {};
  const amount = refunds.amount_usd !== null && refunds.amount_usd !== undefined ? money(refunds.amount_usd, 'USD') : `${refunds.count || 0}`;
  return (
    <div className="csd-metrics" aria-label="Key numbers">
      <span><b>{metrics.open_now}</b> open{metrics.late_now ? <em className="csd-late"> · {metrics.late_now} late</em> : null}</span>
      <span><b>{minutesLabel(metrics.oldest_wait_minutes)}</b> oldest</span>
      <span title={`Median ${minutesLabel(metrics.first_response_minutes?.median)}`}><b>{minutesLabel(metrics.first_response_minutes?.avg)}</b> avg reply</span>
      <span title={(refunds.by_store || []).map((s) => `${s.name}: ${money(s.refunds_amount, s.currency)}${s.refund_pct_of_revenue !== null ? ` (${s.refund_pct_of_revenue}%)` : ''}`).join(' · ')}>
        <b>{amount}</b> refunds{refunds.pct_of_revenue !== null && refunds.pct_of_revenue !== undefined ? ` · ${refunds.pct_of_revenue}% of sales` : ''}
      </span>
      <span title={`${offers.accepted || 0} of ${offers.offered || 0} offers accepted`}><b>{pct(offers.acceptance_rate)}</b> took partial</span>
      <span className="csd-metrics-more" title="Returns started · disputes · escalations · sent without edits">
        {metrics.returns_started} returns · {metrics.disputes_opened} disputes · {metrics.escalations} to manager · {pct(metrics.sent_without_edits)} unedited
      </span>
      <Seg label="Range" value={range} options={[['1', 'Today'], ['7', '7d'], ['30', '30d']]} onChange={onRange} />
    </div>
  );
}

function Copy({ text, label = 'Copy' }) {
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
  return <button type="button" className="spy2-text" onClick={copy}>{done ? 'Copied' : label}</button>;
}

function TicketView({ detail, context, macros, busy, mock, onFlash, canManage, agents, siblings, storeIndex, position, total, editorRef, reviseRef, sendRef, onBack, onSkip, onSend, onPost, onReloadContext, onAfterClose }) {
  const [body, setBody] = useState('');
  const [instruction, setInstruction] = useState('');
  const [showEn, setShowEn] = useState(true);
  const [confirm, setConfirm] = useState(null); // { kind: 'qa' } | { kind: 'refund', option }
  const [panel, setPanel] = useState(null); // more-menu sub panel
  const [reason, setReason] = useState('');
  const [custom, setCustom] = useState('');
  const [lookup, setLookup] = useState('');
  const draftId = detail?.draft?.id;

  useEffect(() => { setBody(detail?.draft?.body || ''); }, [draftId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setConfirm(null); setPanel(null); }, [detail?.ticket?.id]);

  const ticket = detail?.ticket;
  const store = detail?.store || {};
  const held = ticket?.status === 'qa_hold';
  const edited = Boolean(detail?.draft) && body !== (detail.draft.body || '');
  const unresolved = body.match(/\{\{\w+\}\}/g) || [];
  const done = ticket ? CLOSED.has(ticket.status) : false;
  const managerOnlySend = !canManage && held;
  const canSend = Boolean(ticket) && !done && !busy && body.trim() && !unresolved.length && !managerOnlySend && ticket.draft_status !== 'pending_claude';

  function doSend() {
    if (!canSend) return;
    if (held && confirm?.kind !== 'qa') { setConfirm({ kind: 'qa' }); return; }
    setConfirm(null);
    onSend({ editedBody: edited ? body : undefined, qaConfirm: held });
  }
  sendRef.current = doSend;

  if (!ticket) return <p className="spy2-empty">Loading…</p>;

  const nonEnglish = isNonEnglish(ticket, store.locale);
  const order = context?.order?.found ? context.order : (ticket.facts?.found ? ticket.facts : null);
  const currency = order?.currency || store.currency;
  const safety = detail.safety || { level: 'amber', text: '' };
  const revisions = detail.revisions || [];
  const lastRevision = revisions[revisions.length - 1];
  const canUndo = lastRevision?.status === 'done' && lastRevision.to_draft_id === detail.draft?.id;
  const pending = ticket.draft_status === 'pending_claude';
  const openOffer = (detail.offers || []).find((o) => o.status === 'offered');
  const action = ticket.action || {};
  const storeTz = store.timezone || 'America/Vancouver';

  function revise(text) {
    const value = String(text || instruction).trim();
    if (!value) return;
    setInstruction('');
    onPost('/api/cs/tickets/:id/revise', { instruction: value, current_body: edited ? body : undefined }, null).then((out) => {
      if (out) onFlash(out.queued ? 'Asked Claude… the API takes over if it is slow' : 'Rewritten');
    });
  }

  function insertMacro(text) {
    const el = editorRef.current;
    const start = el?.selectionStart ?? body.length;
    const end = el?.selectionEnd ?? body.length;
    setBody(`${body.slice(0, start)}${text}${body.slice(end)}`);
    setPanel(null);
  }

  function timeButtons(kind) {
    const presets = kind === 'snooze'
      ? [['4 hours', inHours(4)], ['Tomorrow 9:00', tomorrowAt(storeTz)], ['3 days', inDays(3)]]
      : [['In 1 hour', inHours(1)], ['Tomorrow 9:00', tomorrowAt(storeTz)]];
    const pick = (iso) => {
      if (!iso) return;
      setPanel(null);
      setCustom('');
      if (kind === 'snooze') onPost('/api/cs/tickets/:id/snooze', { until: iso }, `Snoozed · ${whenLabel(iso)}`, { reload: false }).then((r) => r && onAfterClose());
      else onPost('/api/cs/tickets/:id/schedule-send', { at: iso, ...(edited ? { edited_body: body } : {}) }, null).then((r) => {
        if (r?.scheduled) { onFlash(`Scheduled · ${whenLabel(iso)}`); onAfterClose(); } else if (r) onFlash('Held: a manager must check it first');
      });
    };
    return (
      <div className="csd-subpanel" role="group" aria-label={kind === 'snooze' ? 'Snooze until' : 'Send later'}>
        {presets.map(([label, iso]) => <button type="button" key={label} className="spy2-text" disabled={busy} onClick={() => pick(iso)}>{label}</button>)}
        <input type="datetime-local" value={custom} aria-label="Custom time" onChange={(event) => setCustom(event.target.value)} />
        <button type="button" className="spy2-text" disabled={busy || !custom} onClick={() => pick(localInputToIso(custom))}>Set</button>
      </div>
    );
  }

  const items = [
    ...(detail.messages || []).map((m) => ({ kind: 'msg', at: m.sent_at || m.created_at, m })),
    ...(detail.notes || []).map((n) => ({ kind: 'note', at: n.created_at, n })),
  ].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const lastInId = [...(detail.messages || [])].reverse().find((m) => m.direction === 'in')?.id;

  return (
    <div className="csd-ticket">
      <header className="csd-thead">
        <button type="button" className="spy2-text csd-back" onClick={onBack} aria-label="Back to list">‹</button>
        <div className="csd-thead-main">
          <h2>{ticket.customer_name || ticket.customer_email}</h2>
          <p className="cs-dim">
            <span className={`cs-store-badge cs-sb-${storeIndex(ticket.store_slug) % 4}`}>{store.display_name || ticket.store_slug}</span>
            {' '}{ticket.order_number || 'no order'} · {ticket.subject || '(no subject)'}
          </p>
        </div>
        <div className="csd-thead-side">
          <b className={detail.wait?.late ? 'csd-late' : ''}>{detail.wait?.label ? `${detail.wait.label} waiting` : ticket.status}</b>
          {position >= 0 ? <span className="cs-dim">{position + 1} / {total}</span> : null}
        </div>
      </header>

      <p className={`csd-safety csd-safety-${safety.level}`} title={(safety.reasons || []).join(' · ')}>
        <b>{SAFETY_ICON[safety.level]}</b> {safety.text}
      </p>
      {detail.flags?.some((f) => f.label !== safety.text) ? (
        <p className="csd-flags">
          {detail.flags.filter((f) => f.label !== safety.text).map((f) => <span key={f.key} className={`csd-flag ${f.manager ? 'csd-flag-mgr' : ''}`}>{f.label}</span>)}
        </p>
      ) : null}
      {detail.other_open?.length ? (
        <p className="cs-dim csd-others">Also open from this customer: {detail.other_open.map((o) => <span key={o.id}>#{o.id} {o.subject?.slice(0, 40)}</span>)}</p>
      ) : null}
      {detail.draft_failed ? (
        <p className="csd-banner csd-banner-warn">{detail.draft_failed} <button type="button" className="spy2-text" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/redraft', {}, 'New draft')}>Retry</button></p>
      ) : null}

      <div className="csd-thread">
        {nonEnglish ? <button type="button" className="csd-link" onClick={() => setShowEn((v) => !v)}>{showEn ? 'Hide English' : 'Show English'}</button> : null}
        {items.map((item) => (item.kind === 'msg' ? (
          <article key={`m${item.m.id}`} className={`csd-msg csd-msg-${item.m.direction}`}>
            <p className="cs-dim">{item.m.direction === 'in' ? 'Customer' : 'Us'} · {stamp(item.at)}</p>
            <pre>{item.m.body_text}</pre>
            {nonEnglish && showEn && item.m.direction === 'in' ? (
              <pre className="csd-en">{item.m.translation_en || (item.m.id === lastInId ? ticket.customer_translation_en : '') || 'No English yet.'}</pre>
            ) : null}
            {item.m.attachments?.length ? (
              <p className="csd-attach">📎 {item.m.attachments.map((a) => a.filename).join(', ')}{detail.gmail_url ? <> · <a href={detail.gmail_url} target="_blank" rel="noreferrer">Open in Gmail</a></> : null}</p>
            ) : null}
          </article>
        ) : (
          <article key={`n${item.n.id}`} className="csd-note"><p className="cs-dim">Note · {item.n.author || 'desk'}</p><pre>{item.n.body}</pre></article>
        )))}
      </div>

      <OrderCard order={order} context={context} ticket={ticket} currency={currency} busy={busy} lookup={lookup} setLookup={setLookup} onPost={onPost} onRefresh={onReloadContext} />

      {!done ? (
        <div className="csd-reply">
          <p className="cs-dim csd-reply-meta">
            Reply{detail.draft ? ` · v${detail.draft.version} · ${detail.draft.draft_source === 'claude' ? 'Claude' : detail.draft.draft_source === 'human' ? 'edited' : detail.draft.draft_source === 'mock' ? 'sample' : 'API'}` : ''}
            {store.support_email ? ` · from ${store.support_email}` : ''}
          </p>
          {pending ? <p className="csd-wait">Waiting for Claude… the API takes over if it is slow.</p> : null}
          <textarea ref={editorRef} rows={9} value={body} onChange={(event) => setBody(event.target.value)} aria-label="Reply" placeholder={detail.draft ? '' : 'No draft yet.'} />
          {nonEnglish && detail.draft?.draft_translation_en ? (
            <pre className="csd-en">{edited ? '(English is for the version before your edits)\n' : ''}{detail.draft.draft_translation_en}</pre>
          ) : null}
          {unresolved.length ? <p className="cs3-unresolved">Fill in {[...new Set(unresolved)].join(' ')} first.</p> : null}

          <form className="csd-revise" onSubmit={(event) => { event.preventDefault(); revise(); }}>
            <input ref={reviseRef} type="text" value={instruction} maxLength={500} placeholder="Tell me what to change… e.g. say sorry and offer 30%" aria-label="Revise instruction" onChange={(event) => setInstruction(event.target.value)} />
            <button type="submit" className="spy2-text" disabled={busy || !instruction.trim() || !detail.draft}>Revise</button>
            {canUndo ? <button type="button" className="spy2-text" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/undo-revision', {}, 'Undone')}>Undo</button> : null}
          </form>
          <div className="csd-chips">
            {quickRevisions(detail).map((chip) => <button type="button" key={chip} className="csd-chip" disabled={busy || !detail.draft} onClick={() => revise(chip)}>{chip}</button>)}
          </div>
          {revisions.length ? (
            <ol className="csd-history">
              {revisions.slice(-4).map((r) => <li key={r.id} className={`csd-rev-${r.status}`}>{r.instruction} <span className="cs-dim">· {r.status === 'pending' ? 'waiting' : r.status}</span></li>)}
            </ol>
          ) : null}
        </div>
      ) : <p className="spy2-empty">This ticket is {ticket.status}.</p>}

      {!done && detail.refund?.options?.length ? (
        <div className="csd-card">
          <h3>Refund <span className="cs-dim">· partial first, it keeps the customer and the margin</span></h3>
          <div className="csd-refunds">
            {detail.refund.options.map((o) => (
              <button
                type="button"
                key={`${o.kind}${o.pct}`}
                className={`spy2-text ${o.kind === 'partial' && o.step === 1 ? 'csd-best' : ''}`}
                disabled={busy || o.done || (o.manager_only && !canManage)}
                title={o.done ? 'Already done' : o.manager_only && !canManage ? 'Manager approval required' : undefined}
                onClick={() => setConfirm({ kind: 'refund', option: o })}
              >{o.done ? `✓ ${o.label}` : o.label}</button>
            ))}
          </div>
          {openOffer ? (
            <p className="csd-offer">Offered {openOffer.pct}%. Customer said:
              <button type="button" className="spy2-text" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/offer-outcome', { status: 'accepted' }, 'Marked accepted')}>Yes</button>
              <button type="button" className="spy2-text" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/offer-outcome', { status: 'declined' }, 'Marked declined')}>No</button>
            </p>
          ) : null}
        </div>
      ) : null}
      {!done && detail.refund?.blocked && order ? <p className="cs-dim csd-blocked">Refunds: {detail.refund.blocked}</p> : null}

      {detail.supplier ? (
        <div className="csd-card">
          <h3>Supplier message {detail.supplier.contact ? <span className="cs-dim">· {detail.supplier.contact}</span> : null}</h3>
          <pre className="cs3-supplier">{detail.supplier.text}</pre>
          <div className="csd-refunds">
            <Copy text={detail.supplier.text} />
            {detail.supplier.whatsapp_url ? <a className="spy2-text csd-btnlink" href={detail.supplier.whatsapp_url} target="_blank" rel="noreferrer">Open in WhatsApp</a> : null}
            <button type="button" className="spy2-text" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/supplier', { sent: !detail.supplier.sent_at }, null)}>{detail.supplier.sent_at ? `✓ Sent ${timeAgoShort(detail.supplier.sent_at)} ago` : 'Mark sent'}</button>
            {detail.supplier.sent_at ? <button type="button" className="spy2-text" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/supplier', { replied: !detail.supplier.replied_at }, null)}>{detail.supplier.replied_at ? '✓ Supplier replied' : 'Supplier replied'}</button> : null}
          </div>
        </div>
      ) : null}

      {confirm?.kind === 'refund' ? (
        <div className="csd-confirm" role="alertdialog" aria-label="Confirm refund">
          <span>{confirm.option.kind === 'cancel' ? 'Cancel' : 'Refund'} <b>{money(confirm.option.amount, confirm.option.currency)}</b>{confirm.option.kind === 'partial' ? ` (${confirm.option.pct}%)` : ''} on {order?.order_number || 'this order'} in Shopify now?</span>
          <button type="button" className="spy2-primary" disabled={busy} onClick={() => { const o = confirm.option; setConfirm(null); onPost('/api/cs/tickets/:id/refund', { kind: o.kind, pct: o.pct, amount: o.amount, confirm: true }, o.kind === 'cancel' ? 'Order cancelled' : 'Refunded'); }}>Confirm</button>
          <button type="button" className="spy2-text" onClick={() => setConfirm(null)}>Cancel</button>
        </div>
      ) : null}
      {confirm?.kind === 'qa' ? (
        <div className="csd-confirm" role="alertdialog" aria-label="Confirm send">
          <span>{action.amount ? `This reply offers ${action.pct ? `${action.pct}% = ` : ''}${money(action.amount, action.currency)}.` : (safety.text || 'Held for a check.')} Send it?</span>
          <button type="button" className="spy2-primary" disabled={busy} onClick={doSend}>Send now</button>
          <button type="button" className="spy2-text" onClick={() => setConfirm(null)}>Cancel</button>
        </div>
      ) : null}

      {panel === 'snooze' || panel === 'later' ? timeButtons(panel) : null}
      {panel === 'escalate' ? (
        <form className="csd-subpanel" onSubmit={(event) => { event.preventDefault(); if (reason.trim()) { onPost('/api/cs/tickets/:id/escalate-manager', { reason: reason.trim() }, 'Sent to manager'); setReason(''); setPanel(null); } }}>
          <input type="text" autoFocus maxLength={300} value={reason} placeholder="Why does a manager need to look?" aria-label="Escalation reason" onChange={(event) => setReason(event.target.value)} />
          <button type="submit" className="spy2-text" disabled={busy || !reason.trim()}>Escalate</button>
        </form>
      ) : null}
      {panel === 'macros' ? (
        <div className="csd-subpanel csd-macros">{macros.map((m) => <button type="button" key={m.id} className="csd-chip" title={m.rendered} onClick={() => insertMacro(m.rendered || m.body)}>{m.title}</button>)}</div>
      ) : null}

      <div className="csd-decide">
        <button type="button" className="spy2-text csd-skip" disabled={busy} onClick={onSkip} title="Next ticket (n)">Skip</button>
        <details className="csd-moremenu">
          <summary className="spy2-text">More</summary>
          <div className="csd-moremenu-list" onClick={(event) => { if (event.target.tagName === 'BUTTON') event.currentTarget.parentElement.open = false; }}>
            <button type="button" onClick={() => setPanel('macros')}>Macros</button>
            <button type="button" onClick={() => setPanel('snooze')}>Snooze</button>
            {!held ? <button type="button" onClick={() => setPanel('later')}>Send later</button> : null}
            <button type="button" onClick={() => setPanel('escalate')}>Escalate to manager</button>
            {ticket.needs_manager || ticket.manager_escalated || ticket.status === 'escalated' ? <button type="button" disabled={!canManage} onClick={() => onPost('/api/cs/tickets/:id/resolve-manager', {}, 'Resolved')}>Mark manager review done</button> : null}
            <button type="button" onClick={() => onPost('/api/cs/tickets/:id/queue-claude', { instruction: '' }, 'Queued for Claude')}>Fresh draft by Claude</button>
            <button type="button" onClick={() => onPost('/api/cs/tickets/:id/redraft', {}, 'New draft')}>Fresh draft by API</button>
            {siblings.length > 1 ? siblings.filter((s) => s.store_slug !== ticket.store_slug).map((s) => (
              <button type="button" key={s.store_slug} onClick={() => onPost('/api/cs/tickets/:id/move', { store_slug: s.store_slug }, `Moved to ${s.display_name}`)}>Move to {s.display_name}</button>
            )) : null}
            {agents.length ? agents.map((a) => <button type="button" key={a.id} onClick={() => onPost('/api/cs/tickets/:id/assign', { agent_id: a.id }, `Assigned to ${a.name}`)}>Assign to {a.name}</button>) : null}
            <button type="button" onClick={() => onPost('/api/cs/tickets/:id/close', {}, 'Closed', { reload: false }).then((r) => r && onAfterClose())}>Close without reply</button>
            <button type="button" className="cs-danger" onClick={() => onPost('/api/cs/tickets/:id/spam', {}, 'Marked spam', { reload: false }).then((r) => r && onAfterClose())}>Spam</button>
          </div>
        </details>
        <button type="button" className={`spy2-primary csd-send csd-send-${safety.level}`} disabled={!canSend} title={managerOnlySend ? 'Manager approval required' : 'Send (Cmd/Ctrl+Enter)'} onClick={doSend}>
          {held ? 'Check & send' : mock ? 'Send (sample)' : 'Send'}
        </button>
      </div>
    </div>
  );
}

function OrderCard({ order, context, ticket, currency, busy, lookup, setLookup, onPost, onRefresh }) {
  const [open, setOpen] = useState(() => typeof window === 'undefined' || window.innerWidth >= 900);
  if (!order) {
    return (
      <div className="csd-card">
        <h3>Order</h3>
        {!context ? <p className="cs-dim">Looking it up…</p> : <p className="cs-dim">{context.error || 'No order found.'}</p>}
        <form className="csd-revise" onSubmit={(event) => {
          event.preventDefault();
          const value = lookup.trim();
          if (!value) return;
          onPost('/api/cs/tickets/:id/find-order', value.includes('@') ? { email: value } : { order_number: value }, null).then((r) => {
            if (r && !r.found) setLookup('');
            if (r?.found) onRefresh();
          });
        }}>
          <input type="text" value={lookup} placeholder="Order # or email" aria-label="Find order" onChange={(event) => setLookup(event.target.value)} />
          <button type="submit" className="spy2-text" disabled={busy || !lookup.trim()}>Find</button>
        </form>
      </div>
    );
  }
  const refunded = context?.refunded_total || (order.refunds || []).reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
  return (
    <details className="csd-card csd-order" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <b>{context?.admin_url ? <a href={context.admin_url} target="_blank" rel="noreferrer">{order.order_number}</a> : order.order_number}</b>
        {' '}· {money(order.paid_total, currency)} · {order.financial_status || '—'} / {order.fulfillment_status || 'unfulfilled'}
        {order.has_open_dispute ? <span className="csd-flag csd-flag-mgr"> Chargeback</span> : null}
      </summary>
      <ul className="cs3-items">{(order.line_items || []).map((item, index) => <li key={`${item.title}-${index}`}>{item.qty}× {item.title}</li>)}</ul>
      <p className="cs-dim">
        {order.tracking?.number ? <>Tracking <a href={trackUrl(order.tracking)} target="_blank" rel="noreferrer">{order.tracking.number}</a></> : 'No tracking yet'}
        {order.tracking?.shipped_at ? ` · shipped ${String(order.tracking.shipped_at).slice(0, 10)}` : ''}
        {order.delivered_at ? ` · delivered ${String(order.delivered_at).slice(0, 10)}` : ''}
      </p>
      {refunded ? <p className="cs-dim">Refunded so far {money(refunded, currency)}</p> : null}
      {context?.history?.length > 1 ? <p className="cs-dim">{context.history.length} orders from this customer</p> : null}
      <button type="button" className="csd-link" onClick={onRefresh}>Refresh</button>
      <span className="cs-dim"> · {ticket.customer_email}</span>
    </details>
  );
}
