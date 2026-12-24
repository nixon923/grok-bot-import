import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, csAgentId, setCsAgentId } from '../api.js';
import { inDays, inHours, localInputToIso, tomorrowAt, whenLabel } from './time.js';
import './support.css';

// Support desk v3. Two columns: a quiet inbox (subject lines only) and the open
// ticket, built from blocks that only appear when they matter: what to do, the
// conversation, the reply as the customer will see it, order, tracking, money,
// supplier. The decision bar is always on screen: Send, Done, or Next.
// Nothing sends or refunds without a click; money always asks twice.

const VIEWS = [
  ['open', 'To do'],
  ['escalated', 'Manager'],
  ['snoozed', 'Snoozed'],
  ['scheduled', 'Scheduled'],
  ['closed', 'Done'],
  ['spam', 'Spam'],
];

const CAT = {
  urgent: { short: 'Urgent', icon: 'shield' },
  shipping: { short: 'Shipping', icon: 'truck' },
  returns: { short: 'Returns', icon: 'return' },
  problem: { short: 'Problem', icon: 'alert' },
  changes: { short: 'Changes', icon: 'edit' },
  question: { short: 'Question', icon: 'chat' },
};

const CLOSED = new Set(['sent', 'closed', 'spam']);

// ---- small helpers ---------------------------------------------------------------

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
  const symbol = { USD: '$', GBP: '£', EUR: '€', CAD: 'C$', AUD: 'A$' }[currency] || '';
  return `${symbol}${Number(amount || 0).toFixed(2)}`;
}

function pct(value) {
  return value === null || value === undefined ? '—' : `${Math.round(value * 100)}%`;
}

function day(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function stamp(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function trackUrl(tracking) {
  if (!tracking?.number) return '';
  return tracking.url || `https://t.17track.net/en#nums=${tracking.number}`;
}

function isNonEnglish(ticket, locale) {
  const lang = String(ticket?.customer_language || '').trim().toLowerCase();
  if (lang && !lang.startsWith('en')) return true;
  return Boolean(locale) && !String(locale).toLowerCase().startsWith('en');
}

function storeHue(index) {
  return ['#7aa7ff', '#f0b37e', '#8fd6a8', '#d69be6'][index % 4];
}

// Long quoted history and forwarded footers make a thread unreadable: show the new part, fold the rest.
function splitQuoted(text) {
  const source = String(text || '');
  const markers = [/\n\s*On .{6,80}wrote:\s*\n/i, /\n-{2,}\s*Original Message\s*-{2,}/i, /\n_{6,}\s*\n/, /\nFrom: .+\nSent: /i, /\nAm .{6,80}schrieb .{0,80}:\s*\n/i];
  let cut = -1;
  for (const rx of markers) {
    const m = source.match(rx);
    if (m && (cut < 0 || m.index < cut)) cut = m.index;
  }
  if (cut < 40) return { main: source.trim(), quoted: '' };
  return { main: source.slice(0, cut).trim(), quoted: source.slice(cut).trim() };
}

// One-tap revisions that fit the case. Each protects margin by default.
function quickRevisions(detail) {
  const ticket = detail?.ticket || {};
  const store = detail?.store || {};
  const intent = ticket.intent || '';
  const chips = [];
  if (['RETURN_COM', 'SIZE', 'NAD', 'DEFECT', 'WRONG_ITEM', 'MISSING_ITEM', 'RETURN_LABEL'].includes(intent) && detail?.refund?.options?.length) {
    chips.push(`Offer ${store.ladder_first_pct || 30}% to keep it`);
    chips.push(`Offer ${store.ladder_label_pct || 50}% to keep it`);
  }
  if (['DEFECT', 'WRONG_ITEM', 'MISSING_ITEM', 'NAD', 'SIZE'].includes(intent)) chips.push('Ask for a photo + size label');
  if (['WISMO', 'DELAY'].includes(intent)) chips.push(ticket.facts?.tracking?.number ? 'Add the tracking link' : 'Add THANKS15OFF for the wait');
  chips.push('Shorter', 'Warmer', 'Firmer');
  return chips.slice(0, 6);
}

// ---- icons (one stroke set, 16px) -----------------------------------------------

const PATHS = {
  send: 'M3 11.5 21 3l-8.5 18-2.2-7.3L3 11.5z',
  check: 'M4.5 12.5l5 5 10-11',
  next: 'M9 5l7 7-7 7',
  prev: 'M15 5l-7 7 7 7',
  back: 'M15 5l-7 7 7 7',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zm9 3-4.3-4.3',
  refresh: 'M20 11a8 8 0 0 0-14.6-4.5M4 4v4h4M4 13a8 8 0 0 0 14.6 4.5M20 20v-4h-4',
  truck: 'M3 6h11v10H3zM14 9h4l3 3v4h-7M7 19a1.6 1.6 0 1 0 0-3.2A1.6 1.6 0 0 0 7 19zm10 0a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2z',
  box: 'M3.5 7.5 12 3l8.5 4.5v9L12 21l-8.5-4.5zM3.5 7.5 12 12l8.5-4.5M12 12v9',
  money: 'M3 7h18v10H3zM12 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM6 10v.01M18 14v.01',
  chat: 'M4 5h16v11H9l-5 4z',
  phone: 'M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z',
  edit: 'M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4',
  sparkle: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z',
  globe: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z',
  shield: 'M12 3l8 3v6c0 4.5-3.2 8-8 9-4.8-1-8-4.5-8-9V6z',
  alert: 'M12 3 2 20h20zM12 10v4M12 17v.01',
  return: 'M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
  spam: 'M5 5l14 14M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z',
  chart: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
  paperclip: 'M20 11.5 12 19.5a5 5 0 0 1-7-7l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7L9.7 17.2a1.7 1.7 0 0 1-2.4-2.4L15 7',
  external: 'M14 4h6v6M20 4l-9 9M18 14v6H4V6h6',
  x: 'M6 6l12 12M18 6 6 18',
  inbox: 'M3 13h5l1.5 3h5L16 13h5M5 5h14l2 8v6H3v-6z',
};

function Icon({ name, size = 16 }) {
  return (
    <svg className="sx-ic" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name] || ''} />
    </svg>
  );
}

function Copy({ text, label = 'Copy' }) {
  const [done, setDone] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setDone(true);
      setTimeout(() => setDone(false), 1600);
    } catch { setDone(false); }
  }
  return <button type="button" className="sx-btn" onClick={copy}>{done ? 'Copied' : label}</button>;
}

// ---- page ------------------------------------------------------------------------

export function SupportPage() {
  const [health, setHealth] = useState(null);
  const [metrics, setMetrics] = useState(null);
  const [view, setView] = useState('open');
  const [category, setCategory] = useState('');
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
  const [showStats, setShowStats] = useState(false);
  const [toast, setToast] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [doneToday, setDoneToday] = useState(0);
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
  const loadAgents = useCallback(() => api('/api/cs/agents').then((body) => {
    const active = (body.agents || []).filter((a) => a.active);
    setAgents(active);
    if (agentId && !active.some((a) => String(a.id) === String(agentId))) { setCsAgentId(''); setAgentId(''); }
  }).catch(() => {}), [agentId]);

  const loadList = useCallback(() => {
    const id = ++seq.current;
    const params = new URLSearchParams({ view, limit: '300' });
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
  }, [view, store, q, category]);

  useEffect(() => { loadHealth(); loadStores(); }, [loadHealth, loadStores]);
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

  // Desktop: the oldest waiting ticket opens by itself, so work starts with zero clicks.
  useEffect(() => {
    if (!openId && rows.length && typeof window !== 'undefined' && window.innerWidth >= 900) openTicket(rows[0].id);
  }, [rows, openId, openTicket]);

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

  // Send = approve-send, the one human click. Money/risk stops at a check and needs a second click.
  async function send(id, { editedBody, qaConfirm = false } = {}) {
    setBusy(true);
    try {
      const body = { reviewer: me?.name || 'admin' };
      if (editedBody) body.edited_body = editedBody;
      if (qaConfirm) body.qa_confirm = true;
      const result = await api(`/api/cs/tickets/${id}/approve-send`, { method: 'POST', body });
      if (result.status === 'qa_hold') {
        flash(result.reason ? `Check first: ${result.reason}` : 'Held for a manager check');
        loadDetail(id);
        return result;
      }
      setDoneToday((n) => n + 1);
      flash(result.warning ? `Sent · ${result.warning}` : (result.sent === 'mock' ? 'Recorded (sample mode)' : 'Sent'));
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
      await Promise.all([loadList(), loadHealth(), loadMetrics()]);
    } catch (err) {
      flash(err.message || 'Check failed');
    } finally {
      setBusy(false);
    }
  }

  // Keys: j/k move, e edit, r change, d done, Cmd/Ctrl+Enter send, Esc back.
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

  return (
    <div className={`sx ${openId ? 'sx-has-open' : ''}`}>
      <header className="sx-top">
        <div className="sx-title">
          <h1>Support</h1>
          <span className="sx-sub" title={mailbox?.email || ''}>
            <i className={`sx-live ${health?.banner ? 'sx-live-off' : ''}`} />
            {health?.mock ? 'Sample mail' : health?.last_ok_at ? `Checked ${timeAgoShort(health.last_ok_at)} ago` : 'Not checked yet'}
          </span>
        </div>
        <Kpis metrics={metrics} doneToday={doneToday} />
        <div className="sx-top-actions">
          <button type="button" className="sx-icbtn" disabled={busy} onClick={() => checkNow()} title="Check email now"><Icon name="refresh" /></button>
          <button type="button" className={`sx-icbtn ${showStats ? 'sx-on' : ''}`} onClick={() => setShowStats((on) => !on)} title="Numbers"><Icon name="chart" /></button>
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

      {showStats ? <StatsPanel stores={csStores} onClose={() => setShowStats(false)} /> : (
        <div className="sx-grid">
          <section className="sx-inbox" aria-label="Inbox">
            <div className="sx-inbox-head">
              <label className="sx-search">
                <Icon name="search" />
                <input type="search" placeholder="Search name, email, order" value={search} onChange={(event) => setSearch(event.target.value)} />
              </label>
              <div className="sx-filters">
                <select aria-label="View" value={view} onChange={(event) => { setView(event.target.value); closeTicket(); }}>
                  {VIEWS.map(([key, label]) => <option key={key} value={key}>{label}{counts[key] ? ` · ${counts[key]}` : ''}</option>)}
                </select>
                {csStores.length > 1 ? (
                  <select aria-label="Store" value={store} onChange={(event) => setStore(event.target.value)}>
                    <option value="">All stores</option>
                    {csStores.map((s) => <option key={s.store_slug} value={s.store_slug}>{s.display_name || s.store_slug}</option>)}
                  </select>
                ) : null}
              </div>
              <div className="sx-cats" role="tablist" aria-label="Category">
                <button type="button" role="tab" aria-selected={!category} className={`sx-cat ${!category ? 'sx-cat-on' : ''}`} onClick={() => setCategory('')}>All <em>{counts[view] ?? ''}</em></button>
                {categories.filter((c) => catCounts[c.key] || category === c.key).map((c) => (
                  <button type="button" role="tab" key={c.key} aria-selected={category === c.key} title={c.label}
                    className={`sx-cat sx-cat-${c.key} ${category === c.key ? 'sx-cat-on' : ''}`}
                    onClick={() => setCategory(category === c.key ? '' : c.key)}>
                    {CAT[c.key]?.short || c.label} <em>{catCounts[c.key] || 0}</em>
                  </button>
                ))}
              </div>
            </div>
            {error ? <p className="sx-empty sx-error" role="alert">{error}</p> : null}
            {list === null && !error ? <p className="sx-empty">Loading…</p> : null}
            {list && !rows.length ? (
              <div className="sx-zero">
                <Icon name="check" size={28} />
                <b>{view === 'open' ? 'All caught up' : 'Nothing here'}</b>
                {view === 'open' && doneToday ? <span>{doneToday} handled this session</span> : null}
              </div>
            ) : null}
            <ul className="sx-rows">
              {rows.map((t) => (
                <li key={t.id}>
                  <button type="button" className={`sx-row ${openId === t.id ? 'sx-row-on' : ''} ${t.category === 'urgent' ? 'sx-row-urgent' : ''}`} onClick={() => openTicket(t.id)}>
                    <i className="sx-store-dot" style={{ background: storeHue(storeIndex(t.store_slug)) }} title={storeName(t.store_slug)} />
                    <span className="sx-row-main">
                      <span className="sx-row-subject">{t.subject || t.preview || '(no subject)'}</span>
                      <span className="sx-row-meta">{t.customer || '—'}</span>
                    </span>
                    <span className="sx-row-side">
                      <em className={t.wait?.late ? 'sx-late' : ''}>{t.wait?.label || timeAgoShort(t.last_inbound_at)}</em>
                      {t.dot === 'manager' || t.dot === 'escalated' ? <i className="sx-pip sx-pip-mgr" title="Needs manager" /> : t.dot === 'drafting' ? <i className="sx-pip sx-pip-wait" title="Drafting" /> : null}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {list && list.total > rows.length ? <p className="sx-more">Showing {rows.length} of {list.total}</p> : null}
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
                hue={detail?.ticket ? storeHue(storeIndex(detail.ticket.store_slug)) : '#888'}
                position={position}
                total={rows.length}
                editorRef={editorRef}
                reviseRef={reviseRef}
                sendRef={sendRef}
                onBack={closeTicket}
                onPrev={() => step(-1)}
                onNext={() => step(1)}
                onDone={() => markDone(openId)}
                onSpam={() => markDone(openId, 'spam')}
                onSend={(opts) => send(openId, opts)}
                onPost={(pathname, body, done, opts) => post(pathname.replace(':id', openId), body, done, opts)}
                onReloadContext={() => loadContext(openId, true)}
                onAfterClose={() => openNextAfter(openId)}
              />
            )}
          </section>
        </div>
      )}
      {toast ? <div className="sx-toast" role="status">{toast}</div> : null}
    </div>
  );
}

// ---- KPIs ------------------------------------------------------------------------

function keptLabel(kept) {
  const entries = Object.entries(kept || {}).filter(([, v]) => v > 0);
  if (!entries.length) return '—';
  return entries.map(([cur, v]) => money(v, cur).replace(/\.00$/, '')).join(' + ');
}

function Kpis({ metrics, doneToday }) {
  if (!metrics) return <div className="sx-kpis" />;
  const refunds = metrics.refunds || {};
  return (
    <div className="sx-kpis" aria-label="Last 7 days">
      <span title="Waiting for a reply now"><b>{metrics.open_now}</b> open{metrics.late_now ? <em className="sx-late"> · {metrics.late_now} late</em> : null}</span>
      <span title={`Median ${minutesLabel(metrics.first_response_minutes?.median)}`}><b>{minutesLabel(metrics.first_response_minutes?.avg)}</b> first reply</span>
      <span title="Refunds as a share of sales, last 7 days"><b>{refunds.pct_of_revenue ?? '—'}{refunds.pct_of_revenue !== null && refunds.pct_of_revenue !== undefined ? '%' : ''}</b> refunds</span>
      <span title="Order value kept by partial refunds the customer accepted"><b>{keptLabel(metrics.money_kept)}</b> kept</span>
      {doneToday ? <span className="sx-kpi-done"><b>{doneToday}</b> done</span> : null}
    </div>
  );
}

function StatsPanel({ stores, onClose }) {
  const [days, setDays] = useState('7');
  const [all, setAll] = useState(null);
  const [per, setPer] = useState({});
  useEffect(() => {
    let live = true;
    api(`/api/cs/desk/metrics?days=${days}`).then((m) => { if (live) setAll(m); }).catch(() => {});
    for (const s of stores) {
      api(`/api/cs/desk/metrics?days=${days}&store=${encodeURIComponent(s.store_slug)}`).then((m) => { if (live) setPer((p) => ({ ...p, [s.store_slug]: m })); }).catch(() => {});
    }
    return () => { live = false; };
  }, [days, stores]);
  const rows = [
    { key: 'tickets', label: 'Tickets in', hint: 'New conversations', get: (m) => m.tickets_received ?? '—' },
    { key: 'open', label: 'Open now', hint: 'Waiting for us', get: (m) => `${m.open_now}${m.late_now ? ` (${m.late_now} late)` : ''}` },
    { key: 'first', label: 'First reply', hint: 'Average time to our first answer. Aim under 12h.', get: (m) => minutesLabel(m.first_response_minutes?.avg) },
    { key: 'refund', label: 'Refunds % of sales', hint: 'Keep under 5%. Over 10% is a product or shipping problem.', get: (m) => (m.refunds?.pct_of_revenue ?? m.refunds?.by_store?.[0]?.refund_pct_of_revenue ?? '—') + ((m.refunds?.pct_of_revenue ?? m.refunds?.by_store?.[0]?.refund_pct_of_revenue) != null ? '%' : '') },
    { key: 'kept', label: 'Kept by partials', hint: 'Order value saved because the customer took a partial refund', get: (m) => keptLabel(m.money_kept) },
    { key: 'accept', label: 'Partial accepted', hint: 'Share of partial offers the customer took. Aim over 50%.', get: (m) => pct(m.partial_offers?.acceptance_rate) },
    { key: 'cb', label: 'Chargebacks stopped', hint: 'Threats we answered with no dispute filed', get: (m) => `${m.chargebacks_prevented ?? 0} / ${m.chargeback_threats ?? 0}` },
    { key: 'disputes', label: 'Disputes opened', hint: 'Keep near zero. Over 0.75% of orders risks the payment account.', get: (m) => m.disputes_opened ?? 0 },
    { key: 'unedited', label: 'Sent without edits', hint: 'When this stays over 95% for a category, it is ready for auto-send.', get: (m) => pct(m.sent_without_edits) },
  ];
  const cols = [{ slug: '', name: 'All stores', m: all }, ...stores.map((s) => ({ slug: s.store_slug, name: s.display_name || s.store_slug, m: per[s.store_slug] }))];
  return (
    <section className="sx-stats" aria-label="Numbers">
      <header>
        <h2>Numbers</h2>
        <div className="sx-seg">
          {[['1', 'Today'], ['7', '7 days'], ['30', '30 days']].map(([k, l]) => <button type="button" key={k} className={days === k ? 'sx-on' : ''} onClick={() => setDays(k)}>{l}</button>)}
        </div>
        <button type="button" className="sx-icbtn" onClick={onClose} title="Back to inbox"><Icon name="x" /></button>
      </header>
      <div className="sx-stats-table" style={{ gridTemplateColumns: `minmax(180px, 1.4fr) repeat(${cols.length}, minmax(90px, 1fr))` }}>
        <span />
        {cols.map((c) => <b key={c.slug || 'all'} className="sx-stats-col">{c.name}</b>)}
        {rows.map((r) => (
          <div className="sx-stats-row" key={r.key} style={{ display: 'contents' }}>
            <span className="sx-stats-label" title={r.hint}>{r.label}<small>{r.hint}</small></span>
            {cols.map((c) => <span key={c.slug || 'all'} className="sx-stats-val">{c.m ? r.get(c.m) : '…'}</span>)}
          </div>
        ))}
      </div>
    </section>
  );
}

// ---- ticket ----------------------------------------------------------------------

function TicketView({ detail, context, macros, busy, mock, onFlash, canManage, agents, siblings, hue, position, total, editorRef, reviseRef, sendRef, onBack, onPrev, onNext, onDone, onSpam, onSend, onPost, onReloadContext, onAfterClose }) {
  const [body, setBody] = useState('');
  const [editing, setEditing] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [confirm, setConfirm] = useState(null); // { kind: 'qa' } | { kind: 'refund', option }
  const [panel, setPanel] = useState(null);
  const [reason, setReason] = useState('');
  const [custom, setCustom] = useState('');
  const draftId = detail?.draft?.id;
  const textRef = useRef(null);

  useEffect(() => { setBody(detail?.draft?.body || ''); setEditing(false); }, [draftId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setConfirm(null); setPanel(null); }, [detail?.ticket?.id]);
  useEffect(() => { if (editing) textRef.current?.focus(); }, [editing]);
  editorRef.current = () => setEditing(true);

  const ticket = detail?.ticket;
  const store = detail?.store || {};
  const held = ticket?.status === 'qa_hold';
  const edited = Boolean(detail?.draft) && body !== (detail.draft.body || '');
  const unresolved = body.match(/\{\{\w+\}\}/g) || [];
  const done = ticket ? CLOSED.has(ticket.status) : false;
  const managerOnlySend = !canManage && held;
  const pending = ticket?.draft_status === 'pending_claude';
  const canSend = Boolean(ticket) && !done && !busy && body.trim() && !unresolved.length && !managerOnlySend && !pending;

  function doSend() {
    if (!canSend) return;
    if (held && confirm?.kind !== 'qa') { setConfirm({ kind: 'qa' }); return; }
    setConfirm(null);
    onSend({ editedBody: edited ? body : undefined, qaConfirm: held });
  }
  sendRef.current = doSend;

  if (!ticket) return <div className="sx-ticket sx-loading"><span className="sx-skel" /><span className="sx-skel" /><span className="sx-skel sx-skel-tall" /></div>;

  const nonEnglish = isNonEnglish(ticket, store.locale);
  const order = context?.order?.found ? context.order : (ticket.facts?.found ? ticket.facts : null);
  const currency = order?.currency || store.currency;
  const safety = detail.safety || { level: 'amber', text: '' };
  const revisions = detail.revisions || [];
  const lastRevision = revisions[revisions.length - 1];
  const canUndo = lastRevision?.status === 'done' && lastRevision.to_draft_id === detail.draft?.id;
  const openOffer = (detail.offers || []).find((o) => o.status === 'offered');
  const action = ticket.action || {};
  const storeTz = store.timezone || 'America/Vancouver';
  const cat = CAT[ticket.category] || CAT.question;
  const flags = (detail.flags || []).filter((f) => f.label !== safety.text);
  const showRefunds = !done && detail.refund?.options?.length;
  const showTracking = Boolean(order) && (order.tracking?.number || ['shipping', 'problem'].includes(ticket.category) || order.fulfillment_status === 'unfulfilled');

  function revise(text) {
    const value = String(text || instruction).trim();
    if (!value) return;
    setInstruction('');
    onPost('/api/cs/tickets/:id/revise', { instruction: value, current_body: edited ? body : undefined }, null).then((out) => {
      if (out) onFlash(out.queued ? 'Rewriting…' : 'Rewritten');
    });
  }

  function timePanel(kind) {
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
      <div className="sx-sheet" role="group" aria-label={kind === 'snooze' ? 'Snooze until' : 'Send later'}>
        <b>{kind === 'snooze' ? 'Snooze until' : 'Send later'}</b>
        {presets.map(([label, iso]) => <button type="button" key={label} className="sx-btn" disabled={busy} onClick={() => pick(iso)}>{label}</button>)}
        <input type="datetime-local" value={custom} aria-label="Custom time" onChange={(event) => setCustom(event.target.value)} />
        <button type="button" className="sx-btn" disabled={busy || !custom} onClick={() => pick(localInputToIso(custom))}>Set</button>
        <button type="button" className="sx-icbtn" onClick={() => setPanel(null)} aria-label="Close"><Icon name="x" /></button>
      </div>
    );
  }

  const items = [
    ...(detail.messages || []).map((m) => ({ kind: 'msg', at: m.sent_at || m.created_at, m })),
    ...(detail.notes || []).map((n) => ({ kind: 'note', at: n.created_at, n })),
  ].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const lastInId = [...(detail.messages || [])].reverse().find((m) => m.direction === 'in')?.id;

  return (
    <div className="sx-ticket">
      <header className="sx-thead">
        <button type="button" className="sx-icbtn sx-back" onClick={onBack} aria-label="Back to inbox"><Icon name="back" /></button>
        <div className="sx-thead-main">
          <h2>{ticket.subject || '(no subject)'}</h2>
          <p>
            <span className="sx-who"><Icon name="user" size={13} />{ticket.customer_name || ticket.customer_email}</span>
            <span className="sx-store" style={{ '--hue': hue }}>{store.display_name || ticket.store_slug}</span>
            <span className={`sx-tag sx-tag-${ticket.category}`}><Icon name={cat.icon} size={12} />{cat.short}</span>
            {ticket.order_number ? <span className="sx-meta">{ticket.order_number}</span> : null}
          </p>
        </div>
        <div className="sx-thead-side">
          <span className={detail.wait?.late ? 'sx-late' : 'sx-meta'}><Icon name="clock" size={13} /> {detail.wait?.label || ticket.status}</span>
          {position >= 0 ? (
            <span className="sx-pager">
              <button type="button" className="sx-icbtn" onClick={onPrev} aria-label="Previous (k)"><Icon name="prev" /></button>
              <em>{position + 1}/{total}</em>
              <button type="button" className="sx-icbtn" onClick={onNext} aria-label="Next (j)"><Icon name="next" /></button>
            </span>
          ) : null}
        </div>
      </header>

      <div className="sx-body">
        <div className="sx-main">
          {/* What to do: one sentence, coloured by risk */}
          <div className={`sx-guide sx-guide-${safety.level}`} title={(safety.reasons || []).join(' · ')}>
            <Icon name={safety.level === 'green' ? 'check' : safety.level === 'red' ? 'shield' : 'alert'} />
            <span>{safety.text || 'Read, then send.'}</span>
          </div>
          {flags.length ? <div className="sx-flags">{flags.map((f) => <span key={f.key} className={`sx-flag ${f.manager ? 'sx-flag-mgr' : ''}`}>{f.label}</span>)}</div> : null}
          {detail.draft_failed ? (
            <div className="sx-guide sx-guide-amber"><Icon name="alert" /><span>{detail.draft_failed}</span><button type="button" className="sx-btn" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/redraft', {}, 'New draft')}>Retry</button></div>
          ) : null}

          <Conversation items={items} lastInId={lastInId} ticket={ticket} nonEnglish={nonEnglish} gmailUrl={detail.gmail_url} />

          {!done ? (
            <section className="sx-block sx-reply" aria-label="Reply">
              <div className="sx-block-head">
                <h3><Icon name="send" size={14} /> Your reply</h3>
                <span className="sx-meta">
                  {detail.draft ? (detail.draft.draft_source === 'claude' ? 'by Claude' : detail.draft.draft_source === 'human' ? 'edited' : detail.draft.draft_source === 'mock' ? 'sample' : 'by AI') : ''}
                  {revisions.length ? ` · ${revisions.length} change${revisions.length === 1 ? '' : 's'}` : ''}
                </span>
                <div className="sx-block-tools">
                  {canUndo ? <button type="button" className="sx-btn sx-btn-quiet" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/undo-revision', {}, 'Undone')}>Undo</button> : null}
                  {macros.length ? <button type="button" className="sx-btn sx-btn-quiet" onClick={() => setPanel(panel === 'macros' ? null : 'macros')}>Snippets</button> : null}
                  <button type="button" className={`sx-btn sx-btn-quiet ${editing ? 'sx-on' : ''}`} onClick={() => setEditing((v) => !v)} title="Edit (e)"><Icon name="edit" size={13} />{editing ? 'Preview' : 'Edit'}</button>
                </div>
              </div>

              {pending ? <div className="sx-writing"><span className="sx-dots"><i /><i /><i /></span> Writing the reply…</div> : null}
              {!pending && !detail.draft ? <p className="sx-dim">No draft yet. <button type="button" className="sx-link" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/redraft', {}, 'New draft')}>Write one</button></p> : null}

              {!pending && (detail.draft || editing) ? (editing ? (
                <textarea ref={textRef} className="sx-editor" rows={Math.min(18, Math.max(8, body.split('\n').length + 1))} value={body} onChange={(event) => setBody(event.target.value)} aria-label="Reply text" />
              ) : (
                <EmailPreview body={body} store={store} ticket={ticket} onEdit={() => setEditing(true)} />
              )) : null}

              {nonEnglish && detail.draft?.draft_translation_en && !pending ? (
                <details className="sx-translate" open>
                  <summary><Icon name="globe" size={13} /> In English{edited ? ' (before your edits)' : ''}</summary>
                  <pre>{detail.draft.draft_translation_en}</pre>
                </details>
              ) : null}
              {unresolved.length ? <p className="sx-warn">Fill in {[...new Set(unresolved)].join(' ')} before sending.</p> : null}

              {panel === 'macros' ? (
                <div className="sx-chips">{macros.map((m) => <button type="button" key={m.id} className="sx-chip" title={m.rendered} onClick={() => { setBody(`${body.trim()}\n\n${m.rendered || m.body}`); setEditing(true); setPanel(null); }}>{m.title}</button>)}</div>
              ) : null}

              <form className="sx-ask" onSubmit={(event) => { event.preventDefault(); revise(); }}>
                <Icon name="sparkle" />
                <input ref={reviseRef} type="text" value={instruction} maxLength={500} placeholder="Change it… e.g. say sorry and offer 30%" aria-label="Change the reply" onChange={(event) => setInstruction(event.target.value)} />
                <button type="submit" className="sx-btn" disabled={busy || !instruction.trim() || !detail.draft}>Change</button>
              </form>
              <div className="sx-chips">
                {quickRevisions(detail).map((chip) => <button type="button" key={chip} className="sx-chip" disabled={busy || !detail.draft || pending} onClick={() => revise(chip)}>{chip}</button>)}
              </div>
            </section>
          ) : (
            <div className="sx-guide sx-guide-green"><Icon name="check" /><span>This ticket is {ticket.status === 'sent' ? 'answered' : ticket.status}.</span></div>
          )}
        </div>

        <aside className="sx-side" aria-label="Details">
          <OrderBlock order={order} context={context} ticket={ticket} currency={currency} busy={busy} onPost={onPost} onRefresh={onReloadContext} />
          {showTracking ? <TrackingBlock order={order} /> : null}
          {showRefunds ? (
            <section className="sx-block">
              <div className="sx-block-head"><h3><Icon name="money" size={14} /> Money</h3><span className="sx-meta">partial first</span></div>
              <div className="sx-ladder">
                {detail.refund.options.map((o) => (
                  <button
                    type="button"
                    key={`${o.kind}${o.pct}`}
                    className={`sx-rung ${o.kind === 'partial' && o.step === 1 ? 'sx-rung-best' : ''} ${o.done ? 'sx-rung-done' : ''}`}
                    disabled={busy || o.done || (o.manager_only && !canManage)}
                    title={o.done ? 'Already done' : o.manager_only && !canManage ? 'Manager approval required' : 'Refund in Shopify (asks to confirm)'}
                    onClick={() => setConfirm({ kind: 'refund', option: o })}
                  >
                    <span>{o.done ? <Icon name="check" size={13} /> : null}{String(o.label || '').split(' · ')[0]}</span>
                    {o.amount ? <b>{money(o.amount, o.currency || currency)}</b> : null}
                  </button>
                ))}
              </div>
              {openOffer ? (
                <div className="sx-offer">
                  <span>Offered {openOffer.pct}%. Did they accept?</span>
                  <button type="button" className="sx-btn" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/offer-outcome', { status: 'accepted' }, 'Marked accepted')}>Yes</button>
                  <button type="button" className="sx-btn" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/offer-outcome', { status: 'declined' }, 'Marked declined')}>No</button>
                </div>
              ) : null}
            </section>
          ) : null}
          {!done && detail.refund?.blocked && order ? <p className="sx-dim sx-side-note">Refunds: {detail.refund.blocked}</p> : null}

          {detail.supplier ? (
            <section className="sx-block">
              <div className="sx-block-head"><h3><Icon name="phone" size={14} /> Supplier</h3><span className="sx-meta">{detail.supplier.contact || 'WhatsApp'}</span></div>
              <pre className="sx-code">{detail.supplier.text}</pre>
              <div className="sx-row-btns">
                {detail.supplier.whatsapp_url ? <a className="sx-btn sx-btn-wa" href={detail.supplier.whatsapp_url} target="_blank" rel="noreferrer">Open WhatsApp</a> : null}
                <Copy text={detail.supplier.text} />
                <button type="button" className="sx-btn" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/supplier', { sent: !detail.supplier.sent_at }, null)}>{detail.supplier.sent_at ? `Sent ${timeAgoShort(detail.supplier.sent_at)} ago` : 'Mark sent'}</button>
                {detail.supplier.sent_at ? <button type="button" className="sx-btn" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/supplier', { replied: !detail.supplier.replied_at }, null)}>{detail.supplier.replied_at ? 'Replied' : 'They replied'}</button> : null}
              </div>
            </section>
          ) : null}

          {detail.other_open?.length ? (
            <section className="sx-block">
              <div className="sx-block-head"><h3><Icon name="user" size={14} /> Same customer</h3></div>
              {detail.other_open.map((o) => <p key={o.id} className="sx-dim">#{o.id} · {String(o.subject || '').slice(0, 48)}</p>)}
            </section>
          ) : null}
        </aside>
      </div>

      {/* Sheets (confirmations and small pickers) sit right above the bar, never off screen. */}
      {confirm?.kind === 'refund' ? (
        <div className="sx-sheet sx-sheet-confirm" role="alertdialog" aria-label="Confirm refund">
          <span>{confirm.option.kind === 'cancel' ? 'Cancel order and refund' : 'Refund'} <b>{money(confirm.option.amount, confirm.option.currency || currency)}</b>{confirm.option.kind === 'partial' ? ` (${confirm.option.pct}%)` : ''} on {order?.order_number || 'this order'} in Shopify?</span>
          <button type="button" className="sx-primary" disabled={busy} onClick={() => { const o = confirm.option; setConfirm(null); onPost('/api/cs/tickets/:id/refund', { kind: o.kind, pct: o.pct, amount: o.amount, confirm: true }, o.kind === 'cancel' ? 'Order cancelled' : 'Refunded'); }}>Yes, refund</button>
          <button type="button" className="sx-btn" onClick={() => setConfirm(null)}>Cancel</button>
        </div>
      ) : null}
      {confirm?.kind === 'qa' ? (
        <div className="sx-sheet sx-sheet-confirm" role="alertdialog" aria-label="Confirm send">
          <span>{action.amount ? `This reply promises ${action.pct ? `${action.pct}% = ` : ''}${money(action.amount, action.currency)}.` : (safety.text || 'Held for a check.')} Send it?</span>
          <button type="button" className="sx-primary" disabled={busy} onClick={doSend}>Send now</button>
          <button type="button" className="sx-btn" onClick={() => setConfirm(null)}>Cancel</button>
        </div>
      ) : null}
      {panel === 'snooze' || panel === 'later' ? timePanel(panel) : null}
      {panel === 'escalate' ? (
        <form className="sx-sheet" onSubmit={(event) => { event.preventDefault(); if (reason.trim()) { onPost('/api/cs/tickets/:id/escalate-manager', { reason: reason.trim() }, 'Sent to manager'); setReason(''); setPanel(null); } }}>
          <b>Ask a manager</b>
          <input type="text" autoFocus maxLength={300} value={reason} placeholder="What do you need help with?" aria-label="Reason" onChange={(event) => setReason(event.target.value)} />
          <button type="submit" className="sx-btn" disabled={busy || !reason.trim()}>Send</button>
          <button type="button" className="sx-icbtn" onClick={() => setPanel(null)} aria-label="Close"><Icon name="x" /></button>
        </form>
      ) : null}

      <footer className="sx-bar">
        <button type="button" className="sx-btn sx-bar-done" disabled={busy || done} onClick={onDone} title="Close without a reply and open the next ticket (d)">
          <Icon name="check" /> Done, no reply
        </button>
        <details className="sx-menu sx-menu-up">
          <summary className="sx-btn" title="More actions"><Icon name="more" /></summary>
          <div className="sx-menu-list" onClick={(event) => { if (event.target.closest('button')) event.currentTarget.parentElement.open = false; }}>
            <button type="button" onClick={() => setPanel('snooze')}>Snooze</button>
            {!held && !done ? <button type="button" onClick={() => setPanel('later')}>Send later</button> : null}
            <button type="button" onClick={() => setPanel('escalate')}>Ask a manager</button>
            {ticket.needs_manager || ticket.manager_escalated || ticket.status === 'escalated' ? <button type="button" disabled={!canManage} onClick={() => onPost('/api/cs/tickets/:id/resolve-manager', {}, 'Manager review done')}>Manager review done</button> : null}
            <button type="button" onClick={() => onPost('/api/cs/tickets/:id/queue-claude', { instruction: '' }, 'Asked Claude for a new draft')}>New draft by Claude</button>
            <button type="button" onClick={() => onPost('/api/cs/tickets/:id/redraft', {}, 'New draft')}>New draft by AI</button>
            {siblings.length > 1 ? siblings.filter((s) => s.store_slug !== ticket.store_slug).map((s) => (
              <button type="button" key={s.store_slug} onClick={() => onPost('/api/cs/tickets/:id/move', { store_slug: s.store_slug }, `Moved to ${s.display_name}`)}>Move to {s.display_name}</button>
            )) : null}
            {agents.map((a) => <button type="button" key={a.id} onClick={() => onPost('/api/cs/tickets/:id/assign', { agent_id: a.id }, `Assigned to ${a.name}`)}>Assign to {a.name}</button>)}
            {detail.gmail_url ? <a href={detail.gmail_url} target="_blank" rel="noreferrer">Open in Gmail</a> : null}
            <button type="button" className="sx-danger" onClick={onSpam}>Not a customer (spam)</button>
          </div>
        </details>
        <span className="sx-bar-gap" />
        <span className="sx-keys">⌘↵ send · d done · j/k move</span>
        <button type="button" className={`sx-primary sx-send sx-send-${safety.level}`} disabled={!canSend} title={managerOnlySend ? 'Manager approval required' : 'Send (Cmd/Ctrl+Enter)'} onClick={doSend}>
          <Icon name="send" /> {held ? 'Check & send' : mock ? 'Send (sample)' : 'Send'}
        </button>
      </footer>
    </div>
  );
}

function Conversation({ items, lastInId, ticket, nonEnglish, gmailUrl }) {
  const [original, setOriginal] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const visible = showAll || items.length <= 3 ? items : items.slice(-2);
  const hidden = items.length - visible.length;
  return (
    <section className="sx-block sx-convo" aria-label="Conversation">
      <div className="sx-block-head">
        <h3><Icon name="chat" size={14} /> Conversation</h3>
        <span className="sx-meta">{items.length} message{items.length === 1 ? '' : 's'}</span>
        {nonEnglish ? (
          <div className="sx-block-tools">
            <button type="button" className={`sx-btn sx-btn-quiet ${original ? 'sx-on' : ''}`} onClick={() => setOriginal((v) => !v)}><Icon name="globe" size={13} />{original ? 'Show English' : 'Show original'}</button>
          </div>
        ) : null}
      </div>
      {hidden > 0 ? <button type="button" className="sx-earlier" onClick={() => setShowAll(true)}>{hidden} earlier message{hidden === 1 ? '' : 's'}</button> : null}
      {visible.map((item) => {
        if (item.kind === 'note') return <article key={`n${item.n.id}`} className="sx-msg sx-msg-note"><p className="sx-msg-head"><b>Note</b> · {item.n.author || 'desk'}</p><pre>{item.n.body}</pre></article>;
        const m = item.m;
        const english = m.translation_en || (m.id === lastInId ? ticket.customer_translation_en : '');
        const useEnglish = nonEnglish && m.direction === 'in' && !original && english;
        const { main, quoted } = splitQuoted(useEnglish ? english : m.body_text);
        return (
          <article key={`m${m.id}`} className={`sx-msg sx-msg-${m.direction}`}>
            <p className="sx-msg-head"><b>{m.direction === 'in' ? (ticket.customer_name || 'Customer') : 'Us'}</b> · {stamp(item.at)}{useEnglish ? <em> · translated</em> : null}</p>
            <pre>{main || '(empty)'}</pre>
            {quoted ? <details className="sx-quoted"><summary>Show quoted text</summary><pre>{quoted}</pre></details> : null}
            {m.attachments?.length ? (
              <p className="sx-attach"><Icon name="paperclip" size={13} />{m.attachments.map((a) => a.filename).join(', ')}{gmailUrl ? <> · <a href={gmailUrl} target="_blank" rel="noreferrer">view in Gmail</a></> : null}</p>
            ) : null}
          </article>
        );
      })}
    </section>
  );
}

// The reply exactly as the customer sees it: an email card, signature in italics.
function EmailPreview({ body, store, ticket, onEdit }) {
  const lines = String(body || '').split('\n');
  const subject = /^re:/i.test(ticket.subject || '') ? ticket.subject : `Re: ${ticket.subject || ''}`;
  return (
    <div className="sx-email" onDoubleClick={onEdit} title="Double-click to edit">
      <div className="sx-email-head">
        <span><em>From</em>{store.agent_name ? `${store.agent_name} · ` : ''}{store.display_name} &lt;{store.support_email}&gt;</span>
        <span><em>To</em>{ticket.customer_email}</span>
        <span><em>Subject</em>{subject}</span>
      </div>
      <div className="sx-email-body">
        {lines.map((line, index) => {
          const italic = line.trim().match(/^\*(.+)\*$/);
          // eslint-disable-next-line react/no-array-index-key
          return line.trim() ? <p key={index}>{italic ? <i>{italic[1]}</i> : line}</p> : <br key={index} />;
        })}
      </div>
    </div>
  );
}

function OrderBlock({ order, context, ticket, currency, busy, onPost, onRefresh }) {
  const [lookup, setLookup] = useState('');
  if (!order) {
    return (
      <section className="sx-block">
        <div className="sx-block-head"><h3><Icon name="box" size={14} /> Order</h3></div>
        <p className="sx-dim">{!context ? 'Looking it up…' : (context.error || 'No order found for this email.')}</p>
        <form className="sx-ask sx-ask-small" onSubmit={(event) => {
          event.preventDefault();
          const value = lookup.trim();
          if (!value) return;
          onPost('/api/cs/tickets/:id/find-order', value.includes('@') ? { email: value } : { order_number: value }, null).then((r) => {
            if (r && !r.found) setLookup('');
            if (r?.found) onRefresh();
          });
        }}>
          <input type="text" value={lookup} placeholder="Order # or email" aria-label="Find order" onChange={(event) => setLookup(event.target.value)} />
          <button type="submit" className="sx-btn" disabled={busy || !lookup.trim()}>Find</button>
        </form>
      </section>
    );
  }
  const refunded = context?.refunded_total || (order.refunds || []).reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
  const addr = order.shipping_address;
  return (
    <section className="sx-block">
      <div className="sx-block-head">
        <h3><Icon name="box" size={14} /> {context?.admin_url ? <a href={context.admin_url} target="_blank" rel="noreferrer">{order.order_number} <Icon name="external" size={11} /></a> : order.order_number}</h3>
        <b className="sx-amount">{money(order.paid_total, currency)}</b>
      </div>
      <div className="sx-pills">
        <span className={`sx-pill ${order.financial_status === 'paid' ? 'sx-pill-ok' : ''}`}>{order.financial_status || 'unknown'}</span>
        <span className={`sx-pill ${order.fulfillment_status === 'fulfilled' ? 'sx-pill-ok' : 'sx-pill-warn'}`}>{order.fulfillment_status || 'unfulfilled'}</span>
        {order.has_open_dispute ? <span className="sx-pill sx-pill-bad">Chargeback open</span> : null}
        {refunded ? <span className="sx-pill">refunded {money(refunded, currency)}</span> : null}
      </div>
      <ul className="sx-items">{(order.line_items || []).map((item, index) => <li key={`${item.title}-${index}`}><span>{item.qty}×</span> {item.title}</li>)}</ul>
      <p className="sx-dim">Ordered {day(order.created_at)}{addr ? ` · ${[addr.city, addr.country].filter(Boolean).join(', ')}` : ''}{context?.history?.length > 1 ? ` · ${context.history.length} orders` : ''}</p>
      <p className="sx-dim sx-small">{ticket.customer_email} · <button type="button" className="sx-link" onClick={onRefresh}>refresh</button></p>
    </section>
  );
}

const TRACK_LABEL = {
  label_printed: 'Label created', label_purchased: 'Label created', confirmed: 'Confirmed', in_transit: 'In transit', out_for_delivery: 'Out for delivery',
  attempted_delivery: 'Delivery attempted', ready_for_pickup: 'Ready for pickup', picked_up: 'Picked up', delivered: 'Delivered', failure: 'Problem', carrier_picked_up: 'With carrier',
  fulfilled: 'Shipped', submitted: 'Shipped', not_delivered: 'Not delivered',
};

function TrackingBlock({ order }) {
  const t = order?.tracking;
  if (!t?.number) {
    const age = order?.created_at ? Math.floor((Date.now() - Date.parse(order.created_at)) / 86400000) : null;
    return (
      <section className="sx-block">
        <div className="sx-block-head"><h3><Icon name="truck" size={14} /> Tracking</h3></div>
        <p className="sx-dim">Not shipped yet{age !== null ? ` · ordered ${age} day${age === 1 ? '' : 's'} ago` : ''}.{age !== null && age > 5 ? ' Over the 1–5 day window: check with the supplier.' : ''}</p>
      </section>
    );
  }
  const status = order.delivered_at ? 'delivered' : t.status || (t.in_transit_at ? 'in_transit' : 'fulfilled');
  const shippedDays = t.shipped_at ? Math.floor((Date.now() - Date.parse(t.shipped_at)) / 86400000) : null;
  const tone = status === 'delivered' ? 'ok' : ['failure', 'attempted_delivery', 'not_delivered'].includes(status) || (shippedDays !== null && shippedDays > 21) ? 'bad' : 'warn';
  return (
    <section className="sx-block">
      <div className="sx-block-head">
        <h3><Icon name="truck" size={14} /> Tracking</h3>
        <span className={`sx-pill sx-pill-${tone}`}>{TRACK_LABEL[status] || status.replace(/_/g, ' ')}</span>
      </div>
      <p className="sx-track-no"><a href={trackUrl(t)} target="_blank" rel="noreferrer">{t.number} <Icon name="external" size={11} /></a>{t.carrier ? <span className="sx-dim"> · {t.carrier}</span> : null}</p>
      <p className="sx-dim">
        {t.shipped_at ? `Shipped ${day(t.shipped_at)}${shippedDays !== null ? ` (${shippedDays}d)` : ''}` : ''}
        {order.delivered_at ? ` · delivered ${day(order.delivered_at)}` : t.eta ? ` · ETA ${day(t.eta)}` : ''}
      </p>
      {t.events?.length ? (
        <ol className="sx-timeline">
          {t.events.slice(0, 4).map((e, index) => (
            // eslint-disable-next-line react/no-array-index-key
            <li key={index}><b>{TRACK_LABEL[e.status] || e.status.replace(/_/g, ' ')}</b><span>{[day(e.at), e.place].filter(Boolean).join(' · ')}</span>{e.message ? <small>{e.message}</small> : null}</li>
          ))}
        </ol>
      ) : null}
    </section>
  );
}
