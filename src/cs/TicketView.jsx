import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { inDays, inHours, localInputToIso, tomorrowAt, whenLabel } from './time.js';
import { Side } from './Side.jsx';
import { Thread } from './Thread.jsx';
import { Icon, money, Thumb } from './ui.jsx';

// One email. Top: the product and the chargeback risk. Then their message, then the reply.
// Order, parcel, refund and supplier live in the side panel (a drawer on small screens).
// Send is one click; when the reply gives money away or carries a risk, one amber line says so.

const CLOSED = new Set(['sent', 'closed', 'spam']);
const MONEY = new Set(['offer_partial_refund_30', 'offer_partial_refund_50', 'issue_refund', 'cancel_order']);
const RISK_TEXT = {
  dispute: 'They mention a chargeback',
  fraud: 'They say they did not order this. Cancel and refund first',
  legal: 'They mention legal action',
  abuse: 'Abusive message',
  low_confidence: 'Worth a second look',
  high_value: 'Big order',
  repeat: 'They complained before',
};
const RISK_LEVEL = { low: 'Low risk', medium: 'Medium risk', high: 'High risk', filed: 'Chargeback open' };
const LADDER = new Set(['RETURN_COM', 'SIZE', 'NAD', 'DEFECT', 'WRONG_ITEM', 'MISSING_ITEM', 'RETURN_LABEL']);

export function draftSourceLabel(draft) {
  if (!draft) return '';
  const model = String(draft.model || '').toLowerCase();
  if (draft.draft_source === 'claude') return model === 'grok' ? 'Written by Grok Bot' : 'Written by Claude';
  if (draft.draft_source === 'claude_api' || model.startsWith('claude/')) return 'Written by Claude (API)';
  if (draft.draft_source === 'human') return 'Written by you';
  if (draft.draft_source === 'mock') return 'Sample draft';
  if (draft.draft_source === 'template') return 'Plain template';
  if (/vertex/.test(model)) return 'Written by Vertex';
  return 'Written by Gemini';
}

function isNonEnglish(ticket, locale) {
  const lang = String(ticket?.customer_language || '').trim().toLowerCase();
  if (lang && !lang.startsWith('en')) return true;
  return Boolean(locale) && !String(locale).toLowerCase().startsWith('en');
}

// One-tap changes that fit the case.
function quickRevisions(detail) {
  const { ticket = {}, store = {} } = detail;
  const chips = [];
  if (LADDER.has(ticket.intent) && detail.refund?.options?.length) chips.push(`Offer ${store?.ladder_first_pct || 30}% to keep it`);
  if (['DEFECT', 'WRONG_ITEM', 'MISSING_ITEM', 'NAD'].includes(ticket.intent)) chips.push('Ask for a photo');
  if (['WISMO', 'DELAY'].includes(ticket.intent) && ticket.facts?.tracking?.number) chips.push('Add the tracking link');
  chips.push('Shorter', 'Warmer', 'Firmer');
  return chips.slice(0, 4);
}

// The one line above Send: what this reply gives away, or why to read it twice.
function riskNote(ticket, safety, currency) {
  const action = ticket.action || {};
  const parts = [];
  if (MONEY.has(ticket.action_type) || action.amount) {
    const amount = action.amount ? money(action.amount, action.currency || currency) : 'money back';
    parts.push(ticket.action_type === 'cancel_order' ? `Cancels the order${action.amount ? `, ${amount} back` : ' and refunds it'}` : ticket.action_type === 'issue_refund' ? `Promises ${amount}` : `Offers ${amount}${action.pct ? ` (${action.pct}%)` : ''}`);
  }
  if (ticket.risk && ticket.risk !== 'none' && ticket.risk !== 'vip') parts.push(RISK_TEXT[ticket.risk] || ticket.risk.replace(/_/g, ' '));
  if (!parts.length && ticket.status === 'qa_hold') parts.push(safety?.text || 'Read it once more');
  return parts.join('. ');
}

function RiskChip({ risk }) {
  const [open, setOpen] = useState(false);
  const box = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const away = (event) => { if (!box.current?.contains(event.target)) setOpen(false); };
    window.addEventListener('pointerdown', away);
    return () => window.removeEventListener('pointerdown', away);
  }, [open]);
  if (!risk) return null;
  const tone = { low: 'ok', medium: 'warn' }[risk.level] || 'bad';
  return (
    <span className="hd-risk-box" ref={box}>
      <button type="button" className={`hd-risk hd-tone-${tone}`} aria-expanded={open} disabled={!risk.reasons?.length} onClick={() => setOpen((v) => !v)}><i />{RISK_LEVEL[risk.level] || risk.level}</button>
      {open ? <ul className="hd-pop">{risk.reasons.map((r) => <li key={r}>{r}</li>)}</ul> : null}
    </span>
  );
}

function Strip({ detail, order, context, size, inboxHidden, onShowInbox, onBack, onPrev, onNext, onSide }) {
  // Shipping protection and the like are not what they bought: never the picture or the title.
  const items = (order?.line_items || []).filter((item) => !item.service);
  const first = items[0];
  const more = items.length - 1;
  const title = first?.title || (order ? order.order_number : context ? 'No order yet' : 'Finding the order…');
  const sub = first ? [first.variant, first.qty > 1 ? `× ${first.qty}` : '', more > 0 ? `+${more} more` : ''].filter(Boolean).join(' · ') : detail.ticket.title;
  return (
    <header className="hd-strip">
      {size === 'narrow' ? <button type="button" className="hd-ic" onClick={onBack} aria-label="Back to the inbox"><Icon name="back" size={18} /></button> : null}
      {size !== 'narrow' && inboxHidden ? (
        <span className="hd-strip-nav">
          <button type="button" className="hd-ic" onClick={onShowInbox} aria-label="Show the inbox" title="Show the inbox"><Icon name="sidebar" /></button>
          <button type="button" className="hd-ic" onClick={onPrev} aria-label="Previous email" title="Previous (k)"><Icon name="prev" /></button>
          <button type="button" className="hd-ic" onClick={onNext} aria-label="Next email" title="Next (j)"><Icon name="next" /></button>
        </span>
      ) : null}
      <span className="hd-product">
        <Thumb src={first?.image} alt="" size={44} />
        <span><b>{title}</b>{sub ? <small>{sub}</small> : null}</span>
      </span>
      <RiskChip key={detail.ticket.id} risk={detail.risk} />
      {size !== 'wide' ? <button type="button" className="hd-ic hd-side-btn" onClick={onSide} aria-label="Order and supplier" title="Order and supplier"><Icon name="box" size={18} />{detail.supplier?.state === 'ready' && !detail.supplier.sent_at ? <i /> : null}</button> : null}
    </header>
  );
}

export function TicketView({ detail, context, macros, busy, mock, onFlash, canManage, agents, siblings, size, inboxHidden, onShowInbox, editorRef, reviseRef, sendRef, sideRef, onBack, onPrev, onNext, onDone, onSnooze, onSpam, onSend, onPost, onReloadContext, onAfterClose, onOpen, writer }) {
  const [body, setBody] = useState('');
  const [writingOwn, setWritingOwn] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [asking, setAsking] = useState(false);
  const [panel, setPanel] = useState(null);
  const [reason, setReason] = useState('');
  const [custom, setCustom] = useState('');
  const [holdNote, setHoldNote] = useState('');
  const [armed, setArmed] = useState(false);
  const [side, setSide] = useState(false);
  const draftId = detail?.draft?.id;
  const textRef = useRef(null);

  useEffect(() => { setBody(detail?.draft?.body || ''); }, [draftId]); // eslint-disable-line react-hooks/exhaustive-deps
  editorRef.current = () => textRef.current?.focus();
  sideRef.current = { open: side, close: () => setSide(false) };

  // The reply grows with its text: one scroll for the whole email, never a box inside a box.
  const fit = () => {
    const el = textRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  };
  useLayoutEffect(fit, [body, size, inboxHidden, detail?.ticket?.draft_status, writingOwn]);
  useEffect(() => { window.addEventListener('resize', fit); return () => window.removeEventListener('resize', fit); }, []);

  const ticket = detail?.ticket;
  const store = detail?.store || {};
  const order = context?.order?.found ? context.order : (ticket?.facts?.found ? ticket.facts : null);
  const currency = order?.currency || store.currency;
  const held = ticket?.status === 'qa_hold';
  const pending = ticket?.draft_status === 'pending_claude' && !writingOwn;
  const edited = body.trim() !== '' && body !== (detail?.draft?.body || '');
  const unresolved = [...new Set(body.match(/\{\{\w+\}\}/g) || [])];
  const done = ticket ? CLOSED.has(ticket.status) : false;
  const moneyAction = ticket ? MONEY.has(ticket.action_type) : false;
  const note = ticket ? (holdNote || riskNote(ticket, detail.safety, currency)) : '';
  const needsManager = !canManage && (held || moneyAction);
  const canSend = Boolean(ticket) && !done && !busy && body.trim() && !unresolved.length && !needsManager && !pending;

  async function doSend({ fromKeys = false } = {}) {
    if (!canSend) return;
    // Keyboard: a reply that gives money away or carries a risk needs the shortcut twice.
    if (fromKeys && note && !armed) { setArmed(true); onFlash('Read the amber line, then press ⌘↵ again'); return; }
    setArmed(false);
    const result = await onSend({ editedBody: edited ? body : undefined, confirmRisk: Boolean(note) && canManage });
    if (result?.status === 'qa_hold') setHoldNote(result.reason ? `Check first: ${result.reason}` : 'A manager checks this one');
  }
  sendRef.current = () => doSend({ fromKeys: true });

  if (!ticket) return <div className="hd-ticket hd-loading" aria-busy="true"><div className="hd-mid"><span /><span /><span /></div></div>;

  const nonEnglish = isNonEnglish(ticket, store.locale);
  const revisions = detail.revisions || [];
  const lastRevision = revisions[revisions.length - 1];
  const canUndo = lastRevision?.status === 'done' && lastRevision.to_draft_id === detail.draft?.id;
  const storeTz = store.timezone || 'America/Vancouver';

  function revise(text) {
    const value = String(text || instruction).trim();
    if (!value) return;
    setInstruction('');
    setAsking(false);
    onPost('/api/cs/tickets/:id/revise', { instruction: value, current_body: edited ? body : undefined }, null).then((out) => {
      if (out) onFlash(out.queued ? 'Rewriting…' : 'Rewritten');
    });
  }

  function pickTime(kind, iso) {
    if (!iso) return;
    setPanel(null);
    setCustom('');
    if (kind === 'snooze') { onSnooze(iso); return; }
    onPost('/api/cs/tickets/:id/schedule-send', { at: iso, ...(edited ? { edited_body: body } : {}) }, null).then((r) => {
      if (r?.scheduled) { onFlash(`Goes out ${whenLabel(iso)}`); onAfterClose(); } else if (r) onFlash('A manager checks this one first');
    });
  }

  const times = panel === 'snooze'
    ? [['4 hours', inHours(4)], ['Tomorrow 9:00', tomorrowAt(storeTz)], ['3 days', inDays(3)]]
    : [['1 hour', inHours(1)], ['Tomorrow 9:00', tomorrowAt(storeTz)]];
  const toggle = (name) => setPanel((v) => (v === name ? null : name));

  return (
    <div className="hd-ticket">
      <div className="hd-mid">
        <Strip detail={detail} order={order} context={context} size={size} inboxHidden={inboxHidden} onShowInbox={onShowInbox} onBack={onBack} onPrev={onPrev} onNext={onNext} onSide={() => setSide(true)} />
        <div className="hd-scroll">
          <Thread messages={detail.messages} notes={detail.notes} ticket={ticket} nonEnglish={nonEnglish} onFlash={onFlash} />

          {done ? (
            <section className="hd-reply hd-closed">
              <Icon name="check" size={18} /><b>{ticket.status === 'sent' ? 'Answered' : ticket.status === 'spam' ? 'In spam' : 'Done'}</b>
              <button type="button" className="hd-btn" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/reopen', {}, 'Back in the inbox')}>Reopen</button>
            </section>
          ) : (
            <section className="hd-reply" aria-label="Reply">
              <header>
                <b title={draftSourceLabel(detail.draft)}>Reply</b>
                {canUndo ? <button type="button" className="hd-ghost" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/undo-revision', {}, 'Undone')}><Icon name="return" size={13} />Undo change</button> : null}
              </header>
              {pending ? (
                <div className="hd-writing">
                  <span className="sx-dots" aria-hidden="true"><i /><i /><i /></span><span>{writer} is writing</span>
                  <button type="button" className="hd-btn" onClick={() => { setBody(''); setWritingOwn(true); setTimeout(() => textRef.current?.focus(), 0); }}>Write it myself</button>
                </div>
              ) : (
                <textarea ref={textRef} className="hd-editor" value={body} rows={3} spellCheck aria-label="Your reply"
                  placeholder={`Hi ${String(ticket.customer_name || '').split(' ')[0] || 'there'},`} onChange={(event) => setBody(event.target.value)} />
              )}
              {nonEnglish && detail.draft?.draft_translation_en && !pending ? (
                <details className="hd-translate"><summary><Icon name="globe" size={13} />In English{edited ? ' (before your edits)' : ''}</summary><pre>{detail.draft.draft_translation_en}</pre></details>
              ) : null}
              {detail.draft_failed ? <p className="hd-note"><i /><span>{detail.draft_failed}</span><button type="button" className="hd-ghost" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/redraft', {}, 'New reply')}>Retry</button></p> : null}
              {!pending && !detail.draft && !detail.draft_failed && !body.trim() ? <button type="button" className="hd-btn hd-write" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/redraft', {}, 'Written')}><Icon name="sparkle" size={14} />Write it for me</button> : null}
              {!pending && detail.draft ? (
                <form className="hd-ask" onSubmit={(event) => { event.preventDefault(); revise(); }}
                  onFocus={() => setAsking(true)} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setAsking(false); }}>
                  <label><Icon name="sparkle" size={14} />
                    <input ref={reviseRef} type="text" value={instruction} maxLength={500} placeholder="Change it…" aria-label="Tell the desk how to change the reply" onChange={(event) => setInstruction(event.target.value)} />
                    {instruction.trim() ? <button type="submit" className="hd-ghost" disabled={busy}>Change</button> : null}
                  </label>
                  {asking && !instruction.trim() ? <div className="hd-chips">{quickRevisions(detail).map((chip) => <button type="button" key={chip} className="hd-chip" disabled={busy} onClick={() => revise(chip)}>{chip}</button>)}</div> : null}
                </form>
              ) : null}
            </section>
          )}
        </div>

        {done ? null : (
          <footer className="hd-bar">
            {unresolved.length ? <p className="hd-note"><i /><span>Fill in {unresolved.join(' ')}</span></p> : null}
            {note && !pending ? <p className={`hd-note ${['dispute', 'legal', 'fraud'].includes(ticket.risk) ? 'hd-note-red' : ''}`} role="note"><i /><span>{note}{needsManager ? '. A manager sends this one' : ''}</span></p> : null}
            {panel === 'snooze' || panel === 'later' ? (
              <div className="hd-tray" role="group" aria-label={panel === 'snooze' ? 'Snooze until' : 'Send later'}>
                {times.map(([label, iso]) => <button type="button" key={label} className="hd-chip" disabled={busy} onClick={() => pickTime(panel, iso)}>{label}</button>)}
                <input type="datetime-local" className="hd-input" value={custom} aria-label="Pick a time" onChange={(event) => setCustom(event.target.value)} />
                {custom ? <button type="button" className="hd-btn" disabled={busy} onClick={() => pickTime(panel, localInputToIso(custom))}>Set</button> : null}
              </div>
            ) : null}
            {panel === 'macros' ? <div className="hd-tray">{macros.map((m) => <button type="button" key={m.id} className="hd-chip" title={m.rendered} onClick={() => { setBody(`${body.trim()}\n\n${m.rendered || m.body}`.trim()); setPanel(null); }}>{m.title}</button>)}</div> : null}
            {panel === 'escalate' ? (
              <form className="hd-tray" onSubmit={(event) => { event.preventDefault(); if (reason.trim()) { onPost('/api/cs/tickets/:id/escalate-manager', { reason: reason.trim() }, 'Manager asked'); setReason(''); setPanel(null); } }}>
                <input type="text" className="hd-input hd-grow" autoFocus maxLength={300} value={reason} placeholder="What do you need?" aria-label="Question for the manager" onChange={(event) => setReason(event.target.value)} />
                <button type="submit" className="hd-btn" disabled={busy || !reason.trim()}>Ask</button>
              </form>
            ) : null}
            <div className="hd-actions">
              <details className="sx-menu sx-menu-up hd-menu">
                <summary className="hd-ic" aria-label="More" title="More"><Icon name="more" size={18} /></summary>
                <div className="sx-menu-list" onClick={(event) => { if (event.target.closest('button,a')) event.currentTarget.parentElement.open = false; }}>
                  {!held ? <button type="button" onClick={() => toggle('later')}>Send later</button> : null}
                  {macros.length ? <button type="button" onClick={() => toggle('macros')}>Add a snippet</button> : null}
                  <button type="button" onClick={() => onPost('/api/cs/tickets/:id/queue-claude', { instruction: '' }, 'Claude is writing a new one')}>New reply by Claude</button>
                  <button type="button" onClick={() => onPost('/api/cs/tickets/:id/redraft', {}, 'New reply')}>New reply now</button>
                  <button type="button" onClick={() => toggle('escalate')}>Ask the manager</button>
                  {ticket.needs_manager || ticket.manager_escalated || ticket.status === 'escalated' ? <button type="button" disabled={!canManage} onClick={() => onPost('/api/cs/tickets/:id/resolve-manager', {}, 'Manager check done')}>Manager check done</button> : null}
                  {siblings.filter((s) => s.store_slug !== ticket.store_slug).map((s) => <button type="button" key={s.store_slug} onClick={() => onPost('/api/cs/tickets/:id/move', { store_slug: s.store_slug }, `Moved to ${s.display_name}`)}>Move to {s.display_name}</button>)}
                  {agents.map((a) => <button type="button" key={a.id} onClick={() => onPost('/api/cs/tickets/:id/assign', { agent_id: a.id }, `Given to ${a.name}`)}>Give to {a.name}</button>)}
                  <button type="button" className="sx-danger" onClick={onSpam}>Spam</button>
                </div>
              </details>
              <button type="button" className={`hd-ic ${panel === 'snooze' ? 'hd-ic-on' : ''}`} disabled={busy} onClick={() => toggle('snooze')} aria-label="Snooze" title="Snooze"><Icon name="clock" size={18} /></button>
              <button type="button" className="hd-btn hd-done" disabled={busy} onClick={onDone} title="No reply needed (d)"><Icon name="check" size={16} />Done</button>
              <button type="button" className={`hd-send ${note ? 'hd-send-risk' : ''} ${armed ? 'hd-send-armed' : ''}`} disabled={!canSend} title={mock ? 'Sample mode: nothing is emailed (⌘↵)' : 'Send and open the next one (⌘↵)'} onClick={() => doSend()}>
                <Icon name="send" size={16} />{needsManager ? 'Manager sends' : 'Send'}
              </button>
            </div>
          </footer>
        )}
      </div>

      {size !== 'wide' ? <div className={`hd-scrim ${side ? 'hd-show' : ''}`} onClick={() => setSide(false)} aria-hidden="true" /> : null}
      <div role="complementary" className={`hd-side ${side ? 'hd-show' : ''}`} inert={size !== 'wide' && !side} aria-label="Order and supplier">
        {size !== 'wide' ? <button type="button" className="hd-grab" onClick={() => setSide(false)} aria-label="Close"><i /></button> : null}
        <Side detail={detail} order={order} context={context} ticket={ticket} currency={currency} busy={busy} onPost={onPost} onRefresh={onReloadContext} onOpen={onOpen} />
      </div>
    </div>
  );
}
