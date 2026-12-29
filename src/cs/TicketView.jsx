import { useEffect, useRef, useState } from 'react';
import { inDays, inHours, localInputToIso, tomorrowAt, whenLabel } from './time.js';
import { HistoryCard, OrderCard, TrackingCard } from './OrderCards.jsx';
import { Thread } from './Thread.jsx';
import { Copy, Icon, money, Thumb, timeAgoShort } from './ui.jsx';
import { CASE_BY_KEY, caseForIntent } from '../../server/cs/returnCases.js';

// v7 ticket: one reading column, the facts beside it.
//   Main = chargeback risk, what happened, the latest email (full thread one tap away),
//          then the reply (always editable) and Send, straight under the thread.
//   Side = Shopify order, tracking, refunds, WhatsApp to the supplier, their other orders.
// The Send bar never leaves the screen. Narrow screens stack main then side, Send sticks to the bottom.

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
const RISK_LEVEL = { low: 'Low', medium: 'Medium', high: 'High', filed: 'Filed' };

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

// One-tap changes that fit the case. Each protects margin by default.
function quickRevisions(detail) {
  const ticket = detail?.ticket || {};
  const store = detail?.store || {};
  const intent = ticket.intent || '';
  const chips = [];
  if (['RETURN_COM', 'SIZE', 'NAD', 'DEFECT', 'WRONG_ITEM', 'MISSING_ITEM', 'RETURN_LABEL'].includes(intent) && detail?.refund?.options?.length) chips.push(`Offer ${store.ladder_first_pct || 30}% to keep it`);
  if (['DEFECT', 'WRONG_ITEM', 'MISSING_ITEM', 'NAD', 'SIZE'].includes(intent)) chips.push('Ask for a photo');
  if (['WISMO', 'DELAY'].includes(intent)) chips.push(ticket.facts?.tracking?.number ? 'Add the tracking link' : 'Add THANKS15OFF for the wait');
  if (detail?.mood === 'angry' || detail?.mood === 'upset') chips.push('More sorry');
  chips.push('Shorter', 'Warmer', 'Firmer');
  return [...new Set(chips)].slice(0, 5);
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
  if (ticket.risk && ticket.risk !== 'none' && ticket.risk !== 'vip') parts.push(`${RISK_TEXT[ticket.risk] || ticket.risk.replace(/_/g, ' ')}: read it once more.`);
  if (!parts.length && ticket.status === 'qa_hold') parts.push(safety?.text || 'Picked for a quality check.');
  return parts.join(' ');
}

function shortDay(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function orderPills(order) {
  const refunded = (order.refunds || []).reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
  const pills = [];
  if (order.has_open_dispute) pills.push(['bad', 'Chargeback open']);
  if (order.cancelled_at) pills.push(['bad', 'Cancelled']);
  if (order.financial_status === 'refunded' || (refunded > 0 && refunded >= Number(order.paid_total) - 0.5)) pills.push(['bad', 'Refunded']);
  else if (refunded > 0) pills.push(['warn', `Refunded ${money(refunded, order.currency)}`]);
  if (!order.cancelled_at) {
    if (order.delivered_at) pills.push(['ok', `Delivered ${shortDay(order.delivered_at)}`]);
    else if (order.tracking?.number || order.fulfillment_status === 'fulfilled') pills.push(['info', `Shipped ${shortDay(order.tracking?.shipped_at)}`.trim()]);
    else pills.push(['warn', 'Not shipped']);
  }
  return pills;
}

function winLabel(win) {
  if (win.status === 'not_delivered') return 'Return window starts on delivery';
  if (win.status === 'open') return `Returns open · ${win.days_left}d left${win.estimated ? ' (est.)' : ''}`;
  return `Returns closed${win.delivered_on ? ` · delivered ${shortDay(win.delivered_on)}` : ''}${win.estimated ? ' (est.)' : ''}`;
}

// Chargeback risk: three segments, one word, the reasons in plain text.
function RiskMeter({ risk }) {
  if (!risk) return null;
  const filled = { low: 1, medium: 2, high: 3, filed: 3 }[risk.level] || 1;
  return (
    <div className={`dk-risk dk-risk-${risk.level}`} title={risk.reasons.join(' · ')}>
      <span className="dk-risk-label">Chargeback risk</span>
      <span className="dk-meter" aria-hidden="true">{[1, 2, 3].map((n) => <i key={n} className={n <= filled ? 'on' : ''} />)}</span>
      <b>{RISK_LEVEL[risk.level] || risk.level}</b>
      {risk.reasons.length ? <span className="dk-risk-why">{risk.reasons.slice(0, 3).join(' · ')}</span> : null}
    </div>
  );
}

// What happened, oldest first, one line each. Built in code from the thread and Shopify.
function Story({ story }) {
  if (!story?.length) return null;
  return (
    <ol className="dk-story" aria-label="What happened">
      {story.map((e, i) => (
        // eslint-disable-next-line react/no-array-index-key
        <li key={`${e.at}${i}`} className={`dk-ev dk-ev-${e.who} ${e.tone ? `dk-ev-${e.tone}` : ''}`}>
          <time>{e.date}</time>
          <span>{e.text}</span>
        </li>
      ))}
    </ol>
  );
}

function OrderStrip({ order, currency, context, returnWindow, orderCheck, open, onToggle }) {
  if (!order) {
    return (
      <button type="button" className="dk-order dk-order-none" onClick={onToggle} aria-expanded={open}>
        <Icon name="box" size={16} />
        <span>{context ? (context.error || context.order?.lookup_error ? 'Shopify lookup failed' : 'No order found yet') : 'Looking up the order…'}</span>
        <em>{open ? 'Hide' : 'Find it'}</em>
      </button>
    );
  }
  const items = order.line_items || [];
  const first = items[0];
  const tracking = order.tracking;
  const trackUrl = tracking?.number ? (tracking.url || `https://t.17track.net/en#nums=${encodeURIComponent(tracking.number)}`) : '';
  const win = returnWindow && returnWindow.status !== 'unknown' ? returnWindow : null;
  return (
    <div className="dk-order">
      <div className="dk-order-pics">
        {items.slice(0, 2).map((i, n) => <Thumb key={`${i.title}${n}`} src={i.image} alt={i.title} size={44} />)}
      </div>
      <div className="dk-order-main">
        <div className="dk-order-top">
          {context?.admin_url ? <a href={context.admin_url} target="_blank" rel="noreferrer" title="Open in Shopify"><b>{order.order_number}</b></a> : <b>{order.order_number}</b>}
          <span className="dk-num">{money(order.paid_total, currency)}</span>
          {orderPills(order).map(([tone, label]) => <span key={label} className={`sx-pill sx-pill-${tone}`}>{label}</span>)}
        </div>
        <span className="dk-order-item">{first ? `${first.qty > 1 ? `${first.qty}× ` : ''}${first.title}${first.variant ? ` · ${first.variant}` : ''}` : 'No items'}{items.length > 1 ? ` +${items.length - 1}` : ''}</span>
        <div className="dk-order-facts">
          {tracking?.number ? <a href={trackUrl} target="_blank" rel="noreferrer"><Icon name="truck" size={12} />{tracking.number}</a> : null}
          {win ? <span className={`dk-win-${win.status}`}>{winLabel(win)}</span> : null}
          {orderCheck ? <span className={`dk-check-${orderCheck.status}`}>Order check: {orderCheck.status_text}</span> : null}
        </div>
      </div>
      <button type="button" className="sx-btn sx-btn-quiet dk-order-more" onClick={onToggle} aria-expanded={open}>{open ? 'Less' : 'Details'}</button>
    </div>
  );
}

// Return window and the order check, under the Shopify block.
function OrderFacts({ returnWindow, orderCheck }) {
  const win = returnWindow && returnWindow.status !== 'unknown' ? returnWindow : null;
  if (!win && !orderCheck) return null;
  return (
    <p className="dk-order-facts dk-side-facts">
      {win ? <span className={`dk-win-${win.status}`}>{winLabel(win)}</span> : null}
      {orderCheck ? <span className={`dk-check-${orderCheck.status}`}>Order check: {orderCheck.status_text}</span> : null}
    </p>
  );
}

function RefundLadder({ detail, order, currency, busy, canManage, onPost }) {
  const [confirm, setConfirm] = useState(null);
  const openOffer = (detail.offers || []).find((o) => o.status === 'offered');
  if (!detail.refund?.options?.length) return detail.refund?.blocked && order ? <p className="dk-dim">Refunds: {detail.refund.blocked}</p> : null;
  return (
    <section className="sx-block dk-sect" aria-label="Refunds">
      <div className="sx-block-head"><h3><Icon name="money" size={14} /> Money back</h3><span className="sx-meta">partial first</span></div>
      <div className="dk-ladder">
        {detail.refund.options.map((o) => (
          <button type="button" key={`${o.kind}${o.pct}`} className={`dk-rung ${o.kind === 'partial' && o.step === 1 ? 'dk-rung-best' : ''}`}
            disabled={busy || o.done || (o.manager_only && !canManage)}
            title={o.done ? 'Already done' : o.manager_only && !canManage ? 'A manager does this one' : 'Refund in Shopify (asks first)'}
            onClick={() => setConfirm(o)}>
            <span>{o.done ? <Icon name="check" size={12} /> : null}{String(o.label || '').split(' · ')[0]}</span>
            {o.amount ? <b>{money(o.amount, o.currency || currency)}</b> : null}
          </button>
        ))}
      </div>
      {confirm ? (
        <div className="dk-confirm" role="alertdialog" aria-label="Confirm refund">
          <span>{confirm.kind === 'cancel' ? 'Cancel the order and refund' : 'Refund'} <b>{money(confirm.amount, confirm.currency || currency)}</b>{confirm.kind === 'partial' ? ` (${confirm.pct}%)` : ''} on {order?.order_number || 'this order'} in Shopify?</span>
          <div>
            <button type="button" className="sx-primary sx-primary-sm" disabled={busy} onClick={() => { const o = confirm; setConfirm(null); onPost('/api/cs/tickets/:id/refund', { kind: o.kind, pct: o.pct, amount: o.amount, confirm: true }, o.kind === 'cancel' ? 'Order cancelled' : 'Refunded'); }}>Yes, refund</button>
            <button type="button" className="sx-btn" onClick={() => setConfirm(null)}>Cancel</button>
          </div>
        </div>
      ) : null}
      {openOffer ? (
        <div className="dk-offer">
          <span>Offered {openOffer.pct}%. Did they say yes?</span>
          <button type="button" className="sx-btn" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/offer-outcome', { status: 'accepted' }, 'Marked accepted')}>Yes</button>
          <button type="button" className="sx-btn" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/offer-outcome', { status: 'declined' }, 'Marked declined')}>No</button>
        </div>
      ) : null}
    </section>
  );
}

// R116: return / damaged / wrong-item tickets open the returns helper, filled from this ticket.
function ReturnsLink({ ticket }) {
  const key = caseForIntent(ticket?.intent);
  if (!key || !ticket?.id) return null;
  const c = CASE_BY_KEY[key];
  return (
    <a className="dk-returns" href={`#returns/t/${ticket.id}`}>
      <Icon name="return" size={14} />
      <span><b>{c.group === 'supplier' ? 'Claim from the supplier' : 'Return options'}</b><small>{c.label} · {c.group === 'supplier' ? 'supplier pays' : 'you pay'}</small></span>
      <Icon name="next" size={12} />
    </a>
  );
}

function Supplier({ supplier, busy, onPost }) {
  if (!supplier) return null;
  return (
    <section className="sx-block dk-sect" aria-label="Supplier">
      <div className="sx-block-head"><h3><Icon name="phone" size={14} /> WhatsApp the supplier</h3><span className="sx-meta">{supplier.contact || ''}</span></div>
      <pre className="dk-code">{supplier.text}</pre>
      <div className="dk-btns">
        {supplier.whatsapp_url ? <a className="sx-btn" href={supplier.whatsapp_url} target="_blank" rel="noreferrer">Open WhatsApp</a> : null}
        <Copy text={supplier.text} />
        <button type="button" className="sx-btn" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/supplier', { sent: !supplier.sent_at }, null)}>{supplier.sent_at ? `Sent ${timeAgoShort(supplier.sent_at)} ago` : 'Mark sent'}</button>
        {supplier.sent_at ? <button type="button" className="sx-btn" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/supplier', { replied: !supplier.replied_at }, null)}>{supplier.replied_at ? 'Replied' : 'They replied'}</button> : null}
      </div>
    </section>
  );
}

// How to answer this kind of customer. Folds to one line; the choice is remembered.
function Guide({ guide }) {
  const [open, setOpen] = useState(() => { try { return window.localStorage.getItem('sx-guide') !== '0'; } catch { return true; } });
  if (!guide) return null;
  function toggle() {
    setOpen((v) => { try { window.localStorage.setItem('sx-guide', v ? '0' : '1'); } catch { /* private mode */ } return !v; });
  }
  return (
    <section className={`dk-guide dk-guide-${guide.tone}`} data-open={open ? '1' : '0'} aria-label="How to handle">
      <button type="button" className="dk-guide-head" onClick={toggle} aria-expanded={open}>
        <Icon name={guide.tone === 'red' ? 'shield' : guide.tone === 'green' ? 'check' : 'sparkle'} size={14} />
        <b>{guide.title}</b>
        <Icon name="next" size={12} />
      </button>
      {open ? <ul>{guide.tips.map((t) => <li key={t}>{t}</li>)}</ul> : null}
    </section>
  );
}

// Manual steps still open (auto steps tick themselves and stay out of the way).
function Todo({ steps, busy, onToggle }) {
  const open = (steps || []).filter((s) => !s.auto && s.key !== 'reply');
  if (!open.length) return null;
  return (
    <ul className="dk-todo" aria-label="Before you send">
      {open.map((s) => (
        <li key={s.key}>
          <label className={s.done ? 'dk-todo-done' : ''}>
            <input type="checkbox" checked={Boolean(s.done)} disabled={busy} onChange={(event) => onToggle(s.key, event.target.checked)} />
            <span>{s.label}</span>
          </label>
        </li>
      ))}
    </ul>
  );
}

export function TicketView({ detail, context, macros, busy, mock, onFlash, canManage, agents, siblings, position, total, editorRef, reviseRef, sendRef, onBack, onPrev, onNext, onDone, onSpam, onSend, onPost, onReloadContext, onAfterClose, onToggleStep, writer, storeCount = 1 }) {
  const [body, setBody] = useState('');
  const [writingOwn, setWritingOwn] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [panel, setPanel] = useState(null);
  const [reason, setReason] = useState('');
  const [custom, setCustom] = useState('');
  const [holdNote, setHoldNote] = useState('');
  const [armed, setArmed] = useState(false);
  const draftId = detail?.draft?.id;
  const textRef = useRef(null);
  const sideRef = useRef(null);
  const refundRef = useRef(null);
  const showSide = () => sideRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });

  useEffect(() => { setBody(detail?.draft?.body || ''); }, [draftId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setPanel(null); setHoldNote(''); setArmed(false); setWritingOwn(false); }, [detail?.ticket?.id]);
  editorRef.current = () => { textRef.current?.focus(); };

  const ticket = detail?.ticket;
  const store = detail?.store || {};
  const order = context?.order?.found ? context.order : (ticket?.facts?.found ? ticket.facts : null);
  const currency = order?.currency || store.currency;
  const safety = detail?.safety || { level: 'amber', text: '' };
  const held = ticket?.status === 'qa_hold';
  const pending = ticket?.draft_status === 'pending_claude' && !writingOwn;
  const draftBody = detail?.draft?.body || '';
  const edited = body.trim() !== '' && body !== draftBody;
  const unresolved = body.match(/\{\{\w+\}\}/g) || [];
  const done = ticket ? CLOSED.has(ticket.status) : false;
  const moneyAction = ticket ? MONEY.has(ticket.action_type) : false;
  const note = ticket ? (holdNote || riskNote(ticket, safety, currency, order?.order_number || ticket.order_number)) : '';
  const needsManager = !canManage && (held || moneyAction);
  const canSend = Boolean(ticket) && !done && !busy && body.trim() && !unresolved.length && !needsManager && !pending;

  async function doSend({ fromKeys = false } = {}) {
    if (!canSend) return;
    // Keyboard: a reply that moves money or carries a risk needs the shortcut twice.
    if (fromKeys && note && !armed) { setArmed(true); onFlash('Read the note above Send, then press ⌘↵ again'); return; }
    setArmed(false);
    const result = await onSend({ editedBody: edited ? body : undefined, confirmRisk: Boolean(note) && canManage });
    if (result?.status === 'qa_hold') setHoldNote(result.reason ? `Held for a check: ${result.reason}.` : 'Held for a manager check.');
  }
  sendRef.current = () => doSend({ fromKeys: true });

  if (!ticket) return <div className="dk-ticket dk-loading"><span className="sx-skel" /><span className="sx-skel" /><span className="sx-skel sx-skel-tall" /></div>;

  const nonEnglish = isNonEnglish(ticket, store.locale);
  const revisions = detail.revisions || [];
  const lastRevision = revisions[revisions.length - 1];
  const canUndo = lastRevision?.status === 'done' && lastRevision.to_draft_id === detail.draft?.id;
  const storeTz = store.timezone || 'America/Vancouver';
  const showTracking = Boolean(order) && (order.tracking?.number || order.fulfillment_status !== 'fulfilled');
  const queuedFor = ticket.claude_queued_at ? timeAgoShort(ticket.claude_queued_at) : '';
  // The desk's one-line next step, unless the guide already says the same (chargeback filed).
  const nextStep = safety.level !== 'green' && safety.text && safety.text !== 'Safe to send' && detail.risk?.level !== 'filed' ? safety.text : '';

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
      <div className="dk-sheet" role="group" aria-label={kind === 'snooze' ? 'Snooze until' : 'Send later'}>
        <b>{kind === 'snooze' ? 'Snooze until' : 'Send later'}</b>
        {presets.map(([label, iso]) => <button type="button" key={label} className="sx-btn" disabled={busy} onClick={() => pick(iso)}>{label}</button>)}
        <input type="datetime-local" value={custom} aria-label="Custom time" onChange={(event) => setCustom(event.target.value)} />
        <button type="button" className="sx-btn" disabled={busy || !custom} onClick={() => pick(localInputToIso(custom))}>Set</button>
        <button type="button" className="sx-icbtn" onClick={() => setPanel(null)} aria-label="Close"><Icon name="x" /></button>
      </div>
    );
  }

  const sendLabel = needsManager ? 'Manager sends' : note && canManage ? 'Confirm & send' : mock ? 'Send (sample)' : 'Send';
  const subjectLine = /^re:/i.test(ticket.subject || '') ? ticket.subject : `Re: ${ticket.subject || ''}`;

  return (
    <div className="dk-ticket">
      <header className="dk-head">
        <button type="button" className="sx-icbtn dk-back" onClick={onBack} aria-label="Back to inbox"><Icon name="back" /></button>
        <div className="dk-head-main">
          <h2>{ticket.intent_plain || 'Needs a read'}</h2>
          <p>
            <span className="dk-subject">{ticket.subject || '(no subject)'}</span>
            <span>{ticket.customer_email}</span>
            {storeCount > 1 ? <span>{store.display_name || ticket.store_slug}</span> : null}
          </p>
        </div>
        <span className={`dk-wait ${detail.wait?.late ? 'dk-late' : ''}`} title="Waiting for our reply">{detail.wait?.label || ''}</span>
        {position >= 0 ? (
          <span className="dk-pager">
            <button type="button" className="sx-icbtn" onClick={onPrev} aria-label="Previous (k)"><Icon name="prev" /></button>
            <em>{position + 1}/{total}</em>
            <button type="button" className="sx-icbtn" onClick={onNext} aria-label="Next (j)"><Icon name="next" /></button>
          </span>
        ) : null}
      </header>

      <div className="dk-cols">
        <div className="dk-main">
          <section className="dk-situation" aria-label="Situation">
            <RiskMeter risk={detail.risk} />
            {nextStep ? <p className={`dk-next dk-next-${safety.level}`}><Icon name={safety.level === 'red' ? 'shield' : 'alert'} size={13} />{nextStep}</p> : null}
            <Story story={detail.story} />
            <div className="dk-narrow">
              <OrderStrip order={order} currency={currency} context={context} returnWindow={detail.return_window} orderCheck={detail.order_check} open={false} onToggle={showSide} />
            </div>
          </section>
          <Thread messages={detail.messages} notes={detail.notes} ticket={ticket} nonEnglish={nonEnglish} onFlash={onFlash} />

        <div className="dk-work">
          {done ? (
            <div className="dk-closed">
              <Icon name="check" size={22} />
              <b>{ticket.status === 'sent' ? 'Answered' : ticket.status === 'spam' ? 'In spam' : 'Done'}</b>
              <button type="button" className="sx-btn" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/reopen', {}, 'Reopened')}>Reopen</button>
            </div>
          ) : (
            <>
              <Guide guide={detail.guide} />
              {detail.draft_failed ? (
                <p className="dk-alert"><Icon name="alert" size={13} /><span>{detail.draft_failed}</span><button type="button" className="sx-link" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/redraft', {}, 'New draft')}>Retry</button></p>
              ) : null}

              <div className="dk-compose">
                <div className="dk-compose-head">
                  <span title={`${store.display_name || ''} <${store.support_email || ''}>`}>{subjectLine}</span>
                  <em>{edited ? 'Edited' : draftSourceLabel(detail.draft)}{revisions.length ? ` · ${revisions.length} change${revisions.length === 1 ? '' : 's'}` : ''}</em>
                  {canUndo ? <button type="button" className="sx-link" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/undo-revision', {}, 'Undone')}>Undo</button> : null}
                  {macros.length ? <button type="button" className={`sx-link ${panel === 'macros' ? 'dk-on' : ''}`} onClick={() => setPanel(panel === 'macros' ? null : 'macros')}>Snippets</button> : null}
                </div>
                {pending ? (
                  <div className="dk-writing">
                    <span className="sx-dots"><i /><i /><i /></span>
                    <span>{writer || 'Claude'} is writing the reply{queuedFor ? ` · asked ${queuedFor} ago` : ''}</span>
                    <button type="button" className="sx-btn" onClick={() => { setBody(''); setWritingOwn(true); setTimeout(() => textRef.current?.focus(), 0); }}>Write it myself</button>
                  </div>
                ) : (
                  <textarea ref={textRef} className="dk-editor" value={body} spellCheck
                    placeholder={detail.draft ? '' : `Hi ${String(ticket.customer_name || '').split(' ')[0] || 'there'},`}
                    onChange={(event) => setBody(event.target.value)} aria-label="Reply" />
                )}
                {panel === 'macros' ? (
                  <div className="dk-chips">{macros.map((m) => <button type="button" key={m.id} className="dk-chip" title={m.rendered} onClick={() => { setBody(`${body.trim()}\n\n${m.rendered || m.body}`.trim()); setPanel(null); }}>{m.title}</button>)}</div>
                ) : null}
                {nonEnglish && detail.draft?.draft_translation_en && !pending ? (
                  <details className="dk-translate">
                    <summary><Icon name="globe" size={12} /> In English{edited ? ' (before your edits)' : ''}</summary>
                    <pre>{detail.draft.draft_translation_en}</pre>
                  </details>
                ) : null}
                {!pending && !detail.draft && !body.trim() ? <p className="dk-dim dk-pad">No draft yet. <button type="button" className="sx-link" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/redraft', {}, 'New draft')}>Write one</button> or type your own.</p> : null}
              </div>

              {!pending ? (
                <form className="dk-ask" onSubmit={(event) => { event.preventDefault(); revise(); }}>
                  <Icon name="sparkle" size={14} />
                  <input ref={reviseRef} type="text" value={instruction} maxLength={500} placeholder="Change it… (r)" aria-label="Change the reply" onChange={(event) => setInstruction(event.target.value)} />
                  {instruction.trim() ? <button type="submit" className="sx-btn" disabled={busy || !detail.draft}>Change</button> : null}
                </form>
              ) : null}
              {!pending && detail.draft ? (
                <div className="dk-chips">
                  {quickRevisions(detail).map((chip) => <button type="button" key={chip} className="dk-chip" disabled={busy} onClick={() => revise(chip)}>{chip}</button>)}
                </div>
              ) : null}

              <Todo steps={detail.steps} busy={busy} onToggle={onToggleStep} />
              {unresolved.length ? <p className="dk-alert"><Icon name="alert" size={13} />Fill in {[...new Set(unresolved)].join(' ')} before sending.</p> : null}
              {note && !pending ? (
                <p className={`dk-note ${ticket.risk === 'dispute' || ticket.risk === 'legal' || ticket.risk === 'fraud' ? 'dk-note-red' : ''}`} role="note">
                  <Icon name={ticket.risk === 'dispute' ? 'shield' : 'money'} size={13} />
                  <span>{note}{needsManager ? ' A manager sends this one.' : canManage ? ' Send confirms it.' : ''}</span>
                </p>
              ) : null}

              {panel === 'snooze' || panel === 'later' ? timePanel(panel) : null}
              {panel === 'escalate' ? (
                <form className="dk-sheet" onSubmit={(event) => { event.preventDefault(); if (reason.trim()) { onPost('/api/cs/tickets/:id/escalate-manager', { reason: reason.trim() }, 'Sent to a manager'); setReason(''); setPanel(null); } }}>
                  <b>Ask a manager</b>
                  <input type="text" autoFocus maxLength={300} value={reason} placeholder="What do you need?" aria-label="Reason" onChange={(event) => setReason(event.target.value)} />
                  <button type="submit" className="sx-btn" disabled={busy || !reason.trim()}>Send</button>
                  <button type="button" className="sx-icbtn" onClick={() => setPanel(null)} aria-label="Close"><Icon name="x" /></button>
                </form>
              ) : null}

              <footer className="dk-bar">
                <button type="button" className={`dk-send ${note ? 'dk-send-risk' : ''} ${armed ? 'dk-send-armed' : ''}`} disabled={!canSend} title={needsManager ? 'Manager approval required' : 'Send and open the next one (⌘↵)'} onClick={() => doSend()}>
                  <Icon name="send" size={15} />{sendLabel}<kbd>⌘↵</kbd>
                </button>
                <button type="button" className="sx-btn" disabled={busy} onClick={onDone} title="Close without a reply, open the next one (d)"><Icon name="check" size={14} />Done</button>
                <button type="button" className={`sx-icbtn ${panel === 'snooze' ? 'sx-on' : ''}`} disabled={busy} onClick={() => setPanel(panel === 'snooze' ? null : 'snooze')} title="Snooze"><Icon name="clock" /></button>
                <details className="sx-menu sx-menu-up">
                  <summary className="sx-icbtn" title="More"><Icon name="more" /></summary>
                  <div className="sx-menu-list" onClick={(event) => { if (event.target.closest('button,a')) event.currentTarget.parentElement.open = false; }}>
                    {!held ? <button type="button" onClick={() => setPanel('later')}>Send later</button> : null}
                    <button type="button" onClick={() => (refundRef.current || sideRef.current)?.scrollIntoView({ behavior: 'smooth', block: 'center' })}>Refund or cancel…</button>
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
              </footer>
            </>
          )}
        </div>
        </div>

        <aside className="dk-side" ref={sideRef} aria-label="Order, tracking and supplier">
          <OrderCard order={order} context={context} ticket={ticket} currency={currency} busy={busy} onPost={onPost} onRefresh={onReloadContext} />
          <OrderFacts returnWindow={detail.return_window} orderCheck={detail.order_check} />
          {showTracking ? <TrackingCard order={order} store={store} /> : null}
          {!done ? <div ref={refundRef}><RefundLadder detail={detail} order={order} currency={currency} busy={busy} canManage={canManage} onPost={onPost} /></div> : null}
          <Supplier supplier={detail.supplier} busy={busy} onPost={onPost} />
          <ReturnsLink ticket={ticket} />
          <HistoryCard history={context?.history} current={order?.order_number} currency={currency} />
          {detail.other_open?.length ? <p className="dk-dim">Also open from them: {detail.other_open.map((o) => `#${o.id}`).join(', ')}</p> : null}
        </aside>
      </div>
    </div>
  );
}
