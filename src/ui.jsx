export function Field({ label, hint, children, className = '' }) {
  return (
    <label className={`field ${className}`}>
      <span>{label}</span>
      {children}
      {hint ? <small>{hint}</small> : null}
    </label>
  );
}

export function Button({ kind = 'solid', type = 'button', children, ...props }) {
  return <button className={`ui-btn ${kind}`} type={type} {...props}>{children}</button>;
}

export function Chip({ pressed, children, onClick }) {
  return <button type="button" className={`ui-chip ${pressed ? 'on' : ''}`} aria-pressed={pressed} onClick={onClick}>{children}</button>;
}

export function Tabs({ label, value, options, onChange }) {
  return (
    <div className="seg" role="tablist" aria-label={label}>
      {options.map(([id, text]) => (
        <button key={id} type="button" role="tab" aria-selected={value === id} className={value === id ? 'on' : ''} onClick={() => onChange(id)}>{text}</button>
      ))}
    </div>
  );
}

export function Banner({ kind = 'bad', children }) {
  if (!children) return null;
  return (
    <div className={`banner ${kind}`} role={kind === 'bad' ? 'alert' : 'status'}>
      {children}
    </div>
  );
}
