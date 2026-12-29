import { useState } from 'react';

// Shared bits for the support desk: icons, labels, money and time formatting.

export const CAT = {
  urgent: { short: 'Chargeback risk', icon: 'shield' },
  shipping: { short: 'Shipping', icon: 'truck' },
  returns: { short: 'Return / refund', icon: 'return' },
  problem: { short: 'Damaged / wrong', icon: 'alert' },
  changes: { short: 'Change / cancel', icon: 'edit' },
  order_check: { short: 'Order check', icon: 'lock' },
  question: { short: 'Question', icon: 'chat' },
};

export function timeAgoShort(iso) {
  if (!iso) return '';
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const h = Math.floor(ms / 3600000);
  if (h < 1) return `${Math.max(1, Math.floor(ms / 60000))}m`;
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

export function minutesLabel(minutes) {
  if (minutes === null || minutes === undefined) return '—';
  if (minutes < 60) return `${Math.max(1, Math.round(minutes))}m`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / 1440)}d`;
}

export function money(amount, currency) {
  const symbol = { USD: '$', GBP: '£', EUR: '€', CAD: 'C$', AUD: 'A$' }[currency] || '';
  return `${symbol}${Number(amount || 0).toFixed(2)}`;
}

export function moneyMap(map) {
  const entries = Object.entries(map || {}).filter(([, v]) => Number(v) > 0);
  if (!entries.length) return '—';
  return entries.map(([cur, v]) => money(v, cur).replace(/\.00$/, '')).join(' + ');
}

export function pct(value) {
  return value === null || value === undefined ? '—' : `${Math.round(value * 100)}%`;
}

export function day(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function stamp(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function daysSince(iso) {
  const t = Date.parse(iso || '');
  return Number.isFinite(t) ? Math.floor((Date.now() - t) / 86400000) : null;
}

export function storeHue(index) {
  return ['#7aa7ff', '#f0b37e', '#8fd6a8', '#d69be6'][index % 4];
}

export function initials(name) {
  const parts = String(name || '').replace(/[<>"@].*$/, '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}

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
  tag: 'M3 3h8l10 10-8 8L3 11zM7.5 7.5h.01',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
  spam: 'M5 5l14 14M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z',
  chart: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
  paperclip: 'M20 11.5 12 19.5a5 5 0 0 1-7-7l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7L9.7 17.2a1.7 1.7 0 0 1-2.4-2.4L15 7',
  external: 'M14 4h6v6M20 4l-9 9M18 14v6H4V6h6',
  x: 'M6 6l12 12M18 6 6 18',
  inbox: 'M3 13h5l1.5 3h5L16 13h5M5 5h14l2 8v6H3v-6z',
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15.5 9.5h.01',
  file: 'M6 3h8l4 4v14H6zM14 3v4h4',
  code: 'M9 8l-4 4 4 4M15 8l4 4-4 4',
  list: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
  eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  lock: 'M6 11h12v10H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3',
  flag: 'M5 21V4M5 4h11l-2 4 2 4H5',
  sidebar: 'M3 5h18v14H3zM9 5v14',
  sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  moon: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z',
  bolt: 'M13 2L4 14h7l-1 8 9-12h-7z',
  calendar: 'M4 6h16v15H4zM4 10h16M8 3v4M16 3v4',
  'sort-down': 'M8 4v16M4 16l4 4 4-4M14 6h7M14 11h5M14 16h3',
  'sort-up': 'M8 20V4M4 8l4-4 4 4M14 6h3M14 11h5M14 16h7',
};

export function Icon({ name, size = 16 }) {
  return (
    <svg className="sx-ic" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name] || ''} />
    </svg>
  );
}

export function Copy({ text, label = 'Copy' }) {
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

export function CategoryTag({ category, small = false }) {
  const cat = CAT[category] || CAT.question;
  return <span className={`sx-tag sx-tag-${category || 'question'} ${small ? 'sx-tag-sm' : ''}`}><Icon name={cat.icon} size={small ? 11 : 12} />{cat.short}</span>;
}

// Small product photo with a quiet fallback box when Shopify has none.
export function Thumb({ src, alt = '', size = 40 }) {
  const [broken, setBroken] = useState(false);
  if (!src || broken) return <span className="sx-thumb sx-thumb-empty" style={{ width: size, height: size }}><Icon name="box" size={Math.round(size / 2.6)} /></span>;
  return <img className="sx-thumb" src={src} alt={alt} width={size} height={size} loading="lazy" onError={() => setBroken(true)} />;
}
