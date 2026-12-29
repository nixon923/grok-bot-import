import { useEffect, useMemo, useState } from 'react';
import { api } from '../api.js';
import { Icon, money } from './ui.jsx';
import {
  CASES, CASE_BY_KEY, EVIDENCE, GROUPS, evidenceRequest, moneyOptions, supplierMessage, supplierSetupMessage,
} from '../../server/cs/returnCases.js';
import './support.css';
import './returns.css';

// Returns & claims (R116). Four steps a new teammate can follow without training:
//   1 What happened?  2 Find the order  3 Get the proof  4 Send to the supplier
// Supplier's mistake -> a WhatsApp message with the proof (they reship or refund).
// Customer's choice  -> no supplier message; offer a discount to keep it (money card).
// Opens empty from the sidebar, or filled from a ticket at #returns/t/<ticketId>.
// Nothing is sent from here: Copy, or Open WhatsApp and press send yourself.

function readPref(key, fallback) {
  try { return window.localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}

function ticketFromHash() {
  const parts = String(window.location.hash || '').replace('#', '').split('/');
  return parts[0] === 'returns' && parts[1] === 't' && /^\d+$/.test(parts[2] || '') ? Number(parts[2]) : null;
}

function waLink(number, text) {
  const digits = String(number || '').replace(/\D/g, '');
  return digits.length >= 7 ? `https://wa.me/${digits}?text=${encodeURIComponent(text || '')}` : `https://wa.me/?text=${encodeURIComponent(text || '')}`;
}

function CopyBig({ text, label = 'Copy message', tone = 'wa' }) {
  const [done, setDone] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setDone(true);
      setTimeout(() => setDone(false), 1800);
    } catch { setDone(false); }
  }
  return (
    <button type="button" className={`rt-big rt-big-${tone}${done ? ' rt-done' : ''}`} onClick={copy} disabled={!text}>
      <Icon name={done ? 'check' : 'file'} size={16} />{done ? 'Copied' : label}
    </button>
  );
}

function Step({ n, title, sub, children, className = '' }) {
  return (
    <section className={`rt-card ${className}`}>
      <header className="rt-step">
        <span className="rt-n">{n}</span>
        <div><h2>{title}</h2>{sub ? <p>{sub}</p> : null}</div>
      </header>
      {children}
    </section>
  );
}

function Tiles({ value, onPick }) {
  return (
    <div className="rt-groups">
      {GROUPS.map((g) => (
        <div key={g.key} className={`rt-group rt-${g.tone}`}>
          <div className="rt-group-head">
            <b>{g.title}</b>
            <span>{g.sub}</span>
          </div>
          <div className="rt-tiles">
            {CASES.filter((c) => c.group === g.key).map((c) => (
              <button type="button" key={c.key} className={`rt-tile${value === c.key ? ' rt-on' : ''}`} onClick={() => onPick(c.key)} aria-pressed={value === c.key}>
                <span className="rt-tile-ic"><Icon name={c.icon} size={18} /></span>
                <span className="rt-tile-txt"><b>{c.label}</b><small>{c.plain}</small></span>
              </button>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function Field({ label, children, wide = false }) {
  return <label className={`rt-field${wide ? ' rt-wide' : ''}`}><span>{label}</span>{children}</label>;
}

function MoneyCard({ calc, currency, caseInfo }) {
  if (!calc || !(calc.cogs > 0)) {
    return (
      <section className="rt-card rt-money">
        <h3><Icon name="money" size={15} /> What it costs you</h3>
        <p className="rt-dim">Add the price paid and the item cost in step 2 to see each option in money.</p>
      </section>
    );
  }
  const max = Math.max(...calc.rows.map((r) => Math.abs(r.you_net)), 1);
  return (
    <section className="rt-card rt-money">
      <h3><Icon name="money" size={15} /> What it costs you</h3>
      <ul className="rt-rows">
        {calc.rows.map((r) => (
          <li key={r.key} className={r.best ? 'rt-best' : ''}>
            <div className="rt-row-top">
              <b>{r.label}</b>
              {r.best ? <em>Best</em> : null}
              <span className={r.you_net >= 0 ? 'rt-pos' : 'rt-neg'}>{r.you_net >= 0 ? '+' : '−'}{money(Math.abs(r.you_net), currency)}</span>
            </div>
            <div className="rt-bar"><i className={r.you_net >= 0 ? 'rt-pos-bg' : 'rt-neg-bg'} style={{ width: `${Math.max(4, (Math.abs(r.you_net) / max) * 100)}%` }} /></div>
            <small>{r.give ? `Give back ${money(r.give, currency)}. ` : ''}{r.note}</small>
          </li>
        ))}
      </ul>
      {caseInfo.group === 'customer' && calc.cogs > 0 ? (
        <p className="rt-note">
          Not sending it to China means you give up <b>{money(calc.missed, currency)}</b> (the item cost the supplier would refund).
          The customer would pay about <b>{money(calc.rows.find((r) => r.key === 'return_china')?.customer_pays || 0, currency)}</b> to post it, so a keep-it offer wins.
        </p>
      ) : null}
      {caseInfo.group === 'supplier' && calc.cogs > 0 ? (
        <p className="rt-note">A claim saves you <b>{money(calc.cogs, currency)}</b> on this order. Always send it.</p>
      ) : null}
      <p className="rt-fine">Card fee {money(calc.fees, currency)} is never returned on a refund. Ad cost not counted.</p>
    </section>
  );
}

function Summary() {
  const [data, setData] = useState(null);
  useEffect(() => { api('/api/cs/returns/summary?days=180').then(setData).catch(() => setData(false)); }, []);
  const stores = (data?.stores || []).filter((s) => s.orders > 0);
  if (!stores.length) return null;
  return (
    <section className="rt-card rt-summary">
      <h3><Icon name="chart" size={15} /> Your last 6 months</h3>
      <div className="rt-stats">
        {stores.map((s) => (
          <div key={s.store_slug} className="rt-stat">
            <b>{s.name}</b>
            <dl>
              <div><dt>Refunded after shipping</dt><dd>{s.refunds_after_ship} <small>of {s.orders} orders ({s.return_rate_pct}%)</small></dd></div>
              <div><dt>Money refunded</dt><dd>{money(s.refunded_after_ship, s.currency)}</dd></div>
              <div><dt>Item cost at stake</dt><dd>{money(s.cost_at_stake, s.currency)} <small>≈ {money(s.cost_at_stake_month, s.currency)}/month</small></dd></div>
              <div><dt>If they kept it for 30% back</dt><dd className="rt-pos">+{money(s.keep_it_saving, s.currency)}</dd></div>
            </dl>
          </div>
        ))}
      </div>
      <p className="rt-fine">
        Item cost at stake is the most a China return could win back, and only if every customer paid about {money(stores[0].china_postage_each, stores[0].currency)} postage.
        Supplier mistakes in there are free money: claim them.
      </p>
    </section>
  );
}

function SetupCard({ store }) {
  const text = supplierSetupMessage(store?.name || '');
  return (
    <section className="rt-card rt-setup">
      <h3><Icon name="chat" size={15} /> Ask your supplier once</h3>
      <p className="rt-dim">Send this one time, so you know exactly what proof they want.</p>
      <div className="rt-bubble rt-bubble-sm"><pre>{text}</pre></div>
      <div className="rt-actions">
        <CopyBig text={text} label="Copy" />
        <a className="rt-big rt-big-ghost" href={waLink(store?.whatsapp, text)} target="_blank" rel="noreferrer"><Icon name="external" size={15} />Open WhatsApp</a>
      </div>
    </section>
  );
}

export function ReturnsPage() {
  const theme = readPref('sx-theme', 'light');
  const [stores, setStores] = useState([]);
  const [storeSlug, setStoreSlug] = useState('');
  const [caseKey, setCaseKey] = useState('');
  const [ticketId, setTicketId] = useState(ticketFromHash);
  const [form, setForm] = useState({ order: '', items: '', tracking: '', lastScan: '', price: '', cost: '', notes: '', photos: '', address: '', firstName: '', shipped: false });
  const [images, setImages] = useState([]);
  const [proof, setProof] = useState({});
  const [lookup, setLookup] = useState({ busy: false, msg: '' });
  const [sentAt, setSentAt] = useState(null);

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));

  useEffect(() => {
    api('/api/cs/stores').then((body) => {
      const list = (body.stores || []).filter((s) => s.enabled !== 0).map((s) => ({
        store_slug: s.store_slug, name: s.display_name || s.store_slug, currency: s.currency || 'USD',
        whatsapp: s.supplier_whatsapp || null, contact: s.supplier_contact || null,
        ladder: [Number(s.ladder_first_pct) || 30, Number(s.ladder_label_pct) || 50],
      }));
      setStores(list);
      setStoreSlug((cur) => cur || list[0]?.store_slug || '');
    }).catch(() => {});
  }, []);

  useEffect(() => {
    const onHash = () => setTicketId(ticketFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Filled from a support ticket.
  useEffect(() => {
    if (!ticketId) return;
    api(`/api/cs/returns/ticket/${ticketId}`).then((body) => {
      if (body.store?.store_slug) setStoreSlug(body.store.store_slug);
      if (body.case) setCaseKey(body.case);
      const o = body.order || {};
      setImages(o.images || []);
      setSentAt(body.supplier_sent_at || null);
      setForm((f) => ({
        ...f, order: o.order_number || '', items: o.items || '', tracking: o.tracking || '', shipped: Boolean(o.shipped),
        price: o.price ? String(o.price) : '', cost: o.cost ? String(o.cost) : '', firstName: o.first_name || '',
        photos: (body.photos || []).join('\n'),
      }));
      setProof((p) => ({ ...p, order: Boolean(o.order_number), ordered: Boolean(o.items), tracking: Boolean(o.tracking), ...(body.photos?.length ? { photo_whole: true } : {}) }));
    }).catch((e) => setLookup({ busy: false, msg: e.message || 'Could not open that ticket.' }));
  }, [ticketId]);

  const store = stores.find((s) => s.store_slug === storeSlug) || null;
  const currency = store?.currency || 'USD';
  const c = CASE_BY_KEY[caseKey] || null;

  async function findOrder(e) {
    e?.preventDefault();
    if (!form.order.trim() || !storeSlug) return;
    setLookup({ busy: true, msg: '' });
    try {
      const body = await api(`/api/cs/returns/order?store=${encodeURIComponent(storeSlug)}&order=${encodeURIComponent(form.order.trim())}`);
      if (!body.found) {
        setLookup({ busy: false, msg: 'Not found in Shopify. Check the number, or type the details below.' });
        if (body.cost) setForm((f) => ({ ...f, cost: String(body.cost) }));
        return;
      }
      const o = body.order;
      setImages(o.images || []);
      setForm((f) => ({
        ...f, order: o.order_number || f.order, items: o.items || f.items, tracking: o.tracking || '', shipped: Boolean(o.shipped),
        price: o.price ? String(o.price) : f.price, cost: o.cost ? String(o.cost) : f.cost, firstName: o.first_name || f.firstName,
      }));
      setProof((p) => ({ ...p, order: true, ordered: Boolean(o.items), tracking: Boolean(o.tracking) }));
      setLookup({ busy: false, msg: o.cost ? 'Found. Item cost from your P&L.' : 'Found. Add the item cost for exact numbers.' });
    } catch (err) {
      setLookup({ busy: false, msg: err.message || 'Lookup failed.' });
    }
  }

  const photoList = useMemo(() => form.photos.split(/\s+/).map((s) => s.trim()).filter((s) => /^https?:\/\//i.test(s)), [form.photos]);
  const message = c ? supplierMessage({ caseKey, store: store?.name, order: form.order, items: form.items, tracking: form.tracking, lastScan: form.lastScan, notes: form.notes, photos: photoList, address: form.address, shipped: form.shipped }) : null;
  const ask = c ? evidenceRequest({ caseKey, firstName: form.firstName, order: form.order }) : null;
  const cost = form.cost === '' ? 0 : Number(form.cost);
  const calc = c ? moneyOptions({ caseKey, price: Number(form.price), cogs: cost, currency, ladder: store?.ladder || [30, 50] }) : null;
  const need = c ? c.evidence : [];
  const got = need.filter((k) => proof[k]).length;

  // On a phone the next step is far below the tiles: bring it into view.
  function pickCase(key) {
    setCaseKey(key);
    if (window.matchMedia?.('(max-width: 860px)').matches) {
      setTimeout(() => document.querySelector('.rt-verdict')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
    }
  }

  function reset() {
    setCaseKey('');
    setForm({ order: '', items: '', tracking: '', lastScan: '', price: '', cost: '', notes: '', photos: '', address: '', firstName: '', shipped: false });
    setImages([]);
    setProof({});
    setLookup({ busy: false, msg: '' });
    setSentAt(null);
    if (ticketId) { window.location.hash = '#returns'; }
  }

  async function markSent() {
    if (!ticketId) return;
    try {
      await api(`/api/cs/tickets/${ticketId}/supplier`, { method: 'POST', body: { sent: true } });
      setSentAt(new Date().toISOString());
    } catch { /* the button stays */ }
  }

  return (
    <div className={`sx rt ${theme === 'dark' ? 'sx-dark' : ''}`}>
      <header className="rt-top">
        <div>
          <h1>Returns & claims</h1>
          <p>Pick what happened. We tell you who pays and what to send.</p>
        </div>
        <div className="rt-top-right">
          {stores.length > 1 ? (
            <select value={storeSlug} onChange={(e) => setStoreSlug(e.target.value)} aria-label="Store">
              {stores.map((s) => <option key={s.store_slug} value={s.store_slug}>{s.name}</option>)}
            </select>
          ) : null}
          {c ? <button type="button" className="sx-btn" onClick={reset}>Start over</button> : null}
        </div>
      </header>

      <Step n="1" title="What happened?" sub={c ? null : 'Tap the one that fits. Not sure? Ask the customer for a photo first.'}>
        <Tiles value={caseKey} onPick={pickCase} />
      </Step>

      {c ? (
        <>
          <div className={`rt-verdict rt-${c.group === 'supplier' ? 'green' : 'amber'}`}>
            <Icon name={c.group === 'supplier' ? 'check' : 'money'} size={18} />
            <div>
              <b>{c.group === 'supplier' ? 'Supplier pays. Get the proof, send it, they reship or refund.' : c.key === 'wrong_address' ? 'Customer\u2019s mistake. Fix it fast if it has not shipped.' : 'You pay. Don\u2019t ask for a return to China: offer money back to keep it.'}</b>
              <ol>{c.next.map((t) => <li key={t}>{t}</li>)}</ol>
            </div>
          </div>

          <div className="rt-grid">
            <div className="rt-col">
              <Step n="2" title="Find the order">
                <form className="rt-find" onSubmit={findOrder}>
                  <input value={form.order} onChange={set('order')} placeholder="Order number, e.g. 1234" inputMode="text" aria-label="Order number" />
                  <button type="submit" className="rt-big rt-big-dark" disabled={lookup.busy || !form.order.trim()}><Icon name="search" size={15} />{lookup.busy ? 'Finding…' : 'Find'}</button>
                </form>
                {lookup.msg ? <p className="rt-dim rt-msg">{lookup.msg}</p> : null}
                {images.length ? <div className="rt-thumbs">{images.map((src) => <img key={src} src={src} alt="" loading="lazy" />)}</div> : null}
                <div className="rt-fields">
                  <Field label="Item (size, colour)" wide><input value={form.items} onChange={set('items')} placeholder="1x Linen shirt (M, white)" /></Field>
                  <Field label="Tracking number"><input value={form.tracking} onChange={set('tracking')} placeholder="Optional" /></Field>
                  {c.key === 'lost' ? <Field label="Last tracking update"><input value={form.lastScan} onChange={set('lastScan')} placeholder="e.g. 3 Dec, left China" /></Field> : null}
                  <Field label={`Price paid (${currency})`}><input value={form.price} onChange={set('price')} inputMode="decimal" placeholder="0.00" /></Field>
                  <Field label={`Item cost (${currency})`}><input value={form.cost} onChange={set('cost')} inputMode="decimal" placeholder="What you paid the supplier" /></Field>
                  {c.key === 'wrong_address' ? (
                    <>
                      <Field label="Correct address" wide><textarea rows={2} value={form.address} onChange={set('address')} placeholder="Street, city, postcode, country" /></Field>
                      <label className="rt-check-inline"><input type="checkbox" checked={form.shipped} onChange={set('shipped')} /> Already shipped</label>
                    </>
                  ) : null}
                </div>
              </Step>

              {c.key !== 'wrong_address' ? (
                <Step n="3" title="Get the proof" sub={`${got} of ${need.length} ready`}>
                  <div className="rt-progress"><i style={{ width: `${need.length ? (got / need.length) * 100 : 0}%` }} /></div>
                  <ul className="rt-proof">
                    {need.map((k) => (
                      <li key={k}>
                        <label className={proof[k] ? 'rt-got' : ''}>
                          <input type="checkbox" checked={Boolean(proof[k])} onChange={(e) => setProof((p) => ({ ...p, [k]: e.target.checked }))} />
                          <span className="rt-box"><Icon name="check" size={13} /></span>
                          <span><b>{EVIDENCE[k].label}</b><small>{EVIDENCE[k].hint}</small></span>
                        </label>
                      </li>
                    ))}
                  </ul>
                  {ask ? (
                    <div className="rt-ask">
                      <div className="rt-ask-head"><b>Ask the customer</b><CopyBig text={ask} label="Copy" tone="plain" /></div>
                      <pre>{ask}</pre>
                    </div>
                  ) : null}
                  {c.group === 'supplier' ? (
                    <>
                      <Field label="Photo links (one per line)" wide><textarea rows={3} value={form.photos} onChange={set('photos')} placeholder="Paste links, or attach the photos in WhatsApp" /></Field>
                      <Field label="Short note for the supplier (optional)" wide><input value={form.notes} onChange={set('notes')} placeholder="e.g. zip broken on first wear" /></Field>
                    </>
                  ) : null}
                </Step>
              ) : null}
            </div>

            <div className="rt-col">
              {message ? (
                <section className="rt-card rt-wa">
                  <header className="rt-wa-head">
                    <span className="rt-wa-ic"><Icon name="phone" size={16} /></span>
                    <div><b>WhatsApp the supplier</b><small>{store?.contact || (store?.whatsapp ? `+${String(store.whatsapp).replace(/\D/g, '')}` : 'Add their number in Support Settings')}</small></div>
                    <span className="rt-n rt-n-wa">4</span>
                  </header>
                  <div className="rt-chat">
                    <div className="rt-bubble"><pre>{message}</pre></div>
                  </div>
                  {c.group === 'supplier' && got < need.length ? <p className="rt-warn">Still missing proof: {need.filter((k) => !proof[k]).map((k) => EVIDENCE[k].label.toLowerCase()).join(', ')}.</p> : null}
                  <div className="rt-actions">
                    <CopyBig text={message} />
                    <a className="rt-big rt-big-ghost" href={waLink(store?.whatsapp, message)} target="_blank" rel="noreferrer"><Icon name="external" size={15} />Open WhatsApp</a>
                  </div>
                  {photoList.length === 0 && c.group === 'supplier' && c.key !== 'lost' ? <p className="rt-fine">Then attach the customer’s photos in the chat.</p> : null}
                  {ticketId ? (
                    <button type="button" className="rt-sent" onClick={markSent} disabled={Boolean(sentAt)}>
                      <Icon name="check" size={14} />{sentAt ? 'Marked as sent' : 'I sent it'}
                    </button>
                  ) : null}
                </section>
              ) : (
                <section className="rt-card rt-wa rt-wa-off">
                  <header className="rt-wa-head">
                    <span className="rt-wa-ic"><Icon name="phone" size={16} /></span>
                    <div><b>No supplier message needed</b><small>The supplier only pays for their own mistakes.</small></div>
                  </header>
                  <p className="rt-dim">If the size label or photo shows they sent the wrong thing, switch to a green case above.</p>
                </section>
              )}
              <MoneyCard calc={calc} currency={currency} caseInfo={c} />
            </div>
          </div>
        </>
      ) : null}

      <div className="rt-foot">
        <Summary />
        <SetupCard store={store} />
      </div>
    </div>
  );
}
