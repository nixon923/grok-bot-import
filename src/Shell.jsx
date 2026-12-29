import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, setAdminPassword } from './api.js';
import { Icon, IconButton } from './ui.jsx';
import { timeAgo } from './ads/format.js';
import { buildNotifications, markSeen, unreadIds } from './notifications.js';
import { METRICS_REFRESHED, refreshAllMetrics } from './RefreshButton.jsx';

export { Icon };

// R95: Command Center is the home page and the first sidebar link (above the groups).
const HOME = ['command', 'Command Center', 'home'];
// Live Pulse sits right under the Command Center, in the same pinned section.
const PULSE = ['pulse', 'Live Pulse', 'bolt'];
const PINNED = [HOME, PULSE];

const PRODUCTS = [
  ['imports', 'Imports', 'radar'],
  ['picks', 'AI Picks ✦', 'spark'],
  ['mine', 'My Feeds', 'home'],
  ['finds', '1688 Finds', 'spark'],
  ['spy', 'Spy', 'mark'],
  ['meta', 'Meta Launch', 'bolt'],
];

const ADS = [['command', 'Command Center', 'radar'], ['attribution', 'Attribution', 'chart'], ['ads', 'Performance', 'chart'], ['tracking', 'Tracking', 'pin'], ['labels', 'Labels', 'tag'], ['lookup', 'Lookup', 'search'], ['pnl', 'P&L', 'chart']];

// Store Kit: new-store approval pages, store photos, paste-ready snippets.
const KIT = [
  ['approve', 'Approval', 'shield'],
  ['studio', 'Studio', 'image'],
  ['snippets', 'Snippets', 'code'],
];

const SUPPORT = [
  ['support', 'Queue', 'lines'],
  ['returns', 'Returns', 'return'],
  ['support-settings', 'Settings', 'gear'],
];

const SETTINGS = [
  ['prompts', 'Prompts', 'frame'],
  ['copy', 'Copy', 'lines'],
  ['settings', 'Store Settings', 'gear'],
];

const GROUPS = [['products', 'Products', PRODUCTS], ['kit', 'Store Kit', KIT], ['ads', 'Ads', ADS], ['support', 'Support', SUPPORT], ['settings', 'Settings', SETTINGS]];
const LINKS = [PULSE, ...PRODUCTS, ...KIT, ...ADS, ...SUPPORT, ...SETTINGS];
// Support role (VA login): the queue only. No home, no Products/Ads/Settings.
const SUPPORT_GROUPS = [['support', 'Support', [['support', 'Queue', 'lines'], ['returns', 'Returns', 'return']]]];
const SUPPORT_LINKS = SUPPORT_GROUPS[0][2];
const GROUP_OF = Object.fromEntries(GROUPS.flatMap(([gid, name, list]) => list.map(([id]) => [id, [gid, name]])));

const MOBILE = '(max-width: 860px)';

function isMobile() {
  return typeof window !== 'undefined' && window.matchMedia(MOBILE).matches;
}

function storedNav() {
  try {
    const value = sessionStorage.getItem('hub.nav');
    if (value === 'open' || value === 'closed') return value === 'open';
  } catch {
    /* private mode */
  }
  return null;
}

function lsJson(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || 'null');
    return v && typeof v === 'object' ? v : fallback;
  } catch {
    return fallback;
  }
}
function lsSet(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
}

const SEV_ICON = { bad: 'alert', warn: 'clock', info: 'check' };

function Notifications({ items, unread, unavailable, loadedAt, open, onToggle, onClose, onMarkAll, onRefresh, mobile }) {
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (e) => { if (ref.current && !ref.current.contains(e.target)) onClose(); };
    document.addEventListener('pointerdown', onDoc);
    return () => document.removeEventListener('pointerdown', onDoc);
  }, [open, onClose]);
  const count = unread.length;
  return (
    <div className="nt-wrap" ref={ref}>
      <button
        type="button"
        className={`ux-btn icon nt-bell${count ? ' on' : ''}`}
        aria-label={count ? `Notifications, ${count} unread` : 'Notifications'}
        title="Notifications"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={onToggle}
      >
        <Icon name="bell" />
        {count ? <span className="ux-badge">{count > 9 ? '9+' : count}</span> : null}
      </button>
      {open ? (
        <div className={`nt-pop${mobile ? ' mobile' : ''}`} role="dialog" aria-label="Notifications">
          <div className="nt-head">
            <b>Notifications</b>
            <span className="nt-count">{count ? `${count} unread` : ''}</span>
            <button type="button" className="nt-link" disabled={!count} onClick={onMarkAll}>Mark all read</button>
          </div>
          <div className="nt-list">
            {items.length ? items.map((it) => (
              <a key={it.id} href={it.href} className={`nt-item ${it.sev}`} onClick={onClose}>
                <span className="nt-new">{unread.includes(it.id) ? <i /> : null}</span>
                <span className="nt-icon"><Icon name={SEV_ICON[it.sev] || 'check'} /></span>
                <span className="nt-body">
                  <b className="nt-title">{it.title}</b>
                  <span className="nt-detail">{it.detail}</span>
                </span>
                <span className="nt-tag">{it.group}</span>
              </a>
            )) : (
              <div className="nt-empty"><Icon name="check" size={20} /><p>All clear — nothing needs attention.</p></div>
            )}
          </div>
          <div className="nt-foot">
            <span>{loadedAt ? `Updated ${timeAgo(new Date(loadedAt).toISOString())}` : 'Loading…'}</span>
            {unavailable ? <span className="nt-warn">{unavailable} {unavailable === 1 ? 'source' : 'sources'} unavailable</span> : null}
            <IconButton icon="refresh" label="Refresh notifications" onClick={onRefresh} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

function signOut() {
  setAdminPassword('');
  window.location.reload();
}

export function Shell({ section, role = 'owner', children }) {
  const support = role === 'support';
  const NAV_GROUPS = support ? SUPPORT_GROUPS : GROUPS;
  const links = support ? SUPPORT_LINKS : LINKS;
  const saved = storedNav();
  const userSet = useRef(saved != null);
  const [open, setOpen] = useState(saved ?? (section !== 'spy' && section !== 'mine'));
  const [drawer, setDrawer] = useState(false);
  const [mobile, setMobile] = useState(isMobile);
  const [groups, setGroups] = useState(() => lsJson('hub.navGroups', {}));
  const [palette, setPalette] = useState(false);
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const [up, setUp] = useState(true);
  const [cs, setCs] = useState(null);
  const [command, setCommand] = useState(null);
  const [home, setHome] = useState(null);
  const [tracking, setTracking] = useState(null);
  const [failed, setFailed] = useState({ cs: false, command: false, tracking: 0 });
  const [loadedAt, setLoadedAt] = useState(0);
  const [bell, setBell] = useState(false);
  const [seen, setSeen] = useState(() => lsJson('hub.notif.seen', {}));
  const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
  const mod = mac ? '⌘' : 'Ctrl';
  const hamburger = useRef(null);
  const asideRef = useRef(null);
  const opener = useRef(null);
  const reload = useRef(null);

  const items = useMemo(() => buildNotifications({ cs, command, tracking, home }), [cs, command, tracking, home]);
  const unread = useMemo(() => unreadIds(items, seen), [items, seen]);
  const unavailable = (failed.cs ? 1 : 0) + (failed.command ? 1 : 0) + (failed.tracking || 0);
  const supportOpen = useMemo(() => {
    const all = cs?.counts?._all || {};
    return ['drafted', 'needs_info', 'approved', 'qa_hold', 'escalated'].reduce((sum, key) => sum + (all[key] || 0), 0);
  }, [cs]);

  // Latest state for the single keydown handler.
  const live = useRef({});
  live.current = { open, mobile, drawer, palette, bell, items, seen };

  const persist = useCallback((next) => {
    userSet.current = true;
    setOpen(next);
    try { sessionStorage.setItem('hub.nav', next ? 'open' : 'closed'); } catch { /* ignore */ }
  }, []);

  const closeBell = useCallback(() => {
    if (live.current.bell) {
      const next = markSeen(live.current.items, live.current.seen);
      lsSet('hub.notif.seen', next);
      setSeen(next);
    }
    setBell(false);
  }, []);

  const markAll = useCallback(() => {
    const next = markSeen(live.current.items, live.current.seen);
    lsSet('hub.notif.seen', next);
    setSeen(next);
  }, []);

  const openPalette = useCallback(() => {
    opener.current = document.activeElement;
    setPalette(true);
    setQuery('');
    setCursor(0);
  }, []);
  const closePalette = useCallback(() => {
    setPalette(false);
    const el = opener.current;
    if (el && typeof el.focus === 'function') setTimeout(() => el.focus(), 0);
  }, []);

  // Section change: close transient UI, open the matching nav group, collapse rule for wide pages.
  useEffect(() => {
    if (!userSet.current) setOpen(section !== 'spy' && section !== 'mine');
    setDrawer(false);
    closeBell();
    const g = GROUP_OF[section]?.[0];
    if (g) {
      setGroups((prev) => {
        if (prev[g] !== false) return prev;
        const next = { ...prev, [g]: true };
        lsSet('hub.navGroups', next);
        return next;
      });
    }
  }, [section, closeBell]);

  // Reactive viewport.
  useEffect(() => {
    const mq = window.matchMedia(MOBILE);
    const onChange = () => {
      setMobile(mq.matches);
      if (!mq.matches) setDrawer(false);
    };
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Scroll lock while the drawer (or palette on mobile) is open.
  useEffect(() => {
    const root = document.documentElement;
    if (mobile && (drawer || palette)) root.classList.add('ux-lock');
    else root.classList.remove('ux-lock');
    return () => root.classList.remove('ux-lock');
  }, [mobile, drawer, palette]);

  // Drawer focus management.
  const wasDrawer = useRef(false);
  useEffect(() => {
    if (drawer && mobile) {
      const t = setTimeout(() => asideRef.current?.querySelector('nav a')?.focus(), 30);
      wasDrawer.current = true;
      return () => clearTimeout(t);
    }
    if (wasDrawer.current) {
      wasDrawer.current = false;
      hamburger.current?.focus();
    }
    return undefined;
  }, [drawer, mobile]);

  // Health ping.
  useEffect(() => {
    let stop = false;
    async function ping() {
      try {
        const response = await fetch('/health');
        if (!stop) setUp(response.ok);
      } catch {
        if (!stop) setUp(false);
      }
    }
    ping();
    const timer = setInterval(ping, 15000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, []);

  // Keyboard + hashchange (registered once; reads live state).
  useEffect(() => {
    function onKey(event) {
      const s = live.current;
      const meta = event.metaKey || event.ctrlKey;
      if (meta && event.code === 'Backslash') {
        event.preventDefault();
        if (s.mobile) setDrawer((value) => !value);
        else persist(!s.open);
      } else if (meta && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        openPalette();
      } else if (event.key === 'Escape') {
        if (s.palette) closePalette();
        else if (s.bell) closeBell();
        else if (s.drawer) setDrawer(false);
      }
    }
    const onHash = () => { setDrawer(false); setPalette(false); closeBell(); };
    window.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', onHash);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('hashchange', onHash);
    };
  }, [persist, openPalette, closePalette, closeBell]);

  // Notification polling: one effect, independent of sidebar state.
  useEffect(() => {
    let stop = false;
    const seq = { cs: 0, cmd: 0 };
    const last = { cs: 0, cmd: 0 };
    const CS_MS = 30000;
    const CMD_MS = 120000;
    async function loadCs() {
      const id = ++seq.cs;
      last.cs = Date.now();
      try {
        const body = await api('/api/cs/summary');
        if (stop || id !== seq.cs) return;
        setCs(body);
        setFailed((f) => ({ ...f, cs: false }));
      } catch {
        if (!stop && id === seq.cs) setFailed((f) => ({ ...f, cs: true }));
      }
      if (!stop) setLoadedAt(Date.now());
    }
    async function loadCmd() {
      if (support) return;
      const id = ++seq.cmd;
      last.cmd = Date.now();
      let body = null;
      try {
        body = await api('/api/command/summary?range=today');
        if (stop || id !== seq.cmd) return;
        setCommand(body);
        setFailed((f) => ({ ...f, command: false }));
      } catch {
        if (!stop && id === seq.cmd) setFailed((f) => ({ ...f, command: true }));
        return;
      }
      const slugs = (body.stores || []).filter((s) => s && s.slug && !s.error).map((s) => s.slug);
      // Budget moves (ROAS rule book) for the bell. DB-only.
      api('/api/command/home?range=today').then((h) => { if (!stop && id === seq.cmd) setHome(h); }).catch(() => {});
      const results = await Promise.allSettled(slugs.map((slug) => api(`/api/tracking/alerts/${encodeURIComponent(slug)}`)));
      if (stop || id !== seq.cmd) return;
      const map = {};
      let bad = 0;
      results.forEach((r, i) => {
        if (r.status === 'fulfilled') map[slugs[i]] = r.value;
        else { map[slugs[i]] = null; bad++; }
      });
      setTracking(map);
      setFailed((f) => ({ ...f, tracking: bad }));
      setLoadedAt(Date.now());
    }
    reload.current = () => { loadCs(); loadCmd(); };
    // Any metrics refresh anywhere also reloads the bell.
    const onRefreshed = () => { loadCs(); loadCmd(); };
    window.addEventListener(METRICS_REFRESHED, onRefreshed);
    loadCs();
    loadCmd();
    const t1 = setInterval(() => { if (!document.hidden) loadCs(); }, CS_MS);
    const t2 = setInterval(() => { if (!document.hidden) loadCmd(); }, CMD_MS);
    const onVis = () => {
      if (document.hidden) return;
      if (Date.now() - last.cs > CS_MS) loadCs();
      if (Date.now() - last.cmd > CMD_MS) loadCmd();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      stop = true;
      clearInterval(t1);
      clearInterval(t2);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener(METRICS_REFRESHED, onRefreshed);
    };
  }, [support]);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return links.filter(([id, label]) => !q || label.toLowerCase().includes(q) || (GROUP_OF[id]?.[1] || '').toLowerCase().includes(q));
  }, [query, links]);

  const title = links.find(([id]) => id === section)?.[1] || 'Desk';
  const rail = !mobile && !open;
  const toggleGroup = (gid) => setGroups((prev) => {
    const next = { ...prev, [gid]: prev[gid] === false };
    lsSet('hub.navGroups', next);
    return next;
  });

  function trap(event) {
    if (!(mobile && drawer) || event.key !== 'Tab') return;
    const f = [...asideRef.current.querySelectorAll('a[href], button:not([disabled])')];
    if (!f.length) return;
    const first = f[0];
    const lastEl = f[f.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); lastEl.focus(); }
    else if (!event.shiftKey && document.activeElement === lastEl) { event.preventDefault(); first.focus(); }
  }
  const touch = useRef(null);
  const onTouchStart = (e) => { touch.current = [e.touches[0].clientX, e.touches[0].clientY]; };
  const onTouchEnd = (e) => {
    const s = touch.current;
    if (!s || !drawer) return;
    const dx = e.changedTouches[0].clientX - s[0];
    const dy = e.changedTouches[0].clientY - s[1];
    if (dx < -60 && Math.abs(dy) < 40) setDrawer(false);
  };

  const bellEl = (
    <Notifications
      items={items}
      unread={unread}
      unavailable={unavailable}
      loadedAt={loadedAt}
      open={bell}
      mobile={mobile}
      onToggle={() => (bell ? closeBell() : setBell(true))}
      onClose={closeBell}
      onMarkAll={markAll}
      onRefresh={() => { refreshAllMetrics().catch(() => reload.current?.()); }}
    />
  );

  return (
    <div className={`app ${open ? '' : 'nav-closed'} ${drawer ? 'drawer-open' : ''}`}>
      <aside
        id="app-drawer"
        ref={asideRef}
        aria-hidden={mobile && !drawer ? 'true' : undefined}
        onKeyDown={trap}
        onTouchStart={mobile ? onTouchStart : undefined}
        onTouchEnd={mobile ? onTouchEnd : undefined}
      >
        <div className="sb-head">
          <span className="sb-mark" aria-hidden="true">M</span>
          <span className="sb-scope">Consolidated</span>
          <span className="sb-spacer" />
          <button type="button" className="ux-btn sb-k" onClick={openPalette} aria-label="Open search">{mod === '⌘' ? '⌘K' : 'Ctrl K'}</button>
          {mobile ? (
            <IconButton icon="close" label="Close menu" onClick={() => setDrawer(false)} />
          ) : (
            <IconButton icon="panel" label={open ? 'Collapse sidebar' : 'Expand sidebar'} aria-expanded={open} onClick={() => persist(!open)} />
          )}
        </div>
        <nav aria-label="Sections">
          {support ? null : PINNED.map(([id, label, icon], i) => (
            <a key={id} href={`#${id}`} className={`sb-item ${i === PINNED.length - 1 ? 'sb-home' : 'sb-pin'}`} title={rail ? label : undefined} aria-current={section === id ? 'page' : undefined} onClick={() => setDrawer(false)}>
              <Icon name={icon} size={14} />
              <span className="sb-label">{label}</span>
            </a>
          ))}
          {NAV_GROUPS.map(([gid, name, list]) => {
            const gOpen = rail || groups[gid] !== false;
            return (
              <div className="sb-group" key={gid}>
                <button type="button" className="sb-ghead" aria-expanded={gOpen} onClick={() => toggleGroup(gid)}>
                  <span>{name}</span>
                  <span className={`sb-chev${gOpen ? ' open' : ''}`}><Icon name="chevron-right" size={10} /></span>
                </button>
                {gOpen ? list.filter(([id]) => id !== HOME[0]).map(([id, label, icon]) => (
                  <a key={id} href={`#${id}`} className="sb-item" title={rail ? label : undefined} aria-current={section === id ? 'page' : undefined} onClick={() => setDrawer(false)}>
                    <Icon name={icon} size={14} />
                    <span className="sb-label">{label}</span>
                    {id === 'support' && supportOpen ? <em className="ux-badge sb-badge">{supportOpen}</em> : null}
                  </a>
                )) : null}
              </div>
            );
          })}
        </nav>
        <div className="aside-foot sb-foot">
          <span className={`sb-live ${up ? 'good' : 'warn'}`}>
            <span className={`dot ${up ? 'up' : 'down'}`} />
            <span className="sb-label">{up ? 'Live' : 'Offline'}</span>
          </span>
          {support ? (
            <button type="button" className="ux-btn sb-signout" title="Sign out" style={{ marginLeft: 'auto', gap: 4 }} onClick={signOut}>
              <Icon name="close" size={12} />
              <span className="sb-label">Sign out</span>
            </button>
          ) : null}
        </div>
      </aside>
      {drawer && mobile ? <button className="scrim" type="button" aria-label="Close menu" onClick={() => setDrawer(false)} /> : null}
      <div className="stage">
        <header className="topbar">
          {mobile ? (
            <button
              ref={hamburger}
              className="ux-btn icon"
              type="button"
              aria-label="Menu"
              aria-expanded={drawer}
              aria-controls="app-drawer"
              onClick={() => setDrawer((value) => !value)}
            >
              <Icon name="menu" />
            </button>
          ) : null}
          <h1>{title}</h1>
          <span className="tb-spacer" />
          {bellEl}
          {mobile ? (
            <IconButton icon="search" label="Search" onClick={openPalette} />
          ) : (
            <button className="ux-btn tb-search" type="button" onClick={openPalette}>
              <Icon name="search" size={13} />
              <span className="tb-search-word">Search</span>
              <kbd>{mod}K</kbd>
            </button>
          )}
        </header>
        <main className={['imports', 'picks', 'catalog', 'spy', 'finds', 'meta', 'ads', 'tracking', 'labels', 'lookup', 'support', 'pnl', 'pulse', 'command', 'attribution'].includes(section) ? 'wide' : ''}>{children}</main>
      </div>
      {palette ? (
        <div className="palette" role="dialog" aria-modal="true" aria-label="Switch section">
          <button className="scrim" type="button" aria-label="Close search" onClick={closePalette} />
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const next = matches[cursor] || matches[0];
              if (!next) return;
              window.location.hash = next[0];
              setPalette(false);
            }}
          >
            <div className="pal-input">
              <Icon name="search" size={14} />
              <input
                autoFocus
                placeholder="Go to…"
                value={query}
                aria-label="Section"
                onChange={(event) => { setQuery(event.target.value); setCursor(0); }}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowDown') {
                    event.preventDefault();
                    setCursor((index) => Math.min(matches.length - 1, index + 1));
                  } else if (event.key === 'ArrowUp') {
                    event.preventDefault();
                    setCursor((index) => Math.max(0, index - 1));
                  }
                }}
              />
            </div>
            <ul>
              {matches.map(([id, label, icon], index) => (
                <li key={id}>
                  <a
                    href={`#${id}`}
                    aria-selected={index === cursor}
                    onMouseEnter={() => setCursor(index)}
                    onClick={() => setPalette(false)}
                  >
                    <Icon name={icon} size={14} />
                    <span>{label}</span>
                    <small>{GROUP_OF[id]?.[1]}</small>
                  </a>
                </li>
              ))}
            </ul>
            <p className="pal-hint">↑↓ navigate · ↵ open · esc close</p>
          </form>
        </div>
      ) : null}
    </div>
  );
}
