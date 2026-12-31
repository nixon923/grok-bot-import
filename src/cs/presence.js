import { useEffect, useLayoutEffect, useRef, useState } from 'react';

// Keeps things that just left a list on screen for a moment, so clearing an email (or a whole
// store) can fold away instead of vanishing. scope: when it changes (another view, a new search)
// the list swaps at once, with no animation.
export const LEAVE_MS = 420;

export function mergeLeaving(prev, items, keyOf) {
  const here = new Set(items.map(keyOf));
  const out = items.map((item) => ({ key: keyOf(item), item, leaving: false }));
  prev.forEach((entry, i) => {
    if (here.has(entry.key)) return;
    const before = prev.slice(0, i).reverse().find((p) => out.some((o) => o.key === p.key));
    const at = before ? out.findIndex((o) => o.key === before.key) + 1 : 0;
    out.splice(at, 0, { ...entry, leaving: true });
  });
  return out;
}

export function usePresence(items, keyOf, scope = '', ms = LEAVE_MS) {
  const kept = useRef({ scope, list: [] });
  const [, tick] = useState(0);
  const prev = kept.current.scope === scope ? kept.current.list : [];
  const list = mergeLeaving(prev, items, keyOf);
  const leaving = list.filter((e) => e.leaving).map((e) => e.key).join(',');
  useLayoutEffect(() => { kept.current = { scope, list }; });
  useEffect(() => {
    if (!leaving) return undefined;
    const gone = new Set(leaving.split(','));
    const timer = setTimeout(() => {
      kept.current = { scope: kept.current.scope, list: kept.current.list.filter((e) => !(e.leaving && gone.has(String(e.key)))) };
      tick((n) => n + 1);
    }, ms);
    return () => clearTimeout(timer);
  }, [leaving, ms]);
  return list;
}

// The desk lays itself out by its own width (the app sidebar takes some of the window).
//   wide   inbox | email | order side by side
//   mid    inbox | email, the order slides in
//   narrow one at a time (phone)
export function sizeOf(width) {
  if (width >= 1060) return 'wide';
  return width >= 740 ? 'mid' : 'narrow';
}

export function useDeskSize(ref) {
  const [size, setSize] = useState(() => (typeof window === 'undefined' ? 'wide' : sizeOf(window.innerWidth - (window.innerWidth >= 900 ? 220 : 0))));
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const read = () => setSize(sizeOf(el.getBoundingClientRect().width));
    read();
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return size;
}
