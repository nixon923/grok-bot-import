import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import { SupplierList } from './SupplierBox.jsx';
import { Thread } from './Thread.jsx';
import { Icon, money } from './ui.jsx';
import './board.css';

// Review (R120): read decisions, not emails. Replies with the same answer sit in one pile, and
// every reply is one line in three parts: what they said, what we answer, what happens.
//   Your call          a question with buttons. One tap answers it and rewrites the reply
//   the piles          "Money back", "Parcel news"… a blue tick means it goes out
//   Needs a new reply  they wrote again, or a fact is wrong
//   By hand            a Shopify step or a chargeback: opens in the inbox
// The words are the customer's and ours, picked by code (server/cs/gist.js), never a summary, and
// every promise is on the page. The server checks each one again before it sends.

const REST = [
  ['rewrite', 'Needs a new reply'],
  ['desk', 'By hand'],
];
const CHECKED = { rules: 'Checked by the desk', you: 'Checked by you', Claude: 'Checked by Claude', Grok: 'Checked by Grok' };
const spotOf = (c) => (c.place === 'send' ? `send:${c.stack}` : c.place);

// "$18.00 · £12.00": what the ticked replies give back.
function moneyBack(cards) {
  const by = new Map();
  for (const c of cards) if (c.money?.amount) by.set(c.money.currency, (by.get(c.money.currency) || 0) + c.money.amount);
  return [...by].map(([currency, amount]) => money(amount, currency)).join(' + ');
}

export function ReviewBoard({ mock = false, onOpen, onFlash, onSent }) {
  const [cards, setCards] = useState(null);
  const [ticked, setTicked] = useState(() => new Set());
  const [openId, setOpenId] = useState(null);
  const [error, setError] = useState('');
  const [store, setStore] = useState('');
  const [asking, setAsking] = useState(false);
  const [ready, setReady] = useState(false);
  const [sending, setSending] = useState(false);
  const [working, setWorking] = useState(() => new Set()); // being rewritten
  const [left, setLeft] = useState([]); // not sent, with the reason
  const [round, setRound] = useState(0);
  const choices = useRef(new Map()); // id -> { sig, on }: your own ticks survive a reload

  const load = useCallback(async () => {
    try {
      const body = await api('/api/cs/board?limit=100');
      const list = (body.cards || []).map((c) => ({ ...c, spot: spotOf(c) }));
      setCards(list);
      setTicked(new Set(list.filter((c) => {
        const mine = choices.current.get(c.id);
        return c.can_tick && (mine && mine.sig === c.sig ? mine.on : c.ticked);
      }).map((c) => c.id)));
      setError('');
    } catch (err) {
      setError(err.message || 'Could not load the emails.');
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  // A reply Claude is still writing shows up by itself, but never while you are reading.
  const quiet = !openId && !asking && !sending && !working.size;
  const waiting = (cards || []).some((c) => c.place === 'writing');
  useEffect(() => {
    if (!quiet || !waiting) return undefined;
    const timer = setInterval(load, 45000);
    return () => clearInterval(timer);
  }, [quiet, waiting, load]);

  // The second Send button wakes up after a moment: a double click never sends.
  useEffect(() => {
    if (!asking) { setReady(false); return undefined; }
    const timer = setTimeout(() => setReady(true), 450);
    return () => clearTimeout(timer);
  }, [asking]);

  const all = useMemo(() => cards || [], [cards]);
  const stores = useMemo(() => [...new Map(all.map((c) => [c.store_slug, c.store_name])).entries()], [all]);
  const shown = useMemo(() => all.filter((c) => !store || c.store_slug === store), [all, store]);
  const chosen = shown.filter((c) => c.can_tick && ticked.has(c.id));
  const letters = chosen.filter((c) => c.kind !== 'noreply');
  const back = moneyBack(letters);
  const writing = shown.filter((c) => c.spot === 'writing').length;
  const calls = shown.filter((c) => c.spot === 'ask');
  // Piles that give money back first, then the biggest. "No reply needed" last.
  const piles = useMemo(() => {
    const by = new Map();
    for (const c of shown) if (c.spot.startsWith('send:')) by.set(c.spot, [...(by.get(c.spot) || []), c]);
    const rank = (list) => (list.some((c) => c.money) ? 0 : list[0].kind === 'noreply' ? 2 : 1);
    return [...by].map(([key, list]) => ({ key, title: key.slice(5), list })).sort((a, b) => rank(a.list) - rank(b.list) || b.list.length - a.list.length);
  }, [shown]);

  function tick(list, on) {
    setAsking(false);
    for (const c of list) choices.current.set(c.id, { sig: c.sig, on });
    setTicked((prev) => {
      const next = new Set(prev);
      for (const c of list) if (on && c.can_tick) next.add(c.id); else next.delete(c.id);
      return next;
    });
  }

  // A changed card stays where it is, so nothing jumps while you read.
  const replace = useCallback((fresh, on) => {
    setCards((list) => (list || []).map((c) => (c.id === fresh.id ? { ...fresh, spot: c.spot } : c)));
    const want = Boolean(on && fresh.can_tick);
    choices.current.set(fresh.id, { sig: fresh.sig, on: want });
    setTicked((prev) => { const next = new Set(prev); if (want) next.add(fresh.id); else next.delete(fresh.id); return next; });
    setAsking(false);
  }, []);
  const reloadCard = useCallback(async (id, on = false) => {
    const { card } = await api(`/api/cs/board/${id}`);
    replace(card, on);
    return card;
  }, [replace]);

  const work = useCallback(async (id, job) => {
    setWorking((prev) => new Set(prev).add(id));
    try { return await job(); } catch (err) { onFlash?.(err.message || 'That did not work'); return null; } finally {
      setWorking((prev) => { const next = new Set(prev); next.delete(id); return next; });
    }
  }, [onFlash]);

  const rewrite = (c) => work(c.id, async () => { await api(`/api/cs/tickets/${c.id}/redraft`, { method: 'POST', body: {} }); await reloadCard(c.id); });
  async function rewriteAll(list) {
    for (const c of list) await rewrite(c); // one at a time: the writer has a rate limit
  }
  const change = (c, instruction, current) => work(c.id, async () => {
    const out = await api(`/api/cs/tickets/${c.id}/revise`, { method: 'POST', body: { instruction, current_body: current } });
    await reloadCard(c.id);
    onFlash?.(out.queued ? 'Claude is rewriting it' : 'Rewritten. Read it, then tick it');
  });
  // Your answer is saved first, then the reply is written to match it.
  const answer = (c, value) => work(c.id, async () => {
    const saved = await api(`/api/cs/board/${c.id}/answer`, { method: 'POST', body: { answer: value } });
    replace(saved.card, false);
    const out = await api(`/api/cs/tickets/${c.id}/revise`, { method: 'POST', body: { instruction: `Follow this decision from the owner: ${value}` } });
    await reloadCard(c.id);
    if (out.queued) onFlash?.('Saved. Claude is rewriting it');
  });
  const save = (c, body) => work(c.id, async () => {
    const out = await api(`/api/cs/board/${c.id}/edit`, { method: 'POST', body: { draft_version: c.v, body } });
    replace(out.card, out.card.can_tick);
    onFlash?.(out.changed && !out.facts_ok ? `Saved, not ready: ${(out.problems || []).join('; ')}` : 'Saved');
    return out;
  });
  const drop = (c) => work(c.id, async () => {
    await api(`/api/cs/tickets/${c.id}/close`, { method: 'POST', body: {} });
    setCards((list) => list.filter((x) => x.id !== c.id));
    setOpenId(null);
    onFlash?.('Done', async () => {
      try { await api(`/api/cs/tickets/${c.id}/reopen`, { method: 'POST', body: {} }); await load(); onFlash?.('Back in the list'); } catch (err) { onFlash?.(err.message || 'Could not undo'); }
    });
    onSent?.();
  });

  // Reading one by one: this one is good, open the next one that still needs a look.
  function goodNext(c) {
    tick([c], true);
    const list = [...calls, ...piles.flatMap((p) => p.list)];
    const rest = list.slice(list.findIndex((x) => x.id === c.id) + 1);
    setOpenId(rest.find((x) => !ticked.has(x.id) && x.kind !== 'noreply')?.id ?? null);
  }

  async function send() {
    if (!chosen.length || !ready) return;
    setSending(true);
    setAsking(false);
    try {
      const names = new Map(all.map((c) => [c.id, c.customer]));
      const out = await api('/api/cs/board/send', { method: 'POST', body: { items: chosen.map((c) => ({ ticket_id: c.id, draft_version: c.v, sig: c.sig, no_reply: c.kind === 'noreply' })) } });
      setLeft((out.results || []).filter((r) => !r.sent && !r.closed).map((r) => ({ id: r.ticket_id, name: names.get(r.ticket_id), reason: r.reason })));
      onFlash?.([out.sent ? `${out.sent} sent` : '', out.closed ? `${out.closed} closed` : '', out.not_sent ? `${out.not_sent} not sent` : ''].filter(Boolean).join(' · ') + (mock ? ' (sample, nothing emailed)' : ''));
      for (const r of out.results || []) choices.current.delete(r.ticket_id);
      setOpenId(null);
      setRound((n) => n + 1);
      onSent?.();
      await load();
    } catch (err) {
      onFlash?.(err.message || 'Sending stopped. Reload to see what went out');
      await load();
    } finally {
      setSending(false);
    }
  }

  const row = (c) => (
    <Row key={c.id} card={c} on={ticked.has(c.id)} open={openId === c.id} busy={working.has(c.id)} manyStores={stores.length > 1 && !store}
      onTick={(value) => tick([c], value)} onToggle={() => setOpenId((cur) => (cur === c.id ? null : c.id))}
      onAnswer={(value) => answer(c, value)} onRewrite={() => rewrite(c)} onChange={(text, current) => change(c, text, current)} onSave={(body) => save(c, body)}
      onDrop={() => drop(c)} onGood={() => goodNext(c)} onInbox={() => onOpen?.(c.id)} onFlash={onFlash} />
  );

  return (
    <div className="rv">
      <header className="rv-top">
        <h1>Review</h1>
        {stores.length > 1 ? (
          <div className="rv-stores" role="group" aria-label="Store">
            {[['', 'All'], ...stores].map(([slug, name]) => <button type="button" key={slug || 'all'} className={`hd-chip ${store === slug ? 'rv-chip-on' : ''}`} aria-pressed={store === slug} onClick={() => { setStore(slug); setOpenId(null); setAsking(false); }}>{name}</button>)}
          </div>
        ) : null}
      </header>

      {error ? <p className="hd-quiet" role="alert">{error} <button type="button" className="hd-ghost" onClick={load}>Try again</button></p> : null}
      {left.length ? (
        <ul className="rv-left" role="status">
          {left.map((r) => <li key={r.id}><b>{r.name || `#${r.id}`}</b> not sent. {r.reason}</li>)}
          <li><button type="button" className="hd-ghost" onClick={() => setLeft([])}>OK</button></li>
        </ul>
      ) : null}
      {cards === null && !error ? <div className="hd-loading"><span /><span /><span /></div> : null}
      {cards && !shown.length ? <div className="hd-zero"><span className="hd-big-check"><Icon name="check" size={26} /></span><b>All clear</b></div> : null}

      {calls.length ? <Pile title="Your call" list={calls}>{calls.map(row)}</Pile> : null}
      {piles.map(({ key, title, list }) => (
        <Pile key={key} title={title} list={list} back={moneyBack(list)} ticked={ticked} onTick={(on) => tick(list, on)}>{list.map(row)}</Pile>
      ))}
      {REST.map(([place, title]) => {
        const list = shown.filter((c) => c.spot === place);
        const todo = list.filter((c) => c.place === 'rewrite');
        return list.length ? (
          <Pile key={place} title={title} list={list} action={place === 'rewrite' && todo.length > 1 ? <button type="button" className="hd-ghost" disabled={working.size > 0} onClick={() => rewriteAll(todo)}>Rewrite all</button> : null}>{list.map(row)}</Pile>
        ) : null;
      })}
      {writing ? <p className="hd-quiet rv-writing">{writing} still being written</p> : null}
      <SupplierList key={`${store}${round}`} store={store} title="Supplier" />

      {shown.some((c) => c.can_tick) ? (
        <footer className="rv-bar">
          {asking ? (
            <>
              <p><b>Send {letters.length} email{letters.length === 1 ? '' : 's'}?</b>{back ? <em>{back} back to customers</em> : null}{chosen.length > letters.length ? <span>{chosen.length - letters.length} closed without a reply</span> : null}</p>
              <button type="button" className="hd-btn" onClick={() => setAsking(false)}>Cancel</button>
              <button type="button" className={`hd-send ${back ? 'hd-send-risk' : ''}`} disabled={!ready} onClick={send}>Yes, send</button>
            </>
          ) : (
            <>
              <p><b>{letters.length} email{letters.length === 1 ? '' : 's'}</b>{back ? <em>{back} back</em> : null}{chosen.length > letters.length ? <span>{chosen.length - letters.length} to close</span> : null}</p>
              <button type="button" className="hd-send" disabled={sending || !chosen.length} onClick={() => setAsking(true)}><Icon name="send" size={16} />{sending ? 'Sending…' : letters.length || !chosen.length ? `Send ${letters.length}` : `Close ${chosen.length}`}</button>
            </>
          )}
        </footer>
      ) : null}
    </div>
  );
}

function Tick({ on, mixed = false, label, title, onClick }) {
  return (
    <button type="button" className={`rv-tick ${on || mixed ? 'rv-tick-on' : ''}`} role="checkbox" aria-checked={mixed ? 'mixed' : on} aria-label={label} title={title || label} onClick={onClick}>
      {on ? <Icon name="check" size={15} /> : mixed ? <i /> : null}
    </button>
  );
}

function Pile({ title, list, back = '', ticked = null, onTick, action = null, children }) {
  const can = ticked ? list.filter((c) => c.can_tick) : [];
  const n = can.filter((c) => ticked.has(c.id)).length;
  return (
    <section className="rv-pile" aria-label={title}>
      <header>
        <h2>{title}</h2><span className="hd-count">{list.length}</span>
        {back ? <em>{back}</em> : null}
        <span className="hd-grow" />
        {action}
        {can.length > 1 ? <Tick on={n === can.length} mixed={n > 0 && n < can.length} label={n === can.length ? `Untick all ${title}` : `Tick all ${title}`} onClick={() => onTick(n !== can.length)} /> : null}
      </header>
      <ul>{children}</ul>
    </section>
  );
}

const AMOUNT = /([$£€]\s?\d[\d,]*(?:\.\d{1,2})?|\d{1,3}\s?%)/g;
function Say({ say }) {
  return (
    <>
      {say.parts.map((p, i) => <span key={i} className={p.promise ? 'rv-promise' : ''}>{p.text.split(AMOUNT).map((bit, j) => (j % 2 ? <b key={j}>{bit}</b> : bit))} </span>)}
      {say.left ? <small title="More sentences in the full reply">+{say.left}</small> : null}
    </>
  );
}

function Row({ card: c, on, open, busy, manyStores, onTick, onToggle, onAnswer, onRewrite, onChange, onSave, onDrop, onGood, onInbox, onFlash }) {
  const [own, setOwn] = useState('');
  const box = useRef(null);
  useEffect(() => {
    if (!open || !box.current) return;
    const { top } = box.current.getBoundingClientRect();
    if (top < 60 || top > window.innerHeight * 0.5) window.scrollBy({ top: top - 72, behavior: 'smooth' });
  }, [open]);
  const meta = [c.order || 'No order', manyStores ? c.store_name : '', c.waited, c.emails > 1 ? `${c.emails} emails` : ''].filter(Boolean).join(' · ');
  const line = c.care || (c.place === 'send' && c.todo ? { level: 'amber', text: c.todo } : null);
  return (
    <li ref={box} className={`rv-row ${open ? 'rv-open' : ''} ${on ? 'rv-on' : ''}`} aria-busy={busy}>
      <div className="rv-line">
        <button type="button" className="rv-issue" onClick={onToggle} aria-expanded={open}>
          <small><b>{c.customer}</b> {meta}</small>
          <span>{c.ask}</span>
          {line ? <em className={`rv-care rv-${line.level}`}>{line.text}</em> : null}
        </button>
        {c.question ? (
          <div className="rv-say">
            <span className="rv-q">{c.question.text}</span>
            <span className="rv-options">{c.question.options.map((o) => <button type="button" key={o.key} className="hd-btn" disabled={busy} onClick={() => onAnswer(`${o.key}) ${o.text}`)}>{o.text}</button>)}</span>
            <form onSubmit={(event) => { event.preventDefault(); if (own.trim()) onAnswer(own.trim()); }}>
              <input className="hd-input" value={own} maxLength={500} placeholder={c.question.options.length ? 'Something else…' : 'Your answer…'} aria-label="Your answer" onChange={(event) => setOwn(event.target.value)} />
              {own.trim() ? <button type="submit" className="hd-btn" disabled={busy}>Answer</button> : null}
            </form>
          </div>
        ) : (
          <button type="button" className="rv-say" onClick={onToggle} tabIndex={-1} aria-hidden={open}>
            {busy ? <span className="rv-dim">Writing…</span>
              : c.kind === 'noreply' ? <span className="rv-dim">Close it, no email</span>
                : c.place !== 'send' ? <span className="rv-dim">{c.todo}</span>
                  : c.say ? <Say say={c.say} /> : null}
          </button>
        )}
        <span className="rv-act">
          {c.money?.amount && c.place === 'send' ? <b className="rv-money">{money(c.money.amount, c.money.currency)}</b> : null}
          {c.supplier?.text ? <SupplierPill id={c.id} text={c.supplier.text} onFlash={onFlash} /> : null}
          {c.can_tick ? <Tick on={on} label={on ? 'Goes out. Tap to hold it back' : 'Tap to send this one'} title={on ? CHECKED[c.checked_by] || 'Goes out' : c.checked_by ? 'Held back' : 'Not checked yet'} onClick={() => onTick(!on)} />
            : c.place === 'rewrite' ? <button type="button" className="hd-btn" disabled={busy} onClick={onRewrite}>Rewrite</button>
              : c.place === 'desk' ? <button type="button" className="hd-btn" onClick={onInbox}>Open</button> : null}
        </span>
      </div>
      {open ? <Detail card={c} on={on} busy={busy} onChange={onChange} onSave={onSave} onDrop={onDrop} onGood={onGood} onInbox={onInbox} onFlash={onFlash} /> : null}
    </li>
  );
}

// Copy, paste it to the supplier, then tick it off with a second tap.
function SupplierPill({ id, text, onFlash }) {
  const [state, setState] = useState('new');
  async function tap() {
    try {
      if (state === 'new') { await navigator.clipboard.writeText(text); setState('copied'); return; }
      await api(`/api/cs/tickets/${id}/supplier`, { method: 'POST', body: { sent: true } });
      setState('sent');
    } catch { onFlash?.(state === 'new' ? 'Could not copy. It is in the list below' : 'Could not mark it as sent'); }
  }
  return (
    <button type="button" className="rv-supplier" disabled={state === 'sent'} onClick={tap} title={state === 'new' ? text : state === 'copied' ? 'Pasted it to the supplier? Mark it as sent' : 'Sent to the supplier'}>
      <Icon name={state === 'new' ? 'phone' : 'check'} size={13} />{state === 'new' ? 'Supplier' : state === 'copied' ? 'Mark sent' : 'Sent'}
    </button>
  );
}

// The whole story without leaving the page: the conversation, and the reply ready to edit.
function Detail({ card: c, on, busy, onChange, onSave, onDrop, onGood, onInbox, onFlash }) {
  const [detail, setDetail] = useState(null);
  const [text, setText] = useState(c.reply?.body || '');
  const [wish, setWish] = useState('');
  const area = useRef(null);
  useEffect(() => { setText(c.reply?.body || ''); }, [c.reply?.body]);
  useEffect(() => {
    let live = true;
    api(`/api/cs/desk/tickets/${c.id}`).then((body) => { if (live) setDetail(body); }).catch((err) => onFlash?.(err.message || 'Could not open it'));
    return () => { live = false; };
  }, [c.id, onFlash]);
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [text, detail]);
  const edited = text.trim() !== String(c.reply?.body || '').trim();
  const foreign = Boolean(c.reply?.en);
  return (
    <div className="rv-detail">
      <div className="rv-thread">{detail ? <Thread messages={detail.messages} notes={detail.notes} ticket={detail.ticket} nonEnglish={foreign} onFlash={onFlash} /> : <div className="hd-loading"><span /></div>}</div>
      <div className="rv-side">
        {c.reply && c.kind !== 'noreply' ? (
          <section className="hd-reply" aria-label="Reply">
            <header><b>Reply</b>{c.checked_by ? <small>{CHECKED[c.checked_by]}</small> : null}</header>
            {c.place !== 'send' && c.todo ? <p className="hd-note"><i /><span>{c.todo}</span></p> : null}
            <textarea ref={area} className="hd-editor" value={text} rows={4} spellCheck aria-label="Your reply" onChange={(event) => setText(event.target.value)} />
            {foreign ? <details className="hd-translate"><summary><Icon name="globe" size={13} />In English</summary><pre>{c.reply.en}</pre></details> : null}
            <form className="hd-ask" onSubmit={(event) => { event.preventDefault(); if (wish.trim()) { onChange(wish.trim(), edited ? text : undefined); setWish(''); } }}>
              <label><Icon name="sparkle" size={14} />
                <input type="text" value={wish} maxLength={500} placeholder="Change it…" aria-label="Say how to change the reply" onChange={(event) => setWish(event.target.value)} />
                {wish.trim() ? <button type="submit" className="hd-ghost" disabled={busy}>Change</button> : null}
              </label>
            </form>
          </section>
        ) : null}
        <div className="rv-foot">
          <button type="button" className="hd-ghost" onClick={onInbox}><Icon name="external" size={13} />Open in inbox</button>
          <button type="button" className="hd-ghost" disabled={busy} onClick={onDrop}>No reply, done</button>
          <span className="hd-grow" />
          {edited ? <button type="button" className="hd-btn rv-save" disabled={busy || !text.trim()} onClick={() => onSave(text)}>Save</button>
            : c.can_tick && c.kind !== 'noreply' ? <button type="button" className="hd-btn" disabled={busy} onClick={onGood}><Icon name="check" size={14} />{on ? 'Next' : 'Good, next'}</button> : null}
        </div>
      </div>
    </div>
  );
}
