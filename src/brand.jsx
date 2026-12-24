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

/** Our server-side tracking (first-party pixel + Shopify webhooks): a pixel tile. */
export function ServerMark({ size = 14, title = 'Server (our tracking)' }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" role="img" aria-label={title} className="brand-mark">
      <title>{title}</title>
      <defs>
        <linearGradient id="brand-px-g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#5b7cff" /><stop offset="1" stopColor="#1fc8e6" />
        </linearGradient>
      </defs>
      <rect width="48" height="48" rx="12" fill="url(#brand-px-g)" />
      <rect x="12" y="12" width="11" height="11" rx="3" fill="#fff" />
      <rect x="25" y="12" width="11" height="11" rx="3" fill="#fff" opacity="0.5" />
      <rect x="12" y="25" width="11" height="11" rx="3" fill="#fff" opacity="0.5" />
      <rect x="25" y="25" width="11" height="11" rx="3" fill="#fff" opacity="0.85" />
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

// Inline SVG flags (3:2) for the markets we sell in: no network, same on every OS.
const tri = (a, b, c, vertical = true) => (vertical
  ? <><rect width="1" height="2" fill={a} /><rect x="1" width="1" height="2" fill={b} /><rect x="2" width="1" height="2" fill={c} /></>
  : <><rect width="3" height="0.667" fill={a} /><rect y="0.667" width="3" height="0.667" fill={b} /><rect y="1.333" width="3" height="0.667" fill={c} /></>);
const UNION = (
  <>
    <rect width="3" height="2" fill="#012169" />
    <path d="M0 0L3 2M3 0L0 2" stroke="#fff" strokeWidth="0.4" />
    <path d="M0 0L3 2M3 0L0 2" stroke="#C8102E" strokeWidth="0.13" />
    <path d="M1.5 0V2M0 1H3" stroke="#fff" strokeWidth="0.66" />
    <path d="M1.5 0V2M0 1H3" stroke="#C8102E" strokeWidth="0.4" />
  </>
);
const INLINE_FLAGS = {
  US: (
    <>
      <rect width="3" height="2" fill="#fff" />
      {[0, 2, 4, 6, 8, 10, 12].map((i) => <rect key={i} y={(i * 2) / 13} width="3" height={2 / 13} fill="#B22234" />)}
      <rect width="1.3" height={14 / 13} fill="#3C3B6E" />
    </>
  ),
  GB: UNION,
  CA: (
    <>
      <rect width="3" height="2" fill="#fff" />
      <rect width="0.75" height="2" fill="#D52B1E" /><rect x="2.25" width="0.75" height="2" fill="#D52B1E" />
      <path d="M1.5 0.45l0.13 0.25 0.2-0.08-0.05 0.33 0.22-0.18 0.04 0.13 0.2-0.03-0.1 0.25 0.12 0.06-0.36 0.27 0.05 0.14-0.38-0.04V1.6h-0.14v-0.07l-0.38 0.04 0.05-0.14-0.36-0.27 0.12-0.06-0.1-0.25 0.2 0.03 0.04-0.13 0.22 0.18-0.05-0.33 0.2 0.08z" fill="#D52B1E" />
    </>
  ),
  AU: (
    <>
      <rect width="3" height="2" fill="#012169" />
      <g transform="scale(0.5)">{UNION}</g>
      <circle cx="0.75" cy="1.5" r="0.17" fill="#fff" />
      {[[2.25, 0.45], [1.9, 0.95], [2.6, 0.85], [2.25, 1.6]].map(([x, y]) => <circle key={`${x}${y}`} cx={x} cy={y} r="0.08" fill="#fff" />)}
    </>
  ),
  NZ: (
    <>
      <rect width="3" height="2" fill="#012169" />
      <g transform="scale(0.5)">{UNION}</g>
      {[[2.25, 0.45], [1.95, 0.95], [2.55, 0.85], [2.25, 1.6]].map(([x, y]) => <circle key={`${x}${y}`} cx={x} cy={y} r="0.09" fill="#C8102E" stroke="#fff" strokeWidth="0.03" />)}
    </>
  ),
  DE: tri('#000', '#DD0000', '#FFCE00', false),
  FR: tri('#0055A4', '#fff', '#EF4135'),
  IT: tri('#009246', '#fff', '#CE2B37'),
  IE: tri('#169B62', '#fff', '#FF883E'),
  BE: tri('#000', '#FDDA24', '#EF3340'),
  NL: tri('#AE1C28', '#fff', '#21468B', false),
  AT: tri('#ED2939', '#fff', '#ED2939', false),
  ES: <><rect width="3" height="2" fill="#AA151B" /><rect y="0.5" width="3" height="1" fill="#F1BF00" /></>,
  PL: <><rect width="3" height="1" fill="#fff" /><rect y="1" width="3" height="1" fill="#DC143C" /></>,
  JP: <><rect width="3" height="2" fill="#fff" /><circle cx="1.5" cy="1" r="0.6" fill="#BC002D" /></>,
  CH: <><rect width="3" height="2" fill="#DA291C" /><rect x="1.35" y="0.5" width="0.3" height="1" fill="#fff" /><rect x="1" y="0.85" width="1" height="0.3" fill="#fff" /></>,
  SE: <><rect width="3" height="2" fill="#006AA7" /><rect x="0.9" width="0.35" height="2" fill="#FECC00" /><rect y="0.82" width="3" height="0.35" fill="#FECC00" /></>,
  DK: <><rect width="3" height="2" fill="#C8102E" /><rect x="0.9" width="0.3" height="2" fill="#fff" /><rect y="0.85" width="3" height="0.3" fill="#fff" /></>,
  NO: <><rect width="3" height="2" fill="#BA0C2F" /><rect x="0.8" width="0.5" height="2" fill="#fff" /><rect y="0.75" width="3" height="0.5" fill="#fff" /><rect x="0.9" width="0.3" height="2" fill="#00205B" /><rect y="0.85" width="3" height="0.3" fill="#00205B" /></>,
};

/** Country flag: inline SVG when we have it, flagcdn.com image otherwise, emoji last. */
export function Flag({ code, title, size = 14, className = '' }) {
  let cc = String(code || '').trim().toUpperCase();
  if (cc === 'UK') cc = 'GB';
  if (cc === 'EL') cc = 'GR';
  const [broken, setBroken] = useState(false);
  if (!/^[A-Z]{2}$/.test(cc)) return null;
  const w = Math.round(size * 1.4);
  const inline = INLINE_FLAGS[cc];
  if (inline) {
    return (
      <svg className={`brand-flag ${className}`} width={Math.round(size * 1.5)} height={size} viewBox="0 0 3 2" preserveAspectRatio="none" role="img" aria-label={title || cc}>
        <title>{title || cc}</title>
        {inline}
      </svg>
    );
  }
  if (broken) return <span className={`brand-flag ${className}`} title={title || cc} aria-label={title || cc}>{emoji(cc)}</span>;
  return (
    <img
      className={`brand-flag ${className}`} src={`https://flagcdn.com/${cc.toLowerCase()}.svg`} width={w} height={size}
      alt={title || cc} title={title || cc} loading="lazy" decoding="async" onError={() => setBroken(true)}
    />
  );
}
