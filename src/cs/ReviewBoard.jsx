import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import { SupplierList } from './SupplierBox.jsx';
import { Thread } from './Thread.jsx';
import { Icon, money } from './ui.jsx';
import './board.css';

// Review all (R121): one folder per store, one line per email.
//   (tick)  Broken zip, wants a refund      Offered 30% back or return      flag  open
// A blue tick goes out with the store's Send button. The flag sets an email aside for a person.
// Opening a line shows the message and the reply, nothing else. The short lines are made by code
// (server/cs/brief.js). The server checks each reply again before it sends.

const CHECKED = { rules: 'Checked by the desk', you: 'Checked by you', Claude: 'Checked by Claude', Grok: 'Checked by Grok' };
const SEND_AT_ONCE = 20; // small batches, so the counter moves and one slow mailbox does not hold up the rest

// "$18.00 + £12.00": what the ticked replies give back.
function moneyBack(cards) {
  const by = new Map();
  for (const c of cards) if (c.money?.amount) by.set(c.money.currency, (by.get(c.money.currency) || 0) + c.money.amount);
  return [...by].map(([currency, amount]) => money(amount, currency)).join(' + ');
}

// What the right side of a line says, and how loud.
function answerOf(c, busy) {
  if (busy) return ['Writing…', 'dim'];
  if (c.place === 'ask') return [`You decide: ${c.question?.options.length ? c.question.options.map((o) => o.text).join(' or ') : c.question?.text || 'open it'}`, 'amber'];
  if (c.place === 'writing') return ['Being written', 'dim'];
  if (c.place === 'flag') return ['Set aside for a person', 'dim'];
  if (c.place !== 'send') return [c.todo, 'amber'];
  if (c.kind === 'noreply') return ['No reply needed', 'dim'];
  if (c.money?.wrong) return [c.money.wrong, 'red'];
  if (c.kind === 'held') return [c.todo, 'amber'];
  return [c.answer, ''];
}

export function ReviewBoard({ mock = false, onOpen, onFlash, onSent }) {
  const [cards, setCards] = useState(null);
  const [error, setError] = useState('');
  const [ticked, setTicked] = useState(() => new Set());
  const [store, setStore] = useState(''); // the open folder
  const [openId, setOpenId] = useState(null);
  const [asking, setAsking] = useState(false);
  const [ready, setReady] = useState(false);
  const [sending, setSending] = useState(null); // { done, all }
  const [working, setWorking] = useState(() => new Set());
  const [left, setLeft] = useState([]); // not sent, with the reason
  const [round, setRound] = useState(0);
  const choices = useRef(new Map()); // id -> { sig, on }: your own ticks survive a reload
  const root = useRef(null);
  const first = useRef(true);

  const load = useCallback(async () => {
    try {
      const { cards: list = [] } = await api('/api/cs/board');
      setCards(list);
      setTicked(new Set(list.filter((c) => {
        const mine = choices.current.get(c.id);
        return c.can_tick && (mine && mine.sig === c.sig ? mine.on : c.ticked);
      }).map((c) => c.id)));
      setError('');
      return list;
    } catch (err) {
      setError(err.message || 'Could not load the emails.');
      return null;
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const folders = useMemo(() => {
    const by = new Map();
    for (const c of cards || []) {
      if (!by.has(c.store_slug)) by.set(c.store_slug, { slug: c.store_slug, name: c.store_name || c.store_slug, list: [] });
      by.get(c.store_slug).list.push(c);
    }
    return [...by.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [cards]);
  // One store: nothing to choose, so it is open.
  useEffect(() => {
    if (!first.current || !folders.length) return;
    first.current = false;
    if (folders.length === 1) setStore(folders[0].slug);
  }, [folders]);

  // A reply still being written shows up by itself, but never while you are reading.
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

  function toggleStore(slug) {
    setStore((cur) => (cur === slug ? '' : slug));
    setOpenId(null);
    setAsking(false);
  }

  function tick(list, on) {
    setAsking(false);
    for (const c of list) choices.current.set(c.id, { sig: c.sig, on });
    setTicked((prev) => {
      const next = new Set(prev);
      for (const c of list) if (on && c.can_tick) next.add(c.id); else next.delete(c.id);
      return next;
    });
  }

  // A changed line stays where it is, so nothing jumps while you read.
  function replace(fresh, on) {
    setCards((list) => (list || []).map((c) => (c.id === fresh.id ? fresh : c)));
    tick([fresh], on);
  }
  const reloadCard = async (id, on = false) => replace((await api(`/api/cs/board/${id}`)).card, on);
  async function work(id, job) {
    setWorking((prev) => new Set(prev).add(id));
    try { return await job(); } catch (err) { onFlash?.(err.message || 'That did not work'); return null; } finally {
      setWorking((prev) => { const next = new Set(prev); next.delete(id); return next; });
    }
  }

  const flag = (c, on) => work(c.id, async () => {
    replace((await api(`/api/cs/board/${c.id}/flag`, { method: 'POST', body: { on } })).card, false);
    if (on) { setOpenId((cur) => (cur === c.id ? null : cur)); onFlash?.('Set aside. It is on top in the inbox'); }
    onSent?.();
  });
  const rewrite = (c) => work(c.id, async () => { await api(`/api/cs/tickets/${c.id}/redraft`, { method: 'POST', body: {} }); await reloadCard(c.id); });
  const change = (c, instruction, current) => work(c.id, async () => {
    const out = await api(`/api/cs/tickets/${c.id}/revise`, { method: 'POST', body: { instruction, current_body: current } });
    await reloadCard(c.id);
    onFlash?.(out.queued ? 'It is being rewritten' : 'Rewritten. Read it, then tick it');
  });
  // Your answer is saved first, then the reply is written to match it.
  const answer = (c, value) => work(c.id, async () => {
    replace((await api(`/api/cs/board/${c.id}/answer`, { method: 'POST', body: { answer: value } })).card, false);
    const out = await api(`/api/cs/tickets/${c.id}/revise`, { method: 'POST', body: { instruction: `Follow this decision from the owner: ${value}` } });
    await reloadCard(c.id);
    if (out.queued) onFlash?.('Saved. It is being rewritten');
  });
  const save = (c, body) => work(c.id, async () => {
    const out = await api(`/api/cs/board/${c.id}/edit`, { method: 'POST', body: { draft_version: c.v, body } });
    replace(out.card, out.card.can_tick);
    onFlash?.(out.changed && !out.facts_ok ? `Saved, not ready: ${(out.problems || []).join('; ')}` : 'Saved');
  });

  // This one is good: tick it and open the next one that still needs a look.
  function goodNext(c, list) {
    tick([c], true);
    const rest = list.slice(list.findIndex((x) => x.id === c.id) + 1);
    setOpenId(rest.find((x) => !ticked.has(x.id) && x.kind !== 'noreply' && ['send', 'ask'].includes(x.place))?.id ?? null);
  }

  async function send(folder, chosen) {
    if (!chosen.length || !ready) return;
    setAsking(false);
    setOpenId(null);
    setSending({ done: 0, all: chosen.length });
    const names = new Map(chosen.map((c) => [c.id, c.customer]));
    const results = [];
    let stopped = '';
    try {
      for (let i = 0; i < chosen.length; i += SEND_AT_ONCE) {
        const items = chosen.slice(i, i + SEND_AT_ONCE).map((c) => ({ ticket_id: c.id, draft_version: c.v, sig: c.sig, no_reply: c.kind === 'noreply' }));
        const out = await api('/api/cs/board/send', { method: 'POST', body: { items } });
        results.push(...(out.results || []));
        setSending({ done: results.length, all: chosen.length });
      }
    } catch (err) { stopped = err.message || 'Sending stopped'; }
    const sent = results.filter((r) => r.sent).length;
    const closed = results.filter((r) => r.closed).length;
    const not = results.filter((r) => !r.sent && !r.closed);
    for (const r of results) choices.current.delete(r.ticket_id);
    setLeft(not.map((r) => ({ id: r.ticket_id, name: names.get(r.ticket_id), reason: r.reason })));
    onFlash?.([stopped, sent ? `${sent} sent` : '', closed ? `${closed} closed` : '', not.length ? `${not.length} not sent` : ''].filter(Boolean).join(' · ') + (mock ? ' (sample, nothing emailed)' : ''));
    setRound((n) => n + 1);
    onSent?.();
    const fresh = await load();
    setSending(null);
    // Nothing left to decide here: on to the next store.
    const todo = (slug) => (fresh || []).some((c) => c.store_slug === slug && ['send', 'ask', 'rewrite', 'desk'].includes(c.place));
    if (fresh && !stopped && !todo(folder.slug)) {
      const at = folders.findIndex((f) => f.slug === folder.slug);
      setStore([...folders.slice(at + 1), ...folders.slice(0, at)].find((f) => todo(f.slug))?.slug || '');
    }
  }

  // Keys: j/k or arrows move, Enter opens, x ticks, f flags.
  function onKeyDown(event) {
    if (event.metaKey || event.ctrlKey || event.altKey || /^(?:INPUT|TEXTAREA)$/.test(event.target.tagName)) return;
    if (event.key === 'Escape' && openId) { setOpenId(null); return; }
    const down = event.key === 'j' || event.key === 'ArrowDown';
    if (down || event.key === 'k' || event.key === 'ArrowUp') {
      const all = [...root.current.querySelectorAll('.rv-main, .hd-store-head')];
      const at = all.indexOf(event.target.closest('.rv-row')?.querySelector('.rv-main') || event.target);
      event.preventDefault();
      all[Math.min(all.length - 1, Math.max(0, at + (down ? 1 : -1)))]?.focus();
    } else if (event.key === 'x' || event.key === 'f') {
      event.target.closest('.rv-row')?.querySelector(event.key === 'x' ? '.rv-tick' : '.rv-flag')?.click();
    }
  }

  return (
    <div className="rv" ref={root} onKeyDown={onKeyDown}>
      <h1>Review</h1>
      {error ? <p className="hd-quiet" role="alert">{error} <button type="button" className="hd-ghost" onClick={load}>Try again</button></p> : null}
      {left.length ? (
        <ul className="rv-left" role="status">
          {left.map((r) => <li key={r.id}><b>{r.name || `#${r.id}`}</b> not sent. {r.reason}</li>)}
          <li><button type="button" className="hd-ghost" onClick={() => setLeft([])}>OK</button></li>
        </ul>
      ) : null}
      {cards === null && !error ? <div className="hd-loading"><span /><span /><span /></div> : null}
      {cards && !cards.length ? <div className="hd-zero"><span className="hd-big-check"><Icon name="check" size={26} /></span><b>All clear</b></div> : null}

      {folders.map((folder) => {
        const open = store === folder.slug;
        const can = folder.list.filter((c) => c.can_tick);
        const chosen = can.filter((c) => ticked.has(c.id));
        return (
          <section key={folder.slug} className={`hd-store-box ${open ? 'hd-open' : ''}`} aria-label={folder.name}>
            <button type="button" className="hd-store-head" aria-expanded={open} disabled={Boolean(sending)} onClick={() => toggleStore(folder.slug)}>
              <Icon name="next" size={13} /><b>{folder.name}</b><span className="hd-count">{folder.list.length}</span>
            </button>
            {open ? (
              <>
                <ul className="rv-rows">
                  {folder.list.map((c) => (
                    <Row key={c.id} card={c} on={ticked.has(c.id)} open={openId === c.id} busy={working.has(c.id)}
                      onTick={(value) => tick([c], value)} onToggle={() => setOpenId((cur) => (cur === c.id ? null : c.id))} onFlag={(on) => flag(c, on)}
                      onAnswer={(value) => answer(c, value)} onRewrite={() => rewrite(c)} onChange={(text, current) => change(c, text, current)} onSave={(body) => save(c, body)}
                      onGood={() => goodNext(c, folder.list)} onInbox={() => onOpen?.(c.id)} onFlash={onFlash} />
                  ))}
                </ul>
                {can.length ? <Bar can={can} chosen={chosen} asking={asking} ready={ready} sending={sending}
                  onAll={() => tick(can, chosen.length !== can.length)} onAsk={setAsking} onSend={() => send(folder, chosen)} /> : null}
              </>
            ) : null}
          </section>
        );
      })}
      <SupplierList key={round} title="Supplier messages" fold />
    </div>
  );
}

function Tick({ on, mixed = false, disabled = false, label, title, onClick }) {
  return (
    <button type="button" className={`rv-tick ${on || mixed ? 'rv-tick-on' : ''}`} role="checkbox" aria-checked={mixed ? 'mixed' : on} aria-label={label} title={title || label} disabled={disabled} onClick={onClick}>
      <i>{on ? <Icon name="check" size={12} /> : mixed ? <b /> : null}</i>
    </button>
  );
}

// The store's own Send: how many, what they give back, one confirm.
function Bar({ can, chosen, asking, ready, sending, onAll, onAsk, onSend }) {
  const letters = chosen.filter((c) => c.kind !== 'noreply').length;
  const back = moneyBack(chosen);
  const word = letters || !chosen.length ? `Send ${letters}` : `Close ${chosen.length}`;
  return (
    <footer className="rv-bar">
      <Tick on={chosen.length === can.length} mixed={chosen.length > 0 && chosen.length < can.length} disabled={Boolean(sending)} label={chosen.length === can.length ? 'Untick all' : 'Tick all'} onClick={onAll} />
      <p>{asking ? <b>{word}?</b> : null}{letters && chosen.length > letters ? <span>{chosen.length - letters} to close</span> : null}{back ? <em>{back} back</em> : null}</p>
      {asking ? <button type="button" className="hd-btn" onClick={() => onAsk(false)}>Cancel</button> : null}
      {asking
        ? <button type="button" className={`hd-send ${back ? 'hd-send-risk' : ''}`} disabled={!ready} onClick={onSend}>Yes, send</button>
        : <button type="button" className="hd-send" disabled={Boolean(sending) || !chosen.length} onClick={() => onAsk(true)}>{sending ? `${sending.done} of ${sending.all}` : word}</button>}
    </footer>
  );
}

function Row({ card: c, on, open, busy, onTick, onToggle, onFlag, ...rest }) {
  const box = useRef(null);
  useEffect(() => {
    if (!open || !box.current) return;
    const { top } = box.current.getBoundingClientRect();
    if (top < 60 || top > window.innerHeight * 0.5) window.scrollBy({ top: top - 72, behavior: 'smooth' });
  }, [open]);
  const [text, tone] = answerOf(c, busy);
  const flagged = c.place === 'flag';
  return (
    <li ref={box} className={`rv-row ${open ? 'rv-open' : ''} ${flagged ? 'rv-aside' : ''}`} aria-busy={busy}>
      <div className="rv-line">
        {c.can_tick ? <Tick on={on} label={on ? 'Goes out. Tap to hold it back' : 'Tap to send this one'} title={on ? CHECKED[c.checked_by] || 'Goes out' : c.checked_by ? 'Held back' : 'Not checked yet'} onClick={() => onTick(!on)} /> : <span />}
        <button type="button" className="rv-main" aria-expanded={open} title={c.customer} onClick={onToggle}>
          <span className="rv-issue">{c.care?.level === 'red' && !c.money?.wrong ? <i className="hd-dot" role="img" aria-label={c.care.text} title={c.care.text} /> : null}<span>{c.issue}</span></span>
          <span className={`rv-answer ${tone ? `rv-${tone}` : ''}`}>{text}</span>
        </button>
        <button type="button" className={`rv-flag ${flagged ? 'rv-flag-on' : ''}`} aria-pressed={flagged} disabled={busy} aria-label={flagged ? 'Take the flag off' : 'Set aside for a person'} title={flagged ? 'Take the flag off' : 'Set aside for a person'} onClick={() => onFlag(!flagged)}><Icon name="flag" size={15} /></button>
        <button type="button" className="rv-more" tabIndex={-1} aria-hidden="true" onClick={onToggle}><Icon name="next" size={14} /></button>
      </div>
      {open ? <Detail card={c} busy={busy} {...rest} /> : null}
    </li>
  );
}

// The message and the reply.
function Detail({ card: c, busy, onAnswer, onRewrite, onChange, onSave, onGood, onInbox, onFlash }) {
  const [detail, setDetail] = useState(null);
  const [text, setText] = useState(c.reply?.body || '');
  const [wish, setWish] = useState('');
  const [own, setOwn] = useState('');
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
  // Only what the line above does not already say.
  const note = c.care && !c.money?.wrong ? c.care.text : '';
  return (
    <div className="rv-detail">
      <div>{detail ? <Thread messages={detail.messages} notes={detail.notes} ticket={detail.ticket} nonEnglish={foreign} onFlash={onFlash} /> : <div className="hd-loading"><span /></div>}</div>
      <div className="rv-side">
        {c.question ? (
          <section className="rv-ask" aria-label="You decide">
            <b>{c.question.text}</b>
            <span>{c.question.options.map((o) => <button type="button" key={o.key} className="hd-btn" disabled={busy} onClick={() => onAnswer(`${o.key}) ${o.text}`)}>{o.text}</button>)}</span>
            <form onSubmit={(event) => { event.preventDefault(); if (own.trim()) onAnswer(own.trim()); }}>
              <input className="hd-input" value={own} maxLength={500} placeholder={c.question.options.length ? 'Something else…' : 'Your answer…'} aria-label="Your answer" onChange={(event) => setOwn(event.target.value)} />
            </form>
          </section>
        ) : null}
        {c.reply && c.kind !== 'noreply' ? (
          <section className="hd-reply" aria-label="Reply">
            <header><b>Reply</b></header>
            {note ? <p className="hd-note"><i /><span>{note}</span></p> : null}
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
          <button type="button" className="hd-ghost" onClick={onInbox}>Open in inbox</button>
          <span className="hd-grow" />
          {edited ? <button type="button" className="hd-btn rv-save" disabled={busy || !text.trim()} onClick={() => onSave(text)}>Save</button>
            : c.place === 'rewrite' ? <button type="button" className="hd-btn" disabled={busy} onClick={onRewrite}>Write a new reply</button>
              : c.can_tick ? <button type="button" className="hd-btn" disabled={busy} onClick={onGood}><Icon name="check" size={14} />Good, next</button> : null}
        </div>
      </div>
    </div>
  );
}
