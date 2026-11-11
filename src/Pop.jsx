import { useEffect, useId, useMemo, useRef, useState } from 'react';

export function Pop({ label, value, options, onChange, ariaLabel }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [cursor, setCursor] = useState(0);
  const root = useRef(null);
  const listId = useId();
  const current = options.find((opt) => String(opt.value) === String(value));
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return options.filter((opt) => !needle || String(opt.label).toLowerCase().includes(needle));
  }, [options, q]);

  useEffect(() => {
    if (!open) return undefined;
    function onDoc(event) {
      if (!root.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener('pointerdown', onDoc);
    return () => document.removeEventListener('pointerdown', onDoc);
  }, [open]);

  function choose(next) {
    onChange(next);
    setOpen(false);
    setQ('');
  }

  return (
    <div className={`pop ${open ? 'open' : ''}`} ref={root}>
      <button
        type="button"
        className="pop-btn"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-label={ariaLabel || label}
        onClick={() => {
          setOpen((next) => !next);
          setCursor(Math.max(0, shown.findIndex((opt) => String(opt.value) === String(value))));
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            setOpen(true);
            setCursor((index) => Math.min(shown.length - 1, (open ? index : -1) + 1));
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            setOpen(true);
            setCursor((index) => Math.max(0, index - 1));
          } else if (event.key === 'Escape') {
            setOpen(false);
          } else if (event.key === 'Enter' && open && shown[cursor]) {
            event.preventDefault();
            choose(shown[cursor].value);
          }
        }}
      >
        <span>{current?.label || label}</span>
        <i aria-hidden="true" />
      </button>
      {open ? (
        <div className="pop-panel" role="listbox" id={listId} aria-label={ariaLabel || label}>
          {options.length > 8 ? (
            <input
              autoFocus
              value={q}
              placeholder="Filter"
              aria-label={`Filter ${ariaLabel || label}`}
              onChange={(event) => {
                setQ(event.target.value);
                setCursor(0);
              }}
            />
          ) : null}
          <ul>
            {shown.map((opt, index) => (
              <li key={String(opt.value)}>
                <button
                  type="button"
                  role="option"
                  aria-selected={String(opt.value) === String(value)}
                  className={index === cursor ? 'hot' : ''}
                  onMouseEnter={() => setCursor(index)}
                  onClick={() => choose(opt.value)}
                >
                  {opt.label}
                </button>
              </li>
            ))}
            {!shown.length ? <li className="pop-empty">None</li> : null}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

export function useDensity() {
  const [density, setDensity] = useState(() => {
    try {
      const saved = localStorage.getItem('hub.density');
      if (saved === 's' || saved === 'm' || saved === 'l') return saved;
    } catch {
      /* private mode */
    }
    return 'm';
  });

  function choose(next) {
    setDensity(next);
    try { localStorage.setItem('hub.density', next); } catch { /* ignore */ }
  }

  return [density, choose];
}

export function Density({ value, onChange }) {
  return (
    <div className="density" role="group" aria-label="Card size">
      {['s', 'm', 'l'].map((id) => (
        <button key={id} type="button" aria-pressed={value === id} className={value === id ? 'on' : ''} onClick={() => onChange(id)}>
          {id.toUpperCase()}
        </button>
      ))}
    </div>
  );
}
