import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, csAgentId, setCsAgentId } from '../api.js';
import { Inbox } from './Inbox.jsx';
import { useDeskSize } from './presence.js';
import { ReviewBoard } from './ReviewBoard.jsx';
import { SupportSummary } from './SupportSummary.jsx';
import { TicketView } from './TicketView.jsx';
import { tomorrowAt, whenLabel } from './time.js';
import { Icon, timeAgoShort } from './ui.jsx';
import './support.css';
import './desk.css';

// Help desk (R119). Three quiet panels: inbox, email, order. Design rules: docs/cs/DESIGN.md.
//   Inbox  one folder per store that has email (Inbox.jsx)
//   Email  product + chargeback risk, their message, the reply (TicketView.jsx)
//   Order  Shopify, parcel, refund, WhatsApp to the supplier (Side.jsx)
// Everything else sits in one menu. Nothing sends or refunds without a click.

export { timeAgoShort };

const VIEWS = [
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

const UNDO = { close: ['reopen', 'Done'], spam: ['reopen', 'Moved to spam'], snooze: ['unsnooze', 'Snoozed'] };

const WRITER_NAME = { claude: 'Claude', grok: 'Grok Bot', claude_api: 'Claude (API)', api: 'Vertex', auto: 'Claude' };

export function SupportPage({ supportLogin = false }) {
  const [tab, setTabState] = useState(() => (['inbox', 'review', 'summary'].includes(readPref('sx-tab', 'inbox')) ? readPref('sx-tab', 'inbox') : 'inbox'));
  const setTab = useCallback((next) => { setTabState(next); writePref('sx-tab', next); }, []);
  const [health, setHealth] = useState(null);
  const [view, setView] = useState('open');
  const [searching, setSearching] = useState(false);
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
  const [toast, setToast] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sort, setSort] = useState(() => (readPref('sx-sort', 'newest') === 'oldest' ? 'oldest' : 'newest'));
  const [theme, setTheme] = useState(() => (readPref('sx-look', 'dark') === 'light' ? 'light' : 'dark'));
  const [inboxHidden, setInboxHidden] = useState(() => readPref('sx-inbox-min', '') === '1');
  const [openStores, setOpenStores] = useState(() => new Set(readPref('sx-folders', '').split(',').filter(Boolean)));
  const [gone, setGone] = useState(() => new Set()); // cleared here, before the server list catches up
  const [cleared, setCleared] = useState(''); // the store just emptied
  const rootRef = useRef(null);
  const size = useDeskSize(rootRef);
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const editorRef = useRef(null);
  const reviseRef = useRef(null);
  const rowsRef = useRef([]);
  const openRef = useRef(null);
  const seq = useRef(0);
  const sendRef = useRef(null);
  const doneRef = useRef(null);
  const sideRef = useRef({ open: false, close: () => {} });
  const toastTimer = useRef(null);
  const started = useRef(false);

  const flash = useCallback((text, undo = null) => {
    clearTimeout(toastTimer.current);
    setToast({ text, undo });
    toastTimer.current = setTimeout(() => setToast(null), undo ? 6000 : 2800);
  }, []);

  const loadHealth = useCallback(() => api('/api/cs/desk/health').then(setHealth).catch(() => {}), []);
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
    if (q) params.set('q', q);
    return api(`/api/cs/desk/tickets?${params}`)
      .then((body) => {
        if (id !== seq.current) return null;
        setList({ ...body, scope: `${view}|${q}|${sort}` });
        setError('');
        return body;
      })
      .catch((err) => { if (id === seq.current) setError(err.message || 'Could not load the inbox.'); return null; });
  }, [view, q, sort]);

  useEffect(() => {
    loadHealth(); loadStores(); loadSkips();
    api('/api/cs/desk/settings').then(setSettings).catch(() => {});
  }, [loadHealth, loadStores, loadSkips]);
  useEffect(() => { loadAgents(); }, [loadAgents]);
  useEffect(() => { loadList(); }, [loadList]);
  useEffect(() => {
    const timer = setTimeout(() => setQ(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);
  useEffect(() => {
    const timer = setInterval(() => { loadList(); loadHealth(); }, 60000);
    return () => clearInterval(timer);
  }, [loadList, loadHealth]);

  const csStores = useMemo(() => storeData?.stores || [], [storeData]);
  const groups = useMemo(() => {
    const by = new Map(csStores.map((s) => [s.store_slug, { slug: s.store_slug, name: s.display_name || s.store_slug, rows: [] }]));
    for (const t of list?.tickets || []) {
      if (gone.has(t.id)) continue;
      if (!by.has(t.store_slug)) by.set(t.store_slug, { slug: t.store_slug, name: t.store_slug, rows: [] });
      by.get(t.store_slug).rows.push(t);
    }
    // Risk first, then what was set aside for a person, then the rest by time.
    const top = (t) => (t.mark?.kind === 'risk' ? 0 : t.flagged ? 1 : 2);
    if (view === 'open') for (const g of by.values()) g.rows.sort((a, b) => top(a) - top(b));
    return [...by.values()].filter((g) => g.rows.length);
  }, [list, csStores, gone, view]);
  const rows = useMemo(() => groups.flatMap((g) => g.rows), [groups]);
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  rowsRef.current = rows;
  openRef.current = openId;
  const shownStores = q || csStores.length === 1 ? new Set(groups.map((g) => g.slug)) : openStores;
  const me = agents.find((a) => String(a.id) === String(agentId)) || null;
  const canManage = !me || me.role === 'manager';
  const writer = WRITER_NAME[settings?.settings?.drafting_source || settings?.drafting_source] || 'Claude';

  const loadDetail = useCallback((id) => api(`/api/cs/desk/tickets/${id}`).then((body) => {
    if (openRef.current === id) setDetail(body);
    return body;
  }).catch((err) => { flash(err.message || 'Could not open the email.'); return null; }), [flash]);

  // Live order from Shopify. If the order turns up only now and the draft asked for the
  // order number, the server rewrites the draft: reload the ticket to show it.
  const loadContext = useCallback((id, fresh = false) => {
    api(`/api/cs/tickets/${id}/context${fresh ? '?fresh=1' : ''}`)
      .then((body) => {
        if (openRef.current !== id) return;
        setContext(body);
        if (body.redrafted) { loadDetail(id); flash('Order found. The reply is updated'); }
      })
      .catch(() => { if (openRef.current === id) setContext({ order: { found: false }, history: [], error: 'Could not load the order.' }); });
  }, [loadDetail, flash]);

  const openTicket = useCallback((id) => {
    if (!id) return;
    openRef.current = id;
    setOpenId(id);
    setCleared('');
    const slug = rowsRef.current.find((t) => t.id === id)?.store_slug;
    if (slug) setOpenStores((prev) => (prev.has(slug) ? prev : new Set(prev).add(slug)));
    setDetail(null);
    setContext(null);
    setMacros([]);
    loadDetail(id);
    loadContext(id);
    api(`/api/cs/macros?ticket=${id}`).then((body) => { if (openRef.current === id) setMacros(body.macros || []); }).catch(() => {});
  }, [loadDetail, loadContext]);

  useEffect(() => { writePref('sx-folders', [...openStores].join(',')); }, [openStores]);

  // A folder left open last time: carry on with its first email (never on a phone).
  useEffect(() => {
    if (started.current || !list || !storeData) return;
    started.current = true;
    const first = groups.find((g) => openStores.has(g.slug));
    if (tab === 'inbox' && !openId && size !== 'narrow' && first) openTicket(first.rows[0].id);
  }, [list, storeData, groups, openStores, openId, openTicket, tab, size]);

  // Phone: the back gesture returns to the inbox.
  const phoneOpen = size === 'narrow' && tab === 'inbox' && Boolean(openId);
  useEffect(() => {
    if (!phoneOpen) return undefined;
    window.history.pushState({ helpdesk: true }, '');
    const back = () => closeTicket();
    window.addEventListener('popstate', back);
    return () => {
      window.removeEventListener('popstate', back);
      if (window.history.state?.helpdesk) window.history.back();
    };
  }, [phoneOpen]);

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

  function toggleStore(slug) {
    const opening = !openStores.has(slug);
    setOpenStores((prev) => { const next = new Set(prev); if (next.has(slug)) next.delete(slug); else next.add(slug); return next; });
    if (opening && !openRef.current && !selecting && sizeRef.current !== 'narrow') {
      const first = groupsRef.current.find((g) => g.slug === slug)?.rows[0];
      if (first) openTicket(first.id);
    }
  }

  // Cleared: the row folds away now, the next email of the same store opens. A store that is
  // empty folds too, and the desk waits there: one small finish line per store.
  function clearRow(id) {
    const group = groupsRef.current.find((g) => g.rows.some((t) => t.id === id));
    const at = group ? group.rows.findIndex((t) => t.id === id) : -1;
    const next = group ? group.rows[at + 1] || group.rows[at - 1] || null : null;
    setGone((prev) => new Set(prev).add(id));
    if (openRef.current === id) {
      if (next) openTicket(next.id);
      else { closeTicket(); setCleared(group?.name || ''); }
    }
  }
  function restoreRow(id) {
    setGone((prev) => { if (!prev.has(id)) return prev; const next = new Set(prev); next.delete(id); return next; });
  }

  // Once the server list no longer has them, forget them: a later customer reply shows again.
  useEffect(() => {
    if (!list) return;
    const here = new Set((list.tickets || []).map((t) => t.id));
    setGone((prev) => { const next = new Set([...prev].filter((id) => here.has(id))); return next.size === prev.size ? prev : next; });
  }, [list]);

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
      // The other emails of this person that were on screen: answered together.
      if (detail?.ticket?.id === id) body.covers = detail.covers || [];
      const result = await api(`/api/cs/tickets/${id}/approve-send`, { method: 'POST', body });
      if (result.status === 'qa_hold') {
        flash(canManage ? 'Read the amber line, then send again' : 'The manager checks this one');
        await loadDetail(id);
        if (!canManage) step(1);
        return result;
      }
      flash(result.warning ? `Sent · ${result.warning}` : (result.sent === 'mock' ? 'Sent (sample, nothing emailed)' : 'Sent'));
      clearRow(id);
      loadList();
      return result;
    } catch (err) {
      flash(err.message || 'Send failed');
      loadDetail(id);
      return null;
    } finally {
      setBusy(false);
    }
  }

  // Done, spam and snooze: gone at once, with an undo.
  async function put(id, kind, body = {}) {
    const [back, word] = UNDO[kind];
    clearRow(id);
    try {
      await api(`/api/cs/tickets/${id}/${kind}`, { method: 'POST', body });
      flash(kind === 'snooze' ? `Back ${whenLabel(body.until)}` : word, async () => {
        setToast(null);
        try {
          await api(`/api/cs/tickets/${id}/${back}`, { method: 'POST', body: {} });
          restoreRow(id);
          await loadList();
          if (sizeRef.current !== 'narrow') openTicket(id);
        } catch (err) { flash(err.message || 'Could not undo'); }
      });
      loadList();
    } catch (err) {
      restoreRow(id);
      flash(err.message || 'That did not work');
    }
  }
  function onSwipe(id, kind) {
    if (kind === 'done') { put(id, 'close'); return; }
    const slug = rowsRef.current.find((t) => t.id === id)?.store_slug;
    put(id, 'snooze', { until: tomorrowAt(csStores.find((s) => s.store_slug === slug)?.timezone || 'America/Vancouver') });
  }
  doneRef.current = () => { if (openRef.current) put(openRef.current, 'close'); };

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

  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    writePref('sx-look', next);
  }
  function hideInbox(hidden) {
    setInboxHidden(hidden);
    writePref('sx-inbox-min', hidden ? '1' : '');
  }
  function showView(next) {
    setView(next);
    setSelecting(false);
    setPicked(new Set());
    setCleared('');
    closeTicket();
  }

  async function checkNow(days = 0) {
    setBusy(true);
    flash(days ? `Importing the last ${days} days…` : 'Checking email…');
    try {
      const payload = days ? { days } : {};
      const body = await api('/api/cs/run', { method: 'POST', body: payload });
      const results = body.result.status ? [body.result] : Object.values(body.result);
      const runs = results.filter((run, index) => results.findIndex((other) => other.id === run.id) === index);
      const pulled = runs.reduce((sum, run) => sum + (run.pulled || 0), 0);
      const failed = runs.find((run) => run.status === 'error');
      flash(failed ? `Check failed: ${failed.error || 'see Settings'}` : pulled ? `${pulled} new` : 'Up to date');
      await Promise.all([loadList(), loadHealth(), loadSkips()]);
    } catch (err) {
      flash(err.message || 'Check failed');
    } finally {
      setBusy(false);
    }
  }

  // Menus close on a tap anywhere else.
  useEffect(() => {
    const away = (event) => rootRef.current?.querySelectorAll('details.sx-menu[open]').forEach((el) => { if (!el.contains(event.target)) el.open = false; });
    window.addEventListener('pointerdown', away);
    return () => window.removeEventListener('pointerdown', away);
  }, []);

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
      else if (key === 'Escape') { if (sideRef.current.open) sideRef.current.close(); else closeTicket(); }
      else if (key === 'Enter' && !openRef.current && rowsRef.current[0]) openTicket(rowsRef.current[0].id);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }); // eslint-disable-line react-hooks/exhaustive-deps

  const counts = list?.counts || {};
  const siblings = detail?.ticket
    ? csStores.filter((s) => (s.mailbox_slug || s.store_slug) === (csStores.find((x) => x.store_slug === detail.ticket.store_slug)?.mailbox_slug || detail.ticket.store_slug))
    : [];
  const skipped = Object.values(skips?.counts || {}).reduce((sum, n) => sum + n, 0);
  const hidden = inboxHidden && size !== 'narrow' && Boolean(openId);
  const nextStore = groups[0];

  function pick(id) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  const menu = (
    <details className="sx-menu hd-menu">
      <summary className="hd-ic" aria-label="Menu" title="Menu"><Icon name="more" size={18} /></summary>
      <div className="sx-menu-list" onClick={(event) => { if (event.target.closest('button,a')) event.currentTarget.parentElement.open = false; }}>
        <button type="button" onClick={() => setTab('summary')}>Insights</button>
        <hr />
        {VIEWS.map(([key, label]) => <button type="button" key={key} onClick={() => showView(key)}>{label}{(key === 'snoozed' || key === 'scheduled') && counts[key] ? <em>{counts[key]}</em> : null}</button>)}
        <hr />
        <button type="button" onClick={() => { setSelecting((v) => !v); setPicked(new Set()); }}>{selecting ? 'Stop selecting' : 'Select several'}</button>
        <button type="button" onClick={() => { const next = sort === 'newest' ? 'oldest' : 'newest'; setSort(next); writePref('sx-sort', next); }}>{sort === 'newest' ? 'Oldest first' : 'Newest first'}</button>
        <button type="button" onClick={toggleTheme}>{theme === 'dark' ? 'Light look' : 'Dark look'}</button>
        <button type="button" disabled={busy} onClick={() => checkNow(30)}>Import last 30 days</button>
        {supportLogin ? null : <a href="#support-settings">Settings{skipped ? <em title="Emails not brought in this week">{skipped} skipped</em> : null}</a>}
        {agents.length ? (
          <label className="sx-menu-field">Working as
            <select value={agentId} onChange={(event) => { setCsAgentId(event.target.value); setAgentId(event.target.value); }}>
              <option value="">Owner</option>
              {agents.map((a) => <option key={a.id} value={a.id}>{a.name} · {a.role === 'manager' ? 'Manager' : 'VA'}</option>)}
            </select>
          </label>
        ) : null}
      </div>
    </details>
  );

  return (
    <div ref={rootRef} className={`sx ${theme === 'dark' ? 'sx-dark' : ''} ${tab === 'inbox' ? 'hd' : ''}`} data-size={size} data-open={openId ? '1' : '0'} data-hidden={hidden ? '1' : '0'}>
      {tab !== 'inbox' ? (
        <>
          <header className="hd-page-head"><button type="button" className="hd-ghost" onClick={() => setTab('inbox')}><Icon name="back" size={16} />Inbox</button></header>
          {tab === 'review' ? (
            <ReviewBoard mock={Boolean(health?.mock)} onFlash={flash} onOpen={(id) => { setTab('inbox'); setView('open'); openTicket(id); }} onSent={() => loadList()} />
          ) : <SupportSummary stores={csStores} />}
        </>
      ) : (
        <>
          <section className="hd-inbox" aria-label="Inbox" inert={hidden}>
            <header className="hd-inbox-head">
              {view === 'open' ? <h1>Inbox</h1> : <button type="button" className="hd-title-back" onClick={() => showView('open')}><Icon name="back" size={16} />{VIEWS.find(([key]) => key === view)?.[1]}</button>}
              <button type="button" className={`hd-ic ${searching ? 'hd-ic-on' : ''}`} aria-label="Search" title="Search" aria-pressed={searching} onClick={() => { setSearching((v) => !v); setSearch(''); }}><Icon name="search" /></button>
              <button type="button" className={`hd-ic ${busy ? 'hd-spin' : ''}`} disabled={busy} onClick={() => checkNow()} aria-label="Check email now" title={health?.last_ok_at ? `Check email now. Last checked ${timeAgoShort(health.last_ok_at)} ago` : 'Check email now'}><Icon name="refresh" /></button>
              {menu}
              {size !== 'narrow' && openId ? <button type="button" className="hd-ic" onClick={() => hideInbox(true)} aria-label="Hide the inbox" title="Hide the inbox"><Icon name="sidebar" /></button> : null}
            </header>
            {searching ? <input type="search" className="hd-input hd-search" autoFocus placeholder="Name, email, order or words" aria-label="Search" value={search} onChange={(event) => setSearch(event.target.value)} /> : null}
            {health?.banner ? <p className="hd-health" role="alert"><b>{health.banner.text}</b> {supportLogin ? 'Tell the owner.' : <a href="#support-settings">Fix</a>}</p> : null}
            {selecting ? (
              <div className="hd-select">
                <span>{picked.size ? `${picked.size} selected` : 'Tap emails to select'}</span>
                <button type="button" className="hd-btn" disabled={busy || !picked.size} onClick={() => bulk('close')}>Done</button>
                <button type="button" className="hd-btn" disabled={busy || !picked.size} onClick={() => bulk('spam')}>Spam</button>
                <button type="button" className="hd-ic" onClick={() => { setSelecting(false); setPicked(new Set()); }} aria-label="Stop selecting"><Icon name="x" /></button>
              </div>
            ) : null}
            {error ? <p className="hd-quiet hd-pad" role="alert">{error}</p> : null}
            {view === 'open' && !q && !selecting && rows.length > 1 ? <button type="button" className="hd-btn hd-review" onClick={() => setTab('review')}><Icon name="send" size={14} />Review all</button> : null}
            {list && storeData ? (
              <Inbox groups={groups} openStores={shownStores} onToggleStore={toggleStore} scope={list.scope} openId={openId} picked={picked} selecting={selecting}
                touch={size === 'narrow' && view === 'open'} onOpen={openTicket} onPick={pick} onSwipe={onSwipe} />
            ) : !error ? <div className="hd-loading"><span /><span /></div> : null}
            {list && storeData && !rows.length && (size === 'narrow' || openId || view !== 'open' || q) ? (
              <div className="hd-zero"><Icon name={q ? 'search' : 'check'} size={24} /><b>{q ? 'Nothing found' : view === 'open' ? 'All clear' : 'Nothing here'}</b></div>
            ) : null}
            {list && list.total > (list.tickets || []).length ? <p className="hd-quiet hd-pad">Newest {list.tickets.length} of {list.total}</p> : null}
          </section>

          {openId ? (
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
              size={size}
              inboxHidden={hidden}
              onShowInbox={() => hideInbox(false)}
              editorRef={editorRef}
              reviseRef={reviseRef}
              sendRef={sendRef}
              sideRef={sideRef}
              writer={writer}
              onBack={closeTicket}
              onPrev={() => step(-1)}
              onNext={() => step(1)}
              onOpen={openTicket}
              onDone={() => put(openId, 'close')}
              onSnooze={(until) => put(openId, 'snooze', { until })}
              onSpam={() => put(openId, 'spam')}
              onSend={(opts) => send(openId, opts)}
              onPost={(pathname, body, done, opts) => post(pathname.replace(':id', openId), body, done, opts)}
              onReloadContext={() => loadContext(openId, true)}
              onAfterClose={() => { clearRow(openId); loadList(); }}
            />
          ) : size !== 'narrow' ? (
            <section className="hd-empty" aria-label="Email">
              {list && storeData && view === 'open' && !q ? (
                <div className="hd-zero" key={cleared || 'start'}>
                  {cleared || !rows.length ? <span className="hd-big-check"><Icon name="check" size={26} /></span> : null}
                  <b>{!rows.length ? 'All clear' : cleared ? `${cleared} is clear` : `${rows.length} email${rows.length === 1 ? '' : 's'}`}</b>
                  {nextStore ? <button type="button" className="hd-send" onClick={() => openTicket(nextStore.rows[0].id)}>{cleared ? `${nextStore.name} · ${nextStore.rows.length}` : 'Start'}</button> : null}
                </div>
              ) : null}
            </section>
          ) : null}
        </>
      )}
      {toast ? <div className="hd-toast" role="status"><span>{toast.text}</span>{toast.undo ? <button type="button" onClick={toast.undo}>Undo</button> : null}</div> : null}
    </div>
  );
}
