// Channel marks (Google, Meta, Shop) and country flags as images, so they look
// the same on every OS (Windows has no flag emoji).
import { useState } from 'react';

export function GoogleMark({ size = 14, title = 'Google' }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" role="img" aria-label={title} className="brand-mark">
      <title>{title}</title>
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
      <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
    </svg>
  );
}

export function MetaMark({ size = 14, title = 'Meta' }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" role="img" aria-label={title} className="brand-mark">
      <title>{title}</title>
      <defs>
        <linearGradient id="brand-meta-g" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#0064E1" /><stop offset="1" stopColor="#0082FB" />
        </linearGradient>
      </defs>
      <path
        d="M5 30.5C5 22 9.5 14.5 15 14.5c5 0 8.6 5.6 12.6 12.4 3.2 5.4 5.2 8.6 8.4 8.6 3.6 0 6-3.1 6-7.6 0-7.4-3.6-13.4-8.6-13.4-4.7 0-8.3 5.3-12.4 12.3-3.3 5.6-5.5 8.7-9 8.7-4.2 0-7-3.2-7-5z"
        fill="none" stroke="url(#brand-meta-g)" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round"
      />
    </svg>
  );
}

export function ShopMark({ size = 14, title = 'Shop' }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" role="img" aria-label={title} className="brand-mark">
      <title>{title}</title>
      <rect width="48" height="48" rx="12" fill="#5A31F4" />
      <text x="24" y="31" textAnchor="middle" fontFamily="-apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif" fontWeight="800" fontSize="17" fill="#fff" letterSpacing="-0.5">shop</text>
    </svg>
  );
}

export function EmailMark({ size = 14, title = 'Email' }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" role="img" aria-label={title} className="brand-mark">
      <title>{title}</title>
      <rect width="48" height="48" rx="12" fill="#2b2d33" />
      <path d="M11 16h26v17H11z" fill="none" stroke="#e9e6df" strokeWidth="3" strokeLinejoin="round" />
      <path d="M12 17l12 9 12-9" fill="none" stroke="#e9e6df" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const MARKS = { google: GoogleMark, meta: MetaMark, facebook: MetaMark, shop: ShopMark, email: EmailMark };

/** Logo for a channel id (google / meta / shop); null for anything else. */
export function ChannelMark({ id, size = 14 }) {
  const M = MARKS[String(id || '').toLowerCase()];
  return M ? <M size={size} /> : null;
}

function emoji(code) {
  if (!/^[A-Z]{2}$/.test(code)) return '';
  return String.fromCodePoint(...[...code].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

/** Country flag image (flagcdn.com), emoji if the image cannot load. */
export function Flag({ code, title, size = 14, className = '' }) {
  let cc = String(code || '').trim().toUpperCase();
  if (cc === 'UK') cc = 'GB';
  if (cc === 'EL') cc = 'GR';
  const [broken, setBroken] = useState(false);
  if (!/^[A-Z]{2}$/.test(cc)) return null;
  const w = Math.round(size * 1.4);
  if (broken) return <span className={`brand-flag ${className}`} title={title || cc} aria-label={title || cc}>{emoji(cc)}</span>;
  return (
    <img
      className={`brand-flag ${className}`} src={`https://flagcdn.com/${cc.toLowerCase()}.svg`} width={w} height={size}
      alt={title || cc} title={title || cc} loading="lazy" decoding="async" onError={() => setBroken(true)}
    />
  );
}
