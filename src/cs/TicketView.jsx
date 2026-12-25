import { useEffect, useRef, useState } from 'react';
import { inDays, inHours, localInputToIso, tomorrowAt, whenLabel } from './time.js';
import { HistoryCard, OrderCard, TrackingCard } from './OrderCards.jsx';
import { Thread } from './Thread.jsx';
import { CategoryTag, Copy, Icon, money, Thumb, timeAgoShort } from './ui.jsx';

// One ticket, top to bottom in the order a person works it:
//   1. What they want + what to do (one line each), the order at a glance
//   2. Checklist (ticks itself from Shopify / the thread; tick the rest by hand)
//   3. The conversation (them left, us right; photos and the formatted email inline)
//   4. Your reply, with Send right under it
// Order, tracking, money and supplier sit in the right column (below on phones).

const CLOSED = new Set(['sent', 'closed', 'spam']);
const MONEY = new Set(['offer_partial_refund_30', 'offer_partial_refund_50', 'issue_refund', 'cancel_order']);
const RISK_TEXT = {
  dispute: 'Chargeback risk',
  fraud: 'They say they did not place this order: cancel + refund it in Shopify first',
  legal: 'Legal mention',
  abuse: 'Abusive message',
  low_confidence: 'The desk is unsure what they want',
  high_value: 'High-value order',
  repeat: 'Repeat complaint',
};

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

// One-tap revisions that fit the case. Each protects margin by default.
function quickRevisions(detail) {
  const ticket = detail?.ticket || {};
  const store = detail?.store || {};
  const intent = ticket.intent || '';
  const chips = [];
  if (['RETURN_COM', 'SIZE', 'NAD', 'DEFECT', 'WRONG_ITEM', 'MISSING_ITEM', 'RETURN_LABEL'].includes(intent) && detail?.refund?.options?.length) {
    chips.push(`Offer ${store.ladder_first_pct || 30}% to keep it`);
  }
  if (['DEFECT', 'WRONG_ITEM', 'MISSING_ITEM', 'NAD', 'SIZE'].includes(intent)) chips.push('Ask for a photo + size label');
  if (['WISMO', 'DELAY'].includes(intent)) chips.push(ticket.facts?.tracking?.number ? 'Add the tracking link' : 'Add THANKS15OFF for the wait');
  chips.push('Warmer', 'Shorter', 'Firmer');
  return chips.slice(0, 5);
}

// The one-line "what the money / risk is" note that sits right above Send.
function riskNote(ticket, safety, currency, orderNumber) {
  const parts = [];
  const action = ticket.action || {};
  if (MONEY.has(ticket.action_type) || action.amount) {
    const what = ticket.action_type === 'cancel_order' ? 'cancels the order and refunds' : ticket.action_type === 'issue_refund' ? 'promises a refund of' : 'offers';
    const amount = action.amount ? `${action.pct ? `${action.pct}% back = ` : ''}${money(action.amount, action.currency || currency)}` : 'money back';
    parts.push(`This reply ${what} ${amount}${orderNumber ? ` on ${orderNumber}` : ''}.`);
  }
  if (ticket.risk && ticket.risk !== 'none') parts.push(`${RISK_TEXT[ticket.risk] || ticket.risk.replace(/_/g, ' ')}: read it once more.`);
  if (!parts.length && ticket.status === 'qa_hold') parts.push(safety?.text || 'Picked for a quality check.');
  return parts.join(' ');
}

// v5: the top card. What they want, what to do, and the order at a glance (photos,
// status, tracking, return window) so nobody has to hunt for Shopify.
function orderStatus(order) {
  const refunded = (order.refunds || []).reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
  const pills = [];
  if (order.cancelled_at) pills.push(['bad', 'Cancelled']);
  if (order.financial_status === 'refunded' || (refunded > 0 && refunded >= Number(order.paid_total) - 0.5)) pills.push(['bad', 'Refunded']);
  else if (refunded > 0) pills.push(['warn', 'Part refunded']);
  else if (order.financial_status === 'paid') pills.push(['ok', 'Paid']);
  if (!order.cancelled_at) {
    if (order.delivered_at) pills.push(['ok', `Delivered ${shortDay(order.delivered_at)}`]);
    else if (order.tracking?.number) pills.push(['info', `Shipped ${shortDay(order.tracking.shipped_at)}`]);
    else pills.push(['warn', 'Not shipped']);
  }
  if (order.has_open_dispute) pills.push(['bad', 'Chargeback open']);
  return pills;
}
function shortDay(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function Brief({ ticket, safety, flags, order, currency, returnWindow, orderCheck, context }) {
  const items = order?.line_items || [];
  const first = items[0];
  const tracking = order?.tracking;
  const trackUrl = tracking?.number ? (tracking.url || `https://t.17track.net/en#nums=${encodeURIComponent(tracking.number)}`) : '';
  const win = returnWindow && returnWindow.status !== 'unknown' ? returnWindow : null;
  return (
    <section className={`sx-brief sx-brief-${safety.level}`} aria-label="What to do">
      <div className="sx-brief-want">
        <b>{ticket.intent_plain || 'Needs a read'}</b>
        <span className="sx-brief-do">
          <Icon name={safety.level === 'green' ? 'check' : safety.level === 'red' ? 'shield' : 'alert'} size={14} />
          {safety.text || 'Read the thread, then send.'}
        </span>
      </div>
      {order ? (
        <div className="sx-ostrip">
          <div className="sx-ostrip-pics">
            {items.slice(0, 3).map((i, n) => <Thumb key={`${i.title}${n}`} src={i.image} alt={i.title} size={items.length > 1 ? 40 : 52} />)}
          </div>
          <div className="sx-ostrip-main">
            <div className="sx-ostrip-top">
              {context?.admin_url ? <a href={context.admin_url} target="_blank" rel="noreferrer"><b>{order.order_number}</b></a> : <b>{order.order_number}</b>}
              <span className="sx-ostrip-total">{money(order.paid_total, currency)}</span>
              {orderStatus(order).map(([tone, label]) => <span key={label} className={`sx-pill sx-pill-${tone}`}>{label}</span>)}
            </div>
            <span className="sx-ostrip-item">
              {first ? `${first.qty > 1 ? `${first.qty}× ` : ''}${first.title}${first.variant ? ` · ${first.variant}` : ''}` : 'No items'}
              {items.length > 1 ? <em> +{items.length - 1} more</em> : null}
            </span>
            <div className="sx-ostrip-facts">
              {tracking?.number ? (
                <span><Icon name="truck" size={13} /><a href={trackUrl} target="_blank" rel="noreferrer">{tracking.number}</a>{tracking.carrier ? ` · ${tracking.carrier}` : ''}</span>
              ) : null}
              {win ? <span className={`sx-win sx-win-${win.status}`}><Icon name="calendar" size={13} />{winLabel(win)}</span> : null}
              {order.matched_by === 'email' || order.matched_by === 'tracking' ? <span className="sx-dim">Found by their {order.matched_by === 'email' ? 'email' : 'tracking number'}</span> : null}
            </div>
          </div>
        </div>
      ) : (
        <div className="sx-ostrip sx-ostrip-none">
          <Icon name="box" size={16} />
          <span>{context ? ((context.error || context.order?.lookup_error) ? `Shopify: ${context.error || context.order.lookup_error}` : 'No Shopify order found for this email yet. Find it in the Order card.') : 'Looking up the order in Shopify…'}</span>
        </div>
      )}
      {orderCheck ? (
        <div className={`sx-ocheck sx-ocheck-${orderCheck.status}`}>
          <Icon name="lock" size={14} />
          <span><b>Order check</b> ({orderCheck.risk_level} risk): {orderCheck.status_text}</span>
        </div>
      ) : null}
      {flags.length ? <div className="sx-flags">{flags.map((f) => <span key={f.key} className={`sx-flag ${f.manager ? 'sx-flag-mgr' : ''}`}>{f.label}</span>)}</div> : null}
    </section>
  );
}

function winLabel(win) {
  if (win.status === 'not_delivered') return 'Return window starts on delivery';
  if (win.status === 'open') return `Returns open · ${win.days_left} day${win.days_left === 1 ? '' : 's'} left${win.estimated ? ' (est.)' : ''}`;
  return `Returns closed · delivered ${shortDay(win.delivered_on)}${win.estimated ? ' (est.)' : ''}`;
}

function Checklist({ steps, busy, onToggle }) {
  if (!steps?.length) return null;
  const done = steps.filter((s) => s.done).length;
  return (
    <section className="sx-block sx-steps" aria-label="Checklist">
      <div className="sx-block-head">
        <h3><Icon name="list" size={14} /> Checklist</h3>
        <span className="sx-meta">{done} of {steps.length} done</span>
        <span className="sx-progress" aria-hidden="true"><i style={{ width: `${Math.round((done / steps.length) * 100)}%` }} /></span>
      </div>
      <ul>
        {steps.map((s) => {
          const locked = s.auto || s.key === 'reply';
          return (
            <li key={s.key}>
              <label className={`sx-step ${s.done ? 'sx-step-done' : ''} ${locked ? 'sx-step-auto' : ''}`} title={locked ? (s.done ? 'Ticked by the desk from Shopify / the thread' : 'Ticks itself when it happens') : 'Tick when done'}>
                <input type="checkbox" checked={Boolean(s.done)} disabled={busy || locked} onChange={(event) => onToggle(s.key, event.target.checked)} />
                <span className="sx-step-box" aria-hidden="true">{s.done ? <Icon name="check" size={12} /> : null}</span>
                <span className="sx-step-label">{s.label}</span>
                {locked && s.done ? <em>auto</em> : s.done && s.done_by ? <em>{s.done_by}</em> : null}
              </label>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

// The reply exactly as the customer sees it: an email card, signature in italics.
function EmailPreview({ body, store, ticket, onEdit }) {
  const lines = String(body || '').split('\n');
  const subject = /^re:/i.test(ticket.subject || '') ? ticket.subject : `Re: ${ticket.subject || ''}`;
  return (
    <div className="sx-email" onDoubleClick={onEdit} title="Double-click to edit">
      <div className="sx-email-head">
        <span><em>To</em>{ticket.customer_name ? `${ticket.customer_name} · ` : ''}{ticket.customer_email}</span>
        <span><em>From</em>{store.agent_name ? `${store.agent_name} · ` : ''}{store.display_name} &lt;{store.support_email}&gt;</span>
        <span><em>Subject</em>{subject}</span>
      </div>
      <div className="sx-email-body">
        {lines.map((line, index) => {
          const italic = line.trim().match(/^\*(.+)\*$/);
          // eslint-disable-next-line react/no-array-index-key
          return line.trim() ? <p key={index}>{italic ? <i>{italic[1]}</i> : line}</p> : <br key={index} />;
        })}
      </div>
    </div>
  );
}

export function TicketView({ detail, context, macros, busy, mock, onFlash, canManage, agents, siblings, hue, position, total, editorRef, reviseRef, sendRef, onBack, onPrev, onNext, onDone, onSpam, onSend, onPost, onReloadContext, onAfterClose, onToggleStep, writer }) {
  const [body, setBody] = useState('');
  const [editing, setEditing] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [confirmRefund, setConfirmRefund] = useState(null);
  const [panel, setPanel] = useState(null);
  const [reason, setReason] = useState('');
  const [custom, setCustom] = useState('');
  const [holdNote, setHoldNote] = useState('');
  const [armed, setArmed] = useState(false);
  const draftId = detail?.draft?.id;
  const textRef = useRef(null);

  useEffect(() => { setBody(detail?.draft?.body || ''); setEditing(false); }, [draftId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setConfirmRefund(null); setPanel(null); setHoldNote(''); setArmed(false); }, [detail?.ticket?.id]);
  useEffect(() => { if (editing) textRef.current?.focus(); }, [editing]);
  editorRef.current = () => setEditing(true);

  const ticket = detail?.ticket;
  const store = detail?.store || {};
  const order = context?.order?.found ? context.order : (ticket?.facts?.found ? ticket.facts : null);
  const currency = order?.currency || store.currency;
  const safety = detail?.safety || { level: 'amber', text: '' };
  const held = ticket?.status === 'qa_hold';
  const pending = ticket?.draft_status === 'pending_claude';
  const draftBody = detail?.draft?.body || '';
  const edited = body.trim() !== '' && body !== draftBody;
  const unresolved = body.match(/\{\{\w+\}\}/g) || [];
  const done = ticket ? CLOSED.has(ticket.status) : false;
  const moneyAction = ticket ? MONEY.has(ticket.action_type) : false;
  const note = ticket ? (holdNote || riskNote(ticket, safety, currency, order?.order_number || ticket.order_number)) : '';
  const needsManager = !canManage && (held || moneyAction);
  const writingOwn = pending && editing;
  const canSend = Boolean(ticket) && !done && !busy && body.trim() && !unresolved.length && !needsManager && (!pending || writingOwn);

  async function doSend({ fromKeys = false } = {}) {
    if (!canSend) return;
    // Keyboard: a reply that moves money or carries a risk needs the shortcut twice.
    if (fromKeys && note && !armed) { setArmed(true); onFlash('Check the note above Send, then press ⌘↵ again'); return; }
    setArmed(false);
    const result = await onSend({ editedBody: edited ? body : undefined, confirmRisk: Boolean(note) && canManage });
    if (result?.status === 'qa_hold') setHoldNote(result.reason ? `Held for a check: ${result.reason}.` : 'Held for a manager check.');
  }
  sendRef.current = () => doSend({ fromKeys: true });

  if (!ticket) return <div className="sx-ticket sx-loading"><span className="sx-skel" /><span className="sx-skel" /><span className="sx-skel sx-skel-tall" /></div>;

  const nonEnglish = isNonEnglish(ticket, store.locale);
  const revisions = detail.revisions || [];
  const lastRevision = revisions[revisions.length - 1];
  const canUndo = lastRevision?.status === 'done' && lastRevision.to_draft_id === detail.draft?.id;
  const openOffer = (detail.offers || []).find((o) => o.status === 'offered');
  const storeTz = store.timezone || 'America/Vancouver';
  const flags = (detail.flags || []).filter((f) => f.label !== safety.text);
  const showRefunds = !done && detail.refund?.options?.length;
  const showTracking = Boolean(order) && (order.tracking?.number || ['shipping', 'problem'].includes(ticket.category) || order.fulfillment_status !== 'fulfilled');
  const queuedFor = ticket.claude_queued_at ? timeAgoShort(ticket.claude_queued_at) : '';

  function revise(text) {
    const value = String(text || instruction).trim();
    if (!value) return;
    setInstruction('');
    onPost('/api/cs/tickets/:id/revise', { instruction: value, current_body: edited ? body : undefined }, null).then((out) => {
      if (out) onFlash(out.queued ? 'Rewriting…' : 'Rewritten');
    });
  }

  function timePanel(kind) {
    const presets = kind === 'snooze'
      ? [['4 hours', inHours(4)], ['Tomorrow 9:00', tomorrowAt(storeTz)], ['3 days', inDays(3)]]
      : [['In 1 hour', inHours(1)], ['Tomorrow 9:00', tomorrowAt(storeTz)]];
    const pick = (iso) => {
      if (!iso) return;
      setPanel(null);
      setCustom('');
      if (kind === 'snooze') onPost('/api/cs/tickets/:id/snooze', { until: iso }, `Snoozed · ${whenLabel(iso)}`, { reload: false }).then((r) => r && onAfterClose());
      else onPost('/api/cs/tickets/:id/schedule-send', { at: iso, ...(edited ? { edited_body: body } : {}) }, null).then((r) => {
        if (r?.scheduled) { onFlash(`Scheduled · ${whenLabel(iso)}`); onAfterClose(); } else if (r) onFlash('Held: a manager must check it first');
      });
    };
    return (
      <div className="sx-sheet" role="group" aria-label={kind === 'snooze' ? 'Snooze until' : 'Send later'}>
        <b>{kind === 'snooze' ? 'Snooze until' : 'Send later'}</b>
        {presets.map(([label, iso]) => <button type="button" key={label} className="sx-btn" disabled={busy} onClick={() => pick(iso)}>{label}</button>)}
        <input type="datetime-local" value={custom} aria-label="Custom time" onChange={(event) => setCustom(event.target.value)} />
        <button type="button" className="sx-btn" disabled={busy || !custom} onClick={() => pick(localInputToIso(custom))}>Set</button>
        <button type="button" className="sx-icbtn" onClick={() => setPanel(null)} aria-label="Close"><Icon name="x" /></button>
      </div>
    );
  }

  const sendLabel = needsManager ? 'Manager sends this' : note && canManage ? 'Confirm & send' : mock ? 'Send (sample)' : 'Send';

  return (
    <div className="sx-ticket">
      <header className="sx-thead">
        <button type="button" className="sx-icbtn sx-back" onClick={onBack} aria-label="Back to inbox"><Icon name="back" /></button>
        <div className="sx-thead-main">
          <h2>{ticket.subject || '(no subject)'}</h2>
          <p>
            <span className="sx-who"><Icon name="user" size={13} />{ticket.customer_name || ticket.customer_email}</span>
            {ticket.customer_name ? <span className="sx-meta">{ticket.customer_email}</span> : null}
            <span className="sx-store" style={{ '--hue': hue }}>{store.display_name || ticket.store_slug}</span>
            <CategoryTag category={ticket.category} />
          </p>
        </div>
        <div className="sx-thead-side">
          <span className={detail.wait?.late ? 'sx-late' : 'sx-meta'}><Icon name="clock" size={13} /> {detail.wait?.label || ticket.status}</span>
          {position >= 0 ? (
            <span className="sx-pager">
              <button type="button" className="sx-icbtn" onClick={onPrev} aria-label="Previous (k)"><Icon name="prev" /></button>
              <em>{position + 1}/{total}</em>
              <button type="button" className="sx-icbtn" onClick={onNext} aria-label="Next (j)"><Icon name="next" /></button>
            </span>
          ) : null}
        </div>
      </header>

      <div className="sx-body">
        <div className="sx-main">
          <Brief ticket={ticket} safety={safety} flags={flags} order={order} currency={currency} returnWindow={detail.return_window} orderCheck={detail.order_check} context={context} />
          {detail.draft_failed ? (
            <div className="sx-guide sx-guide-amber"><Icon name="alert" /><span>{detail.draft_failed}</span><button type="button" className="sx-btn" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/redraft', {}, 'New draft')}>Retry</button></div>
          ) : null}
          <Checklist steps={detail.steps} busy={busy} onToggle={onToggleStep} />
          <Thread messages={detail.messages} notes={detail.notes} ticket={ticket} nonEnglish={nonEnglish} onFlash={onFlash} />

          {!done ? (
            <section className="sx-block sx-reply" aria-label="Reply">
              <div className="sx-block-head">
                <h3><Icon name="send" size={14} /> Your reply</h3>
                <span className="sx-meta">
                  {edited ? 'Edited by you' : draftSourceLabel(detail.draft)}
                  {revisions.length ? ` · ${revisions.length} change${revisions.length === 1 ? '' : 's'}` : ''}
                </span>
                <div className="sx-block-tools">
                  {canUndo ? <button type="button" className="sx-btn sx-btn-quiet" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/undo-revision', {}, 'Undone')}>Undo</button> : null}
                  {macros.length ? <button type="button" className={`sx-btn sx-btn-quiet ${panel === 'macros' ? 'sx-on' : ''}`} onClick={() => setPanel(panel === 'macros' ? null : 'macros')}>Snippets</button> : null}
                  {!pending || writingOwn ? <button type="button" className={`sx-btn sx-btn-quiet ${editing ? 'sx-on' : ''}`} onClick={() => setEditing((v) => !v)} title="Edit (e)"><Icon name="edit" size={13} />{editing ? 'Preview' : 'Edit'}</button> : null}
                </div>
              </div>

              {pending && !writingOwn ? (
                <div className="sx-writing">
                  <span className="sx-dots"><i /><i /><i /></span>
                  <span>{writer || 'Claude'} is writing this reply{queuedFor ? ` (asked ${queuedFor} ago)` : ''}. It appears here by itself.</span>
                  <button type="button" className="sx-btn" onClick={() => { setBody(''); setEditing(true); }}>Write it myself</button>
                </div>
              ) : null}
              {!pending && !detail.draft && !editing ? (
                <p className="sx-dim">No draft yet. <button type="button" className="sx-link" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/redraft', {}, 'New draft')}>Write one</button> or <button type="button" className="sx-link" onClick={() => setEditing(true)}>type your own</button>.</p>
              ) : null}

              {editing ? (
                <textarea ref={textRef} className="sx-editor" rows={Math.min(18, Math.max(8, body.split('\n').length + 1))} value={body} placeholder={`Hi ${String(ticket.customer_name || '').split(' ')[0] || 'there'},`} onChange={(event) => setBody(event.target.value)} aria-label="Reply text" />
              ) : !pending && detail.draft ? (
                <EmailPreview body={body} store={store} ticket={ticket} onEdit={() => setEditing(true)} />
              ) : null}

              {nonEnglish && detail.draft?.draft_translation_en && !pending ? (
                <details className="sx-translate">
                  <summary><Icon name="globe" size={13} /> Read it in English{edited ? ' (before your edits)' : ''}</summary>
                  <pre>{detail.draft.draft_translation_en}</pre>
                </details>
              ) : null}
              {unresolved.length ? <p className="sx-warn">Fill in {[...new Set(unresolved)].join(' ')} before sending.</p> : null}

              {panel === 'macros' ? (
                <div className="sx-chips">{macros.map((m) => <button type="button" key={m.id} className="sx-chip" title={m.rendered} onClick={() => { setBody(`${body.trim()}\n\n${m.rendered || m.body}`.trim()); setEditing(true); setPanel(null); }}>{m.title}</button>)}</div>
              ) : null}

              {!pending ? (
                <>
                  <form className="sx-ask" onSubmit={(event) => { event.preventDefault(); revise(); }}>
                    <Icon name="sparkle" />
                    <input ref={reviseRef} type="text" value={instruction} maxLength={500} placeholder="Change it… e.g. say sorry and offer 30%" aria-label="Change the reply" onChange={(event) => setInstruction(event.target.value)} />
                    <button type="submit" className="sx-btn" disabled={busy || !instruction.trim() || !detail.draft}>Change</button>
                  </form>
                  <div className="sx-chips">
                    {quickRevisions(detail).map((chip) => <button type="button" key={chip} className="sx-chip" disabled={busy || !detail.draft} onClick={() => revise(chip)}>{chip}</button>)}
                  </div>
                </>
              ) : null}

              {panel === 'snooze' || panel === 'later' ? timePanel(panel) : null}
              {panel === 'escalate' ? (
                <form className="sx-sheet" onSubmit={(event) => { event.preventDefault(); if (reason.trim()) { onPost('/api/cs/tickets/:id/escalate-manager', { reason: reason.trim() }, 'Sent to manager'); setReason(''); setPanel(null); } }}>
                  <b>Ask a manager</b>
                  <input type="text" autoFocus maxLength={300} value={reason} placeholder="What do you need help with?" aria-label="Reason" onChange={(event) => setReason(event.target.value)} />
                  <button type="submit" className="sx-btn" disabled={busy || !reason.trim()}>Send</button>
                  <button type="button" className="sx-icbtn" onClick={() => setPanel(null)} aria-label="Close"><Icon name="x" /></button>
                </form>
              ) : null}

              {note && !pending ? (
                <p className={`sx-risk ${ticket.risk === 'dispute' || ticket.risk === 'legal' ? 'sx-risk-red' : ''}`} role="note">
                  <Icon name={ticket.risk === 'dispute' ? 'shield' : 'money'} size={14} />
                  <span>{note}{needsManager ? ' A manager sends this one.' : canManage ? ' Send confirms it.' : ''}</span>
                </p>
              ) : null}

              <div className="sx-actions">
                <button type="button" className={`sx-primary sx-send ${note ? 'sx-send-risk' : ''} ${armed ? 'sx-send-armed' : ''}`} disabled={!canSend} title={needsManager ? 'Manager approval required' : 'Send (⌘/Ctrl + Enter)'} onClick={() => doSend()}>
                  <Icon name="send" /> {sendLabel}
                </button>
                <button type="button" className="sx-btn" disabled={busy} onClick={onDone} title="Close without a reply, open the next ticket (d)"><Icon name="check" /> Done, no reply</button>
                <button type="button" className="sx-btn sx-btn-quiet" disabled={busy} onClick={() => setPanel(panel === 'snooze' ? null : 'snooze')}><Icon name="clock" size={14} /> Snooze</button>
                <details className="sx-menu sx-menu-up">
                  <summary className="sx-icbtn" title="More actions"><Icon name="more" /></summary>
                  <div className="sx-menu-list" onClick={(event) => { if (event.target.closest('button,a')) event.currentTarget.parentElement.open = false; }}>
                    {!held && !done ? <button type="button" onClick={() => setPanel('later')}>Send later</button> : null}
                    <button type="button" onClick={() => setPanel('escalate')}>Ask a manager</button>
                    {ticket.needs_manager || ticket.manager_escalated || ticket.status === 'escalated' ? <button type="button" disabled={!canManage} onClick={() => onPost('/api/cs/tickets/:id/resolve-manager', {}, 'Manager review done')}>Manager review done</button> : null}
                    <button type="button" onClick={() => onPost('/api/cs/tickets/:id/queue-claude', { instruction: '' }, 'Asked Claude for a new draft')}>New draft by Claude</button>
                    <button type="button" onClick={() => onPost('/api/cs/tickets/:id/redraft', {}, 'New draft')}>New draft now (API)</button>
                    {siblings.length > 1 ? siblings.filter((s) => s.store_slug !== ticket.store_slug).map((s) => (
                      <button type="button" key={s.store_slug} onClick={() => onPost('/api/cs/tickets/:id/move', { store_slug: s.store_slug }, `Moved to ${s.display_name}`)}>Move to {s.display_name}</button>
                    )) : null}
                    {agents.map((a) => <button type="button" key={a.id} onClick={() => onPost('/api/cs/tickets/:id/assign', { agent_id: a.id }, `Assigned to ${a.name}`)}>Assign to {a.name}</button>)}
                    {detail.gmail_url ? <a href={detail.gmail_url} target="_blank" rel="noreferrer">Open in Gmail</a> : null}
                    <button type="button" className="sx-danger" onClick={onSpam}>Not a customer (spam)</button>
                  </div>
                </details>
                <span className="sx-keys">⌘↵ send · d done · j/k next</span>
              </div>
            </section>
          ) : (
            <div className="sx-guide sx-guide-green">
              <Icon name="check" />
              <span>This ticket is {ticket.status === 'sent' ? 'answered' : ticket.status === 'spam' ? 'in spam' : 'done'}.</span>
              <button type="button" className="sx-btn" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/reopen', {}, 'Reopened')}>Reopen</button>
            </div>
          )}
        </div>

        <div className="sx-side" role="complementary" aria-label="Order details">
          <OrderCard order={order} context={context} ticket={ticket} currency={currency} busy={busy} onPost={onPost} onRefresh={onReloadContext} />
          {showTracking ? <TrackingCard order={order} store={store} /> : null}
          {showRefunds ? (
            <section className="sx-block">
              <div className="sx-block-head"><h3><Icon name="money" size={14} /> Money</h3><span className="sx-meta">partial first</span></div>
              <div className="sx-ladder">
                {detail.refund.options.map((o) => (
                  <button
                    type="button"
                    key={`${o.kind}${o.pct}`}
                    className={`sx-rung ${o.kind === 'partial' && o.step === 1 ? 'sx-rung-best' : ''} ${o.done ? 'sx-rung-done' : ''}`}
                    disabled={busy || o.done || (o.manager_only && !canManage)}
                    title={o.done ? 'Already done' : o.manager_only && !canManage ? 'Manager approval required' : 'Refund in Shopify (asks to confirm)'}
                    onClick={() => setConfirmRefund(o)}
                  >
                    <span>{o.done ? <Icon name="check" size={13} /> : null}{String(o.label || '').split(' · ')[0]}</span>
                    {o.amount ? <b>{money(o.amount, o.currency || currency)}</b> : null}
                  </button>
                ))}
              </div>
              {confirmRefund ? (
                <div className="sx-confirm" role="alertdialog" aria-label="Confirm refund">
                  <span>{confirmRefund.kind === 'cancel' ? 'Cancel the order and refund' : 'Refund'} <b>{money(confirmRefund.amount, confirmRefund.currency || currency)}</b>{confirmRefund.kind === 'partial' ? ` (${confirmRefund.pct}%)` : ''} on {order?.order_number || 'this order'} in Shopify?</span>
                  <div>
                    <button type="button" className="sx-primary" disabled={busy} onClick={() => { const o = confirmRefund; setConfirmRefund(null); onPost('/api/cs/tickets/:id/refund', { kind: o.kind, pct: o.pct, amount: o.amount, confirm: true }, o.kind === 'cancel' ? 'Order cancelled' : 'Refunded'); }}>Yes, refund</button>
                    <button type="button" className="sx-btn" onClick={() => setConfirmRefund(null)}>Cancel</button>
                  </div>
                </div>
              ) : null}
              {openOffer ? (
                <div className="sx-offer">
                  <span>Offered {openOffer.pct}%. Did they accept?</span>
                  <button type="button" className="sx-btn" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/offer-outcome', { status: 'accepted' }, 'Marked accepted')}>Yes</button>
                  <button type="button" className="sx-btn" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/offer-outcome', { status: 'declined' }, 'Marked declined')}>No</button>
                </div>
              ) : null}
            </section>
          ) : null}
          {!done && detail.refund?.blocked && order ? <p className="sx-dim sx-side-note">Refunds: {detail.refund.blocked}</p> : null}

          {detail.supplier ? (
            <section className="sx-block">
              <div className="sx-block-head"><h3><Icon name="phone" size={14} /> Supplier</h3><span className="sx-meta">{detail.supplier.contact || 'WhatsApp'}</span></div>
              <pre className="sx-code">{detail.supplier.text}</pre>
              <div className="sx-row-btns">
                {detail.supplier.whatsapp_url ? <a className="sx-btn sx-btn-wa" href={detail.supplier.whatsapp_url} target="_blank" rel="noreferrer">Open WhatsApp</a> : null}
                <Copy text={detail.supplier.text} />
                <button type="button" className="sx-btn" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/supplier', { sent: !detail.supplier.sent_at }, null)}>{detail.supplier.sent_at ? `Sent ${timeAgoShort(detail.supplier.sent_at)} ago` : 'Mark sent'}</button>
                {detail.supplier.sent_at ? <button type="button" className="sx-btn" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/supplier', { replied: !detail.supplier.replied_at }, null)}>{detail.supplier.replied_at ? 'Replied' : 'They replied'}</button> : null}
              </div>
            </section>
          ) : null}

          <HistoryCard history={context?.history} current={order?.order_number} currency={currency} />

          {detail.other_open?.length ? (
            <section className="sx-block">
              <div className="sx-block-head"><h3><Icon name="inbox" size={14} /> Also open from them</h3></div>
              {detail.other_open.map((o) => <p key={o.id} className="sx-dim">#{o.id} · {String(o.subject || '').slice(0, 48)}</p>)}
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );
}
