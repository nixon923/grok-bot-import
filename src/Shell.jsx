import { useEffect, useMemo, useRef, useState } from 'react';

const LINKS = [
  ['spy', 'Spy'],
  ['finds', 'Finds'],
  ['picks', 'Picks'],
  ['prompts', 'Prompts'],
  ['copy', 'Copy'],
  ['brand', 'Brand'],
  ['settings', 'Settings'],
];

const TABS = [
  ['spy', 'Spy'],
  ['finds', 'Finds'],
  ['picks', 'Picks'],
  ['settings', 'Settings'],
];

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
  const [open, setOpen] = useState(saved ?? section !== 'spy');
  const [drawer, setDrawer] = useState(false);
  const [palette, setPalette] = useState(false);
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const [up, setUp] = useState(true);
  const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
  const mod = mac ? '⌘' : 'Ctrl';

  useEffect(() => {
    if (!userSet.current) setOpen(section !== 'spy');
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
        if (window.matchMedia('(max-width: 860px)').matches) setDrawer((value) => !value);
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
    return () => window.removeEventListener('keydown', onKey);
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
          {LINKS.map(([id, label]) => (
            <a key={id} href={`#${id}`} aria-current={section === id ? 'page' : undefined}>{label}</a>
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
            aria-label="Toggle sidebar"
            aria-expanded={open || drawer}
            onClick={() => {
              if (window.matchMedia('(max-width: 860px)').matches) setDrawer((value) => !value);
              else persist(!open);
            }}
          >
            <span aria-hidden="true" />
          </button>
          <h1>{title}</h1>
          <button className="search-btn" type="button" onClick={() => { setPalette(true); setQuery(''); setCursor(0); }}>
            Search
            <kbd>{mod}K</kbd>
          </button>
        </header>
        <main className={section === 'picks' || section === 'spy' || section === 'finds' ? 'wide' : ''}>{children}</main>
      </div>
      <nav className="tabbar" aria-label="Primary">
        {TABS.map(([id, label]) => (
          <a key={id} href={`#${id}`} aria-current={section === id ? 'page' : undefined}>{label}</a>
        ))}
        <button type="button" onClick={() => setDrawer(true)}>More</button>
      </nav>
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
              {matches.map(([id, label], index) => (
                <li key={id}>
                  <a
                    href={`#${id}`}
                    aria-selected={index === cursor}
                    onMouseEnter={() => setCursor(index)}
                    onClick={() => setPalette(false)}
                  >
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
