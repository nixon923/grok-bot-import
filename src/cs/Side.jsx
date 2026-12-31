import { useState } from 'react';
import { CopyButton } from './SupplierBox.jsx';
import { day, daysSince, Icon, money, stamp, Thumb } from './ui.jsx';

// The right column: the order (status, parcel, refund), the supplier message, then a fold
// with everything you rarely need. Nothing here repeats what the email or the strip shows.

function lookupHint(error) {
  const text = String(error || '');
  if (/protected customer data|customer data/i.test(text)) return 'Shopify hides customer data from this app. In Shopify admin: Apps → Develop apps → this app → API access → Protected customer data → allow name, email, address.';
  if (/read_orders|read_all_orders|access denied|scope/i.test(text)) return 'The Shopify app cannot read orders. Add the read_orders and read_all_orders scopes, then reinstall it.';
  if (/token|401|unauthor/i.test(text)) return 'The Shopify connection expired. Reconnect the store in Store Settings.';
  return '';
}

const TRACK_LABEL = {
  label_printed: 'Label created', label_purchased: 'Label created', confirmed: 'Confirmed', in_transit: 'On the way', out_for_delivery: 'Out for delivery',
  attempted_delivery: 'Delivery attempted', ready_for_pickup: 'Ready for pickup', picked_up: 'Picked up', delivered: 'Delivered', failure: 'Delivery problem', carrier_picked_up: 'With the carrier',
  fulfilled: 'Shipped', submitted: 'Shipped', not_delivered: 'Not delivered', success: 'Shipped',
};
const trackUrl = (t) => (t?.number ? (t.url || `https://t.17track.net/en#nums=${encodeURIComponent(t.number)}`) : '');

// Ordered, shipped, delivered: three steps and one plain line.
export function parcelOf(order, store, now = Date.now()) {
  const t = order?.tracking;
  const age = Number.isFinite(Date.parse(order?.created_at || '')) ? Math.floor((now - Date.parse(order.created_at)) / 86400000) : null;
  const shippedDays = Number.isFinite(Date.parse(t?.shipped_at || '')) ? Math.floor((now - Date.parse(t.shipped_at)) / 86400000) : null;
  const shipped = Boolean(t?.number) || order?.fulfillment_status === 'fulfilled';
  if (order?.delivered_at) return { step: 3, tone: 'ok', title: 'Delivered', line: day(order.delivered_at) };
  if (!shipped) {
    const max = Number(store?.processing_days_max ?? 5);
    return { step: 1, tone: age !== null && age > max ? 'bad' : 'warn', title: 'Not shipped', line: age === null ? '' : age ? `Ordered ${age} day${age === 1 ? '' : 's'} ago` : 'Ordered today' };
  }
  const status = t?.status || (t?.in_transit_at ? 'in_transit' : 'fulfilled');
  const trouble = ['failure', 'attempted_delivery', 'not_delivered'].includes(status);
  return {
    step: 2,
    tone: trouble || (shippedDays !== null && shippedDays > 21) ? 'bad' : 'info',
    title: !trouble && shippedDays !== null && shippedDays > 21 ? 'Late' : TRACK_LABEL[status] || String(status).replace(/_/g, ' '),
    line: [shippedDays !== null ? `${shippedDays} day${shippedDays === 1 ? '' : 's'}` : '', t?.eta ? `due ${day(t.eta)}` : '', t?.number ? '' : 'no tracking number'].filter(Boolean).join(' · '),
  };
}

function Parcel({ order, store }) {
  const p = parcelOf(order, store);
  const t = order.tracking;
  const last = t?.events?.[0];
  return (
    <div className={`hd-parcel hd-tone-${p.tone}`}>
      <div className="hd-parcel-top"><b>{p.title}</b><span>{p.line}</span></div>
      <span className="hd-steps" aria-hidden="true">{[1, 2, 3].map((n) => <i key={n} className={n <= p.step ? 'on' : ''} />)}</span>
      {last && !order.delivered_at ? <p>{[last.message || TRACK_LABEL[last.status], last.place, day(last.at)].filter(Boolean).join(' · ')}</p> : null}
      {t?.number ? <a href={trackUrl(t)} target="_blank" rel="noreferrer">{t.number}<Icon name="external" size={11} /></a> : null}
    </div>
  );
}

// Manager only. Pick an amount, then confirm the exact sum. Shopify does the rest.
function Refund({ detail, order, currency, busy, onPost }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [confirm, setConfirm] = useState(null);
  const refund = detail.refund || {};
  if (!refund.can_refund) return null;
  if (!refund.options?.length) return refund.blocked && !/No order/.test(refund.blocked) ? <p className="hd-quiet">{refund.blocked}</p> : null;
  const cur = refund.currency || currency;
  const left = Math.max(0, Math.round(((refund.paid || 0) - (refund.refunded || 0)) * 100) / 100);
  const amount = Math.round(Number(String(typed).replace(',', '.')) * 100) / 100;
  const good = amount > 0 && amount <= left;
  function go() {
    const o = confirm;
    setConfirm(null);
    onPost('/api/cs/tickets/:id/refund', { kind: o.kind, pct: o.pct, amount: o.amount, confirm: true }, o.kind === 'cancel' ? 'Order cancelled and refunded' : `${money(o.amount, cur)} refunded`)
      .then((out) => { if (out) { setOpen(false); setTyped(''); } });
  }
  if (!open) return <button type="button" className="hd-btn hd-wide" onClick={() => setOpen(true)}><Icon name="money" size={15} />Refund</button>;
  if (confirm) {
    return (
      <div className="hd-refund hd-refund-confirm" role="alertdialog" aria-label="Confirm refund">
        <p>{confirm.kind === 'cancel' ? 'Cancel the order and refund' : 'Refund'} <b>{money(confirm.amount, cur)}</b> on {order.order_number}?</p>
        <div className="hd-pair">
          <button type="button" className="hd-btn" onClick={() => setConfirm(null)}>Back</button>
          <button type="button" className="hd-btn hd-btn-amber" disabled={busy} onClick={go}>Yes, refund</button>
        </div>
      </div>
    );
  }
  return (
    <div className="hd-refund" role="group" aria-label="Refund amount">
      <div className="hd-amounts">
        {refund.options.map((o) => (
          <button type="button" key={`${o.kind}${o.pct}`} className="hd-amount" disabled={busy || o.done} onClick={() => setConfirm(o)}>
            <span>{o.done ? 'Done' : o.kind === 'partial' ? `${o.pct}%` : o.kind === 'cancel' ? 'Cancel order' : 'Full'}</span><b>{money(o.amount, cur)}</b>
          </button>
        ))}
      </div>
      {refund.can_custom ? (
        <form className="hd-pair" onSubmit={(event) => { event.preventDefault(); if (good) setConfirm({ kind: 'custom', amount }); }}>
          <input type="text" inputMode="decimal" className="hd-input" value={typed} placeholder={`Other, up to ${money(left, cur)}`} aria-label="Other amount" onChange={(event) => setTyped(event.target.value)} />
          <button type="submit" className="hd-btn" disabled={busy || !good}>Next</button>
        </form>
      ) : null}
      <button type="button" className="hd-ghost" onClick={() => setOpen(false)}>Close</button>
    </div>
  );
}

function FindOrder({ context, ticket, currency, busy, onPost, onRefresh }) {
  const [lookup, setLookup] = useState('');
  const [found, setFound] = useState(null);
  const error = context?.lookup_error || context?.error || context?.order?.lookup_error || ticket?.facts?.lookup_error || '';
  const maybe = found?.suggestion || context?.order?.suggestion || ticket?.facts?.suggestion || null;
  function find(body) {
    setFound(null);
    onPost('/api/cs/tickets/:id/find-order', body, null).then((r) => {
      if (!r) return;
      if (r.found) { setLookup(''); onRefresh(); } else setFound({ none: true, suggestion: r.suggestion || null });
    });
  }
  function submit(event) {
    event.preventDefault();
    const value = lookup.trim();
    if (!value) return;
    if (value.includes('@')) find({ email: value });
    else if (/\d/.test(value)) find({ order_number: value });
    else find({ name: value });
  }
  if (!context) return <section className="hd-card"><p className="hd-quiet">Finding the order…</p></section>;
  return (
    <section className="hd-card" aria-label="Order">
      {maybe ? (
        <>
          <p className="hd-quiet">Same name. Their order?</p>
          <div className="hd-maybe">
            <Thumb src={maybe.image} alt="" size={44} />
            <span><b>{maybe.order_number} · {maybe.name}</b><small>{[money(maybe.total, maybe.currency || currency), day(maybe.created_at), maybe.items?.[0]].filter(Boolean).join(' · ')}</small></span>
          </div>
          <button type="button" className="hd-btn hd-wide" disabled={busy} onClick={() => find({ order_number: maybe.order_number })}><Icon name="check" size={15} />Yes, use this order</button>
        </>
      ) : <p className="hd-quiet">{error ? (lookupHint(error) || `Shopify did not answer: ${error}`) : found?.none ? 'Nothing found. The reply can ask them.' : 'No order found by number, email or name.'}</p>}
      <form className="hd-pair" onSubmit={submit}>
        <input type="search" className="hd-input" value={lookup} placeholder="Order #, email or name" aria-label="Find the order" onChange={(event) => setLookup(event.target.value)} />
        <button type="submit" className="hd-btn" disabled={busy || !lookup.trim()}>Find</button>
      </form>
    </section>
  );
}

function OrderPanel({ detail, order, context, ticket, currency, busy, onPost }) {
  const refunded = context?.refunded_total || (order.refunds || []).reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
  // The first product is in the strip. The rest here, then add-ons (shipping protection) as plain lines.
  const all = order.line_items || [];
  const items = [...all.filter((item) => !item.service).slice(1), ...all.filter((item) => item.service)];
  const offer = (detail.offers || []).find((o) => o.status === 'offered');
  const closed = ['sent', 'closed', 'spam'].includes(ticket.status);
  const state = order.has_open_dispute ? ['bad', 'Chargeback open'] : order.cancelled_at ? ['bad', 'Cancelled']
    : refunded > 0 ? ['warn', refunded >= Number(order.paid_total) - 0.5 ? 'Refunded' : `${money(refunded, currency)} refunded`]
      : order.financial_status && order.financial_status !== 'paid' ? ['warn', String(order.financial_status).replace(/_/g, ' ')] : null;
  return (
    <section className="hd-card" aria-label="Order">
      <header className="hd-order-head">
        {context?.admin_url ? <a href={context.admin_url} target="_blank" rel="noreferrer" title="Open in Shopify">{order.order_number}<Icon name="external" size={12} /></a> : <b>{order.order_number}</b>}
        {state ? <span className={`hd-state hd-tone-${state[0]}`}>{state[1]}</span> : null}
        <span className="hd-total">{money(order.paid_total, currency)}</span>
      </header>
      {items.length ? (
        <ul className="hd-items">
          {items.map((item, i) => (
            // eslint-disable-next-line react/no-array-index-key
            <li key={`${item.title}${i}`} className={item.service ? 'hd-addon' : ''}>{item.service ? null : <Thumb src={item.image} alt="" size={32} />}<span>{item.title}<small>{[item.variant, item.qty > 1 ? `× ${item.qty}` : ''].filter(Boolean).join(' · ')}</small></span></li>
          ))}
        </ul>
      ) : null}
      {order.cancelled_at ? null : <Parcel order={order} store={detail.store} />}
      {offer ? (
        <div className="hd-offer">
          <span>Did they accept {offer.pct}%?</span>
          <button type="button" className="hd-btn" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/offer-outcome', { status: 'accepted' }, 'Marked yes')}>Yes</button>
          <button type="button" className="hd-btn" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/offer-outcome', { status: 'declined' }, 'Marked no')}>No</button>
        </div>
      ) : null}
      {closed ? null : <Refund key={ticket.id} detail={detail} order={order} currency={currency} busy={busy} onPost={onPost} />}
    </section>
  );
}

// Green = message the supplier. It appears once we answered the customer and know what they want.
function WhatsApp({ supplier: given, busy, onPost }) {
  const [want, setWant] = useState('');
  if (!given) return null;
  const chosen = given.choices?.[want];
  const supplier = chosen ? { ...given, ...chosen, state: 'ready' } : given;
  if (supplier.state === 'not_covered') return <p className="hd-hint">The supplier does not cover this. Offer money back to keep it.</p>;
  if (supplier.state === 'wait' && supplier.sent_at) return <p className="hd-hint"><Icon name="check" size={14} />Supplier told {day(supplier.sent_at)}</p>;
  if (supplier.choices && !chosen) {
    return (
      <section className="hd-card hd-wa" aria-label="WhatsApp to the supplier">
        <header className="hd-wa-head"><Icon name="phone" size={15} /><b>WhatsApp</b></header>
        <p>What do they want?</p>
        <div className="hd-pair">
          <button type="button" className="hd-btn" onClick={() => setWant('replacement')}>Replacement</button>
          <button type="button" className="hd-btn" onClick={() => setWant('refund')}>Refund</button>
        </div>
      </section>
    );
  }
  if (supplier.state === 'wait') return <p className="hd-hint"><Icon name="phone" size={14} />Reply first. The supplier message comes once they say what they want.</p>;
  const sent = Boolean(supplier.sent_at);
  if (!supplier.text) return sent ? <p className="hd-hint"><Icon name="check" size={14} />Supplier told {day(supplier.sent_at)}</p> : null;
  return (
    <section className={`hd-card hd-wa ${sent ? 'hd-wa-sent' : ''}`} aria-label="WhatsApp to the supplier">
      <header className="hd-wa-head"><Icon name="phone" size={15} /><b>WhatsApp</b>{sent ? <span>Sent {day(supplier.sent_at)}</span> : null}</header>
      <pre>{supplier.text}</pre>
      <div className="hd-pair">
        <CopyButton text={supplier.text} className="hd-btn hd-btn-green" />
        {supplier.whatsapp_url ? <a className="hd-btn" href={supplier.whatsapp_url} target="_blank" rel="noreferrer">Open</a> : null}
        <button type="button" className="hd-btn" disabled={busy} onClick={() => onPost('/api/cs/tickets/:id/supplier', { sent: !sent }, sent ? 'Marked not sent' : 'Marked sent')}>{sent ? 'Not sent' : 'Sent'}</button>
      </div>
    </section>
  );
}

function winLabel(win) {
  if (win.status === 'not_delivered') return 'Starts on delivery';
  if (win.status === 'open') return `Open, ${win.days_left} days left`;
  return 'Closed';
}

function More({ detail, order, context, ticket, currency, onRefresh }) {
  const addr = order?.shipping_address;
  const history = (context?.history || []).filter((h) => (h.name || h.order_number) !== order?.order_number).slice(0, 5);
  const win = detail.return_window && detail.return_window.status !== 'unknown' ? detail.return_window : null;
  const warnings = [...new Set([...(context?.lookup_warnings || []), ...(order?.lookup_warnings || [])])];
  const age = daysSince(order?.created_at);
  const facts = [
    ['Email', ticket.customer_email],
    ['Subject', ticket.subject],
    ['Ordered', order?.created_at ? `${day(order.created_at)}${age ? `, ${age} days ago` : ''}` : ''],
    ['Ships to', addr ? [addr.city, addr.province, addr.country].filter(Boolean).join(', ') : ''],
    ['Returns', win ? winLabel(win) : ''],
    ['Order email', detail.order_check ? `${detail.order_check.status_text}${detail.order_check.sent_at ? ` (${day(detail.order_check.sent_at)})` : ''}` : ''],
    ['Refunds', (detail.refund?.history || []).filter((r) => r.status === 'done').map((r) => `${money(r.amount, r.currency || currency)} ${day(r.created_at)}`).join(', ')],
    ['Other parcels', order?.trackings?.length > 1 ? order.trackings.slice(1).map((x) => x.number).join(', ') : ''],
  ].filter(([, v]) => v);
  return (
    <details className="hd-card hd-more">
      <summary>More<Icon name="next" size={13} /></summary>
      <dl>{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
      {history.length ? (
        <>
          <h4>Other orders</h4>
          <ul className="hd-items">
            {history.map((h) => (
              <li key={h.name || h.order_number}><Thumb src={h.image} alt="" size={32} /><span>{h.name || h.order_number} · {money(h.total ?? h.paid_total, h.currency || currency)}<small>{[day(h.createdAt || h.created_at), (h.items || [])[0]].filter(Boolean).join(' · ')}</small></span></li>
            ))}
          </ul>
        </>
      ) : null}
      {warnings.length ? <p className="hd-quiet">{warnings.map((w) => lookupHint(w) || w).join(' ')}</p> : null}
      <div className="hd-more-foot">
        {order ? <button type="button" className="hd-ghost" onClick={onRefresh}><Icon name="refresh" size={13} />Refresh from Shopify</button> : null}
        {detail.order_check?.evidence ? <CopyButton text={detail.order_check.evidence} label="Copy proof for a dispute" className="hd-ghost" /> : null}
        {detail.gmail_url ? <a className="hd-ghost" href={detail.gmail_url} target="_blank" rel="noreferrer"><Icon name="external" size={13} />Open in Gmail</a> : null}
      </div>
    </details>
  );
}

export function Side({ detail, order, context, ticket, currency, busy, onPost, onRefresh, onOpen }) {
  return (
    <>
      {order
        ? <OrderPanel detail={detail} order={order} context={context} ticket={ticket} currency={currency} busy={busy} onPost={onPost} />
        : <FindOrder key={ticket.id} context={context} ticket={ticket} currency={currency} busy={busy} onPost={onPost} onRefresh={onRefresh} />}
      <WhatsApp key={`wa${ticket.id}`} supplier={detail.supplier} busy={busy} onPost={onPost} />
      {detail.other_open?.length ? (
        <section className="hd-card hd-also" aria-label="Also open from them">
          <h4>Also open from them</h4>
          {detail.other_open.map((o) => <button type="button" key={o.id} className="hd-ghost" onClick={() => onOpen(o.id)}><span>{o.title}</span><time>{stamp(o.last_inbound_at)}</time></button>)}
        </section>
      ) : null}
      <More key={`more${ticket.id}`} detail={detail} order={order} context={context} ticket={ticket} currency={currency} onRefresh={onRefresh} />
    </>
  );
}
