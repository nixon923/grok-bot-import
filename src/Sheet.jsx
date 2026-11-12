import { useEffect } from 'react';

// Bottom sheet on phones, small centred panel on desktop.
export function Sheet({ open, onClose, title, children, className = '' }) {
  useEffect(() => {
    if (!open) return undefined;
    function onKey(event) { if (event.key === 'Escape') onClose?.(); }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="sheet2-backdrop" onClick={onClose}>
      <div className={`sheet2 ${className}`} role="dialog" aria-modal="true" aria-label={title} onClick={(event) => event.stopPropagation()}>
        <span className="sheet2-grip" aria-hidden="true" />
        {title ? (
          <header className="sheet2-head">
            <strong>{title}</strong>
            <button type="button" className="sheet2-done" onClick={onClose}>Done</button>
          </header>
        ) : null}
        {children}
      </div>
    </div>
  );
}

export function Seg({ value, options, onChange, label }) {
  return (
    <div className="seg2" role="radiogroup" aria-label={label}>
      {options.map(([id, text, count]) => (
        <button key={id} type="button" role="radio" aria-checked={value === id} className={value === id ? 'on' : ''} onClick={() => onChange(id)}>
          {text}{count != null ? <small>{Number(count).toLocaleString()}</small> : null}
        </button>
      ))}
    </div>
  );
}
