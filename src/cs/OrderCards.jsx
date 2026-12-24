import { useState } from 'react';
import { daysSince, day, Icon, money, Thumb } from './ui.jsx';

// The order, as Shopify has it right now: products with photos, status, money, how we found it.

const MATCHED = {
  email: 'Found by their email (no order # in the message)',
  tracking: 'Found by the tracking number they sent',
  order_number: null,
  manual: 'Linked by hand',
};

function lookupHint(error) {
  const text = String(error || '');
  if (/protected customer data|customer data/i.test(text)) return 'Shopify hides customer data from this app. Fix: Shopify admin → Apps → Develop apps → this app → API access → Protected customer data → allow name, email, address.';
  if (/read_orders|read_all_orders|access denied|scope/i.test(text)) return 'The Shopify app is missing order access. Add read_orders and read_all_orders scopes, then reinstall.';
  if (/token|401|unauthor/i.test(text)) return 'The Shopify token is missing or expired. Reconnect the store in Store Settings.';
  return '';
}

export function OrderCard({ order, context, ticket, currency, busy, onPost, onRefresh }) {
  const [lookup, setLookup] = useState('');
  const error = context?.lookup_error || context?.error || ticket?.facts?.lookup_error || '';
  const warnings = [...new Set([...(context?.lookup_warnings || []), ...(order?.lookup_warnings || [])])];
  if (!order) {
    const hint = lookupHint(error);
    return (
      <section className="sx-block sx-order">
        <div className="sx-block-head"><h3><Icon name="box" size={14} /> Order</h3></div>
        {!context ? <p className="sx-dim">Looking it up in Shopify…</p> : (
          <p className="sx-dim">
            {error ? <>Shopify lookup failed: {error}</> : ticket?.order_number ? <>No order {ticket.order_number} in this store, and none for {ticket.customer_email}.</> : <>No order for {ticket?.customer_email || 'this email'}. They may have used another email.</>}
          </p>
        )}
        {hint ? <p className="sx-fix"><Icon name="alert" size={13} />{hint}</p> : null}
        <form className="sx-ask sx-ask-small" onSubmit={(event) => {
          event.preventDefault();
          const value = lookup.trim();
          if (!value) return;
          onPost('/api/cs/tickets/:id/find-order', value.includes('@') ? { email: value } : { order_number: value }, null).then((r) => {
            if (r && !r.found) setLookup('');
            if (r?.found) onRefresh();
          });
        }}>
          <Icon name="search" size={14} />
          <input type="text" value={lookup} placeholder="Order # or another email" aria-label="Find order" onChange={(event) => setLookup(event.target.value)} />
          <button type="submit" className="sx-btn" disabled={busy || !lookup.trim()}>Find</button>
        </form>
      </section>
    );
  }
  const refunded = context?.refunded_total || (order.refunds || []).reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
  const addr = order.shipping_address;
  const matched = MATCHED[order.matched_by];
  const items = order.line_items || [];
  return (
    <section className="sx-block sx-order">
      <div className="sx-block-head">
        <h3><Icon name="box" size={14} /> {context?.admin_url ? <a href={context.admin_url} target="_blank" rel="noreferrer" title="Open in Shopify">{order.order_number} <Icon name="external" size={11} /></a> : order.order_number}</h3>
        <b className="sx-amount">{money(order.paid_total, currency)}</b>
      </div>
      {matched ? <p className="sx-match"><Icon name="check" size={12} />{matched}</p> : null}
      <div className="sx-pills">
        {order.cancelled_at ? <span className="sx-pill sx-pill-bad">Cancelled</span> : null}
        <span className={`sx-pill ${order.financial_status === 'paid' ? 'sx-pill-ok' : /refund/.test(order.financial_status || '') ? 'sx-pill-warn' : ''}`}>{String(order.financial_status || 'unknown').replace(/_/g, ' ')}</span>
        <span className={`sx-pill ${order.fulfillment_status === 'fulfilled' ? 'sx-pill-ok' : 'sx-pill-warn'}`}>{order.delivered_at ? 'delivered' : String(order.fulfillment_status || 'unfulfilled').replace(/_/g, ' ')}</span>
        {order.has_open_dispute ? <span className="sx-pill sx-pill-bad">Chargeback open</span> : null}
        {refunded ? <span className="sx-pill sx-pill-warn">Refunded {money(refunded, currency)}</span> : null}
      </div>
      {items.length ? (
        <ul className="sx-products">
          {items.map((item, index) => (
            // eslint-disable-next-line react/no-array-index-key
            <li key={`${item.title}-${index}`} className={item.refunded ? 'sx-product-refunded' : ''}>
              <Thumb src={item.image} alt={item.title} size={44} />
              <span className="sx-product-main">
                <b>{item.title}</b>
                <span>{[item.variant, item.qty > 1 ? `× ${item.qty}` : null].filter(Boolean).join(' · ') || (item.qty ? `× ${item.qty}` : '')}{item.refunded ? ' · refunded' : ''}</span>
              </span>
              {item.price ? <em>{money(item.price, currency)}</em> : null}
            </li>
          ))}
        </ul>
      ) : <p className="sx-dim">Shopify returned no products for this order.</p>}
      <p className="sx-dim">
        Ordered {day(order.created_at)}{daysSince(order.created_at) !== null ? ` (${daysSince(order.created_at)}d ago)` : ''}
        {addr ? ` · ships to ${[addr.city, addr.province, addr.country].filter(Boolean).join(', ')}` : ''}
      </p>
      {warnings.length ? <p className="sx-fix"><Icon name="alert" size={13} />{warnings.map((w) => lookupHint(w) || w).join(' ')}</p> : null}
      <p className="sx-dim sx-small">{ticket.customer_email}{order.customer_orders_count > 1 ? ` · ${order.customer_orders_count} orders in total` : ''} · <button type="button" className="sx-link" onClick={onRefresh}>Refresh</button></p>
    </section>
  );
}

const TRACK_LABEL = {
  label_printed: 'Label created', label_purchased: 'Label created', confirmed: 'Confirmed', in_transit: 'In transit', out_for_delivery: 'Out for delivery',
  attempted_delivery: 'Delivery attempted', ready_for_pickup: 'Ready for pickup', picked_up: 'Picked up', delivered: 'Delivered', failure: 'Problem', carrier_picked_up: 'With carrier',
  fulfilled: 'Shipped', submitted: 'Shipped', not_delivered: 'Not delivered', success: 'Shipped',
};

function trackUrl(t) {
  if (!t?.number) return '';
  return t.url || `https://t.17track.net/en#nums=${encodeURIComponent(t.number)}`;
}

export function TrackingCard({ order, store }) {
  const t = order?.tracking;
  if (!t?.number) {
    const age = daysSince(order?.created_at);
    const max = Number(store?.processing_days_max ?? 5);
    const shipped = order?.fulfillment_status === 'fulfilled';
    return (
      <section className="sx-block">
        <div className="sx-block-head"><h3><Icon name="truck" size={14} /> Tracking</h3><span className={`sx-pill ${age !== null && age > max ? 'sx-pill-bad' : 'sx-pill-warn'}`}>{shipped ? 'No number' : 'Not shipped'}</span></div>
        <p className="sx-dim">
          {shipped ? 'Marked shipped in Shopify, but with no tracking number. Ask the supplier for it.' : `Not shipped yet${age !== null ? ` · ordered ${age} day${age === 1 ? '' : 's'} ago` : ''}.`}
          {!shipped && age !== null && age > max ? ` Past the ${max}-day processing time: ask the supplier to ship.` : ''}
        </p>
      </section>
    );
  }
  const status = order.delivered_at ? 'delivered' : t.status || (t.in_transit_at ? 'in_transit' : 'fulfilled');
  const shippedDays = daysSince(t.shipped_at);
  const tone = status === 'delivered' ? 'ok' : ['failure', 'attempted_delivery', 'not_delivered'].includes(status) || (shippedDays !== null && shippedDays > 21) ? 'bad' : 'warn';
  const live = (t.events || []).length > 0 || ['in_transit', 'out_for_delivery', 'delivered', 'attempted_delivery'].includes(status);
  return (
    <section className="sx-block">
      <div className="sx-block-head">
        <h3><Icon name="truck" size={14} /> Tracking</h3>
        <span className={`sx-pill sx-pill-${tone}`}>{TRACK_LABEL[status] || status.replace(/_/g, ' ')}</span>
      </div>
      <p className="sx-track-no">
        <a href={trackUrl(t)} target="_blank" rel="noreferrer">{t.number} <Icon name="external" size={11} /></a>
        {t.carrier ? <span className="sx-dim"> · {t.carrier}</span> : null}
      </p>
      <p className="sx-dim">
        {t.shipped_at ? `Shipped ${day(t.shipped_at)}${shippedDays !== null ? ` (${shippedDays} days ago)` : ''}` : ''}
        {order.delivered_at ? ` · delivered ${day(order.delivered_at)}` : t.eta ? ` · expected ${day(t.eta)}` : ''}
      </p>
      {t.events?.length ? (
        <ol className="sx-timeline">
          {t.events.slice(0, 5).map((e, index) => (
            // eslint-disable-next-line react/no-array-index-key
            <li key={index}><b>{TRACK_LABEL[e.status] || String(e.status || '').replace(/_/g, ' ')}</b><span>{[day(e.at), e.place].filter(Boolean).join(' · ')}</span>{e.message ? <small>{e.message}</small> : null}</li>
          ))}
        </ol>
      ) : null}
      {!live && !order.delivered_at ? <p className="sx-dim sx-small">Shopify can't follow {t.carrier || 'this carrier'} live. Click the number to see where it is.</p> : null}
      {order.trackings?.length > 1 ? <p className="sx-dim sx-small">{order.trackings.length} parcels: {order.trackings.map((x) => x.number).join(', ')}</p> : null}
    </section>
  );
}

export function HistoryCard({ history, current, currency }) {
  const rows = (history || []).filter((h) => (h.name || h.order_number) !== current);
  if (!rows.length) return null;
  return (
    <section className="sx-block">
      <div className="sx-block-head"><h3><Icon name="user" size={14} /> Their other orders</h3><span className="sx-meta">{rows.length}</span></div>
      <ul className="sx-history">
        {rows.slice(0, 4).map((h) => (
          <li key={h.name || h.order_number}>
            <Thumb src={h.image} alt="" size={32} />
            <span className="sx-product-main">
              <b>{h.name || h.order_number} · {money(h.total ?? h.paid_total, h.currency || currency)}</b>
              <span>{[day(h.createdAt || h.created_at), (h.items || []).slice(0, 2).join(', ')].filter(Boolean).join(' · ')}</span>
            </span>
            <em>{String(h.fulfillmentStatus || h.fulfillment_status || '').replace(/_/g, ' ')}</em>
          </li>
        ))}
      </ul>
    </section>
  );
}
