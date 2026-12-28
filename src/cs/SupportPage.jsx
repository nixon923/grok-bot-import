import { useCallback, useEffect, useRef, useState } from 'react';
import { api, csAgentId, setCsAgentId } from '../api.js';
import { ReviewBoard } from './ReviewBoard.jsx';
import { SupportSummary } from './SupportSummary.jsx';
import { TicketView } from './TicketView.jsx';
import { Icon, minutesLabel, moneyMap, timeAgoShort } from './ui.jsx';
import './support.css';
import './desk.css';

// Support desk v6. Three tabs: Inbox, Review all (bulk review and send, ReviewBoard.jsx) and Summary. Light by default; the moon button switches to dark.
// Inbox = a quiet list: what they want, their last words, how long they waited, and at most one
// marker (Chargeback risk, Manager, Refund, Ready, Writing). Three lanes: All, Ready, Needs you.
// The open ticket shows the case on the left and the reply on the right; Send never scrolls away.
// Nothing sends or refunds without a click. Money and risk show a plain note above Send.

export { timeAgoShort };

const VIEWS = [
  ['open', 'To do'],
  ['escalated', 'Manager'],
  ['snoozed', 'Snoozed'],
  ['scheduled', 'Scheduled'],
  ['closed', 'Done'],
  ['spam', 'Spam'],
];

function readPref(key, fallback) {
  try { return window.localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function writePref(key, value) {
  try { window.localStorage.setItem(key, value); } catch { /* private mode */ }
}

const WRITER_NAME = { claude: 'Claude', grok: 'Grok Bot', claude_api: 'Claude (API)', api: 'Vertex', auto: 'Claude' };

export function SupportPage() {
  const [tab, setTabState] = useState(() => (['inbox', 'review', 'summary'].includes(readPref('sx-tab', 'inbox')) ? readPref('sx-tab', 'inbox') : 'inbox'));
  const setTab = useCallback((next) => { setTabState(next); writePref('sx-tab', next); }, []);
  const [health, setHealth] = useState(null);
  const [metrics, setMetrics] = useState(null);
  const [view, setView] = useState('open');
  const [category, setCategory] = useState('');
  const [store, setStore] = useState('');
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [list, setList] = useState(null);
  const [storeData, setStoreData] = useState(null);
  const [settings, setSettings] = useState(null);
  const [skips, setSkips] = useState(null);
  const [openId, setOpenId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [context, setContext] = useState(null);
  const [macros, setMacros] = useState([]);
  const [agents, setAgents] = useState([]);
  const [agentId, setAgentId] = useState(() => csAgentId());
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState(() => new Set());
  const [toast, setToast] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [doneToday, setDoneToday] = useState(0);
  const [lane, setLane] = useState('all');
  const [sort, setSort] = useState(() => (readPref('sx-sort', 'newest') === 'oldest' ? 'oldest' : 'newest'));
  const [confirmBulkSend, setConfirmBulkSend] = useState(false);
  const [theme, setTheme] = useState(() => readPref('sx-theme', 'light'));
  const [inboxMin, setInboxMin] = useState(() => readPref('sx-inbox-min', '') === '1');
  const editorRef = useRef(null);
  const reviseRef = useRef(null);
  const rowsRef = useRef([]);
  const openRef = useRef(null);
  const seq = useRef(0);
  const sendRef = useRef(null);
  const doneRef = useRef(null);

  const flash = useCallback((message) => {
    setToast(message);
    setTimeout(() => setToast(''), 3200);
  }, []);

  const loadHealth = useCallback(() => api('/api/cs/desk/health').then(setHealth).catch(() => {}), []);
  const loadMetrics = useCallback(() => {
    const params = new URLSearchParams({ days: '7' });
    if (store) params.set('store', store);
    return api(`/api/cs/desk/metrics?${params}`).then(setMetrics).catch(() => {});
  }, [store]);
  const loadStores = useCallback(() => api('/api/cs/stores').then(setStoreData).catch(() => {}), []);
  const loadSkips = useCallback(() => api('/api/cs/intake/skips?days=7&limit=1').then(setSkips).catch(() => {}), []);
  const loadAgents = useCallback(() => api('/api/cs/agents').then((body) => {
    const active = (body.agents || []).filter((a) => a.active);
    setAgents(active);
    if (agentId && !active.some((a) => String(a.id) === String(agentId))) { setCsAgentId(''); setAgentId(''); }
  }).catch(() => {}), [agentId]);

  const loadList = useCallback(() => {
    const id = ++seq.current;
    const params = new URLSearchParams({ view, limit: '300', sort });
    if (store) params.set('store', store);
    if (q) params.set('q', q);
    if (category) params.set('category', category);
    return api(`/api/cs/desk/tickets?${params}`)
      .then((body) => {
        if (id !== seq.current) return null;
        setList(body);
        setError('');
        return body;
      })
      .catch((err) => { if (id === seq.current) setError(err.message || 'Could not load tickets.'); return null; });
  }, [view, store, q, category, sort]);

  useEffect(() => {
    loadHealth(); loadStores(); loadSkips();
    api('/api/cs/desk/settings').then(setSettings).catch(() => {});
  }, [loadHealth, loadStores, loadSkips]);
  useEffect(() => { loadAgents(); }, [loadAgents]);
  useEffect(() => { loadMetrics(); }, [loadMetrics]);
  useEffect(() => { loadList(); }, [loadList]);
  useEffect(() => {
    const timer = setTimeout(() => setQ(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);
  useEffect(() => {
    const timer = setInterval(() => { loadList(); loadHealth(); }, 60000);
    return () => clearInterval(timer);
  }, [loadList, loadHealth]);

  const allRows = list?.tickets || [];
  const safeCount = allRows.filter((t) => t.safe).length;
  const needsYou = (t) => ['risk', 'manager', 'money'].includes(t.mark?.kind);
  const needCount = allRows.filter(needsYou).length;
  const onlySafe = lane === 'ready';
  const rows = lane === 'ready' ? allRows.filter((t) => t.safe) : lane === 'needs' ? allRows.filter(needsYou) : allRows;
  rowsRef.current = rows;
  openRef.current = openId;
  const me = agents.find((a) => String(a.id) === String(agentId)) || null;
  const canManage = !me || me.role === 'manager';
  const csStores = storeData?.stores || [];
  const storeName = (slug) => csStores.find((s) => s.store_slug === slug)?.display_name || slug;
  const writer = WRITER_NAME[settings?.settings?.drafting_source || settings?.drafting_source] || 'Claude';

  const loadDetail = useCallback((id) => api(`/api/cs/desk/tickets/${id}`).then((body) => {
    if (openRef.current === id) setDetail(body);
    return body;
  }).catch((err) => { flash(err.message || 'Could not open the ticket.'); return null; }), [flash]);

  // Live order from Shopify. If the order turns up only now and the draft asked for the
  // order number, the server rewrites the draft: reload the ticket to show it.
  const loadContext = useCallback((id, fresh = false) => {
    api(`/api/cs/tickets/${id}/context${fresh ? '?fresh=1' : ''}`)
      .then((body) => {
        if (openRef.current !== id) return;
        setContext(body);
        if (body.redrafted) { loadDetail(id); flash('Order found: the reply now confirms it'); }
      })
      .catch(() => { if (openRef.current === id) setContext({ order: { found: false }, history: [], error: 'Could not load the order.' }); });
  }, [loadDetail, flash]);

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

  // Desktop: the oldest waiting ticket opens by itself, so work starts with zero clicks.
  useEffect(() => {
    if (tab === 'inbox' && !openId && !selecting && rows.length && typeof window !== 'undefined' && window.innerWidth >= 900) openTicket(rows[0].id);
  }, [rows, openId, openTicket, tab, selecting]);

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

  // After send / done / spam the next waiting ticket opens by itself.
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

  // Send = approve-send, the one human click. When the desk already showed the money/risk
  // note above the button, the same click confirms it (confirmRisk -> qa_confirm).
  async function send(id, { editedBody, confirmRisk = false } = {}) {
    setBusy(true);
    try {
      const body = { reviewer: me?.name || 'owner' };
      if (editedBody) body.edited_body = editedBody;
      if (confirmRisk) body.qa_confirm = true;
      const result = await api(`/api/cs/tickets/${id}/approve-send`, { method: 'POST', body });
      if (result.status === 'qa_hold') {
        flash(canManage ? 'Held for a check: read the note, then Confirm & send' : 'Sent to a manager for a check');
        await loadDetail(id);
        if (!canManage) await openNextAfter(id);
        return result;
      }
      setDoneToday((n) => n + 1);
      flash(result.warning ? `Sent · ${result.warning}` : (result.sent === 'mock' ? 'Recorded (sample mode, nothing emailed)' : 'Sent'));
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

  async function markDone(id, kind = 'close') {
    const out = await post(`/api/cs/tickets/${id}/${kind === 'spam' ? 'spam' : 'close'}`, {}, kind === 'spam' ? 'Moved to spam' : 'Done, no reply', { reload: false });
    if (out) {
      setDoneToday((n) => n + 1);
      await openNextAfter(id);
    }
  }
  doneRef.current = () => { if (openRef.current) markDone(openRef.current); };

  async function bulk(kind) {
    const ids = [...picked];
    if (!ids.length) return;
    setBusy(true);
    let ok = 0;
    for (const id of ids) {
      try {
        await api(`/api/cs/tickets/${id}/${kind === 'spam' ? 'spam' : 'close'}`, { method: 'POST', body: {} });
        ok += 1;
      } catch { /* keep going; the count says how many worked */ }
    }
    setBusy(false);
    setPicked(new Set());
    setSelecting(false);
    flash(`${ok} ${kind === 'spam' ? 'moved to spam' : 'marked done'}`);
    if (ids.includes(openRef.current)) closeTicket();
    loadList();
  }

  // Send every reply the desk marked safe (no money, no risk, draft ready). One click + confirm.
  async function bulkSendSafe() {
    const ids = rows.filter((t) => t.safe).map((t) => t.id);
    setConfirmBulkSend(false);
    if (!ids.length) return;
    setBusy(true);
    try {
      const out = await api('/api/cs/tickets/bulk-approve-send', { method: 'POST', body: { ids, reviewer: me?.name || 'owner' } });
      const held = (out.results || []).filter((r) => r.held || r.skipped || r.error).length;
      setDoneToday((n) => n + (out.sent || 0));
      flash(`${out.sent || 0} sent${held ? ` · ${held} left for a look` : ''}`);
      if (ids.includes(openRef.current)) closeTicket();
      await loadList();
      loadMetrics();
    } catch (err) {
      flash(err.message || 'Bulk send failed');
    } finally {
      setBusy(false);
    }
  }

  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    writePref('sx-theme', next);
  }
  function toggleInbox() {
    setInboxMin((v) => { writePref('sx-inbox-min', v ? '' : '1'); return !v; });
  }

  function toggleStep(key, done) {
    const id = openRef.current;
    if (!id) return;
    api(`/api/cs/tickets/${id}/steps/${encodeURIComponent(key)}`, { method: 'POST', body: { done } })
      .then(() => loadDetail(id))
      .catch((err) => flash(err.message || 'Could not save'));
  }

  async function checkNow(days = 0) {
    setBusy(true);
    flash(days ? `Importing the last ${days} days…` : 'Checking email…');
    try {
      const payload = { ...(store ? { store_slug: store } : {}), ...(days ? { days } : {}) };
      const body = await api('/api/cs/run', { method: 'POST', body: payload });
      const results = body.result.status ? [body.result] : Object.values(body.result);
      const runs = results.filter((run, index) => results.findIndex((other) => other.id === run.id) === index);
      const pulled = runs.reduce((sum, run) => sum + (run.pulled || 0), 0);
      const failed = runs.find((run) => run.status === 'error');
      flash(failed ? `Check failed: ${failed.error || 'see the banner'}` : pulled ? `${pulled} new` : 'Up to date');
      await Promise.all([loadList(), loadHealth(), loadMetrics(), loadSkips()]);
    } catch (err) {
      flash(err.message || 'Check failed');
    } finally {
      setBusy(false);
    }
  }

  // Keys: j/k move, e edit, r change, d done, Cmd/Ctrl+Enter send, Esc back.
  useEffect(() => {
    function onKey(event) {
      if (tab !== 'inbox') return;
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
      else if (key === 'd' && openRef.current) { event.preventDefault(); doneRef.current?.(); }
      else if (key === 'e' && openRef.current) { event.preventDefault(); editorRef.current?.(); }
      else if (key === 'r' && openRef.current) { event.preventDefault(); reviseRef.current?.focus(); }
      else if (key === 'Escape') closeTicket();
      else if (key === 'Enter' && !openRef.current && rowsRef.current[0]) openTicket(rowsRef.current[0].id);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }); // eslint-disable-line react-hooks/exhaustive-deps

  const counts = list?.counts || {};
  const catCounts = list?.category_counts || {};
  const categories = list?.categories || [];
  const position = openId ? rows.findIndex((t) => t.id === openId) : -1;
  const siblings = detail?.ticket
    ? csStores.filter((s) => (s.mailbox_slug || s.store_slug) === (csStores.find((x) => x.store_slug === detail.ticket.store_slug)?.mailbox_slug || detail.ticket.store_slug))
    : [];
  const mailbox = health?.mailboxes?.[0];
  const skipped = Object.values(skips?.counts || {}).reduce((sum, n) => sum + n, 0);

  function pick(id) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  return (
    <div className={`sx ${theme === 'dark' ? 'sx-dark' : ''} ${openId && tab === 'inbox' ? 'sx-has-open' : ''} ${inboxMin && openId ? 'sx-inbox-min' : ''}`}>
      <header className="sx-top">
        <div className="sx-title">
          <h1>Support</h1>
          <span className="sx-sub" title={mailbox?.email || ''}>
            <i className={`sx-live ${health?.banner ? 'sx-live-off' : ''}`} />
            {health?.mock ? 'Sample mail' : health?.last_ok_at ? `Checked ${timeAgoShort(health.last_ok_at)} ago` : 'Not checked yet'}
          </span>
        </div>
        <div className="sx-seg sx-tabs" role="tablist" aria-label="Support views">
          <button type="button" role="tab" aria-selected={tab === 'inbox'} className={tab === 'inbox' ? 'sx-on' : ''} onClick={() => setTab('inbox')}>Inbox{counts.open ? <em>{counts.open}</em> : null}</button>
          <button type="button" role="tab" aria-selected={tab === 'review'} className={tab === 'review' ? 'sx-on' : ''} onClick={() => setTab('review')}>Review all</button>
          <button type="button" role="tab" aria-selected={tab === 'summary'} className={tab === 'summary' ? 'sx-on' : ''} onClick={() => setTab('summary')}>Summary</button>
        </div>
        <Kpis metrics={metrics} doneToday={doneToday} />
        <div className="sx-top-actions">
          {tab === 'inbox' && openId ? <button type="button" className={`sx-icbtn sx-only-wide ${inboxMin ? 'sx-on' : ''}`} onClick={toggleInbox} title={inboxMin ? 'Show the inbox list' : 'Hide the inbox list'} aria-pressed={inboxMin}><Icon name="sidebar" /></button> : null}
          <button type="button" className="sx-icbtn" onClick={toggleTheme} title={theme === 'dark' ? 'Light mode' : 'Dark mode'}><Icon name={theme === 'dark' ? 'sun' : 'moon'} /></button>
          <button type="button" className="sx-icbtn" disabled={busy} onClick={() => checkNow()} title="Check email now"><Icon name="refresh" /></button>
          <details className="sx-menu">
            <summary className="sx-icbtn" title="More"><Icon name="more" /></summary>
            <div className="sx-menu-list" onClick={(event) => { if (event.target.closest('button,a')) event.currentTarget.parentElement.open = false; }}>
              <label className="sx-menu-field">Working as
                <select value={agentId} onChange={(event) => { setCsAgentId(event.target.value); setAgentId(event.target.value); }}>
                  <option value="">Owner</option>
                  {agents.map((a) => <option key={a.id} value={a.id}>{a.name} · {a.role === 'manager' ? 'Manager' : 'VA'}</option>)}
                </select>
              </label>
              <button type="button" disabled={busy} onClick={() => checkNow(30)}>Import last 30 days</button>
              <a href="#support-settings">Settings</a>
            </div>
          </details>
        </div>
      </header>

      {health?.banner ? (
        <p className={`sx-banner sx-banner-${health.banner.level}`} role="alert">
          <b>{health.banner.text}</b> <span>{health.banner.reason}</span> <a href="#support-settings">Fix in settings</a>
        </p>
      ) : null}
      {skipped && tab === 'inbox' ? (
        <p className="sx-banner sx-banner-info">
          <b>{skipped} email{skipped === 1 ? '' : 's'} not brought in this week</b> <span>(already answered in Gmail, from us, or spam)</span> <a href="#support-settings">Review</a>
        </p>
      ) : null}

      {tab === 'review' ? (
        <ReviewBoard
          store={store}
          mock={Boolean(health?.mock)}
          onFlash={flash}
          onOpen={(id) => { setTab('inbox'); setView('open'); setLane('all'); openTicket(id); }}
          onSent={(n) => { setDoneToday((d) => d + (n || 0)); loadList(); loadMetrics(); }}
        />
      ) : tab === 'summary' ? <SupportSummary stores={csStores} onOpen={(id) => { setTab('inbox'); setView('open'); openTicket(id); }} /> : (
        <div className="sx-grid">
          <section className="sx-inbox dk-list" aria-label="Inbox">
            <div className="dk-list-head">
              <label className="sx-search">
                <Icon name="search" size={14} />
                <input type="search" placeholder="Search email, order, subject" value={search} onChange={(event) => setSearch(event.target.value)} />
              </label>
              <div className="dk-filters">
                <select aria-label="View" value={view} onChange={(event) => { setView(event.target.value); setLane('all'); closeTicket(); }}>
                  {VIEWS.map(([key, label]) => <option key={key} value={key}>{label}{key !== 'open' && key !== 'closed' && key !== 'spam' && counts[key] ? ` · ${counts[key]}` : ''}</option>)}
                </select>
                {csStores.length > 1 ? (
                  <select aria-label="Store" value={store} onChange={(event) => setStore(event.target.value)}>
                    <option value="">All stores</option>
                    {csStores.map((s) => <option key={s.store_slug} value={s.store_slug}>{s.display_name || s.store_slug}</option>)}
                  </select>
                ) : null}
                <select aria-label="Type" value={category} onChange={(event) => setCategory(event.target.value)}>
                  <option value="">All types</option>
                  {categories.filter((c) => catCounts[c.key] || category === c.key).map((c) => <option key={c.key} value={c.key}>{c.label} · {catCounts[c.key] || 0}</option>)}
                </select>
                <button type="button" className="sx-icbtn dk-sort" title={sort === 'newest' ? 'Newest first. Tap for oldest first' : 'Oldest first. Tap for newest first'}
                  aria-label={sort === 'newest' ? 'Sorted newest first' : 'Sorted oldest first'}
                  onClick={() => { const next = sort === 'newest' ? 'oldest' : 'newest'; setSort(next); writePref('sx-sort', next); }}>
                  <Icon name={sort === 'newest' ? 'sort-down' : 'sort-up'} size={15} />
                </button>
                <button type="button" className={`sx-icbtn ${selecting ? 'sx-on' : ''}`} onClick={() => { setSelecting((v) => !v); setPicked(new Set()); }} title="Select several" aria-pressed={selecting}><Icon name="list" size={15} /></button>
              </div>
              {view === 'open' ? (
                <div className="dk-lanes" role="tablist" aria-label="Lane">
                  {[['all', 'All', allRows.length], ['ready', 'Ready', safeCount], ['needs', 'Needs you', needCount]].map(([key, label, n]) => (
                    <button type="button" role="tab" key={key} aria-selected={lane === key} className={`dk-lane dk-lane-${key} ${lane === key ? 'dk-on' : ''}`}
                      onClick={() => { setLane(key); setConfirmBulkSend(false); }}>
                      {label}<em>{n}</em>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
            {selecting ? (
              <div className="dk-bulk">
                <button type="button" className="sx-link" onClick={() => setPicked(picked.size === rows.length ? new Set() : new Set(rows.map((t) => t.id)))}>{picked.size === rows.length && rows.length ? 'None' : 'All'}</button>
                <span>{picked.size} selected</span>
                <button type="button" className="sx-btn" disabled={busy || !picked.size} onClick={() => bulk('close')}>Done</button>
                <button type="button" className="sx-btn" disabled={busy || !picked.size} onClick={() => bulk('spam')}>Spam</button>
              </div>
            ) : null}
            {onlySafe && rows.length && !selecting ? (
              <div className="dk-bulk dk-bulk-ready">
                {confirmBulkSend ? (
                  <>
                    <span>Send all <b>{rows.length}</b> now?</span>
                    <button type="button" className="sx-primary sx-primary-sm" disabled={busy} onClick={bulkSendSafe}>Send {rows.length}</button>
                    <button type="button" className="sx-btn sx-btn-quiet" onClick={() => setConfirmBulkSend(false)}>Cancel</button>
                  </>
                ) : (
                  <>
                    <span>No money, no risk.</span>
                    <button type="button" className="sx-primary sx-primary-sm" disabled={busy} onClick={() => setConfirmBulkSend(true)}>Send all {rows.length}</button>
                  </>
                )}
              </div>
            ) : null}
            {error ? <p className="sx-empty sx-error" role="alert">{error}</p> : null}
            {list === null && !error ? <p className="sx-empty">Loading…</p> : null}
            {list && !rows.length ? (
              <div className="sx-zero">
                <Icon name="check" size={26} />
                <b>{view === 'open' ? (lane === 'all' ? 'All caught up' : 'Nothing in this lane') : 'Nothing here'}</b>
                {view === 'open' && doneToday ? <span>{doneToday} handled this session</span> : null}
              </div>
            ) : null}
            <ul className="dk-rows">
              {rows.map((t) => (
                <li key={t.id}>
                  <button type="button" className={`dk-row ${openId === t.id ? 'dk-row-on' : ''} ${picked.has(t.id) ? 'dk-row-picked' : ''} ${t.mark?.kind === 'risk' ? 'dk-row-risk' : ''}`}
                    onClick={() => (selecting ? pick(t.id) : openTicket(t.id))} aria-current={openId === t.id ? 'true' : undefined}>
                    {selecting ? <span className={`sx-check ${picked.has(t.id) ? 'sx-check-on' : ''}`} aria-hidden="true">{picked.has(t.id) ? <Icon name="check" size={12} /> : null}</span> : null}
                    <span className="dk-row-main">
                      <span className="dk-row-top">
                        <b>{t.qa?.line || t.intent_plain || t.subject || 'Needs a read'}</b>
                        {csStores.length > 1 && !store ? <span className="dk-row-store">{storeName(t.store_slug)}</span> : null}
                        <time className={t.wait?.late ? 'dk-late' : ''}>{t.wait?.label || timeAgoShort(t.last_inbound_at)}</time>
                      </span>
                      <span className="dk-row-sub">
                        <span className="dk-row-text">{t.preview || t.subject || '(no text)'}</span>
                        {t.mark ? <span className={`dk-mark dk-mark-${t.mark.kind}`}>{t.mark.kind === 'ready' ? <Icon name="check" size={11} /> : null}{t.mark.label}</span> : null}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {list && lane === 'all' && list.total > rows.length ? <p className="sx-more">Showing {rows.length} of {list.total}</p> : null}
          </section>

          <section className="sx-pane" aria-label="Ticket">
            {!openId ? (
              <div className="sx-zero sx-pane-zero">
                <Icon name="inbox" size={28} />
                <b>{rows.length ? 'Pick a ticket' : 'Inbox zero'}</b>
                <span>{rows.length ? 'or press Enter' : 'New email shows up here on its own.'}</span>
              </div>
            ) : (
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
                storeCount={csStores.length}
                position={position}
                total={rows.length}
                editorRef={editorRef}
                reviseRef={reviseRef}
                sendRef={sendRef}
                writer={writer}
                onBack={closeTicket}
                onPrev={() => step(-1)}
                onNext={() => step(1)}
                onDone={() => markDone(openId)}
                onSpam={() => markDone(openId, 'spam')}
                onSend={(opts) => send(openId, opts)}
                onPost={(pathname, body, done, opts) => post(pathname.replace(':id', openId), body, done, opts)}
                onReloadContext={() => loadContext(openId, true)}
                onAfterClose={() => openNextAfter(openId)}
                onToggleStep={toggleStep}
              />
            )}
          </section>
        </div>
      )}
      {toast ? <div className="sx-toast" role="status">{toast}</div> : null}
    </div>
  );
}

function Kpis({ metrics, doneToday }) {
  if (!metrics) return <div className="sx-kpis" />;
  const refunds = metrics.refunds || {};
  return (
    <div className="sx-kpis" aria-label="Last 7 days">
      <span title="Waiting for a reply now"><b>{metrics.open_now}</b> open{metrics.late_now ? <em className="sx-late"> · {metrics.late_now} late</em> : null}</span>
      <span title={`Median ${minutesLabel(metrics.first_response_minutes?.median)}`}><b>{minutesLabel(metrics.first_response_minutes?.avg)}</b> first reply</span>
      <span title="Refunds as a share of sales, last 7 days"><b>{refunds.pct_of_revenue ?? '—'}{refunds.pct_of_revenue !== null && refunds.pct_of_revenue !== undefined ? '%' : ''}</b> refunds</span>
      <span title="Order value kept by partial refunds the customer accepted"><b>{moneyMap(metrics.money_kept)}</b> kept</span>
      {doneToday ? <span className="sx-kpi-done"><b>{doneToday}</b> done</span> : null}
    </div>
  );
}
