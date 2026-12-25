// R113: drag to resize one table column. The width lives in a CSS variable on the scroll box
// (no re-render while dragging) and is remembered per screen size.
import { useCallback, useEffect, useRef, useState } from 'react';

const PHONE = '(max-width: 860px)';
const MIN = 84;

export function useColumnWidth(key, { desktop = 260, phone = 132, max = 560, cssVar = '--at-name-w' } = {}) {
  const box = useRef(null);
  const [isPhone, setIsPhone] = useState(() => window.matchMedia(PHONE).matches);
  const lsKey = `${key}${isPhone ? '.m' : ''}`;
  const base = isPhone ? phone : desktop;
  const saved = () => { try { const n = Number(localStorage.getItem(lsKey)); return n >= MIN ? n : base; } catch { return base; } };
  const width = useRef(base);

  const apply = useCallback((w, save) => {
    // Always leave room for at least one number next to the name.
    const room = box.current?.clientWidth ? box.current.clientWidth - 110 : max;
    const next = Math.round(Math.max(MIN, Math.min(w, max, Math.max(MIN, room))));
    width.current = next;
    box.current?.style.setProperty(cssVar, `${next}px`);
    if (save) { try { localStorage.setItem(lsKey, String(next)); } catch { /* ignore */ } }
  }, [cssVar, lsKey, max]);

  useEffect(() => {
    const mq = window.matchMedia(PHONE);
    const on = () => setIsPhone(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { apply(saved(), false); }, [apply]);

  const reset = () => { try { localStorage.removeItem(lsKey); } catch { /* ignore */ } apply(base, false); };
  const onPointerDown = (e) => {
    if (e.button) return;
    e.preventDefault(); e.stopPropagation();
    const el = e.currentTarget;
    const startX = e.clientX; const startW = width.current;
    el.setPointerCapture(e.pointerId);
    box.current?.classList.add('resizing');
    const move = (ev) => apply(startW + ev.clientX - startX, false);
    const end = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', end);
      el.removeEventListener('pointercancel', end);
      box.current?.classList.remove('resizing');
      if (width.current !== startW) apply(width.current, true);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  };
  const onKeyDown = (e) => {
    const step = { ArrowLeft: -16, ArrowRight: 16 }[e.key];
    if (step) { e.preventDefault(); apply(width.current + step, true); }
  };
  return {
    box,
    handle: {
      role: 'separator', 'aria-orientation': 'vertical', 'aria-label': 'Resize the name column', tabIndex: 0,
      title: 'Drag to resize. Double-click to reset.', onPointerDown, onKeyDown, onDoubleClick: reset,
    },
  };
}
