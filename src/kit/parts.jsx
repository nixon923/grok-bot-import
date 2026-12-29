import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../ui.jsx';
import { copyText } from './useKit.js';

export function Btn({ kind = 'ghost', icon, children, busy, className = '', ...rest }) {
  return (
    <button type="button" className={`kit-btn ${kind} ${children ? '' : 'only-icon'} ${className}`} disabled={busy || rest.disabled} {...rest}>
      {icon ? <span className={busy ? 'kit-spin' : ''}><Icon name={busy ? 'refresh' : icon} size={13} /></span> : null}
      {children}
    </button>
  );
}

let toastFn = null;
export function toast(text, tone = 'ok') {
  toastFn?.(text, tone);
}

export function Toaster() {
  const [item, setItem] = useState(null);
  const timer = useRef(0);
  useEffect(() => {
    toastFn = (text, tone) => {
      clearTimeout(timer.current);
      setItem({ text, tone, k: Date.now() });
      timer.current = setTimeout(() => setItem(null), 2200);
    };
    return () => { toastFn = null; };
  }, []);
  if (!item) return null;
  return createPortal(<div key={item.k} className={`kit-toast ${item.tone}`} role="status">{item.tone === 'ok' ? <Icon name="check" size={13} /> : <Icon name="alert" size={13} />}{item.text}</div>, document.body);
}

export function CopyBtn({ text, label = 'Copy', kind = 'ghost', done = 'Copied', icon = 'copy', ...rest }) {
  return (
    <Btn
      kind={kind}
      icon={icon}
      onClick={async (e) => {
        e.stopPropagation();
        const value = typeof text === 'function' ? text() : text;
        if (await copyText(value)) toast(done);
        else toast('Copy blocked by the browser', 'bad');
      }}
      {...rest}
    >
      {label}
    </Btn>
  );
}

/** Right-side panel on desktop, full screen on phones. */
export function Drawer({ open, onClose, title, sub, actions, children, wide = false }) {
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const prev = document.activeElement;
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    setTimeout(() => ref.current?.focus(), 20);
    document.documentElement.classList.add('ux-lock');
    return () => {
      window.removeEventListener('keydown', onKey);
      document.documentElement.classList.remove('ux-lock');
      if (prev && prev.focus) prev.focus();
    };
  }, [open, onClose]);
  if (!open) return null;
  return createPortal(
    <div className="kit-drawer-wrap">
      <button type="button" className="kit-scrim" aria-label="Close" onClick={onClose} />
      <section className={`kit-drawer ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={ref}>
        <header className="kit-drawer-head">
          <div className="kit-drawer-title">
            <strong>{title}</strong>
            {sub ? <span>{sub}</span> : null}
          </div>
          <div className="kit-drawer-actions">{actions}</div>
          <Btn icon="close" aria-label="Close" title="Close (Esc)" onClick={onClose} />
        </header>
        <div className="kit-drawer-body">{children}</div>
      </section>
    </div>,
    document.body,
  );
}

export function Popover({ open, onClose, anchor = 'left', children, className = '' }) {
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => { if (ref.current && !ref.current.parentElement.contains(e.target)) onClose(); };
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); window.removeEventListener('keydown', onKey); };
  }, [open, onClose]);
  if (!open) return null;
  return <div ref={ref} className={`kit-pop ${anchor} ${className}`}>{children}</div>;
}

export function Dot({ status }) {
  return <i className={`kit-dot ${status}`} aria-hidden="true" />;
}

export function Empty({ icon = 'spark', title, children, action }) {
  return (
    <div className="kit-empty">
      <span className="kit-empty-icon"><Icon name={icon} size={20} /></span>
      <strong>{title}</strong>
      {children ? <p>{children}</p> : null}
      {action}
    </div>
  );
}

export function Field({ label, hint, wide, children }) {
  return (
    <label className={`kit-field ${wide ? 'wide' : ''}`}>
      <span className="kit-label">{label}{hint ? <em>{hint}</em> : null}</span>
      {children}
    </label>
  );
}

export function Toggle({ checked, onChange, label }) {
  return (
    <button type="button" role="switch" aria-checked={checked} className={`kit-switch ${checked ? 'on' : ''}`} onClick={() => onChange(!checked)}>
      <i /><span>{label}</span>
    </button>
  );
}

export function Segments({ value, options, onChange, label }) {
  return (
    <div className="kit-seg" role="tablist" aria-label={label}>
      {options.map(([id, text, badge]) => (
        <button key={id} type="button" role="tab" aria-selected={value === id} className={value === id ? 'on' : ''} onClick={() => onChange(id)}>
          {text}
          {badge ? <em className={typeof badge === 'object' ? badge.tone : ''}>{typeof badge === 'object' ? badge.text : badge}</em> : null}
        </button>
      ))}
    </div>
  );
}
