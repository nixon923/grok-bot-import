import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api.js';

const PRODUCTS = [
  ['imports', 'Imports', 'radar'],
  ['picks', 'AI Picks ✦', 'spark'],
  ['queue', 'Legacy Queue', 'radar'],
  ['mine', 'My Feeds', 'home'],
  ['finds', '1688 Finds', 'spark'],
  ['spy', 'Spy', 'mark'],
];

const ADS = [['ads', 'Performance', 'chart'], ['tracking', 'Tracking', 'pin'], ['labels', 'Labels', 'tag']];

const SUPPORT = [
  ['support', 'Queue', 'lines'],
  ['support-settings', 'Settings', 'gear'],
];

const SETTINGS = [
  ['prompts', 'Prompts', 'frame'],
  ['copy', 'Copy', 'lines'],
  ['settings', 'Store Settings', 'gear'],
];

const LINKS = [...PRODUCTS, ...ADS, ...SUPPORT, ...SETTINGS];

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

export function Shell({ section, children }) {
  const saved = storedNav();
  const userSet = useRef(saved != null);
  const [open, setOpen] = useState(saved ?? (section !== 'spy' && section !== 'mine'));
  const [drawer, setDrawer] = useState(false);
  const [needsYou, setNeedsYou] = useState(0);
  const [supportOpen, setSupportOpen] = useState(0);
  const [palette, setPalette] = useState(false);
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const [up, setUp] = useState(true);
  const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
  const mod = mac ? '⌘' : 'Ctrl';

  useEffect(() => {
    if (!userSet.current) setOpen(section !== 'spy' && section !== 'mine');
    setDrawer(false);
  }, [section]);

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

  function persist(next) {
    userSet.current = true;
    setOpen(next);
    try { sessionStorage.setItem('hub.nav', next ? 'open' : 'closed'); } catch { /* ignore */ }
  }

  useEffect(() => {
    function onKey(event) {
      const meta = event.metaKey || event.ctrlKey;
      if (meta && event.code === 'Backslash') {
        event.preventDefault();
        if (isMobile()) setDrawer((value) => !value);
        else persist(!open);
      } else if (meta && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPalette(true);
        setQuery('');
        setCursor(0);
      } else if (event.key === 'Escape') {
        setPalette(false);
        setDrawer(false);
      }
    }
    window.addEventListener('keydown', onKey);
    const tick = () => api('/api/queue/summary').then((body) => setNeedsYou(body.needs_you || 0)).catch(() => {});
    const tickSupport = () => api('/api/cs/summary').then((body) => {
      const all = body.counts?._all || {};
      setSupportOpen(['drafted', 'needs_info', 'approved', 'qa_hold', 'escalated'].reduce((sum, key) => sum + (all[key] || 0), 0));
    }).catch(() => {});
    tickSupport();
    const supportTimer = setInterval(tickSupport, 30000);
    tick();
    const timer = setInterval(tick, 5000);
    return () => {
      window.removeEventListener('keydown', onKey);
      clearInterval(timer);
      clearInterval(supportTimer);
    };
  }, [open]);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return LINKS.filter(([, label]) => !q || label.toLowerCase().includes(q));
  }, [query]);

  const title = LINKS.find(([id]) => id === section)?.[1] || 'Desk';

  return (
    <div className={`app ${open ? '' : 'nav-closed'} ${drawer ? 'drawer-open' : ''}`}>
      <aside>
        <div className="traffic" aria-hidden="true"><i /><i /><i /></div>
        <div className="brand-lockup">
          <p className="kicker">MOAR</p>
          <p className="word">Hub</p>
        </div>
        <nav aria-label="Sections">
          <p className="nav-label">Products</p>
          {PRODUCTS.map(([id, label, icon]) => (
            <a key={id} href={`#${id}`} aria-current={section === id ? 'page' : undefined} onClick={() => setDrawer(false)}>
              <Icon name={icon} />
              {label}
              {id === 'queue' && needsYou ? <em className="badge">{needsYou}</em> : null}
            </a>
          ))}
          <p className="nav-label">Ads</p>
          {ADS.map(([id, label, icon]) => (
            <a key={id} href={`#${id}`} aria-current={section === id ? 'page' : undefined} onClick={() => setDrawer(false)}>
              <Icon name={icon} />
              {label}
            </a>
          ))}
          <p className="nav-label">Support</p>
          {SUPPORT.map(([id, label, icon]) => (
            <a key={id} href={`#${id}`} aria-current={section === id ? 'page' : undefined} onClick={() => setDrawer(false)}>
              <Icon name={icon} />
              {label}
              {id === 'support' && supportOpen ? <em className="badge">{supportOpen}</em> : null}
            </a>
          ))}
          <p className="nav-label">Settings</p>
          {SETTINGS.map(([id, label, icon]) => (
            <a key={id} href={`#${id}`} aria-current={section === id ? 'page' : undefined} onClick={() => setDrawer(false)}>
              <Icon name={icon} />
              {label}
            </a>
          ))}
        </nav>
        <div className="aside-foot">
          <a href="/docs">Bot API</a>
          <p className={up ? 'good' : 'warn'}>
            <span className={`dot ${up ? 'up' : 'down'}`} />
            {up ? 'Live' : 'Offline'}
          </p>
        </div>
      </aside>
      {drawer ? <button className="scrim" type="button" aria-label="Close menu" onClick={() => setDrawer(false)} /> : null}
      <div className="stage">
        <header className="topbar">
          <button
            className="icon-btn"
            type="button"
            aria-label="Menu"
            aria-expanded={isMobile() ? drawer : open}
            onClick={() => {
              if (isMobile()) setDrawer((value) => !value);
              else persist(!open);
            }}
          >
            <span aria-hidden="true" />
          </button>
          <h1>{title}</h1>
          {needsYou ? <a className="top-badge" href="#queue" aria-label={`${needsYou} need you`}>{needsYou}</a> : null}
          <button className="search-btn" type="button" onClick={() => { setPalette(true); setQuery(''); setCursor(0); }}>
            Search
            <kbd>{mod}K</kbd>
          </button>
        </header>
        <main className={['imports', 'picks', 'queue', 'spy', 'finds', 'ads', 'tracking', 'labels', 'support'].includes(section) ? 'wide' : ''}>{children}</main>
      </div>
      {palette ? (
        <div className="palette" role="dialog" aria-modal="true" aria-label="Switch section">
          <button className="scrim" type="button" aria-label="Close search" onClick={() => setPalette(false)} />
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const next = matches[cursor] || matches[0];
              if (!next) return;
              window.location.hash = next[0];
              setPalette(false);
            }}
          >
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
            <ul>
              {matches.map(([id, label, icon], index) => (
                <li key={id}>
                  <a
                    href={`#${id}`}
                    aria-selected={index === cursor}
                    onMouseEnter={() => setCursor(index)}
                    onClick={() => setPalette(false)}
                  >
                    <Icon name={icon} />
                    {label}
                  </a>
                </li>
              ))}
            </ul>
          </form>
        </div>
      ) : null}
    </div>
  );
}

export function Icon({ name }) {
  const paths = {
    radar: 'M8 8m-2.2 0a2.2 2.2 0 1 0 4.4 0a2.2 2.2 0 1 0-4.4 0M8 1.6v2.1M8 12.3v2.1M1.6 8h2.1M12.3 8h2.1M3.4 3.4l1.5 1.5M11.1 11.1l1.5 1.5M12.6 3.4l-1.5 1.5M4.9 11.1l-1.5 1.5',
    spark: 'M8 1.8l1.2 3.8L13 6.8l-3.8 1.2L8 11.8l-1.2-3.8L3 6.8l3.8-1.2L8 1.8zM12.2 10.2l.5 1.5 1.5.5-1.5.5-.5 1.5-.5-1.5-1.5-.5 1.5-.5.5-1.5z',
    check: 'M3 8.2l3.2 3.2L13 4.6',
    frame: 'M2.5 5.2V3.2h2M13.5 5.2V3.2h-2M2.5 10.8v2h2M13.5 10.8v2h-2',
    lines: 'M3 4.5h10M3 8h7.5M3 11.5h10',
    home: 'M3 7.2L8 3.2l5 4V13H9.5V9.5h-3V13H3V7.2z',
    mark: 'M8 2.2l1.6 3.4 3.7.4-2.8 2.5.8 3.6L8 10.3 4.7 12.1l.8-3.6L2.7 6l3.7-.4L8 2.2z',
    chart: 'M2.5 13.5h11M4.5 11V8M8 11V4.5M11.5 11V6.5',
    pin: 'M8 2a4 4 0 0 1 4 4c0 3-4 8-4 8S4 9 4 6a4 4 0 0 1 4-4zm0 3a1 1 0 1 0 0 2 1 1 0 0 0 0-2z',
    gear: 'M8 5.4a2.6 2.6 0 1 0 0 5.2 2.6 2.6 0 0 0 0-5.2zM8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.5 3.5l1.1 1.1M11.4 11.4l1.1 1.1M12.5 3.5l-1.1 1.1M4.6 11.4l-1.1 1.1',
    tag: 'M2.5 2.5h5l6 6-5 5-6-6zM5.5 5.5h.01',
  };
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name] || paths.mark} />
    </svg>
  );
}
