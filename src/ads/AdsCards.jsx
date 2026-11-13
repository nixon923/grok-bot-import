import { useRef, useState } from 'react';
import { ExclToggle, StatusPill } from './AdsTable.jsx';
import { fmtConv, fmtCtr, fmtDay, fmtInt, fmtMoney, fmtPriceRange, fmtRoas, roasTone } from './format.js';

// Mobile card list (≤ 767px). Tap expands 7/14/30; long-press starts selection (same
// press/release/tap pattern as SpyStore.jsx).
export function AdsCards({ rows, currencies, thresholds, picked, selecting, onPick, onStartSelect, onToggleExcluded }) {
  const [open, setOpen] = useState('');
  const hold = useRef({ timer: 0, fired: false });

  function press(id) {
    hold.current.fired = false;
    window.clearTimeout(hold.current.timer);
    hold.current.timer = window.setTimeout(() => {
      hold.current.fired = true;
      onStartSelect(id);
      navigator.vibrate?.(8);
    }, 420);
  }

  function release() { window.clearTimeout(hold.current.timer); }

  function tap(id) {
    if (hold.current.fired) { hold.current.fired = false; return; }
    if (selecting) { onPick(id); return; }
    setOpen((current) => (current === id ? '' : id));
  }

  return (
    <div className="ads-cards">
      {rows.map((row) => (
        <Card
          key={row.product_id}
          row={row}
          currencies={currencies}
          thresholds={thresholds}
          picked={picked.has(row.product_id)}
          open={open === row.product_id}
          onPress={() => press(row.product_id)}
          onRelease={release}
          onTap={() => tap(row.product_id)}
          onToggleExcluded={onToggleExcluded}
        />
      ))}
    </div>
  );
}

function Card({ row, currencies, thresholds, picked, open, onPress, onRelease, onTap, onToggleExcluded }) {
  const r = row.range;
  return (
    <article
      className={`ads-card ${picked ? 'picked' : ''} ${open ? 'open' : ''}`}
      onPointerDown={onPress}
      onPointerUp={onRelease}
      onPointerLeave={onRelease}
      onPointerCancel={onRelease}
      onContextMenu={(event) => event.preventDefault()}
      onClick={onTap}
    >
      <div className="ads-card-top">
        {row.image_url ? <img src={row.image_url} alt="" loading="lazy" /> : <span className="ads-card-blank" />}
        <div className="ads-card-name">
          <strong>{row.title || (row.product_id ? `Product ${row.product_id}` : 'Unmapped')}</strong>
          <span>{row.product_id || '—'}{row.variant_count ? ` · ${row.variant_count} var` : ''}</span>
        </div>
        <StatusPill status={row.status} />
        <span onClick={(event) => event.stopPropagation()}><ExclToggle row={row} onToggle={onToggleExcluded} /></span>
      </div>

      <div className="ads-card-metrics">
        <span className="ads-card-metric">
          <small>ROAS</small>
          {r.roas == null ? <span className="ads-dash">—</span> : <span className={`ads-roas ${roasTone(r.roas, thresholds)}`}>{fmtRoas(r.roas)}</span>}
        </span>
        <span className="ads-card-metric">
          <small>Spend</small>
          <b>{fmtMoney(r.cost_store, currencies.store)}</b>
          <i>{r.cost_ads ? fmtMoney(r.cost_ads, currencies.ads) : ''}</i>
        </span>
        <span className="ads-card-metric">
          <small>CV</small>
          <b>{r.cv_store ? fmtMoney(r.cv_store, currencies.store) : '—'}</b>
        </span>
      </div>

      <p className="ads-card-sub">
        Conv {fmtConv(r.conv)} · QTY {fmtInt(r.qty)} · CPC {r.cpc_store != null ? fmtMoney(r.cpc_store, currencies.store) : '—'} · {fmtInt(r.clicks)} clicks
      </p>

      {open ? (
        <div className="ads-card-detail">
          <div className="ads-card-windows">
            {['d7', 'd14', 'd30'].map((w) => {
              const block = row[w];
              return (
                <div className="ads-card-window" key={w}>
                  <small>{w === 'd7' ? '7D' : w === 'd14' ? '14D' : '30D'}</small>
                  <span>ROAS {block.roas == null ? '—' : <b className={`ads-roas ${roasTone(block.roas, thresholds)}`}>{fmtRoas(block.roas)}</b>}</span>
                  <span>Spend <WinMoney ads={block.cost_ads} store={block.cost_store} currencies={currencies} /></span>
                  <span>CV <WinMoney ads={block.cv_ads} store={block.cv_store} currencies={currencies} /></span>
                  <span>Impr {fmtInt(block.impressions)}</span>
                </div>
              );
            })}
          </div>
          <dl className="ads-card-facts">
            <div><dt>Price</dt><dd>{fmtPriceRange(row.price_min, row.price_max, currencies.store)}</dd></div>
            <div><dt>Compare</dt><dd>{fmtPriceRange(row.compare_min, row.compare_max, currencies.store)}</dd></div>
            <div><dt>CTR</dt><dd>{fmtCtr(r.ctr)}</dd></div>
            <div><dt>CPA</dt><dd>{r.cpa_store != null ? fmtMoney(r.cpa_store, currencies.store) : '—'}</dd></div>
            <div><dt>Refunds</dt><dd>{r.refunds_store ? fmtMoney(r.refunds_store, currencies.store) : '—'}</dd></div>
            <div><dt>Published</dt><dd>{fmtDay(row.published_at)}</dd></div>
          </dl>
          <p className="ads-card-google">Google reports CV {fmtMoney(r.google_cv_ads, currencies.ads)}</p>
        </div>
      ) : null}
    </article>
  );
}

// Two-line money, store currency first on mobile.
function WinMoney({ ads, store, currencies }) {
  if (!store && !ads) return <span className="ads-dash">—</span>;
  return (
    <span className="ads-money">
      <b>{fmtMoney(store, currencies.store)}</b>
      <i>({fmtMoney(ads, currencies.ads)})</i>
    </span>
  );
}
