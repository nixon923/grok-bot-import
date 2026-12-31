import { useRef } from 'react';
import { Icon, timeAgoShort } from './ui.jsx';
import { usePresence } from './presence.js';

// The inbox: one folder per store that has email, with a count. Open it to see the emails.
// A row is a person: a title and a time. Several emails from them are one row with a small
// number. Three marks: a red dot (chargeback risk), a flag (set aside for a person) and a small
// arrow (they wrote back to us). Risk and flags are on top. Clearing an email folds its row; clearing a store folds the folder.
// On a phone: swipe right = done, swipe left = snooze until tomorrow.

const SWIPE = 88;

function Row({ t, on, picked, selecting, leaving, touch, onOpen, onPick, onSwipe }) {
  const face = useRef(null);
  const drag = useRef(null);

  function move(x, animate = false) {
    const el = face.current;
    if (!el) return;
    el.style.transition = animate ? 'transform 200ms cubic-bezier(.2,.8,.2,1)' : 'none';
    el.style.transform = x ? `translateX(${x}px)` : '';
    const wrap = el.parentElement;
    wrap.dataset.swipe = x > 0 ? 'done' : x < 0 ? 'snooze' : '';
    wrap.dataset.armed = Math.abs(x) >= SWIPE ? '1' : '';
  }
  function down(event) {
    if (!touch || event.pointerType === 'mouse' || selecting || leaving) return;
    drag.current = { x: event.clientX, y: event.clientY, dx: 0, active: false };
  }
  function moving(event) {
    const d = drag.current;
    if (!d) return;
    d.dx = event.clientX - d.x;
    if (!d.active) {
      if (Math.abs(event.clientY - d.y) > 12 && Math.abs(event.clientY - d.y) > Math.abs(d.dx)) { drag.current = null; return; }
      if (Math.abs(d.dx) < 10) return;
      d.active = true;
      face.current?.setPointerCapture?.(event.pointerId);
    }
    move(d.dx);
  }
  function up() {
    const d = drag.current;
    drag.current = null;
    if (!d?.active) return;
    face.current.dataset.dragged = '1';
    setTimeout(() => { if (face.current) face.current.dataset.dragged = ''; }, 60);
    if (Math.abs(d.dx) >= SWIPE) {
      move(d.dx > 0 ? 900 : -900, true);
      onSwipe(t.id, d.dx > 0 ? 'done' : 'snooze');
      // If it could not be cleared (no connection), the row comes back.
      setTimeout(() => move(0, true), 1600);
    } else move(0, true);
  }

  return (
    <li className={`hd-row-wrap ${leaving ? 'hd-leave' : ''}`}>
      <div className="hd-row-clip">
        {touch ? <><span className="hd-swipe hd-swipe-done"><Icon name="check" size={18} />Done</span><span className="hd-swipe hd-swipe-snooze">Tomorrow<Icon name="clock" size={18} /></span></> : null}
        <button type="button" ref={face} className={`hd-row ${on ? 'hd-on' : ''} ${picked ? 'hd-picked' : ''}`} disabled={leaving}
          aria-current={on ? 'true' : undefined} aria-pressed={selecting ? picked : undefined}
          onPointerDown={down} onPointerMove={moving} onPointerUp={up} onPointerCancel={() => { drag.current = null; move(0, true); }}
          onClick={() => { if (face.current?.dataset.dragged) return; if (selecting) onPick(t.id); else onOpen(t.id); }}>
          {selecting ? <span className={`hd-tick ${picked ? 'hd-tick-on' : ''}`} aria-hidden="true">{picked ? <Icon name="check" size={12} /> : null}</span> : null}
          {t.mark?.kind === 'risk' ? <i className="hd-dot" role="img" aria-label={t.mark.label} title={t.mark.label} /> : null}
          {t.flagged ? <span className="hd-flag" role="img" aria-label="Set aside for a person" title="Set aside for a person"><Icon name="flag" size={13} /></span> : null}
          <span className="hd-row-title">{t.title || t.subject || 'New message'}</span>
          {t.emails > 1 ? <span className="hd-stack" aria-label={`${t.emails} emails from the same person`} title={`${t.emails} emails from the same person`}>{t.emails}</span> : null}
          {t.ongoing ? <span className="hd-back" role="img" aria-label="They wrote back" title="They wrote back"><Icon name="return" size={12} /></span> : null}
          <time>{t.wait?.label || timeAgoShort(t.last_inbound_at)}</time>
        </button>
      </div>
    </li>
  );
}

function Rows({ rows, scope, ...rest }) {
  const list = usePresence(rows, (t) => t.id, scope);
  return (
    <ul className="hd-rows">
      {list.map(({ key, item, leaving }) => (
        <Row key={key} t={item} leaving={leaving} on={rest.openId === key} picked={rest.picked.has(key)} selecting={rest.selecting} touch={rest.touch}
          onOpen={rest.onOpen} onPick={rest.onPick} onSwipe={rest.onSwipe} />
      ))}
    </ul>
  );
}

function StoreBox({ group, open, leaving, onToggle, ...rest }) {
  const count = leaving ? 0 : group.rows.length;
  return (
    <section className={`hd-store ${open ? 'hd-open' : ''} ${leaving ? 'hd-leave' : ''}`} aria-label={group.name}>
      <div className="hd-row-clip">
        <button type="button" className="hd-store-head" aria-expanded={open} onClick={() => onToggle(group.slug)} disabled={leaving}>
          <Icon name="next" size={13} />
          <b>{group.name}</b>
          <span className="hd-count" aria-label={`${count} email${count === 1 ? '' : 's'}`}>{leaving ? <Icon name="check" size={14} /> : count}</span>
        </button>
        <div className="hd-fold" inert={!open}>
          <div className="hd-row-clip">
            <Rows rows={leaving ? [] : group.rows} {...rest} />
          </div>
        </div>
      </div>
    </section>
  );
}

// groups: [{ slug, name, rows }], only stores with email.
export function Inbox({ groups, openStores, onToggleStore, scope, ...rest }) {
  const list = usePresence(groups, (g) => g.slug, scope, 1100);
  return (
    <div className="hd-stores">
      {list.map(({ key, item, leaving }) => (
        <StoreBox key={key} group={item} leaving={leaving} open={openStores.has(key)} onToggle={onToggleStore} scope={scope} {...rest} />
      ))}
    </div>
  );
}
