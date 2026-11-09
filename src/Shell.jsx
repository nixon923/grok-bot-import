import { useEffect, useState } from 'react';

const LINKS = [
  ['picks', '01', 'Picks'],
  ['spy', '02', 'Spy'],
  ['prompts', '03', 'Prompts'],
  ['copy', '04', 'Copy'],
  ['brand', '05', 'Brand'],
  ['settings', '06', 'Settings'],
];

export function Shell({ section, children }) {
  const [up, setUp] = useState(true);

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

  return (
    <div className="app">
      <aside>
        <div className="brand-lockup">
          <p className="kicker">MOAR Brands</p>
          <p className="word">Import desk</p>
        </div>
        <nav aria-label="Sections">
          {LINKS.map(([id, num, label]) => (
            <a
              key={id}
              href={`#${id}`}
              aria-current={section === id ? 'page' : undefined}
            >
              <span>{num}</span>
              {label}
            </a>
          ))}
        </nav>
        <div className="aside-foot">
          <a href="/docs">Bot API</a>
          <p className={up ? 'good' : 'warn'}>
            <span className={`dot ${up ? 'up' : 'down'}`} />
            {up ? 'API live' : 'API unreachable'}
          </p>
        </div>
      </aside>
      <main className={section === 'picks' || section === 'spy' ? 'wide' : ''}>{children}</main>
    </div>
  );
}
